'use client';

import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { OCRDocument, OCRFormData, DocumentType, ExpenseType, OCRLineItem } from '@/types/ocr';
import KartesetCheckPanel from '@/components/ocr/KartesetCheckPanel';
import { PartialPaymentModal, type PartialModalInvoice } from './PartialPaymentModal';
import { OpenInvoiceEditModal, type OpenInvoiceEditValues } from './OpenInvoiceEditModal';
import { DeliveryNoteEditModal, type DeliveryNoteEditValues } from './DeliveryNoteEditModal';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { useFormDraft } from '@/hooks/useFormDraft';
import { createClient } from '@/lib/supabase/client';
import { useMultiTableRealtime } from '@/hooks/useRealtimeSubscription';
import SupplierSearchSelect from '@/components/ui/SupplierSearchSelect';
import { useConfirmDialog } from '@/components/ui/confirm-dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DatePickerField } from "@/components/ui/date-picker-field";
import { isSliceDateOutsidePlaceholderMonth } from "@/lib/fixedExpenseSliceDates";

// מספר הקצאה (Israeli Tax Authority allocation number) is required for
// invoices whose total INCLUDING VAT reaches this amount. The allocation-number
// field only appears once the total crosses this threshold.
const ALLOCATION_NUMBER_MIN_TOTAL = 5000;

interface Supplier {
  id: string;
  name: string;
  notes?: string | null;
  default_payment_method?: string | null;
  default_credit_card_id?: string | null;
  default_discount_percentage?: number | null;
  waiting_for_coordinator?: boolean;
  is_fixed_expense?: boolean;
  vat_type?: string | null;
  // "נדרש מע"מ" toggle. When false the supplier is no-VAT regardless of
  // vat_type — legacy imports left some no-VAT suppliers with vat_type='full',
  // so this flag is the source of truth the user sees/sets.
  requires_vat?: boolean | null;
  // DB values: 'current_expenses' | 'goods_purchases' | 'employee_costs'
  expense_type?: string | null;
  // When false, hide the OCR items table for this supplier AND skip
  // savePriceTrackingForLineItems server-side. Default true (matches DB).
  track_prices?: boolean;
  // "שוטף + N" — how many days after the invoice date the payment is due
  // for non-credit-card methods. Used by getSmartPaymentDate to auto-fill
  // the payment date when the user marks the invoice as paid in full.
  payment_terms_days?: number | null;
}

interface Business {
  id: string;
  name: string;
  vat_percentage?: number;
}

interface CoordinatorSupplier {
  id: string;
  name: string;
  waiting_for_coordinator?: boolean;
  notes?: string | null;
}

interface DeliveryNoteEntry {
  delivery_note_number: string;
  delivery_date: string;
  total_amount: string;
  notes: string;
}

// One existing payment shown in the "צרף לתשלום קיים" picker.
interface ExistingPaymentOption {
  id: string;
  payment_date: string;
  total_amount: number;
  notes: string | null;
  receipt_url: string | null;
  supplier_name: string | null;
}

// One existing invoice shown in the "צרף לחשבונית קיימת" picker.
interface ExistingInvoiceOption {
  id: string;
  invoice_number: string | null;
  invoice_date: string;
  total_amount: number;
  status: string | null;
  attachment_url: string | null;
  supplier_name: string | null;
}

interface OCRFormProps {
  document: OCRDocument | null;
  suppliers: Supplier[];
  coordinatorSuppliers: CoordinatorSupplier[];
  businesses: Business[];
  selectedBusinessId: string;
  onBusinessChange: (businessId: string) => void;
  onApprove: (formData: OCRFormData) => void;
  onReject: (documentId: string, reason?: string) => void;
  onDelete?: (documentId: string) => void;
  onSkip?: () => void;
  isLoading?: boolean;
  showCalculator?: boolean;
  onCalculatorToggle?: () => void;
  mergedDocuments?: OCRDocument[];
  pendingDocuments?: OCRDocument[];
  onMergeDocuments?: (docs: OCRDocument[]) => void;
  /**
   * Attach the current OCR document's image to an ALREADY-EXISTING payment
   * (payments.receipt_url) and finish the doc — no new payment is created.
   * For the common case where a scan just needs to land on a payment that's
   * already in the system. The page owns the DB writes + advancing to the
   * next pending doc. When provided, a "צרף לתשלום קיים" button appears in
   * the payment tab.
   */
  onAttachToExistingPayment?: (paymentId: string) => Promise<void> | void;
  /**
   * Same as onAttachToExistingPayment but for invoices: attach the current
   * scan's image to an ALREADY-EXISTING invoice (invoices.attachment_url) and
   * finish the doc — no new invoice is created. When provided, a "צרף
   * לחשבונית קיימת" button appears in the invoice tab.
   */
  onAttachToExistingInvoice?: (invoiceId: string) => Promise<void> | void;
  /**
   * Open the "quick add supplier" sheet from the supplier select. The page
   * owns the sheet state + the post-create refresh, so the form just
   * triggers it. When provided, a small "+ ספק חדש" button appears next
   * to the supplier picker.
   */
  onRequestAddSupplier?: () => void;
  /**
   * After the page creates a new supplier, it sets this to the new id so
   * the form can auto-select it without us having to remount via a `key`
   * change (which would wipe out everything else the admin already typed).
   * The form clears the selection back via onSupplierAutoSelected so the
   * page knows the signal was consumed.
   */
  pendingSupplierToSelect?: string | null;
  onSupplierAutoSelected?: () => void;
  /**
   * Hide the entire "פריטים" line-items table + price-change alerts. Used by
   * /ocr-business so business-owners don't see the price-tracking machinery
   * (which is an admin tool). "הנחה כללית" remains visible above the items
   * block since it affects amount-before-VAT and business owners use it.
   * When omitted (or false), the full table renders as before.
   */
  hideLineItems?: boolean;
}

// Tabs for document type selection
// Only 4 top-level tabs. Legacy types (delivery_note / disputed_invoice /
// partially_paid) are now expressed as toggles *inside* the invoice tab:
// - delivery_note  → invoice + "שייך למרכזת (ת.מ)"   (isSummaryLinked)
// - disputed_invoice → invoice + "מסמך בבירור"      (isDisputed)
// - partially_paid → invoice (simply unpaid invoice; isPaid=false)
const DOCUMENT_TABS: { value: DocumentType; label: string }[] = [
  { value: 'invoice', label: 'חשבונית' },
  { value: 'payment', label: 'תשלום' },
  { value: 'summary', label: 'מרכזת' },
  { value: 'daily_entry', label: 'רישום יומי' },
];

// Hebrew month grouping helpers (mirrors payments/page.tsx)
const HEBREW_MONTH_NAMES = [
  'ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני',
  'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר',
];

function getMonthYearKey(dateStr: string): string {
  // If we got a clean YYYY-MM-DD already, parse the parts directly to avoid
  // any timezone conversion that could push a 31.03 value into April locally.
  const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}`;
  const date = new Date(dateStr);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function getMonthYearLabel(key: string): string {
  const [year, month] = key.split('-');
  return `${HEBREW_MONTH_NAMES[parseInt(month, 10) - 1]}, ${year}`;
}

// invoices.attachment_url holds either a single URL string or a JSON array of
// URLs (multi-page docs). Same parser as /expenses and /payments.
function parseAttachmentUrls(raw: string | null): string[] {
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try { return JSON.parse(raw).filter((u: unknown) => typeof u === 'string' && u); } catch { return []; }
  }
  return [raw];
}

function isPdfUrl(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.pdf');
  } catch {
    return url.toLowerCase().includes('.pdf');
  }
}

function groupByMonth<T extends { [k: string]: unknown }>(items: T[], dateField: keyof T): Array<[string, T[]]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = getMonthYearKey(String(item[dateField]));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(item);
  }
  return Array.from(groups.entries()).sort((a, b) => b[0].localeCompare(a[0]));
}

const PAYMENT_METHODS = [
  { value: 'bank_transfer', label: 'העברה בנקאית' },
  { value: 'cash', label: 'מזומן' },
  { value: 'check', label: "צ'ק" },
  { value: 'bit', label: 'ביט' },
  { value: 'paybox', label: 'פייבוקס' },
  { value: 'credit_card', label: 'כרטיס אשראי' },
  { value: 'credit_company', label: 'חברות הקפה' },
  { value: 'standing_order', label: 'הוראת קבע' },
  { value: 'other', label: 'אחר' },
];

// Suppliers (and QuickAddSupplierModal) store credit-card as the legacy value
// "credit", but the OCR payment-methods select uses "credit_card". When we pull
// the supplier's default method we must normalize so the Select finds a match
// and the credit-card row + due-date logic fire.
const normalizeSupplierDefaultMethod = (method?: string | null): string => {
  if (!method) return '';
  return method === 'credit' ? 'credit_card' : method;
};

const DEFAULT_businessVatRate = 0.18;

// Payment method entry for multiple payment methods support
interface PaymentMethodEntry {
  id: number;
  method: string;
  amount: string;
  installments: string;
  checkNumber: string;
  creditCardId: string;
  customInstallments: Array<{
    number: number;
    date: string;
    dateForInput: string;
    amount: number;
    amountStr?: string;   // raw text while editing (lets the user type "20528.50")
    checkNumber?: string;
    manuallyEdited?: boolean;
  }>;
}

export default function OCRForm({
  document,
  suppliers,
  coordinatorSuppliers,
  businesses,
  selectedBusinessId,
  onBusinessChange,
  onApprove,
  onReject,
  onDelete,
  onSkip,
  isLoading = false,
  showCalculator = false,
  onCalculatorToggle,
  mergedDocuments = [],
  pendingDocuments = [],
  onMergeDocuments,
  onAttachToExistingPayment,
  onAttachToExistingInvoice,
  onRequestAddSupplier,
  pendingSupplierToSelect,
  onSupplierAutoSelected,
  hideLineItems = false,
}: OCRFormProps) {
  const { confirm, ConfirmDialog } = useConfirmDialog();

  // Draft persistence
  // NOTE: bump the version segment (v2, v3…) whenever the VAT / amount
  // derivation logic changes. Drafts persist partialVat / vatAmount /
  // amountBeforeVat, so drafts saved under the OLD (buggy) VAT logic kept
  // overriding the corrected logic on load — e.g. a full-VAT supplier showing
  // partialVat=true + VAT=0 because a stale draft re-applied it. Versioning the
  // key orphans those poisoned drafts so each document re-derives VAT cleanly.
  const draftKey = `ocrForm:draft:v2:${selectedBusinessId}:${document?.id || 'none'}`;
  const { saveDraft, restoreDraft, clearDraft } = useFormDraft(draftKey);
  const draftRestored = useRef(false);
  // Keep a ref of `suppliers` so the OCR-data populate effect can read the
  // latest list without depending on `suppliers` (which would re-run the effect
  // every time the realtime subscription rebuilds the array, wiping out manual
  // edits like "delete all line items").
  const suppliersRef = useRef<Supplier[]>(suppliers);
  useEffect(() => { suppliersRef.current = suppliers; }, [suppliers]);

  // Auto-select a freshly-created supplier once the page tells us about it
  // AND the suppliers list has been refreshed to include it. Without the
  // suppliers-list check the select would be set to an id that doesn't
  // exist yet, and the dropdown would render "(לא ידוע)" until the next
  // realtime refresh.
  useEffect(() => {
    if (!pendingSupplierToSelect) return;
    const exists = suppliers.some(s => s.id === pendingSupplierToSelect);
    if (!exists) return;
    setSupplierId(pendingSupplierToSelect);
    const sel = suppliers.find(s => s.id === pendingSupplierToSelect);
    setIsSummaryLinked(!!sel?.waiting_for_coordinator);
    if (sel?.expense_type) {
      const mapped: ExpenseType | null =
        sel.expense_type === 'current_expenses' ? 'current' :
        sel.expense_type === 'goods_purchases' ? 'goods' :
        sel.expense_type === 'employee_costs' ? 'employee_costs' : null;
      if (mapped) setExpenseType(mapped);
    }
    onSupplierAutoSelected?.();
  }, [pendingSupplierToSelect, suppliers, onSupplierAutoSelected]);

  // Form state
  const [documentType, setDocumentType] = useState<DocumentType>('invoice');
  // Top-level view switch: the 4 document-type tabs all share documentType,
  // but "בדיקת כרטסת" is a parallel tool (statement reconciliation) that
  // takes over the form body without touching the doc-type selection.
  const [activeView, setActiveView] = useState<'document' | 'karteset_check'>('document');
  const [expenseType, setExpenseType] = useState<ExpenseType>('goods');
  const [supplierId, setSupplierId] = useState('');

  // When the selected business changes (or its suppliers list updates), drop
  // any supplierId that no longer belongs to the active business. Without
  // this guard the form keeps a stale supplier from the previous business —
  // a reviewer who changes the business assignment of an OCR document can
  // accidentally save an invoice for business A pointing at a supplier of
  // business B (cross-business corruption). The dashboard then can't bucket
  // it under "עלות מכר" / "הוצאות שוטפות" consistently.
  useEffect(() => {
    if (!supplierId) return;
    const stillValid = suppliers.some((s) => s.id === supplierId)
      || coordinatorSuppliers.some((s) => s.id === supplierId);
    if (!stillValid) {
      setSupplierId('');
    }
  }, [suppliers, coordinatorSuppliers, supplierId]);
  const [documentDate, setDocumentDate] = useState('');
  const [valueDate, setValueDate] = useState('');
  const valueDateManuallySet = useRef(false);
  const [documentNumber, setDocumentNumber] = useState('');
  // מספר הקצאה — only surfaced (and saved) for invoices whose total incl VAT
  // reaches ALLOCATION_NUMBER_MIN_TOTAL. See the conditional field below.
  const [allocationNumber, setAllocationNumber] = useState('');
  const [discountAmount, setDiscountAmount] = useState('');
  const [discountPercentage, setDiscountPercentage] = useState('');
  const [amountBeforeVat, setAmountBeforeVat] = useState('');
  const [vatAmount, setVatAmount] = useState('');
  const [partialVat, setPartialVat] = useState(false);
  // Some invoices show the total-with-VAT as the headline number, so the user
  // wants to type that directly and have the before-VAT amount derived. While
  // the user is editing the total field we store their raw string here; clearing
  // it falls back to the standard before-VAT-is-master flow.
  const [totalWithVatInput, setTotalWithVatInput] = useState('');
  const [notes, setNotes] = useState('');
  const [isPaid, setIsPaid] = useState(false);
  const [isDisputed, setIsDisputed] = useState(false);
  const [disputeReason, setDisputeReason] = useState('');
  const [isSummaryLinked, setIsSummaryLinked] = useState(false);
  const [showRejectModal, setShowRejectModal] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectCustomText, setRejectCustomText] = useState('');

  // Merge documents state
  const [showMergePicker, setShowMergePicker] = useState(false);
  const [mergeSelectedIds, setMergeSelectedIds] = useState<Set<string>>(new Set());
  // Preview a single doc full-screen from inside the merge picker.
  const [mergePreviewUrl, setMergePreviewUrl] = useState<string | null>(null);

  // "צרף לתשלום קיים" picker state (payment tab). Lists existing payments so
  // the user can attach this scan's image to one and finish — no new payment.
  // (The fetch effect lives after paymentTabSupplierId is declared, below.)
  const [showPaymentAttachPicker, setShowPaymentAttachPicker] = useState(false);
  const [attachPayments, setAttachPayments] = useState<ExistingPaymentOption[]>([]);
  const [attachPaymentsLoading, setAttachPaymentsLoading] = useState(false);
  const [attachPaymentSearch, setAttachPaymentSearch] = useState('');
  const [attachingPaymentId, setAttachingPaymentId] = useState<string | null>(null);

  // "צרף לחשבונית קיימת" picker state (invoice tab). Same idea as the payment
  // picker, but attaches the scan's image to an existing invoice.
  const [showInvoiceAttachPicker, setShowInvoiceAttachPicker] = useState(false);
  const [attachInvoices, setAttachInvoices] = useState<ExistingInvoiceOption[]>([]);
  const [attachInvoicesLoading, setAttachInvoicesLoading] = useState(false);
  const [attachInvoiceSearch, setAttachInvoiceSearch] = useState('');
  const [attachingInvoiceId, setAttachingInvoiceId] = useState<string | null>(null);

  // Close the full-screen preview on Escape — the X / click-to-close are the
  // primary affordances but keyboard close is expected for an overlay.
  useEffect(() => {
    if (!mergePreviewUrl) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMergePreviewUrl(null); };
    globalThis.addEventListener('keydown', onKey);
    return () => globalThis.removeEventListener('keydown', onKey);
  }, [mergePreviewUrl]);

  // Fixed-expense linking — when the selected supplier is marked as is_fixed_expense,
  // pull their currently-open monthly invoices so the user can attach this document
  // to an existing placeholder invoice instead of creating a duplicate.
  //
  // A single OCR document can span multiple billing periods (e.g. an electric
  // bill that covers Feb + Mar), so the picker supports multi-select. The
  // primary id stays in linkToFixedInvoiceId for backwards compat — when the
  // user picks more than one month, additionalFixedInvoiceIds holds the rest.
  // Each linked invoice gets its own subtotal slice from fixedInvoiceAllocations
  // (defaults to even split), with the same attachment + invoice_number.
  const [fixedOpenInvoices, setFixedOpenInvoices] = useState<{ id: string; invoice_date: string; subtotal: number; total_amount: number; month: string }[]>([]);
  const [linkToFixedInvoiceId, setLinkToFixedInvoiceId] = useState<string | null>(null); // null = create new
  const [additionalFixedInvoiceIds, setAdditionalFixedInvoiceIds] = useState<string[]>([]);
  // Latest picks, read by the async open-months fetch when it prunes.
  const linkToFixedInvoiceIdRef = useRef<string | null>(null);
  const additionalFixedInvoiceIdsRef = useRef<string[]>([]);
  useEffect(() => {
    linkToFixedInvoiceIdRef.current = linkToFixedInvoiceId;
    additionalFixedInvoiceIdsRef.current = additionalFixedInvoiceIds;
  }, [linkToFixedInvoiceId, additionalFixedInvoiceIds]);
  const [fixedInvoiceAllocations, setFixedInvoiceAllocations] = useState<Record<string, string>>({});
  // Per-month reference-date override (YYYY-MM-DD). Defaults to each
  // placeholder invoice's existing invoice_date so the legacy flow is
  // unchanged unless the user picks a different day. Lets the reviewer set
  // exactly which day in each month the slice should land on (e.g. when an
  // arnona document covers Jan + Feb and the user wants the Feb slice dated
  // 14/02 instead of 01/02).
  const [fixedInvoiceDates, setFixedInvoiceDates] = useState<Record<string, string>>({});
  const [showFixedInvoices, setShowFixedInvoices] = useState(false);

  // Unlinked payments — payments to the chosen supplier that have no invoice
  // yet (no payments.invoice_id and no row in payment_invoice_links). Mirror
  // image of the "חשבוניות פתוחות" picker in /payments: when a payment was
  // made on account and the matching invoice arrives later (e.g. via OCR), we
  // let the reviewer link them on the spot instead of opening another screen.
  type UnlinkedPayment = { id: string; payment_date: string; total_amount: number; notes: string | null };
  const [unlinkedPayments, setUnlinkedPayments] = useState<UnlinkedPayment[]>([]);
  const [showUnlinkedPayments, setShowUnlinkedPayments] = useState(false);
  // Multi-select: one invoice can be covered by several on-account payments
  // (e.g. two partial transfers), mirroring the multi-invoice checkboxes on
  // the /payments side. Empty array = don't link to an existing payment.
  const [linkToUnlinkedPaymentIds, setLinkToUnlinkedPaymentIds] = useState<string[]>([]);

  // Which supplier+business the ticked months belong to. A different supplier
  // or business clears them, so approve can never write the new supplier's
  // bill onto the previous supplier's placeholder. A refresh of the suppliers
  // list alone keeps the user's picks.
  const fixedLinkKeyRef = useRef<string | null>(null);

  // Fetch open fixed-expense invoices whenever the user picks a fixed-expense supplier
  useEffect(() => {
    const fixedLinkKey = `${selectedBusinessId ?? ''}|${supplierId ?? ''}`;
    if (fixedLinkKeyRef.current !== null && fixedLinkKeyRef.current !== fixedLinkKey) {
      setLinkToFixedInvoiceId(null);
      setAdditionalFixedInvoiceIds([]);
      setFixedInvoiceAllocations({});
      setFixedInvoiceDates({});
      // Hide the previous supplier's months at once, so none of them can be
      // clicked before the new supplier's list arrives.
      setFixedOpenInvoices([]);
      setShowFixedInvoices(false);
    }
    fixedLinkKeyRef.current = fixedLinkKey;
    const sel = suppliers.find(s => s.id === supplierId);
    if (!supplierId || !selectedBusinessId || !sel?.is_fixed_expense) {
      setFixedOpenInvoices([]);
      setLinkToFixedInvoiceId(null);
      setAdditionalFixedInvoiceIds([]);
      setFixedInvoiceAllocations({});
      setFixedInvoiceDates({});
      setShowFixedInvoices(false);
      return;
    }
    let cancelled = false;
    (async () => {
      const supabase = createClient();
      // Only placeholder invoices (missing either invoice_number OR attachment)
      // are actually "open for linking" — a fixed-expense row that already has
      // both a reference number and a scanned document is fully filled and
      // shouldn't appear in the linking list.
      const { data: openInvs, error: openInvsError } = await supabase
        .from('invoices')
        .select('id, invoice_date, subtotal, total_amount, invoice_number, attachment_url')
        .eq('business_id', selectedBusinessId)
        .eq('supplier_id', supplierId)
        .eq('status', 'pending')
        .is('deleted_at', null)
        .or('invoice_number.is.null,attachment_url.is.null')
        .order('invoice_date', { ascending: false });

      if (cancelled) return;
      // A failed refetch is not "no open months": keep the list and the picks
      // as they are rather than silently turning a link into a new invoice.
      if (openInvsError) {
        console.error('[OCRForm] open fixed invoices fetch failed:', openInvsError);
        return;
      }
      // Belt-and-suspenders: also filter empty strings, since PostgREST's
      // `.is.null` only matches NULL, not ''.
      const placeholders = (openInvs || []).filter(inv => {
        const hasRef = inv.invoice_number && String(inv.invoice_number).trim() !== '';
        const hasAtt = inv.attachment_url && String(inv.attachment_url).trim() !== '';
        return !(hasRef && hasAtt);
      });
      if (placeholders.length > 0) {
        const monthNames = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
        const mapped = placeholders.map(inv => {
          const d = new Date(inv.invoice_date as string);
          return {
            id: inv.id as string,
            invoice_date: inv.invoice_date as string,
            subtotal: Number(inv.subtotal),
            total_amount: Number(inv.total_amount),
            month: `חודש ${monthNames[d.getMonth()]}, ${d.getFullYear()}`,
          };
        });
        setFixedOpenInvoices(mapped);
        setShowFixedInvoices(true);
        // Keep only picks that are this supplier's open months. Same rule as
        // un-ticking the primary by hand: the first surviving extra becomes
        // the primary, so there is never an extra without a primary.
        const openIds = new Set(mapped.map(m => m.id));
        const survivors = [linkToFixedInvoiceIdRef.current, ...additionalFixedInvoiceIdsRef.current]
          .filter((id): id is string => !!id && openIds.has(id));
        const keep = new Set(survivors);
        setLinkToFixedInvoiceId(survivors[0] ?? null);
        setAdditionalFixedInvoiceIds(survivors.slice(1));
        const pruneMap = <T,>(prev: Record<string, T>) =>
          Object.fromEntries(Object.entries(prev).filter(([id]) => keep.has(id)));
        setFixedInvoiceAllocations(pruneMap);
        setFixedInvoiceDates(pruneMap);
      } else {
        setFixedOpenInvoices([]);
        setShowFixedInvoices(false);
        setLinkToFixedInvoiceId(null);
        setAdditionalFixedInvoiceIds([]);
        setFixedInvoiceAllocations({});
        setFixedInvoiceDates({});
      }
    })();
    return () => { cancelled = true; };
  }, [supplierId, selectedBusinessId, suppliers]);

  // Fetch unlinked payments for the selected supplier in the active business.
  // Any supplier qualifies (not just fixed-expense); we just need a payment
  // that has no invoice yet to surface here.
  useEffect(() => {
    if (!supplierId || !selectedBusinessId) {
      setUnlinkedPayments([]);
      setShowUnlinkedPayments(false);
      setLinkToUnlinkedPaymentIds([]);
      return;
    }
    let cancelled = false;
    (async () => {
      const supabase = createClient();
      const { data: rows } = await supabase
        .from('payments')
        .select(`
          id,
          payment_date,
          total_amount,
          notes,
          invoice_id,
          payment_invoice_links!left(id)
        `)
        .eq('business_id', selectedBusinessId)
        .eq('supplier_id', supplierId)
        .is('deleted_at', null)
        .is('invoice_id', null)
        .order('payment_date', { ascending: false });
      if (cancelled) return;
      type Row = {
        id: string;
        payment_date: string;
        total_amount: number | string;
        notes: string | null;
        invoice_id: string | null;
        payment_invoice_links: { id: string }[] | null;
      };
      const trulyUnlinked = ((rows as Row[] | null) || []).filter(
        (p) => !p.payment_invoice_links || p.payment_invoice_links.length === 0
      );
      if (trulyUnlinked.length > 0) {
        setUnlinkedPayments(trulyUnlinked.map(p => ({
          id: p.id,
          payment_date: p.payment_date,
          total_amount: Number(p.total_amount),
          notes: p.notes,
        })));
        setShowUnlinkedPayments(true);
      } else {
        setUnlinkedPayments([]);
        setShowUnlinkedPayments(false);
      }
      setLinkToUnlinkedPaymentIds([]);
    })();
    return () => { cancelled = true; };
  }, [supplierId, selectedBusinessId]);

  // Payment fields for invoice tab (when isPaid is checked) - single payment method
  const [inlinePaymentMethod, setInlinePaymentMethod] = useState('');
  const [inlinePaymentDate, setInlinePaymentDate] = useState('');
  const [inlinePaymentReference, setInlinePaymentReference] = useState('');
  const [inlinePaymentNotes, setInlinePaymentNotes] = useState('');

  // Payment tab - multiple payment methods (aligned with payments page)
  const [paymentTabDate, setPaymentTabDate] = useState('');
  const [paymentTabExpenseType, setPaymentTabExpenseType] = useState<'all' | 'expenses' | 'purchases' | 'employees'>('all');
  const [paymentTabSupplierId, setPaymentTabSupplierId] = useState('');
  const [paymentTabReference, setPaymentTabReference] = useState('');
  const [paymentTabNotes, setPaymentTabNotes] = useState('');

  // Load existing payments when the "צרף לתשלום קיים" picker opens. Scoped to
  // the selected business and (when chosen) the payment-tab supplier; recent
  // first. Declared here so paymentTabSupplierId is already in scope.
  useEffect(() => {
    if (!showPaymentAttachPicker || !selectedBusinessId) return;
    let cancelled = false;
    (async () => {
      setAttachPaymentsLoading(true);
      const supabase = createClient();
      let query = supabase
        .from('payments')
        .select('id, payment_date, total_amount, notes, receipt_url, suppliers(name)')
        .eq('business_id', selectedBusinessId)
        .is('deleted_at', null)
        .order('payment_date', { ascending: false })
        .limit(100);
      if (paymentTabSupplierId) query = query.eq('supplier_id', paymentTabSupplierId);
      const { data } = await query;
      if (cancelled) return;
      const mapped: ExistingPaymentOption[] = (data || []).map((p) => ({
        id: p.id as string,
        payment_date: p.payment_date as string,
        total_amount: Number(p.total_amount),
        notes: (p.notes as string) || null,
        receipt_url: (p.receipt_url as string) || null,
        supplier_name: ((p.suppliers as { name?: string } | null)?.name) || null,
      }));
      setAttachPayments(mapped);
      setAttachPaymentsLoading(false);
    })();
    return () => { cancelled = true; };
  }, [showPaymentAttachPicker, selectedBusinessId, paymentTabSupplierId]);

  // Load existing invoices when the "צרף לחשבונית קיימת" picker opens. Scoped
  // to the selected business and (when chosen) the invoice-tab supplier.
  useEffect(() => {
    if (!showInvoiceAttachPicker || !selectedBusinessId) return;
    let cancelled = false;
    (async () => {
      setAttachInvoicesLoading(true);
      const supabase = createClient();
      let query = supabase
        .from('invoices')
        .select('id, invoice_number, invoice_date, total_amount, status, attachment_url, suppliers(name)')
        .eq('business_id', selectedBusinessId)
        .is('deleted_at', null)
        .order('invoice_date', { ascending: false })
        .limit(100);
      if (supplierId) query = query.eq('supplier_id', supplierId);
      const { data } = await query;
      if (cancelled) return;
      const mapped: ExistingInvoiceOption[] = (data || []).map((inv) => ({
        id: inv.id as string,
        invoice_number: (inv.invoice_number as string) || null,
        invoice_date: inv.invoice_date as string,
        total_amount: Number(inv.total_amount),
        status: (inv.status as string) || null,
        attachment_url: (inv.attachment_url as string) || null,
        supplier_name: ((inv.suppliers as { name?: string } | null)?.name) || null,
      }));
      setAttachInvoices(mapped);
      setAttachInvoicesLoading(false);
    })();
    return () => { cancelled = true; };
  }, [showInvoiceAttachPicker, selectedBusinessId, supplierId]);

  // Payment tab — open invoices for linking (mirrors payments/page.tsx)
  type PaymentOpenInvoice = { id: string; invoice_number: string | null; invoice_date: string; total_amount: number; vat_amount: number; status: string; clarification_reason: string | null; notes: string | null; amount_paid: number; attachment_urls: string[] };
  const [paymentOpenInvoices, setPaymentOpenInvoices] = useState<PaymentOpenInvoice[]>([]);
  const [paymentSelectedInvoiceIds, setPaymentSelectedInvoiceIds] = useState<Set<string>>(new Set());
  const [paymentExpandedMonths, setPaymentExpandedMonths] = useState<Set<string>>(new Set());
  const [paymentIsLoadingInvoices, setPaymentIsLoadingInvoices] = useState(false);
  const [showPartialModal, setShowPartialModal] = useState(false);
  const [isPartialPayment, setIsPartialPayment] = useState(false);

  // Quick-edit an open invoice (date / number / total / status) without leaving
  // the OCR payment flow. Replaces the older status-only select — the status is
  // now one field inside the edit popup.
  const [editingOpenInvoice, setEditingOpenInvoice] = useState<PaymentOpenInvoice | null>(null);

  const saveOpenInvoiceEdit = async (values: OpenInvoiceEditValues) => {
    const target = editingOpenInvoice;
    if (!target) return;
    const supabase = createClient();
    const updatePayload: Record<string, unknown> = {
      invoice_date: values.invoice_date,
      invoice_number: values.invoice_number.trim() || null,
      total_amount: values.total_amount,
    };
    // invoices store total + VAT; the pre-VAT figure is derived (total - vat).
    // Scale VAT by the same factor as the total so an exempt supplier stays at 0
    // and a "מע"מ 2/3" supplier keeps its partial rate.
    if (target.total_amount) {
      updatePayload.vat_amount = Number(
        ((target.vat_amount || 0) * (values.total_amount / target.total_amount)).toFixed(2)
      );
    }
    // Only write status when the user actually changed it — an untouched save on
    // a 'partial' invoice must not downgrade it to 'pending'.
    const statusChanged = values.status !== target.status;
    if (statusChanged) {
      updatePayload.status = values.status;
      // Leaving "בבירור" — clear the reason so it doesn't reappear stale.
      if (values.status !== 'clarification') updatePayload.clarification_reason = null;
    }

    const { error } = await supabase.from('invoices').update(updatePayload).eq('id', target.id);
    if (error) {
      alert('שמירת החשבונית נכשלה. נסה שוב.');
      return;
    }
    setEditingOpenInvoice(null);

    if (statusChanged && values.status === 'paid') {
      // Once marked paid, the invoice no longer belongs in the "open invoices"
      // list — drop it and de-select it.
      setPaymentOpenInvoices(prev => prev.filter(inv => inv.id !== target.id));
      setPaymentSelectedInvoiceIds(prev => {
        const next = new Set(prev);
        next.delete(target.id);
        return next;
      });
      return;
    }

    setPaymentOpenInvoices(prev => prev.map(inv =>
      inv.id === target.id
        ? {
            ...inv,
            invoice_date: values.invoice_date,
            invoice_number: values.invoice_number.trim() || null,
            total_amount: values.total_amount,
            vat_amount: (updatePayload.vat_amount as number) ?? inv.vat_amount,
            status: statusChanged ? values.status : inv.status,
            clarification_reason: statusChanged && values.status !== 'clarification' ? null : inv.clarification_reason,
          }
        : inv
    ));

    // If we flipped INTO clarification, drop the selection so it can't be paid.
    if (statusChanged && values.status === 'clarification') {
      setPaymentSelectedInvoiceIds(prev => {
        const next = new Set(prev);
        next.delete(target.id);
        return next;
      });
      return;
    }

    // The amount auto-fill only re-runs when the SELECTION changes, so editing
    // the total of an already-selected invoice would leave a stale payment
    // amount. Clearing the "previously seen selection" makes the next render
    // treat it as a change and re-sync.
    if (values.total_amount !== target.total_amount && paymentSelectedInvoiceIds.has(target.id)) {
      prevSelectedInvoiceIdsRef.current = new Set();
    }
  };

  // Fetch open invoices whenever the user picks a supplier in the payment tab
  useEffect(() => {
    if (!paymentTabSupplierId || !selectedBusinessId) {
      setPaymentOpenInvoices([]);
      setPaymentSelectedInvoiceIds(new Set());
      setPaymentExpandedMonths(new Set());
      setIsPartialPayment(false);
      return;
    }
    let cancelled = false;
    (async () => {
      setPaymentIsLoadingInvoices(true);
      const supabase = createClient();
      const { data } = await supabase
        .from('invoices')
        .select('id, invoice_number, invoice_date, total_amount, vat_amount, status, clarification_reason, notes, amount_paid, attachment_url')
        .eq('business_id', selectedBusinessId)
        .eq('supplier_id', paymentTabSupplierId)
        .in('status', ['pending', 'clarification', 'partial'])
        .is('deleted_at', null)
        .order('invoice_date', { ascending: false });
      if (cancelled) return;
      const mapped: PaymentOpenInvoice[] = (data || []).map(inv => ({
        id: inv.id as string,
        invoice_number: (inv.invoice_number as string) || null,
        invoice_date: inv.invoice_date as string,
        total_amount: Number(inv.total_amount),
        vat_amount: Number(inv.vat_amount) || 0,
        status: inv.status as string,
        clarification_reason: (inv.clarification_reason as string) || null,
        notes: (inv.notes as string) || null,
        amount_paid: Number(inv.amount_paid) || 0,
        attachment_urls: parseAttachmentUrls((inv.attachment_url as string) || null),
      }));
      setPaymentOpenInvoices(mapped);
      setPaymentSelectedInvoiceIds(new Set());
      setIsPartialPayment(false);
      // Auto-expand the most recent month so the user sees at least one invoice
      if (mapped.length > 0) {
        setPaymentExpandedMonths(new Set([getMonthYearKey(mapped[0].invoice_date)]));
      } else {
        setPaymentExpandedMonths(new Set());
      }
      setPaymentIsLoadingInvoices(false);
    })();
    return () => { cancelled = true; };
  }, [paymentTabSupplierId, selectedBusinessId]);

  // When invoices are selected, auto-sync the payment amount to match the total.
  // For a partially-paid invoice we net against what was already paid, so the
  // auto-filled amount is the REMAINING balance (נותר) — matching how the
  // pending-payments report treats a partial, not the full original total.
  const paymentSelectedInvoicesTotal = useMemo(() => {
    return paymentOpenInvoices
      .filter(inv => paymentSelectedInvoiceIds.has(inv.id))
      .reduce((sum, inv) => sum + (inv.status === 'partial'
        ? inv.total_amount - (inv.amount_paid || 0)
        : inv.total_amount), 0);
  }, [paymentOpenInvoices, paymentSelectedInvoiceIds]);

  // Track previous selection so we only auto-fill the amount when the user
  // actually changes the invoice selection — not on every paymentOpenInvoices
  // refetch. Otherwise a manually-edited partial-payment amount gets clobbered
  // back to the full invoice total.
  const prevSelectedInvoiceIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const prev = prevSelectedInvoiceIdsRef.current;
    const curr = paymentSelectedInvoiceIds;
    const selectionChanged =
      prev.size !== curr.size ||
      Array.from(curr).some(id => !prev.has(id));
    if (!selectionChanged) return;
    prevSelectedInvoiceIdsRef.current = new Set(curr);

    setPaymentMethods(prevMethods => {
      if (prevMethods.length === 0) return prevMethods;
      const amountStr = curr.size === 0
        ? ''
        : (paymentSelectedInvoicesTotal.toFixed(2).replace(/\.?0+$/, '') || '0');
      return prevMethods.map((pm, i) => i === 0 ? { ...pm, amount: amountStr } : pm);
    });
  }, [paymentSelectedInvoiceIds, paymentSelectedInvoicesTotal]);
  const [paymentMethods, setPaymentMethods] = useState<PaymentMethodEntry[]>([
    { id: 1, method: '', amount: '', installments: '1', checkNumber: '', creditCardId: '', customInstallments: [] },
  ]);

  // Inline payment methods for invoice "paid in full" section
  const [inlinePaymentMethods, setInlinePaymentMethods] = useState<PaymentMethodEntry[]>([
    { id: 1, method: '', amount: '', installments: '1', checkNumber: '', creditCardId: '', customInstallments: [] },
  ]);

  // Summary (מרכזת) tab state
  const [summarySupplierId, setSummarySupplierId] = useState('');
  const [summaryDate, setSummaryDate] = useState('');
  const [summaryInvoiceNumber, setSummaryInvoiceNumber] = useState('');
  const [summaryTotalAmount, setSummaryTotalAmount] = useState('');
  const [summaryIsClosed, setSummaryIsClosed] = useState('');
  const [summaryNotes, setSummaryNotes] = useState('');
  const [summaryDeliveryNotes, setSummaryDeliveryNotes] = useState<DeliveryNoteEntry[]>([]);
  const [showAddDeliveryNote, setShowAddDeliveryNote] = useState(false);
  const [newDeliveryNote, setNewDeliveryNote] = useState<DeliveryNoteEntry>({
    delivery_note_number: '',
    delivery_date: '',
    total_amount: '',
    notes: '',
  });
  // Open delivery notes from DB for selected supplier
  type OpenDeliveryNote = { id: string; delivery_note_number: string; delivery_date: string; total_amount: number; vat_amount: number; notes: string | null; attachment_urls: string[] };
  const [openDeliveryNotes, setOpenDeliveryNotes] = useState<OpenDeliveryNote[]>([]);
  const [selectedDeliveryNoteIds, setSelectedDeliveryNoteIds] = useState<Set<string>>(new Set());
  const [isLoadingDeliveryNotes, setIsLoadingDeliveryNotes] = useState(false);
  // Summary tab — month groups expand/collapse state (keyed as "YYYY-MM")
  const [summaryExpandedMonths, setSummaryExpandedMonths] = useState<Set<string>>(new Set());
  // Summary tab — quick edit of a single open delivery note (date/number/total/note).
  // Saves straight to delivery_notes so the user doesn't have to leave the
  // markezet check for /expenses just to fix a scanned number or amount.
  const [editingDeliveryNote, setEditingDeliveryNote] = useState<OpenDeliveryNote | null>(null);

  // Business credit cards
  const [businessCreditCards, setBusinessCreditCards] = useState<{id: string, card_name: string, billing_day: number}[]>([]);

  // Daily Entry (רישום יומי) state
  const [dailyEntryDate, setDailyEntryDate] = useState('');
  const [dailyTotalRegister, setDailyTotalRegister] = useState('');
  const [dailyDayFactor, setDailyDayFactor] = useState('1');
  const [dailyLaborCost, setDailyLaborCost] = useState('');
  const [dailyLaborHours, setDailyLaborHours] = useState('');
  const [dailyDiscounts, setDailyDiscounts] = useState('');
  const [dailyDateWarning, setDailyDateWarning] = useState<string | null>(null);
  const [dailyDataLoading, setDailyDataLoading] = useState(false);
  // Dynamic data from DB
  const [dailyIncomeSources, setDailyIncomeSources] = useState<Array<{ id: string; name: string }>>([]);
  const [dailyReceiptTypes, setDailyReceiptTypes] = useState<Array<{ id: string; name: string }>>([]);
  const [dailyCustomParameters, setDailyCustomParameters] = useState<Array<{ id: string; name: string }>>([]);
  const [dailyManagedProducts, setDailyManagedProducts] = useState<Array<{ id: string; name: string; unit: string; unit_cost: number; current_stock?: number }>>([]);
  // Dynamic form data
  const [dailyIncomeData, setDailyIncomeData] = useState<Record<string, { amount: string; orders_count: string }>>({});
  const [dailyReceiptData, setDailyReceiptData] = useState<Record<string, string>>({});
  const [dailyParameterData, setDailyParameterData] = useState<Record<string, string>>({});
  const [dailyProductUsage, setDailyProductUsage] = useState<Record<string, { opening_stock: string; received_quantity: string; closing_stock: string }>>({});
  // Pearla-specific
  const [dailyPearlaData, setDailyPearlaData] = useState({
    portions_count: '',
    portions_income: '',
    serving_supplement: '',
    serving_income: '',
    extras_income: '',
    total_income: '',
    salaried_labor_cost: '',
    salaried_labor_overhead: '',
    manpower_labor_cost: '',
  });

  // Duplicate detection
  const [duplicateWarning, setDuplicateWarning] = useState<string | null>(null);
  // When the duplicate is an existing invoice/delivery_note (not a payment), capture
  // the row so we can offer a "צרף דף לחשבונית הקיימת" button — attaches the current
  // scan as an additional page without creating a new doc or changing amounts.
  const [duplicateExisting, setDuplicateExisting] = useState<{
    id: string;
    kind: 'invoice' | 'delivery_note';
    documentNumber: string;
    attachmentUrl: string | null;
  } | null>(null);
  // When the user confirms "צרף דף לחשבונית הקיימת", we store the target id here so
  // handleSubmit forwards it to onApprove and the parent attaches instead of creating.
  const [attachToExistingId, setAttachToExistingId] = useState<string | null>(null);
  const duplicateConfirmedRef = useRef(false);
  // Track confirmation for "this OCR will overwrite a fixed-expense invoice with very different values".
  const fixedOverwriteConfirmedRef = useRef(false);

  // Calculator
  const [calcDisplay, setCalcDisplay] = useState('0');
  const [calcExpression, setCalcExpression] = useState('');
  const [calcPos, setCalcPos] = useState<{ x: number; y: number } | null>(null);
  const calcDragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  // Line items state for price tracking
  const [lineItems, setLineItems] = useState<OCRLineItem[]>([]);
  const [priceCheckDone, setPriceCheckDone] = useState(false);

  // Cache of the current supplier's known items — used to power the per-row
  // "pick from existing" picker so users can replace OCR-mangled descriptions
  // with a real catalog match (also prevents creating duplicate items).
  type SupplierItemOption = { id: string; item_name: string; current_price: number | null; unit: string | null };
  const [supplierItemsCache, setSupplierItemsCache] = useState<SupplierItemOption[]>([]);
  const [pickerOpenIdx, setPickerOpenIdx] = useState<number | null>(null);
  const [pickerQuery, setPickerQuery] = useState('');

  // Always-on cache of the supplier's catalog (powers the picker even before
  // any line item is added/matched). Independent of the price-check effect
  // below so the picker works regardless of whether OCR detected items.
  useEffect(() => {
    if (!supplierId || !selectedBusinessId) {
      setSupplierItemsCache([]);
      return;
    }
    let cancelled = false;
    (async () => {
      const supabase = createClient();
      const { data } = await supabase
        .from('supplier_items')
        .select('id, item_name, current_price, unit')
        .eq('business_id', selectedBusinessId)
        .eq('supplier_id', supplierId)
        .eq('is_active', true)
        .order('item_name');
      if (cancelled) return;
      setSupplierItemsCache((data || []) as SupplierItemOption[]);
    })();
    return () => { cancelled = true; };
  }, [supplierId, selectedBusinessId]);

  // Fetch price comparisons when supplier or document changes.
  // Uses a cancellation guard + doc-id gate so rapid document switches (e.g. after
  // saving one invoice and auto-advancing to the next) don't let a stale request
  // overwrite the fresh document's line items and cause the items table to "jump".
  useEffect(() => {
    if (!supplierId || !selectedBusinessId || lineItems.length === 0) {
      setPriceCheckDone(false);
      return;
    }
    let cancelled = false;
    const activeDocId = document?.id;

    (async () => {
      const supabase = createClient();
      const { data: supplierItems } = await supabase
        .from('supplier_items')
        .select('id, item_name, item_aliases, current_price')
        .eq('business_id', selectedBusinessId)
        .eq('supplier_id', supplierId)
        .eq('is_active', true);

      if (cancelled || document?.id !== activeDocId) return;

      if (!supplierItems) {
        setPriceCheckDone(true);
        return;
      }

      // Match against the LATEST lineItems via functional setState to avoid stale-closure overwrites.
      setLineItems(prev => prev.map((li) => {
        const desc = (li.description || '').trim().toLowerCase();
        if (!desc) return li;
        const match = supplierItems.find((si) => {
          const nameMatch = si.item_name.toLowerCase() === desc;
          const aliasMatch = (si.item_aliases || []).some((a: string) => a.toLowerCase() === desc);
          const partialMatch = si.item_name.toLowerCase().includes(desc) || desc.includes(si.item_name.toLowerCase());
          return nameMatch || aliasMatch || partialMatch;
        });
        if (match && match.current_price != null && li.unit_price != null) {
          // The LLM occasionally swaps qty<->unit_price when the document table
          // columns are unusual. Detect the swap by checking whether swapping
          // brings unit_price much closer to history than the current value:
          //   - current value diverges from history by >50% (real change)
          //   - swapped value matches history within 15%
          //   - swap improves the gap by at least 5x
          // qty*price is commutative so totals stay identical — only the per-
          // field assignment is corrected.
          let qty = li.quantity;
          let price = li.unit_price;
          if (qty != null && qty > 0 && price > 0 && match.current_price > 0) {
            const currentPctOff = Math.abs((price - match.current_price) / match.current_price) * 100;
            const swappedPctOff = Math.abs((qty - match.current_price) / match.current_price) * 100;
            const shouldSwap =
              currentPctOff > 50 &&
              swappedPctOff < 15 &&
              currentPctOff > swappedPctOff * 5;
            if (shouldSwap) {
              [qty, price] = [price, qty];
            }
          }
          const priceDiff = price - match.current_price;
          const changePct = match.current_price > 0 ? ((priceDiff / match.current_price) * 100) : 0;
          return {
            ...li,
            quantity: qty,
            unit_price: price,
            total: calcLineTotal(qty, price, li.discount_amount, li.discount_type),
            matched_supplier_item_id: match.id,
            previous_price: match.current_price,
            price_change_pct: Math.abs(changePct) < 0.01 ? 0 : changePct,
            is_new_item: false,
          };
        }
        return { ...li, is_new_item: true, matched_supplier_item_id: undefined, previous_price: undefined, price_change_pct: undefined };
      }));
      setPriceCheckDone(true);
    })();

    return () => { cancelled = true; };
  // Intentionally only re-run when the supplier/business/doc changes — NOT on every
  // lineItems change, which used to re-trigger the fetch and cause jitter.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supplierId, selectedBusinessId, document?.id]);

  // Calculate line item total considering discount type (default: percent).
  const calcLineTotal = (qty: number | undefined, price: number | undefined, discountAmt: number | undefined, discountType: 'amount' | 'percent' | undefined) => {
    if (qty == null || price == null) return 0;
    const gross = qty * price;
    if (!discountAmt) return gross;
    if (discountType === 'amount') return gross - discountAmt;
    return gross * (1 - discountAmt / 100);
  };

  // Count price alerts
  const priceAlerts = useMemo(() => {
    return lineItems.filter(
      (li) => li.price_change_pct != null && li.price_change_pct !== 0
    );
  }, [lineItems]);

  // Duplicate detection: check if invoice/delivery_note with same number+supplier+business exists
  useEffect(() => {
    setDuplicateWarning(null);
    setDuplicateExisting(null);
    setAttachToExistingId(null);
    duplicateConfirmedRef.current = false;
    if (documentType === 'daily_entry') return;

    // Resolve (docNum, supId) for each tab — payments live on their own sub-form.
    const isPaymentTab = documentType === 'payment';
    const docNum = documentType === 'summary'
      ? summaryInvoiceNumber.trim()
      : isPaymentTab
        ? paymentTabReference.trim()
        : documentNumber.trim();
    const supId = documentType === 'summary'
      ? summarySupplierId
      : isPaymentTab
        ? paymentTabSupplierId
        : supplierId;
    if (!docNum || !supId || !selectedBusinessId) return;

    const timer = setTimeout(async () => {
      const supabase = createClient();
      if (isPaymentTab) {
        // For payments the reference_number lives on payment_splits; join to payments to
        // scope by business/supplier and skip deleted payments.
        const { data, error } = await supabase
          .from('payment_splits')
          .select('id, payments!inner(id, business_id, supplier_id, deleted_at)')
          .eq('reference_number', docNum)
          .eq('payments.business_id', selectedBusinessId)
          .eq('payments.supplier_id', supId)
          .is('payments.deleted_at', null)
          .limit(1);
        if (!error && data && data.length > 0) {
          const supplierName = suppliers.find(s => s.id === supId)?.name || 'הספק';
          setDuplicateWarning(`כבר קיים תשלום עם אסמכתא ${docNum} לספק ${supplierName}`);
        }
        return;
      }

      // Check BOTH invoices and delivery_notes — the user expects a warning
      // whenever the typed number collides with an existing document of either
      // kind for this supplier, regardless of which tab is active.
      // Note: delivery_notes has no deleted_at column, only invoices does.
      const [invRes, dnRes] = await Promise.all([
        supabase
          .from('invoices')
          .select('id, attachment_url')
          .eq('business_id', selectedBusinessId)
          .eq('supplier_id', supId)
          .eq('invoice_number', docNum)
          .is('deleted_at', null)
          .limit(1),
        supabase
          .from('delivery_notes')
          .select('id, attachment_url')
          .eq('business_id', selectedBusinessId)
          .eq('supplier_id', supId)
          .eq('delivery_note_number', docNum)
          .limit(1),
      ]);

      const supplierName = suppliers.find(s => s.id === supId)?.name || 'הספק';
      const invRow = (invRes.data && invRes.data[0]) as { id: string; attachment_url: string | null } | undefined;
      const dnRow = (dnRes.data && dnRes.data[0]) as { id: string; attachment_url: string | null } | undefined;

      if (invRow) {
        setDuplicateWarning(`כבר קיימת חשבונית עם מספר ${docNum} לספק ${supplierName}`);
        setDuplicateExisting({
          id: invRow.id,
          kind: 'invoice',
          documentNumber: docNum,
          attachmentUrl: invRow.attachment_url ?? null,
        });
      } else if (dnRow) {
        setDuplicateWarning(`כבר קיימת תעודת משלוח עם מספר ${docNum} לספק ${supplierName}`);
        setDuplicateExisting({
          id: dnRow.id,
          kind: 'delivery_note',
          documentNumber: docNum,
          attachmentUrl: dnRow.attachment_url ?? null,
        });
      }
    }, 500); // debounce

    return () => clearTimeout(timer);
  }, [documentNumber, summaryInvoiceNumber, paymentTabReference, supplierId, summarySupplierId, paymentTabSupplierId, selectedBusinessId, documentType, suppliers]);

  // Pearla detection for daily entry
  const selectedBusiness = useMemo(() => businesses.find(b => b.id === selectedBusinessId), [businesses, selectedBusinessId]);
  const selectedBusinessName = selectedBusiness?.name;
  const isPearla = selectedBusinessName?.includes("פרלה") || false;
  const businessVatRate = Number(selectedBusiness?.vat_percentage) || DEFAULT_businessVatRate;

  // The effective VAT policy for a supplier. A supplier explicitly flagged
  // "נדרש מע"מ: לא" (requires_vat === false) is no-VAT even if a legacy import
  // left vat_type === 'full'. The "נדרש מע"מ" toggle wins over vat_type.
  const effectiveVatType = (
    s: { vat_type?: string | null; requires_vat?: boolean | null } | undefined | null
  ): string | null | undefined => (s?.requires_vat === false ? 'none' : s?.vat_type);

  // Resolve how a supplier's vat_type should drive the form's VAT fields.
  // Returns null when the supplier is regular ('full' / unset) → form falls
  // back to auto-calculated VAT at the business rate.
  // Returns { partialVat: true, vatAmount } for any override case:
  //   none        → vat=0
  //   two_thirds  → vat = subtotal * rate * (2/3) (vehicle expenses)
  //   partial     → vat=0 by default (user types the actual amount)
  const resolveSupplierVatOverride = (
    vatType: string | null | undefined,
    subtotal: number
  ): { partialVat: boolean; vatAmount: string } | null => {
    switch (vatType) {
      case 'none':
        return { partialVat: true, vatAmount: '0' };
      case 'two_thirds': {
        const vat = (Number.isFinite(subtotal) ? subtotal : 0) * businessVatRate * (2 / 3);
        return { partialVat: true, vatAmount: vat.toFixed(2) };
      }
      case 'partial':
        return { partialVat: true, vatAmount: '0' };
      case 'full':
      case '':
      case null:
      case undefined:
      default:
        return null;
    }
  };

  // Load credit cards for all document types (needed for payment methods)
  const loadCreditCards = useCallback(async () => {
    if (!selectedBusinessId) return;
    const supabase = createClient();
    const { data } = await supabase
      .from('business_credit_cards')
      .select('id, card_name, billing_day')
      .eq('business_id', selectedBusinessId)
      .eq('is_active', true)
      .order('card_name');
    if (data) setBusinessCreditCards(data);
  }, [selectedBusinessId]);
  useEffect(() => { loadCreditCards(); }, [loadCreditCards]);
  // Realtime — a card added in Settings should appear in the payment dropdown
  // without a page refresh.
  useMultiTableRealtime(
    ['business_credit_cards'],
    loadCreditCards,
    !!selectedBusinessId,
  );

  // Load dynamic data for daily entry tab
  useEffect(() => {
    if (documentType !== 'daily_entry' || !selectedBusinessId) return;
    setDailyDataLoading(true);

    const loadDailyData = async () => {
      const supabase = createClient();
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      const yesterdayStr = yesterday.toISOString().split('T')[0];

      const [
        { data: sources },
        { data: receipts },
        { data: parameters },
        { data: products },
        { data: lastEntry },
        { data: creditCardsData },
      ] = await Promise.all([
        supabase.from('income_sources').select('id, name').eq('business_id', selectedBusinessId).eq('is_active', true).is('deleted_at', null).order('display_order'),
        supabase.from('receipt_types').select('id, name').eq('business_id', selectedBusinessId).eq('is_active', true).is('deleted_at', null).order('display_order'),
        supabase.from('custom_parameters').select('id, name').eq('business_id', selectedBusinessId).eq('is_active', true).is('deleted_at', null).order('display_order'),
        supabase.from('managed_products').select('id, name, unit, unit_cost, current_stock, display_order').eq('business_id', selectedBusinessId).eq('is_active', true).is('deleted_at', null).order('display_order'),
        supabase.from('daily_entries').select('id, entry_date').eq('business_id', selectedBusinessId).lte('entry_date', yesterdayStr).order('entry_date', { ascending: false }).limit(1).maybeSingle(),
        supabase.from('business_credit_cards').select('id, card_name, billing_day').eq('business_id', selectedBusinessId).eq('is_active', true).order('card_name'),
      ]);

      if (creditCardsData) {
        setBusinessCreditCards(creditCardsData);
      }

      // Previous closing stock for product opening stock
      const previousClosingStock: Record<string, number> = {};
      if (lastEntry) {
        const { data: previousUsage } = await supabase.from('daily_product_usage').select('product_id, closing_stock').eq('daily_entry_id', lastEntry.id);
        if (previousUsage) {
          previousUsage.forEach((u) => { previousClosingStock[u.product_id] = u.closing_stock || 0; });
        }
      }

      setDailyIncomeSources(sources || []);
      setDailyReceiptTypes(receipts || []);
      setDailyCustomParameters(parameters || []);
      setDailyManagedProducts(products || []);

      // Initialize form data
      const initIncome: Record<string, { amount: string; orders_count: string }> = {};
      (sources || []).forEach((s) => { initIncome[s.id] = { amount: '', orders_count: '' }; });
      setDailyIncomeData(initIncome);

      const initReceipts: Record<string, string> = {};
      (receipts || []).forEach((r) => { initReceipts[r.id] = ''; });
      setDailyReceiptData(initReceipts);

      const initParams: Record<string, string> = {};
      (parameters || []).forEach((p) => { initParams[p.id] = ''; });
      setDailyParameterData(initParams);

      const initProducts: Record<string, { opening_stock: string; received_quantity: string; closing_stock: string }> = {};
      (products || []).forEach((p) => {
        const openingStock = previousClosingStock[p.id] ?? p.current_stock ?? 0;
        initProducts[p.id] = { opening_stock: openingStock > 0 ? openingStock.toString() : '', received_quantity: '', closing_stock: '' };
      });
      setDailyProductUsage(initProducts);

      // Set today's date
      if (!dailyEntryDate) {
        setDailyEntryDate(new Date().toISOString().split('T')[0]);
      }

      setDailyDataLoading(false);
    };

    loadDailyData();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentType, selectedBusinessId]);

  // Check for existing daily entry on date change
  const checkDailyEntryDate = useCallback(async (date: string) => {
    if (!selectedBusinessId || !date) return;
    const supabase = createClient();
    const { data: existingEntry } = await supabase.from('daily_entries').select('id').eq('business_id', selectedBusinessId).eq('entry_date', date).maybeSingle();
    setDailyDateWarning(existingEntry ? 'כבר קיים רישום לתאריך זה' : null);

    // Fetch previous day's closing stock
    if (dailyManagedProducts.length > 0) {
      const { data: prevEntry } = await supabase.from('daily_entries').select('id').eq('business_id', selectedBusinessId).lt('entry_date', date).order('entry_date', { ascending: false }).limit(1).maybeSingle();
      if (prevEntry) {
        const { data: prevUsage } = await supabase.from('daily_product_usage').select('product_id, closing_stock').eq('daily_entry_id', prevEntry.id);
        if (prevUsage) {
          setDailyProductUsage(prev => {
            const updated = { ...prev };
            for (const usage of prevUsage) {
              if (updated[usage.product_id]) {
                updated[usage.product_id] = { ...updated[usage.product_id], opening_stock: (usage.closing_stock || 0) > 0 ? (usage.closing_stock || 0).toString() : '' };
              }
            }
            return updated;
          });
        }
      }
    }
  }, [selectedBusinessId, dailyManagedProducts.length]);

  // Calculate VAT and total (for invoice/delivery_note tabs)
  // Net before VAT = (before-VAT subtotal) − (overall invoice discount).
  // Either the ₪ field or the % field is authoritative; they're kept in sync
  // by the onChange handlers, so we just read discountAmount.
  //
  // A negative amount is a legitimate use case (credit note — חשבונית זיכוי),
  // so we must NOT clamp the result to zero. We only clamp on the positive
  // side when an over-discount would flip a normal invoice negative.
  const amountAfterDiscount = useMemo(() => {
    const amount = parseFloat(amountBeforeVat) || 0;
    const disc = parseFloat(discountAmount) || 0;
    const net = amount - disc;
    if (amount < 0) return net;          // credit note — keep it negative
    return Math.max(0, net);             // regular invoice — don't go negative from discount
  }, [amountBeforeVat, discountAmount]);

  const calculatedVat = useMemo(() => {
    return amountAfterDiscount * businessVatRate;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amountAfterDiscount]);

  const totalWithVat = useMemo(() => {
    const vat = partialVat ? (parseFloat(vatAmount) || 0) : calculatedVat;
    return amountAfterDiscount + vat;
  }, [amountAfterDiscount, vatAmount, partialVat, calculatedVat]);

  // Generate installments breakdown
  const generateInstallments = (numInstallments: number, totalAmount: number, startDateStr: string) => {
    if (numInstallments <= 1 || totalAmount === 0) return [];
    const installmentAmount = Math.round((totalAmount / numInstallments) * 100) / 100;
    const lastInstallmentAmount = Math.round((totalAmount - installmentAmount * (numInstallments - 1)) * 100) / 100;
    const startDate = startDateStr ? new Date(startDateStr) : new Date();
    const result = [];
    for (let i = 0; i < numInstallments; i++) {
      const date = new Date(startDate);
      date.setMonth(date.getMonth() + i);
      result.push({
        number: i + 1,
        date: date.toLocaleDateString('he-IL', { day: '2-digit', month: '2-digit', year: '2-digit' }),
        dateForInput: date.toISOString().split('T')[0],
        amount: i === numInstallments - 1 ? lastInstallmentAmount : installmentAmount,
      });
    }
    return result;
  };

  // Get effective start date from existing methods
  const getEffectiveStartDate = (methods: PaymentMethodEntry[], fallbackDate: string) => {
    if (methods.length > 0 && methods[0].customInstallments.length > 0) {
      return methods[0].customInstallments[0].dateForInput;
    }
    return fallbackDate;
  };

  // Payment methods helpers (shared for both payment tab and inline payment)
  const addPaymentMethodEntry = (setter: React.Dispatch<React.SetStateAction<PaymentMethodEntry[]>>, methods: PaymentMethodEntry[]) => {
    const newId = Math.max(...methods.map(p => p.id)) + 1;
    // Auto-increment check number when the previous row was a check with a
    // numeric check_number — typical use case is writing 3 sequential checks
    // and not wanting to retype each number. Inherit the method too so the
    // user can just enter the next amount and stay on flow.
    const last = methods[methods.length - 1];
    const lastCheckNum = last && last.method === 'check' ? last.checkNumber.trim() : '';
    const lastCheckNumIsNumeric = lastCheckNum !== '' && /^\d+$/.test(lastCheckNum);
    const inheritedCheckNumber = lastCheckNumIsNumeric ? String(Number(lastCheckNum) + 1) : '';
    const inheritedMethod = last && last.method === 'check' ? 'check' : '';
    setter(prev => [...prev, {
      id: newId,
      method: inheritedMethod,
      amount: '',
      installments: '1',
      checkNumber: inheritedCheckNumber,
      creditCardId: '',
      customInstallments: [],
    }]);
  };

  const removePaymentMethodEntry = (setter: React.Dispatch<React.SetStateAction<PaymentMethodEntry[]>>, methods: PaymentMethodEntry[], id: number) => {
    if (methods.length > 1) {
      setter(prev => prev.filter(p => p.id !== id));
    }
  };

  // Calculate due date based on credit card billing day.
  // Payment is recorded 1 day BEFORE the card's billing day
  // (e.g. card withdraws on the 10th → payment date = the 9th).
  // Passing `billingDay - 1` to `new Date(y, m, d)` with d=0 rolls to the last
  // day of the previous month, which is the desired behaviour when billing_day=1.
  //
  // IMPORTANT: use local-date formatting, NOT `.toISOString().split('T')[0]`.
  // toISOString() converts to UTC, which shifts the day back by one in
  // east-of-UTC timezones (Israel = UTC+2/+3) — that's how we ended up saving
  // May 8 instead of May 9 for billing_day=10.
  const formatLocalYMD = (d: Date): string => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  const calculateCreditCardDueDate = (paymentDateStr: string, billingDay: number): string => {
    // Payment date = the card's billing day itself (e.g. billing_day=15 → the 15th).
    // Parse the incoming YYYY-MM-DD as LOCAL midnight (not UTC), otherwise
    // `new Date("2026-04-10")` is interpreted as UTC and `.getDate()` in a
    // positive-offset TZ can flip to the previous day.
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(paymentDateStr);
    const payDate = m
      ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
      : new Date(paymentDateStr);
    const dayOfMonth = payDate.getDate();

    if (dayOfMonth <= billingDay) {
      return formatLocalYMD(new Date(payDate.getFullYear(), payDate.getMonth(), billingDay));
    } else {
      return formatLocalYMD(new Date(payDate.getFullYear(), payDate.getMonth() + 1, billingDay));
    }
  };

  // Calculate smart default payment date based on method.
  // For credit_card the date follows the card's billing-day rule.
  // For any other method (check / cash / bank transfer / paybox / standing
  // order / "other") we honor the supplier's payment_terms_days (e.g.
  // "שוטף + 30") so flipping "התעודה שולמה במלואה" lands on the date the
  // money actually leaves the bank — previously we always echoed the
  // invoice date back, which was right only for cash.
  const getSmartPaymentDate = (
    method: string,
    invoiceDate: string,
    creditCardId?: string,
    supplierPaymentTermsDays?: number | null,
  ): string => {
    if (!method) return "";
    // Cash is paid on the spot — always pin to the invoice date, ignoring
    // supplier.payment_terms_days (terms describe credit, not cash).
    if (method === "cash") {
      return invoiceDate || new Date().toISOString().split("T")[0];
    }
    if (method === "credit_card") {
      if (creditCardId) {
        const card = businessCreditCards.find(c => c.id === creditCardId);
        if (card) {
          return calculateCreditCardDueDate(invoiceDate || new Date().toISOString().split("T")[0], card.billing_day);
        }
      }
      const today = new Date();
      const day = today.getDate();
      if (day < 10) {
        return new Date(today.getFullYear(), today.getMonth(), 10).toISOString().split("T")[0];
      } else {
        return new Date(today.getFullYear(), today.getMonth() + 1, 10).toISOString().split("T")[0];
      }
    }
    // Non-credit methods: invoiceDate + supplier.payment_terms_days when set.
    const baseStr = invoiceDate || new Date().toISOString().split("T")[0];
    const terms = Number(supplierPaymentTermsDays);
    if (!Number.isFinite(terms) || terms <= 0) return baseStr;
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(baseStr);
    const base = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(baseStr);
    base.setDate(base.getDate() + terms);
    const y = base.getFullYear();
    const mo = String(base.getMonth() + 1).padStart(2, "0");
    const d = String(base.getDate()).padStart(2, "0");
    return `${y}-${mo}-${d}`;
  };

  // Generate installments with credit card billing day logic.
  // For 1 installment, returns a single row pinned to the card's billing day so
  // the user sees the actual charge date instead of the invoice date.
  const generateCreditCardInstallments = (numInstallments: number, totalAmount: number, paymentDateStr: string, billingDay: number) => {
    if (numInstallments < 1 || totalAmount === 0) return [];

    const installmentAmount = Math.round((totalAmount / numInstallments) * 100) / 100;
    const lastInstallmentAmount = Math.round((totalAmount - installmentAmount * (numInstallments - 1)) * 100) / 100;
    const firstDueDate = calculateCreditCardDueDate(paymentDateStr, billingDay);
    // Parse the local YYYY-MM-DD into a local Date (NOT UTC) so subsequent
    // setMonth/getDate calls and the formatLocalYMD output stay on the same
    // calendar day in IST (UTC+2/+3). new Date("YYYY-MM-DD") is UTC midnight
    // and shifts a day back when read with getDate() in IST.
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(firstDueDate);
    const baseDate = m
      ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
      : new Date(firstDueDate);

    const result = [];
    for (let i = 0; i < numInstallments; i++) {
      const date = new Date(baseDate.getFullYear(), baseDate.getMonth() + i, baseDate.getDate());

      result.push({
        number: i + 1,
        date: date.toLocaleDateString('he-IL', { day: '2-digit', month: '2-digit', year: '2-digit' }),
        dateForInput: formatLocalYMD(date),
        amount: numInstallments > 1 && i === numInstallments - 1 ? lastInstallmentAmount : (numInstallments === 1 ? totalAmount : installmentAmount),
      });
    }
    return result;
  };

  // Compute next sequential cheque number from a starting reference. Reference may
  // contain non-digits (e.g. "A-12345"); we increment the trailing numeric portion
  // and preserve the prefix. Returns '' when no digits are present.
  const incrementCheckNumber = (reference: string, offset: number): string => {
    if (!reference) return '';
    const match = reference.match(/^(\D*)(\d+)(\D*)$/);
    if (!match) return '';
    const [, prefix, digits, suffix] = match;
    const next = (BigInt(digits) + BigInt(offset)).toString().padStart(digits.length, '0');
    return `${prefix}${next}${suffix}`;
  };

  const updatePaymentMethodField = (setter: React.Dispatch<React.SetStateAction<PaymentMethodEntry[]>>, methods: PaymentMethodEntry[], id: number, field: keyof PaymentMethodEntry, value: string, dateStr: string, dateSetter?: (d: string) => void, presetCreditCardId?: string, referenceNumber?: string) => {
    // Auto-set payment date when payment method is selected.
    // Non-credit-card methods respect the selected supplier's
    // payment_terms_days (e.g. "שוטף + 30"); credit-card has its own
    // billing-day rule.
    const currentSupplier = suppliers.find(s => s.id === supplierId);
    const supplierTerms = currentSupplier?.payment_terms_days ?? null;
    if (dateSetter && field === 'method' && value) {
      // If we're picking credit_card and have a preset card (supplier default),
      // use the card-aware smart date instead of the generic one.
      const smartDate = value === 'credit_card' && presetCreditCardId
        ? getSmartPaymentDate('credit_card', documentDate, presetCreditCardId)
        : getSmartPaymentDate(value, documentDate, undefined, supplierTerms);
      if (smartDate) dateSetter(smartDate);
    }
    if (dateSetter && field === 'creditCardId' && value) {
      const smartDate = getSmartPaymentDate('credit_card', documentDate, value);
      if (smartDate) dateSetter(smartDate);
    }

    setter(prev => prev.map(p => {
      if (p.id !== id) return p;
      const updated = { ...p, [field]: value };
      // When switching to credit_card and we have a preset default card, apply it
      // here so installment generation below picks it up immediately.
      if (field === 'method' && value === 'credit_card' && presetCreditCardId && !p.creditCardId) {
        updated.creditCardId = presetCreditCardId;
      }

      // Clear creditCardId when switching away from credit_card method
      if (field === 'method' && value !== 'credit_card') {
        updated.creditCardId = '';
      }

      // Auto-generate installment rows for check or credit_card (shows date/amount inline).
      // Honour the user's current installments count — they may have clicked "+" on the
      // stepper before picking a method, in which case we need to populate that many rows.
      if (field === 'method' && (value === 'check' || value === 'credit_card')) {
        const totalAmount = parseFloat(p.amount.replace(/[^\d.-]/g, '')) || 0;
        const numInstallments = Math.max(1, parseInt(p.installments) || 1);
        const startDate = getEffectiveStartDate(methods, dateStr);
        // For credit_card with a card already selected (e.g. supplier default),
        // pin the row to the card's billing day; otherwise fall back to startDate.
        const effectiveCardId = updated.creditCardId;
        const card = value === 'credit_card' && effectiveCardId
          ? businessCreditCards.find(c => c.id === effectiveCardId)
          : null;
        if (card && startDate) {
          updated.customInstallments = generateCreditCardInstallments(numInstallments, totalAmount, startDate, card.billing_day);
        } else if (value === 'check') {
          // Cheques: split the total evenly across rows, dated one month apart,
          // with sequential cheque numbers seeded from the reference field if
          // provided (so cheque #2 = reference + 1).
          const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(startDate || '');
          const baseDate = m
            ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
            : startDate ? new Date(startDate) : new Date();
          const installmentAmount = numInstallments > 0
            ? Math.round((totalAmount / numInstallments) * 100) / 100
            : 0;
          const lastInstallmentAmount = Math.round((totalAmount - installmentAmount * (numInstallments - 1)) * 100) / 100;
          const rows = [];
          for (let i = 0; i < numInstallments; i++) {
            const d = new Date(baseDate);
            d.setMonth(d.getMonth() + i);
            rows.push({
              number: i + 1,
              date: d.toLocaleDateString('he-IL', { day: '2-digit', month: '2-digit', year: '2-digit' }),
              dateForInput: formatLocalYMD(d),
              amount: i === numInstallments - 1 ? lastInstallmentAmount : installmentAmount,
              checkNumber: i === 0
                ? (referenceNumber?.trim() || '')
                : incrementCheckNumber(referenceNumber?.trim() || '', i),
            });
          }
          updated.customInstallments = rows;
        } else {
          // credit_card without a known card — fall back to a single row at startDate.
          const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(startDate || '');
          const date = m
            ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
            : startDate ? new Date(startDate) : new Date();
          updated.customInstallments = [{
            number: 1,
            date: date.toLocaleDateString('he-IL', { day: '2-digit', month: '2-digit', year: '2-digit' }),
            dateForInput: formatLocalYMD(date),
            amount: totalAmount,
            checkNumber: '',
          }];
        }
      }

      // Regenerate installments when installments count changes
      if (field === 'installments') {
        const numInstallments = parseInt(value) || 1;
        const totalAmount = parseFloat(p.amount.replace(/[^\d.-]/g, '')) || 0;
        const startDate = p.customInstallments.length > 0 ? p.customInstallments[0].dateForInput : getEffectiveStartDate(methods, dateStr);
        const card = p.creditCardId ? businessCreditCards.find(c => c.id === p.creditCardId) : null;

        // Cheques: re-split the total evenly across the new row count and
        // assign sequential cheque numbers based on the first row's number
        // (which itself defaults to the reference field). User edits to a
        // specific row's amount/checkNumber are preserved when trimming.
        if (p.method === 'check') {
          const prevRows = p.customInstallments;
          const installmentAmount = numInstallments > 0
            ? Math.round((totalAmount / numInstallments) * 100) / 100
            : 0;
          const lastInstallmentAmount = Math.round((totalAmount - installmentAmount * (numInstallments - 1)) * 100) / 100;
          // Seed cheque numbering: prefer the user-typed first cheque number
          // (so they can override), fall back to the reference field.
          const seedCheck = (prevRows[0]?.checkNumber || '').trim() || (referenceNumber?.trim() || '');
          const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(startDate || '');
          const baseDate = m
            ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
            : startDate ? new Date(startDate) : new Date();
          const rows = [];
          for (let i = 0; i < numInstallments; i++) {
            const prevRow = prevRows[i];
            const d = prevRow?.dateForInput
              ? new Date(prevRow.dateForInput)
              : (() => { const dd = new Date(baseDate); dd.setMonth(dd.getMonth() + i); return dd; })();
            rows.push({
              number: i + 1,
              date: d.toLocaleDateString('he-IL', { day: '2-digit', month: '2-digit', year: '2-digit' }),
              dateForInput: prevRow?.dateForInput || formatLocalYMD(d),
              amount: i === numInstallments - 1 ? lastInstallmentAmount : installmentAmount,
              checkNumber: i === 0
                ? seedCheck
                : (prevRow?.checkNumber || incrementCheckNumber(seedCheck, i)),
            });
          }
          updated.customInstallments = rows;
        } else {
          // Credit card / bank transfer / cash — keep auto-split behaviour but
          // preserve any user-entered metadata for rows that still exist.
          let regenerated = card && startDate
            ? generateCreditCardInstallments(numInstallments, totalAmount, startDate, card.billing_day)
            : generateInstallments(numInstallments, totalAmount, startDate);
          regenerated = regenerated.map((row, idx) => {
            const prevRow = p.customInstallments[idx];
            if (!prevRow) return row;
            return {
              ...row,
              ...(prevRow.dateForInput ? { date: prevRow.date, dateForInput: prevRow.dateForInput } : {}),
            };
          });
          updated.customInstallments = regenerated;
        }
      }

      // When amount changes, recalculate installment amounts but keep dates
      if (field === 'amount') {
        const numInstallments = parseInt(p.installments) || 1;
        const totalAmount = parseFloat(value.replace(/[^\d.-]/g, '')) || 0;
        const shouldKeepSingleRow = p.method === 'check' || p.method === 'credit_card';
        if (p.customInstallments.length > 0 && totalAmount > 0) {
          const installmentAmount = Math.round((totalAmount / numInstallments) * 100) / 100;
          const lastInstallmentAmount = Math.round((totalAmount - installmentAmount * (numInstallments - 1)) * 100) / 100;
          updated.customInstallments = p.customInstallments.map((inst, idx) => ({
            ...inst,
            amount: idx === numInstallments - 1 ? lastInstallmentAmount : installmentAmount,
          }));
        } else if (totalAmount > 0 && (numInstallments > 1 || shouldKeepSingleRow)) {
          const startDate = getEffectiveStartDate(methods, dateStr);
          const card = p.creditCardId ? businessCreditCards.find(c => c.id === p.creditCardId) : null;
          if (card && startDate) {
            updated.customInstallments = generateCreditCardInstallments(numInstallments, totalAmount, startDate, card.billing_day);
          } else {
            updated.customInstallments = generateInstallments(numInstallments, totalAmount, startDate);
          }
        } else if (!shouldKeepSingleRow) {
          updated.customInstallments = [];
        }
      }

      return updated;
    }));
  };

  const handleInstallmentDateChange = (setter: React.Dispatch<React.SetStateAction<PaymentMethodEntry[]>>, paymentMethodId: number, installmentIndex: number, newDate: string, dateSetter?: (d: string) => void) => {
    setter(prev => prev.map(p => {
      if (p.id !== paymentMethodId) return p;
      const updatedInstallments = [...p.customInstallments];
      if (updatedInstallments[installmentIndex]) {
        const date = new Date(newDate);
        updatedInstallments[installmentIndex] = {
          ...updatedInstallments[installmentIndex],
          dateForInput: newDate,
          date: date.toLocaleDateString('he-IL', { day: '2-digit', month: '2-digit', year: '2-digit' }),
        };
      }
      return { ...p, customInstallments: updatedInstallments };
    }));
    // Keep the top-level payment date in sync with the first installment of the
    // first payment method, so the DB's payment_date stays aligned with what the
    // user sees in the table.
    if (installmentIndex === 0 && dateSetter) {
      dateSetter(newDate);
    }
  };

  const handleInstallmentCheckNumberChange = (setter: React.Dispatch<React.SetStateAction<PaymentMethodEntry[]>>, paymentMethodId: number, installmentIndex: number, value: string) => {
    setter(prev => prev.map(p => {
      if (p.id !== paymentMethodId) return p;
      const updatedInstallments = [...p.customInstallments];
      if (updatedInstallments[installmentIndex]) {
        updatedInstallments[installmentIndex] = { ...updatedInstallments[installmentIndex], checkNumber: value };
      }
      return { ...p, customInstallments: updatedInstallments };
    }));
  };

  // Each installment is independent: editing one NEVER rewrites another. The
  // old version redistributed the remainder across ALL other rows, so editing a
  // second cheque in a 3-cheque split clobbered the first one the user had
  // already typed. We just update the edited row and recompute the method total
  // as the sum of installments so the running "סה"כ" matches what was entered.
  const handleInstallmentAmountChange = (setter: React.Dispatch<React.SetStateAction<PaymentMethodEntry[]>>, paymentMethodId: number, installmentIndex: number, newAmount: string) => {
    // Keep the raw text so the user can type a decimal point ("20528." → "20528.50")
    // without the controlled input snapping it back to an integer mid-keystroke.
    const cleaned = newAmount.replace(/[^\d.]/g, '');
    const amount = parseFloat(cleaned) || 0;
    setter(prev => prev.map(p => {
      if (p.id !== paymentMethodId) return p;
      const updatedInstallments = [...p.customInstallments];
      if (updatedInstallments[installmentIndex]) {
        updatedInstallments[installmentIndex] = {
          ...updatedInstallments[installmentIndex],
          amount: Math.round(amount * 100) / 100,
          amountStr: cleaned,
          manuallyEdited: true,
        };
      }
      const sum = updatedInstallments.reduce((s, inst) => s + (Number(inst.amount) || 0), 0);
      const sumStr = sum % 1 === 0 ? String(sum) : sum.toFixed(2);
      return { ...p, amount: sumStr, customInstallments: updatedInstallments };
    }));
  };

  const getInstallmentsTotal = (customInstallments: PaymentMethodEntry['customInstallments']) => {
    return customInstallments.reduce((sum, item) => sum + item.amount, 0);
  };

  // Auto-fetch open delivery notes when supplier is selected in summary tab
  useEffect(() => {
    if (!selectedBusinessId || !summarySupplierId || documentType !== 'summary') {
      setOpenDeliveryNotes([]);
      setSelectedDeliveryNoteIds(new Set());
      return;
    }
    let cancelled = false;
    async function fetchOpenNotes() {
      setIsLoadingDeliveryNotes(true);
      const supabase = (await import('@/lib/supabase/client')).createClient();
      const { data } = await supabase
        .from('delivery_notes')
        .select('id, delivery_note_number, delivery_date, total_amount, vat_amount, notes, attachment_url')
        .eq('business_id', selectedBusinessId)
        .eq('supplier_id', summarySupplierId)
        .is('invoice_id', null)
        .order('delivery_date', { ascending: true });
      if (!cancelled && data) {
        // Normalize delivery_date to a local-calendar YYYY-MM-DD string so
        // month grouping + display honour the user's timezone. The raw value
        // arrives either as "2026-03-31T22:00:00.000Z" (which is really
        // 01.04 in Israel) or as a Date object whose String() isn't ISO.
        // Converting via local getters keeps the day-of-month stable.
        const toLocalYMD = (raw: unknown): string => {
          if (!raw) return '';
          const s = String(raw);
          // Plain YYYY-MM-DD stays as-is.
          if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
          const d = new Date(s);
          if (isNaN(d.getTime())) return s.substring(0, 10);
          const y = d.getFullYear();
          const m = String(d.getMonth() + 1).padStart(2, '0');
          const day = String(d.getDate()).padStart(2, '0');
          return `${y}-${m}-${day}`;
        };
        const mapped = data.map(d => ({
          id: d.id,
          delivery_note_number: d.delivery_note_number || '',
          delivery_date: toLocalYMD(d.delivery_date),
          total_amount: Number(d.total_amount) || 0,
          vat_amount: Number(d.vat_amount) || 0,
          notes: d.notes,
          attachment_urls: parseAttachmentUrls((d.attachment_url as string) || null),
        }));
        setOpenDeliveryNotes(mapped);
        // Start with nothing selected — the user picks which delivery notes
        // belong on this markezet, the same as in /expenses ConsolidatedInvoiceModal.
        setSelectedDeliveryNoteIds(new Set());
        // Months are collapsed by default; the user expands one to see its
        // delivery notes and either ticks individual rows or the whole month.
        setSummaryExpandedMonths(new Set());
      }
      if (!cancelled) setIsLoadingDeliveryNotes(false);
    }
    fetchOpenNotes();
    return () => { cancelled = true; };
  }, [selectedBusinessId, summarySupplierId, documentType]);

  // Save the markezet quick-edit of an open delivery note straight to the DB,
  // then patch it into the local list so the month grouping, the ticked-notes
  // sum and the auto-filled markezet total all follow without a refetch
  // (a refetch would clear the user's selection mid-check).
  const saveDeliveryNoteEdit = async (values: DeliveryNoteEditValues) => {
    const target = editingDeliveryNote;
    if (!target) return;
    const supabase = createClient();
    // delivery_notes store subtotal + vat + total. Scale VAT by the same factor
    // as the total so an exempt supplier stays at 0 and a "מע"מ 2/3" supplier
    // keeps its partial rate; subtotal is then the derived remainder.
    const nextVat = target.total_amount
      ? Number(((target.vat_amount || 0) * (values.total_amount / target.total_amount)).toFixed(2))
      : (target.vat_amount || 0);
    const { error } = await supabase
      .from('delivery_notes')
      .update({
        delivery_date: values.delivery_date,
        delivery_note_number: values.delivery_note_number.trim() || null,
        total_amount: values.total_amount,
        vat_amount: nextVat,
        subtotal: Number((values.total_amount - nextVat).toFixed(2)),
        notes: values.notes.trim() || null,
      })
      .eq('id', target.id);
    if (error) {
      alert('שמירת תעודת המשלוח נכשלה. נסה שוב.');
      return;
    }
    setEditingDeliveryNote(null);
    setOpenDeliveryNotes(prev => prev.map(n =>
      n.id === target.id
        ? {
            ...n,
            delivery_date: values.delivery_date,
            delivery_note_number: values.delivery_note_number.trim(),
            total_amount: values.total_amount,
            vat_amount: nextVat,
            notes: values.notes.trim() || null,
          }
        : n
    ));
    // A moved date can land the note in a month group that is still collapsed —
    // open it so the edited row stays visible instead of seeming to vanish.
    const movedToMonth = values.delivery_date.slice(0, 7);
    if (movedToMonth) {
      setSummaryExpandedMonths(prev => new Set(prev).add(movedToMonth));
    }
  };

  // Calculate selected delivery notes total
  const selectedDeliveryNotesTotal = useMemo(() => {
    return openDeliveryNotes
      .filter(n => selectedDeliveryNoteIds.has(n.id))
      .reduce((sum, n) => sum + n.total_amount, 0);
  }, [openDeliveryNotes, selectedDeliveryNoteIds]);

  // Auto-fill total amount from selected delivery notes
  useEffect(() => {
    if (selectedDeliveryNoteIds.size > 0 && selectedDeliveryNotesTotal > 0) {
      setSummaryTotalAmount(selectedDeliveryNotesTotal.toFixed(2));
    }
  }, [selectedDeliveryNotesTotal, selectedDeliveryNoteIds.size]);

  // Summary tab helpers
  const summaryDeliveryNotesTotal = useMemo(() => {
    return summaryDeliveryNotes.reduce((sum, note) => sum + (parseFloat(note.total_amount) || 0), 0);
  }, [summaryDeliveryNotes]);

  const summaryTotalsMatch = useMemo(() => {
    if (summaryDeliveryNotes.length === 0) return true;
    const invoiceTotal = parseFloat(summaryTotalAmount) || 0;
    return Math.abs(invoiceTotal - summaryDeliveryNotesTotal) < 0.01;
  }, [summaryTotalAmount, summaryDeliveryNotesTotal, summaryDeliveryNotes.length]);

  const handleAddDeliveryNote = () => {
    if (!newDeliveryNote.delivery_note_number.trim()) return;
    if (!newDeliveryNote.delivery_date) return;
    if (!newDeliveryNote.total_amount || parseFloat(newDeliveryNote.total_amount) <= 0) return;

    setSummaryDeliveryNotes(prev => [...prev, { ...newDeliveryNote }]);
    setNewDeliveryNote({ delivery_note_number: '', delivery_date: '', total_amount: '', notes: '' });
    setShowAddDeliveryNote(false);
  };

  const handleRemoveDeliveryNote = (index: number) => {
    setSummaryDeliveryNotes(prev => prev.filter((_, i) => i !== index));
  };

  const formatNumber = (num: number) => {
    return num.toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };

  // Save draft on every form change
  const saveDraftData = useCallback(() => {
    saveDraft({
      documentType, expenseType, supplierId, documentDate,
      valueDate: valueDateManuallySet.current ? valueDate : null,
      documentNumber,
      allocationNumber,
      discountAmount, discountPercentage, amountBeforeVat, vatAmount, partialVat, notes, isPaid,
      inlinePaymentMethod, inlinePaymentDate, inlinePaymentReference, inlinePaymentNotes,
      inlinePaymentMethods,
      paymentTabDate, paymentTabExpenseType, paymentTabSupplierId, paymentTabReference, paymentTabNotes,
      paymentMethods,
      summarySupplierId, summaryDate, summaryInvoiceNumber, summaryTotalAmount, summaryIsClosed, summaryNotes,
      summaryDeliveryNotes,
    });
  }, [saveDraft, documentType, expenseType, supplierId, documentDate, valueDate, documentNumber,
    allocationNumber,
    discountAmount, discountPercentage, amountBeforeVat, vatAmount, partialVat, notes, isPaid,
    inlinePaymentMethod, inlinePaymentDate, inlinePaymentReference, inlinePaymentNotes,
    inlinePaymentMethods,
    paymentTabDate, paymentTabExpenseType, paymentTabSupplierId, paymentTabReference, paymentTabNotes,
    paymentMethods,
    summarySupplierId, summaryDate, summaryInvoiceNumber, summaryTotalAmount, summaryIsClosed, summaryNotes,
    summaryDeliveryNotes]);

  useEffect(() => {
    if (draftRestored.current) {
      saveDraftData();
    }
  }, [saveDraftData]);

  // Populate form from OCR data when document changes
  useEffect(() => {
    // Reset partialVat toggle on each new document — default is OFF (regular VAT).
    // It only turns ON below if the OCR'd vat_amount significantly deviates
    // from expected (businessVatRate × subtotal).
    setPartialVat(false);
    if (document?.ocr_data) {
      const data = document.ocr_data;

      if (document.document_type) {
        // Collapse legacy "sub-types" into the 4 top-level tabs + flags.
        // Tab-visible: invoice / payment / summary / daily_entry.
        // Everything else lives inside "invoice" and is expressed as a toggle.
        const raw = document.document_type as DocumentType;
        const topLevelTypes: DocumentType[] = ['invoice', 'payment', 'summary', 'daily_entry', 'credit_note'];
        const matchedSupplierIdForType = data.matched_supplier_id || supplierId;
        const matchedSupplierForType = suppliers.find(s => s.id === matchedSupplierIdForType);
        // Mistral sometimes mis-classifies regular invoices as "summary" (מרכזת).
        // A summary only makes sense when the supplier is actually a coordinator
        // (waiting_for_coordinator=true). For fixed-expense / regular suppliers
        // we fall back to a normal invoice so the doc isn't tagged "מרכזת" by
        // mistake (which would also save with is_consolidated=true).
        if (raw === 'summary' && !matchedSupplierForType?.waiting_for_coordinator) {
          setDocumentType('invoice');
          setIsSummaryLinked(false);
          setIsDisputed(false);
        } else if (topLevelTypes.includes(raw)) {
          setDocumentType(raw);
          setIsSummaryLinked(false);
          setIsDisputed(false);
        } else if (raw === 'delivery_note') {
          // The Mistral AI sometimes mis-classifies regular invoices as
          // delivery notes. Don't blindly set isSummaryLinked=true — that
          // would make the doc save as a delivery note even when the user
          // doesn't realize it (the toggle is hidden when the supplier
          // isn't flagged as waiting_for_coordinator). Instead, only set
          // it when the chosen supplier is actually a "מרכזת" supplier;
          // otherwise treat as a regular invoice and let the user toggle
          // it manually if needed.
          setDocumentType('invoice');
          const matchedSupplierId = data.matched_supplier_id || supplierId;
          const sup = suppliers.find(s => s.id === matchedSupplierId);
          setIsSummaryLinked(!!sup?.waiting_for_coordinator);
          setIsDisputed(false);
        } else if (raw === 'disputed_invoice') {
          setDocumentType('invoice');
          setIsDisputed(true);
          setIsSummaryLinked(false);
        } else if (raw === 'partially_paid') {
          setDocumentType('invoice');
          setIsSummaryLinked(false);
          setIsDisputed(false);
        } else {
          setDocumentType('invoice');
        }
      }
      if (document.expense_type) {
        setExpenseType(document.expense_type);
      }
      const docDate = data.document_date || new Date().toISOString().split('T')[0];
      setDocumentDate(docDate);
      setValueDate(docDate);
      valueDateManuallySet.current = false;
      setPaymentTabDate(docDate);

      // Reset OCR-driven fields first so stale values from a previous document
      // don't leak through when the new document's OCR didn't extract them.
      setDocumentNumber(data.document_number || '');
      setAllocationNumber(data.allocation_number || '');
      setDiscountAmount(
        data.discount_amount !== undefined && data.discount_amount !== null
          ? data.discount_amount.toString()
          : ''
      );
      setDiscountPercentage(
        data.discount_percentage !== undefined && data.discount_percentage !== null
          ? data.discount_percentage.toString()
          : ''
      );
      // Anchor the form on the document's TOTAL-INCLUDING-VAT by default.
      // Receipts/POS slips print the gross "סה״כ כולל מע״מ" as the headline
      // number, and the extractor reads that gross reliably even when it
      // fumbles the subtotal/VAT split (a common failure is dumping the gross
      // into `subtotal` with vat=0). By anchoring on the gross and back-deriving
      // the before-VAT subtotal, the headline matches the document exactly,
      // including any few-agorot supplier discount, with zero re-keying.
      // Exempt / two-thirds / partial suppliers are switched back to forward
      // mode in the supplier-match block below, where their fixed VAT applies.
      const ocrDiscount =
        parseFloat(
          data.discount_amount !== undefined && data.discount_amount !== null
            ? data.discount_amount.toString()
            : '0'
        ) || 0;
      const ocrGrossTotal =
        data.total_amount !== undefined && data.total_amount !== null
          ? Number(data.total_amount)
          : data.subtotal !== undefined && data.subtotal !== null
            ? Number(data.subtotal)
            : null;
      if (ocrGrossTotal !== null && Number.isFinite(ocrGrossTotal) && ocrGrossTotal !== 0) {
        // Reverse mode: gross is the anchor, before-VAT subtotal computed from
        // it so calculatedVat + amountAfterDiscount round-trip back to the gross.
        setTotalWithVatInput(ocrGrossTotal.toString());
        setAmountBeforeVat((ocrGrossTotal / (1 + businessVatRate) + ocrDiscount).toFixed(2));
      } else {
        // No usable total — fall back to the extracted before-VAT subtotal.
        setAmountBeforeVat(
          data.subtotal !== undefined && data.subtotal !== null ? data.subtotal.toString() : ''
        );
        setTotalWithVatInput('');
      }
      // VAT stays on auto-calculation (partialVat reset to false above) so the
      // displayed total equals the gross we anchored on. We still remember the
      // OCR'd vat_amount in case the user later toggles "מע״מ חלקי" on; it's
      // ignored for display while partialVat is off.
      if (data.vat_amount !== undefined && data.vat_amount !== null) {
        setVatAmount(data.vat_amount.toString());
      }
      // NOTE: VAT-exempt supplier override happens below, AFTER the supplier
      // is matched, because the matched supplier's vat_type trumps whatever
      // OCR pulled from the document (e.g. an OCR scan of a פטור-ממעמ
      // supplier that still lists a theoretical VAT line).

      // Pre-select supplier: prefer matched_supplier_id from AI, fallback to smart name matching.
      // Read suppliers from a ref so realtime updates to the supplier list don't
      // re-run this effect (which would clobber user edits like "delete all line items").
      const currentSuppliers = suppliersRef.current;
      let matchedId = '';
      if (data.matched_supplier_id && currentSuppliers.some(s => s.id === data.matched_supplier_id)) {
        matchedId = data.matched_supplier_id;
      } else if (data.supplier_name && currentSuppliers.length > 0) {
        // Normalize: remove double-quotes, geresh, periods, extra whitespace; normalize בעמ variations
        const normalize = (s: string) =>
          s
            .replace(/[\u0022\u0027\u05F4\u05F3"'`]/g, '') // all quote types incl. Hebrew gershayim
            .replace(/[.,]/g, '')
            .replace(/\u00A0/g, ' ')
            .replace(/\s+/g, ' ')
            .replace(/בע\s*מ/g, 'בעמ')
            .trim()
            .toLowerCase();

        const ocrName = normalize(data.supplier_name!);

        // Skip if OCR name is too short to be meaningful
        if (ocrName.length >= 2) {
          const scored: { supplier: (typeof currentSuppliers)[number]; score: number }[] = [];
          for (const s of currentSuppliers) {
            const sName = normalize(s.name);
            if (!sName) continue;

            let score = 0;
            // Exact match
            if (sName === ocrName) score = 1000;
            // Full substring (either direction)
            else if (sName.includes(ocrName)) score = 800 - Math.abs(sName.length - ocrName.length);
            else if (ocrName.includes(sName) && sName.length >= 3) score = 700 - Math.abs(sName.length - ocrName.length);
            else {
              // Word-level match: count matching tokens of length >= 2
              const ocrTokens = ocrName.split(' ').filter(t => t.length >= 2);
              const sTokens = sName.split(' ').filter(t => t.length >= 2);
              if (ocrTokens.length > 0 && sTokens.length > 0) {
                const matched = ocrTokens.filter(t =>
                  sTokens.some(st => st === t || st.includes(t) || t.includes(st))
                ).length;
                if (matched > 0) {
                  // Score based on ratio of matched tokens
                  score = 400 + (matched / Math.max(ocrTokens.length, sTokens.length)) * 200;
                }
              }
            }
            if (score > 0) scored.push({ supplier: s, score });
          }
          scored.sort((a, b) => b.score - a.score);
          // Require at least a token-level match (score >= 400)
          if (scored.length > 0 && scored[0].score >= 400) {
            matchedId = scored[0].supplier.id;
          }
        }
      }
      setSupplierId(matchedId);
      setPaymentTabSupplierId(matchedId);
      setSummarySupplierId(matchedId);

      // Re-evaluate "שייך למרכזת (תעודת משלוח)" once the supplier is actually
      // resolved. The document_type branch above ran BEFORE the name-matching
      // algorithm wrote matchedId, so when Mistral didn't pre-populate
      // matched_supplier_id (common — the name is extracted but no FK is
      // returned), it couldn't tell whether the supplier was a מרכזת and left
      // the toggle off. We now check again against matchedId so a פטור
      // delivery-note for a waiting_for_coordinator supplier auto-ticks the
      // box, matching David's expectation. The user can still untoggle.
      if (matchedId && document.document_type) {
        const matched = currentSuppliers.find(s => s.id === matchedId);
        const rawDocType = document.document_type as DocumentType;
        const wantsCoordinatorToggle = rawDocType === 'delivery_note' || rawDocType === 'summary';
        if (wantsCoordinatorToggle && matched?.waiting_for_coordinator) {
          setIsSummaryLinked(true);
        }
      }

      // Auto-fill discount from supplier defaults
      if (matchedId) {
        const matched = currentSuppliers.find(s => s.id === matchedId);
        if (matched?.default_discount_percentage && matched.default_discount_percentage > 0) {
          setDiscountPercentage(matched.default_discount_percentage.toString());
        }
        // Supplier vat_type override. The matched supplier's status wins over
        // anything OCR extracted (e.g. a פטור supplier whose document still
        // lists a theoretical VAT line, or a vehicle vendor that should be
        // capped at 2/3 VAT regardless of what's printed).
        if (effectiveVatType(matched) === 'none') {
          // Use the invoice's total as the before-VAT amount (OCR may have
          // split a gross price into subtotal+vat even though the document has
          // no VAT line) and force the VAT override to 0.
          const total = data.total_amount !== undefined && data.total_amount !== null
            ? Number(data.total_amount)
            : (data.subtotal !== undefined && data.subtotal !== null ? Number(data.subtotal) : null);
          if (total !== null && !Number.isNaN(total)) {
            setAmountBeforeVat(total.toString());
            setTotalWithVatInput('');
          }
          setPartialVat(true);
          setVatAmount('0');
        } else {
          // For two_thirds / partial / full: reconcile the freshly-extracted
          // subtotal against the supplier's vat_type. We keep OCR's subtotal
          // intact and only override the VAT field per supplier policy.
          const subtotalNum = data.subtotal !== undefined && data.subtotal !== null
            ? Number(data.subtotal)
            : 0;
          const override = resolveSupplierVatOverride(effectiveVatType(matched), subtotalNum);
          if (override) {
            // Two-thirds / partial VAT: the gross-anchored reverse default set
            // above assumes a full 18% split, which is wrong for this supplier.
            // Switch back to forward mode on the extracted before-VAT subtotal so
            // the supplier's fixed VAT amount applies cleanly.
            setAmountBeforeVat(subtotalNum.toString());
            setTotalWithVatInput('');
            setPartialVat(override.partialVat);
            setVatAmount(override.vatAmount);
          } else if (matched?.vat_type === 'full' || !matched?.vat_type) {
            // Regular VAT supplier: if OCR didn't return a vat_amount, drop
            // back to auto-calculation (partialVat=false, vatAmount=''). If
            // OCR did return one, the earlier block already populated it.
            if (data.vat_amount === undefined || data.vat_amount === null) {
              setPartialVat(false);
              setVatAmount('');
            }
          }
        }
      }

      // Reset payment fields
      setIsPaid(false);
      setInlinePaymentMethod('');
      setInlinePaymentDate('');
      setInlinePaymentReference('');
      setInlinePaymentNotes('');

      // For payment tab, pre-fill the amount from OCR total
      const totalStr = data.total_amount?.toString() || '';
      setPaymentMethods([{ id: 1, method: '', amount: totalStr, installments: '1', checkNumber: '', creditCardId: '', customInstallments: [] }]);
      setInlinePaymentMethods([{ id: 1, method: '', amount: '', installments: '1', checkNumber: '', creditCardId: '', customInstallments: [] }]);
      setPaymentTabReference(data.document_number || '');
      setPaymentTabNotes('');
      setNotes('');

      // Summary fields - use matched supplier and OCR data
      setSummaryDate(docDate);
      setSummaryInvoiceNumber(data.document_number || '');
      setSummaryTotalAmount(data.total_amount?.toString() || '');
      setSummaryIsClosed('');
      setSummaryNotes('');
      setSummaryDeliveryNotes([]);
      setShowAddDeliveryNote(false);
      setNewDeliveryNote({ delivery_note_number: '', delivery_date: '', total_amount: '', notes: '' });

      // Populate line items from OCR extraction
      if (data.line_items && data.line_items.length > 0) {
        setLineItems(data.line_items);
      } else {
        setLineItems([]);
      }
      setPriceCheckDone(false);
    } else {
      // Reset all fields
      setDocumentType('invoice');
      setExpenseType('goods');
      setSupplierId('');
      const today = new Date().toISOString().split('T')[0];
      setDocumentDate(today);
      setValueDate(today);
      valueDateManuallySet.current = false;
      setDocumentNumber('');
      setAllocationNumber('');
      setAmountBeforeVat('');
      setVatAmount('');
      setPartialVat(false);
      setTotalWithVatInput('');
      setNotes('');
      setIsPaid(false);
      setIsDisputed(false);
      setDisputeReason('');
      setIsSummaryLinked(false);
      setInlinePaymentMethod('');
      setInlinePaymentDate('');
      setInlinePaymentReference('');
      setInlinePaymentNotes('');
      setInlinePaymentMethods([{ id: 1, method: '', amount: '', installments: '1', checkNumber: '', creditCardId: '', customInstallments: [] }]);
      setPaymentTabDate(today);
      setPaymentTabExpenseType('expenses');
      setPaymentTabSupplierId('');
      setPaymentTabReference('');
      setPaymentTabNotes('');
      setPaymentMethods([{ id: 1, method: '', amount: '', installments: '1', checkNumber: '', creditCardId: '', customInstallments: [] }]);
      // Reset summary fields
      setSummarySupplierId('');
      setSummaryDate(new Date().toISOString().split('T')[0]);
      setSummaryInvoiceNumber('');
      setSummaryTotalAmount('');
      setSummaryIsClosed('');
      setSummaryNotes('');
      setSummaryDeliveryNotes([]);
      setShowAddDeliveryNote(false);
      setNewDeliveryNote({ delivery_note_number: '', delivery_date: '', total_amount: '', notes: '' });
      setLineItems([]);
      setPriceCheckDone(false);
    }
    // Restore the draft (per-document, keyed by business+document id) regardless
    // of whether the document has OCR data — the draft holds the user's manual
    // edits, which must outrank the OCR baseline. Without this, switching to a
    // sibling document and back wipes out edits the user already made.
    draftRestored.current = false;
    setTimeout(() => {
      const draft = restoreDraft();
      if (draft) {
        if (draft.documentType) setDocumentType(draft.documentType as DocumentType);
        if (draft.expenseType) setExpenseType(draft.expenseType as ExpenseType);
        if (draft.supplierId !== undefined) setSupplierId(draft.supplierId as string);
        if (draft.documentDate) setDocumentDate(draft.documentDate as string);
        if (draft.valueDate !== undefined && draft.valueDate !== null) {
          setValueDate(draft.valueDate as string);
          valueDateManuallySet.current = true;
        }
        if (draft.documentNumber !== undefined) setDocumentNumber(draft.documentNumber as string);
        if (draft.allocationNumber !== undefined) setAllocationNumber(draft.allocationNumber as string);
        if (draft.discountAmount !== undefined) setDiscountAmount(draft.discountAmount as string);
        if (draft.discountPercentage !== undefined) setDiscountPercentage(draft.discountPercentage as string);
        if (draft.amountBeforeVat !== undefined) setAmountBeforeVat(draft.amountBeforeVat as string);
        if (draft.vatAmount !== undefined) setVatAmount(draft.vatAmount as string);
        if (draft.partialVat !== undefined) setPartialVat(draft.partialVat as boolean);
        if (draft.notes !== undefined) setNotes(draft.notes as string);
        if (draft.isPaid !== undefined) setIsPaid(draft.isPaid as boolean);
        if (draft.inlinePaymentMethod !== undefined) setInlinePaymentMethod(draft.inlinePaymentMethod as string);
        if (draft.inlinePaymentDate !== undefined) setInlinePaymentDate(draft.inlinePaymentDate as string);
        if (draft.inlinePaymentReference !== undefined) setInlinePaymentReference(draft.inlinePaymentReference as string);
        if (draft.inlinePaymentNotes !== undefined) setInlinePaymentNotes(draft.inlinePaymentNotes as string);
        if (draft.inlinePaymentMethods) setInlinePaymentMethods(draft.inlinePaymentMethods as PaymentMethodEntry[]);
        if (draft.paymentTabDate) setPaymentTabDate(draft.paymentTabDate as string);
        if (draft.paymentTabExpenseType) setPaymentTabExpenseType(draft.paymentTabExpenseType as 'all' | 'expenses' | 'purchases' | 'employees');
        if (draft.paymentTabSupplierId !== undefined) setPaymentTabSupplierId(draft.paymentTabSupplierId as string);
        if (draft.paymentTabReference !== undefined) setPaymentTabReference(draft.paymentTabReference as string);
        if (draft.paymentTabNotes !== undefined) setPaymentTabNotes(draft.paymentTabNotes as string);
        if (draft.paymentMethods) setPaymentMethods(draft.paymentMethods as PaymentMethodEntry[]);
        if (draft.summarySupplierId !== undefined) setSummarySupplierId(draft.summarySupplierId as string);
        if (draft.summaryDate) setSummaryDate(draft.summaryDate as string);
        if (draft.summaryInvoiceNumber !== undefined) setSummaryInvoiceNumber(draft.summaryInvoiceNumber as string);
        if (draft.summaryTotalAmount !== undefined) setSummaryTotalAmount(draft.summaryTotalAmount as string);
        if (draft.summaryIsClosed !== undefined) setSummaryIsClosed(draft.summaryIsClosed as string);
        if (draft.summaryNotes !== undefined) setSummaryNotes(draft.summaryNotes as string);
        if (draft.summaryDeliveryNotes) setSummaryDeliveryNotes(draft.summaryDeliveryNotes as DeliveryNoteEntry[]);
      }
      draftRestored.current = true;
    }, 0);
    // Re-run only when the document identity changes — NOT when `suppliers` or
    // `document` (object reference) change. Realtime supplier refreshes used to
    // re-run this effect and silently restore line items the user had just
    // deleted. `suppliers` is read via suppliersRef.current inside the effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [document?.id, restoreDraft]);

  // Late-arriving supplier list — when the OCR doc loads BEFORE its business's
  // supplier list has been fetched, the populate effect above runs against an
  // empty / stale suppliers array and supplierId ends up empty. Once the real
  // supplier list arrives we retry the match using the same logic, but ONLY
  // while supplierId is still empty so we never clobber a user's manual pick.
  useEffect(() => {
    if (supplierId) return; // user already picked OR earlier match succeeded
    if (suppliers.length === 0) return;
    const ocrData = document?.ocr_data;
    if (!ocrData) return;

    // Prefer the AI's matched id when it points at a supplier in this list.
    if (ocrData.matched_supplier_id && suppliers.some(s => s.id === ocrData.matched_supplier_id)) {
      const sel = suppliers.find(s => s.id === ocrData.matched_supplier_id);
      setSupplierId(ocrData.matched_supplier_id);
      setPaymentTabSupplierId(ocrData.matched_supplier_id);
      setSummarySupplierId(ocrData.matched_supplier_id);
      if (sel?.default_discount_percentage && sel.default_discount_percentage > 0) {
        setDiscountPercentage(sel.default_discount_percentage.toString());
      }
      return;
    }

    // Otherwise fall back to the same normalize + token scoring used in the
    // populate effect. Kept inline rather than extracted because the two
    // effects intentionally use slightly different snapshot semantics (this
    // one reads `suppliers` directly so it re-runs as the list grows).
    if (!ocrData.supplier_name) return;
    const normalize = (s: string) =>
      s
        .replace(/["'״׳"'`]/g, '')
        .replace(/[.,]/g, '')
        .replace(/ /g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/בע\s*מ/g, 'בעמ')
        .trim()
        .toLowerCase();
    const ocrName = normalize(ocrData.supplier_name);
    if (ocrName.length < 2) return;

    const scored: { supplier: (typeof suppliers)[number]; score: number }[] = [];
    for (const s of suppliers) {
      const sName = normalize(s.name);
      if (!sName) continue;
      let score = 0;
      if (sName === ocrName) score = 1000;
      else if (sName.includes(ocrName)) score = 800 - Math.abs(sName.length - ocrName.length);
      else if (ocrName.includes(sName) && sName.length >= 3) score = 700 - Math.abs(sName.length - ocrName.length);
      else {
        const ocrTokens = ocrName.split(' ').filter(t => t.length >= 2);
        const sTokens = sName.split(' ').filter(t => t.length >= 2);
        if (ocrTokens.length > 0 && sTokens.length > 0) {
          const matched = ocrTokens.filter(t => sTokens.some(st => st === t || st.includes(t) || t.includes(st))).length;
          if (matched > 0) score = 400 + (matched / Math.max(ocrTokens.length, sTokens.length)) * 200;
        }
      }
      if (score > 0) scored.push({ supplier: s, score });
    }
    scored.sort((a, b) => b.score - a.score);
    if (scored.length > 0 && scored[0].score >= 400) {
      const id = scored[0].supplier.id;
      const sel = scored[0].supplier;
      setSupplierId(id);
      setPaymentTabSupplierId(id);
      setSummarySupplierId(id);
      if (sel.default_discount_percentage && sel.default_discount_percentage > 0) {
        setDiscountPercentage(sel.default_discount_percentage.toString());
      }
    }
  }, [suppliers, document?.id, document?.ocr_data, supplierId]);

  // Calculator drag handlers
  const handleCalcDragStart = useCallback((e: React.MouseEvent | React.TouchEvent) => {
    const clientX = 'touches' in e ? e.touches[0].clientX : e.clientX;
    const clientY = 'touches' in e ? e.touches[0].clientY : e.clientY;
    const el = (e.target as HTMLElement).closest('[data-calc-popup]') as HTMLElement;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    calcDragRef.current = { startX: clientX, startY: clientY, origX: rect.left, origY: rect.top };

    const handleMove = (ev: MouseEvent | TouchEvent) => {
      if (!calcDragRef.current) return;
      const cx = 'touches' in ev ? ev.touches[0].clientX : ev.clientX;
      const cy = 'touches' in ev ? ev.touches[0].clientY : ev.clientY;
      const dx = cx - calcDragRef.current.startX;
      const dy = cy - calcDragRef.current.startY;
      setCalcPos({ x: calcDragRef.current.origX + dx, y: calcDragRef.current.origY + dy });
    };
    const handleEnd = () => {
      calcDragRef.current = null;
      window.removeEventListener('mousemove', handleMove);
      window.removeEventListener('mouseup', handleEnd);
      window.removeEventListener('touchmove', handleMove);
      window.removeEventListener('touchend', handleEnd);
    };
    window.addEventListener('mousemove', handleMove);
    window.addEventListener('mouseup', handleEnd);
    window.addEventListener('touchmove', handleMove, { passive: false });
    window.addEventListener('touchend', handleEnd);
  }, []);

  // Calculator logic
  const calcInput = useCallback((value: string) => {
    if (value === 'C') {
      setCalcDisplay('0');
      setCalcExpression('');
    } else if (value === '⌫') {
      setCalcExpression(prev => prev.slice(0, -1));
      setCalcDisplay(prev => prev.length > 1 ? prev.slice(0, -1) : '0');
    } else if (value === '=') {
      try {
        const sanitized = calcExpression.replace(/[^0-9+\-*/.() ]/g, '');
        if (sanitized) {
          const result = new Function('return ' + sanitized)();
          const formatted = typeof result === 'number' && isFinite(result)
            ? parseFloat(result.toFixed(6)).toString()
            : 'שגיאה';
          setCalcDisplay(formatted);
          setCalcExpression(formatted);
        }
      } catch {
        setCalcDisplay('שגיאה');
        setCalcExpression('');
      }
    } else if (value === 'מע"מ') {
      // Insert 1.18 as a number (Israeli VAT factor)
      setCalcExpression(prev => prev + '1.18');
      setCalcDisplay('1.18');
    } else if (['+', '-', '*', '/'].includes(value)) {
      setCalcExpression(prev => prev + value);
      setCalcDisplay(value);
    } else if (value === '.') {
      setCalcExpression(prev => prev + '.');
      setCalcDisplay(prev => prev.includes('.') ? prev : prev + '.');
    } else {
      // digit
      setCalcExpression(prev => prev + value);
      setCalcDisplay(prev => prev === '0' || ['+', '-', '*', '/', 'שגיאה'].includes(prev) ? value : prev + value);
    }
  }, [calcExpression]);

  // Keyboard support — only active when calculator is open and focus is not in an input/textarea
  useEffect(() => {
    if (!showCalculator) return;
    const handleKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      const isEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable;
      if (isEditable) return;

      const k = e.key;
      if (/^[0-9]$/.test(k)) { e.preventDefault(); calcInput(k); }
      else if (k === '.' || k === ',') { e.preventDefault(); calcInput('.'); }
      else if (k === '+' || k === '-' || k === '*' || k === '/') { e.preventDefault(); calcInput(k); }
      else if (k === 'Enter' || k === '=') { e.preventDefault(); calcInput('='); }
      else if (k === 'Backspace') { e.preventDefault(); calcInput('⌫'); }
      else if (k === 'Escape' || k === 'Delete' || k.toLowerCase() === 'c') { e.preventDefault(); calcInput('C'); }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [showCalculator, calcInput]);

  // "בדיקת כרטסת" save action. Unlike the document tabs, this must NOT intake
  // the statement as an invoice/payment (that created a duplicate expense on the
  // amount). The row-level ✓ marks are already persisted to karteset_checked_at
  // by KartesetCheckPanel (and surface as "כרטסת נבדקה" in ניהול תשלומים); here
  // we only move the statement document itself to the archive so it leaves the
  // pending queue.
  const handleKartesetArchive = () => {
    if (!document) return;
    onReject(document.id, 'כרטסת נבדקה - הועבר לארכיון');
  };

  const handleSubmit = () => {
    if (!selectedBusinessId) {
      alert('נא לבחור עסק');
      return;
    }

    // Multi-month allocation validation — when the user picks more than one
    // fixed-expense invoice to link, the sum of per-month allocations must
    // match the document's total INCLUDING VAT (within 0.01 floor noise). The
    // UI shows a red banner but we re-check at submit so the user can't slip
    // past it by collapsing the picker.
    if (linkToFixedInvoiceId && additionalFixedInvoiceIds.length > 0) {
      const totalToSplit = Math.round(totalWithVat * 100) / 100;
      const allIds = [linkToFixedInvoiceId, ...additionalFixedInvoiceIds];
      const allocatedSum = allIds.reduce((sum, id) => sum + (parseFloat(fixedInvoiceAllocations[id] ?? '0') || 0), 0);
      if (Math.abs(allocatedSum - totalToSplit) > 0.01) {
        alert(`חלוקת הסכום בין החודשים לא תואמת לסכום החשבונית.\n\nסכום החשבונית (כולל מע"מ): ₪${totalToSplit.toFixed(2)}\nסה"כ שהוקצה: ₪${allocatedSum.toFixed(2)}\n\nיש לעדכן את ההקצאות לפני שמירה.`);
        return;
      }
      // Block save if any single allocation is zero — likely a forgotten input
      for (const id of allIds) {
        if ((parseFloat(fixedInvoiceAllocations[id] ?? '0') || 0) <= 0) {
          const inv = fixedOpenInvoices.find(f => f.id === id);
          alert(`לא הוקצה סכום ל${inv?.month || 'חודש אחד מהחודשים שנבחרו'}.\n\nנא למלא סכום לכל חודש שנבחר.`);
          return;
        }
      }
      // Each slice's date decides which month it lands in (invoice_date and
      // reference_date). A date outside the placeholder's own month would
      // move the expense to another month, so block it.
      for (const id of allIds) {
        const inv = fixedOpenInvoices.find(f => f.id === id);
        const chosen = fixedInvoiceDates[id];
        if (inv && chosen && isSliceDateOutsidePlaceholderMonth(chosen, inv.invoice_date)) {
          const [y, m, d] = chosen.slice(0, 10).split('-');
          alert(`התאריך שנבחר ל${inv.month} (${d}/${m}/${y}) לא נמצא באותו חודש.\n\nכל חלק של החלוקה נרשם בחודש שלו. נא לבחור תאריך בתוך ${inv.month}, או להשאיר את התאריך המקורי.`);
          return;
        }
      }
    }

    // Duplicate warning — ask for confirmation before proceeding.
    // Skip when the user explicitly chose "attach to existing" — that path
    // intentionally targets the duplicate row and shouldn't trigger a warning.
    if (duplicateWarning && !duplicateConfirmedRef.current && !attachToExistingId) {
      confirm(`⚠️ ${duplicateWarning}\n\nהאם להמשיך בכל זאת?`, () => {
        duplicateConfirmedRef.current = true;
        handleSubmit();
      });
      return;
    }

    // Fixed-expense overwrite guard — when the user chose to update an existing fixed-expense
    // invoice, warn if the OCR values look like a different invoice (different number, or >20%
    // amount delta). Prevents silently overwriting a legitimate Bubble-imported invoice.
    // Skipped in multi-month mode because the document total is intentionally
    // larger than any single placeholder (it's the sum of all months), so the
    // 20% delta heuristic would false-positive every time.
    if (linkToFixedInvoiceId && additionalFixedInvoiceIds.length === 0 && !fixedOverwriteConfirmedRef.current && (documentType === 'invoice' || documentType === 'credit_note' || documentType === 'disputed_invoice')) {
      const target = fixedOpenInvoices.find(f => f.id === linkToFixedInvoiceId);
      if (target) {
        const targetTotal = Number(target.total_amount) || 0;
        const newTotal = parseFloat(totalWithVat.toFixed(2)) || 0;
        const pctDiff = targetTotal > 0 ? Math.abs((newTotal - targetTotal) / targetTotal) * 100 : 0;
        const amountMismatch = targetTotal > 0 && pctDiff > 20;
        if (amountMismatch) {
          confirm(
            `⚠️ עדכון חשבונית הוצאה קבועה\n\nסכום החשבונית שנבחרה: ₪${targetTotal.toFixed(2)}\nסכום החדש מה-OCR: ₪${newTotal.toFixed(2)} (שינוי של ${pctDiff.toFixed(1)}%)\n\nנראה ששני הסכומים שונים מהותית - ייתכן שזו חשבונית אחרת ולא עדכון.\n\nלהמשיך ולדרוס את החשבונית הקיימת?`,
            () => {
              fixedOverwriteConfirmedRef.current = true;
              handleSubmit();
            }
          );
          return;
        }
      }
    }

    if (documentType === 'daily_entry') {
      // Daily entry validation
      if (!dailyEntryDate) {
        alert('נא לבחור תאריך');
        return;
      }
      const submitDailyEntry = () => {
        const formData: OCRFormData = {
          business_id: selectedBusinessId,
          document_type: 'daily_entry',
          expense_type: 'current',
          supplier_id: '',
          document_date: dailyEntryDate,
          document_number: '',
          amount_before_vat: '0',
          vat_amount: '0',
          total_amount: '0',
          notes: '',
          is_paid: false,
          daily_entry_date: dailyEntryDate,
          daily_total_register: dailyTotalRegister,
          daily_day_factor: dailyDayFactor,
          daily_labor_cost: dailyLaborCost,
          daily_labor_hours: dailyLaborHours,
          daily_discounts: dailyDiscounts,
          daily_income_data: dailyIncomeData,
          daily_receipt_data: dailyReceiptData,
          daily_parameter_data: dailyParameterData,
          daily_product_usage: dailyProductUsage,
          daily_managed_products: dailyManagedProducts.map(p => ({ id: p.id, unit_cost: p.unit_cost })),
          merged_document_ids: mergedDocuments.length > 0 ? mergedDocuments.map(d => d.id) : undefined,
          ...(isPearla && { daily_pearla_data: {
            portions_count: dailyPearlaData.portions_count,
            serving_supplement: dailyPearlaData.serving_supplement,
            extras_income: dailyPearlaData.extras_income,
            salaried_labor_cost: dailyPearlaData.salaried_labor_cost,
            manpower_labor_cost: dailyPearlaData.manpower_labor_cost,
          }}),
        };
        clearDraft();
        onApprove(formData);
      };
      if (dailyDateWarning) {
        confirm('כבר קיים רישום לתאריך זה. האם להמשיך?', submitDailyEntry);
        return;
      }
      submitDailyEntry();
      return;
    }

    if (documentType === 'payment') {
      // Payment tab validation
      if (!paymentTabSupplierId || !paymentTabDate) {
        alert('נא למלא את כל השדות הנדרשים');
        return;
      }
      // Validate installments sum matches payment amount
      for (const pm of paymentMethods) {
        if (pm.customInstallments.length > 0) {
          const pmTotal = parseFloat(pm.amount.replace(/[^\d.-]/g, '')) || 0;
          const installmentsTotal = getInstallmentsTotal(pm.customInstallments);
          if (Math.abs(installmentsTotal - pmTotal) > 0.01) {
            alert(`סכום התשלומים (${installmentsTotal.toFixed(2)}) לא תואם לסכום לתשלום (${pmTotal.toFixed(2)})`);
            return;
          }
        }
      }
      const formData: OCRFormData = {
        business_id: selectedBusinessId,
        document_type: documentType,
        expense_type: paymentTabExpenseType === 'purchases' ? 'goods' : paymentTabExpenseType === 'employees' ? 'employee_costs' : 'current',
        supplier_id: paymentTabSupplierId,
        document_date: paymentTabDate,
        document_number: '',
        amount_before_vat: '0',
        vat_amount: '0',
        total_amount: paymentMethods.reduce((s, p) => s + (parseFloat(p.amount.replace(/[^\d.-]/g, '')) || 0), 0).toFixed(2),
        notes: paymentTabNotes,
        is_paid: true,
        payment_method: paymentMethods[0]?.method || '',
        payment_date: paymentTabDate,
        payment_installments: parseInt(paymentMethods[0]?.installments) || 1,
        payment_reference: paymentTabReference,
        payment_notes: paymentTabNotes,
        payment_methods: paymentMethods,
        payment_linked_invoice_ids: Array.from(paymentSelectedInvoiceIds),
        is_partial_payment: isPartialPayment,
        merged_document_ids: mergedDocuments.length > 0 ? mergedDocuments.map(d => d.id) : undefined,
      };
      clearDraft();
      onApprove(formData);
    } else if (documentType === 'summary') {
      // Summary tab validation
      if (!summarySupplierId) {
        alert('נא לבחור ספק מרכזת');
        return;
      }
      if (!summaryDate) {
        alert('נא לבחור תאריך');
        return;
      }
      if (!summaryInvoiceNumber.trim()) {
        alert('נא להזין מספר חשבונית');
        return;
      }
      if (!summaryTotalAmount || parseFloat(summaryTotalAmount) <= 0) {
        alert('נא להזין סכום');
        return;
      }
      if (!summaryIsClosed) {
        alert('נא לבחור האם נסגר');
        return;
      }
      if (summaryIsClosed === 'yes' && summaryDeliveryNotes.length > 0 && !summaryTotalsMatch) {
        alert('סכום החשבונית לא תואם לסכום תעודות המשלוח');
        return;
      }

      const total = parseFloat(summaryTotalAmount);
      const subtotal = total / (1 + businessVatRate);
      const vat = total - subtotal;

      const formData: OCRFormData = {
        business_id: selectedBusinessId,
        document_type: 'summary',
        expense_type: 'goods',
        supplier_id: summarySupplierId,
        document_date: summaryDate,
        document_number: summaryInvoiceNumber.trim(),
        amount_before_vat: subtotal.toFixed(2),
        vat_amount: vat.toFixed(2),
        total_amount: total.toFixed(2),
        notes: summaryNotes,
        is_paid: false,
        summary_delivery_notes: summaryDeliveryNotes,
        summary_is_closed: summaryIsClosed,
        // Pass existing delivery note IDs to link (instead of creating new ones)
        summary_existing_delivery_note_ids: Array.from(selectedDeliveryNoteIds),
        merged_document_ids: mergedDocuments.length > 0 ? mergedDocuments.map(d => d.id) : undefined,
      };
      clearDraft();
      onApprove(formData);
      return;
    } else {
      // Invoice / Delivery Note / Credit Note
      // Skip required-field validation when we're attaching to an existing
      // invoice/DN — the existing row already has supplier/date/amount, and
      // the current form's fields are irrelevant (we only use the OCR image).
      // Without this skip, an attach with empty fields silently fails on the
      // "fill required" alert and looks like the button does nothing.
      if (!attachToExistingId && (!supplierId || !documentDate || !amountBeforeVat)) {
        alert('נא למלא את כל השדות הנדרשים');
        return;
      }
      // Validate inline payment installments sum matches payment amount
      if (isPaid) {
        for (const pm of inlinePaymentMethods) {
          if (pm.customInstallments.length > 0) {
            const pmTotal = parseFloat(pm.amount.replace(/[^\d.-]/g, '')) || 0;
            const installmentsTotal = getInstallmentsTotal(pm.customInstallments);
            if (Math.abs(installmentsTotal - pmTotal) > 0.01) {
              alert(`סכום התשלומים (${installmentsTotal.toFixed(2)}) לא תואם לסכום לתשלום (${pmTotal.toFixed(2)})`);
              return;
            }
          }
        }
      }
      const formData: OCRFormData = {
        business_id: selectedBusinessId,
        document_type: isDisputed ? 'disputed_invoice' : isSummaryLinked ? 'delivery_note' : documentType,
        dispute_reason: isDisputed ? disputeReason : undefined,
        expense_type: expenseType,
        supplier_id: supplierId,
        document_date: documentDate,
        value_date: valueDate || documentDate,
        document_number: documentNumber,
        allocation_number: allocationNumber,
        discount_amount: discountAmount,
        discount_percentage: discountPercentage,
        amount_before_vat: amountBeforeVat,
        vat_amount: partialVat ? vatAmount : calculatedVat.toFixed(2),
        total_amount: totalWithVat.toFixed(2),
        notes,
        is_paid: isPaid,
        link_to_fixed_invoice_id: linkToFixedInvoiceId,
        // Extra fixed-expense invoices that should receive the same
        // attachment + invoice_number. Each carries its own GROSS slice (incl
        // VAT) from fixedInvoiceAllocations — the approve handler derives that
        // month's vat_amount + subtotal from it. Empty array = single-month flow.
        link_to_fixed_invoice_extras: additionalFixedInvoiceIds.length > 0
          ? additionalFixedInvoiceIds.map(id => ({
              invoice_id: id,
              total: parseFloat(fixedInvoiceAllocations[id] ?? '0') || 0,
              // Per-month date override. null = use the placeholder's own date.
              reference_date: fixedInvoiceDates[id] || null,
              placeholder_date: fixedOpenInvoices.find(f => f.id === id)?.invoice_date || null,
            }))
          : undefined,
        // When extras exist, the primary's gross total also comes from the
        // allocation map instead of total_amount (which represents the whole
        // document). Always pass it so the server doesn't have to re-parse the
        // allocation logic.
        fixed_invoice_primary_total: additionalFixedInvoiceIds.length > 0 && linkToFixedInvoiceId
          ? (parseFloat(fixedInvoiceAllocations[linkToFixedInvoiceId] ?? '0') || 0)
          : undefined,
        // Per-month date override for the primary invoice. Only sent in the
        // split flow, where the date picker is visible; a leftover pick from
        // an earlier split must not move a single-month link. Without it the
        // approve handler uses the placeholder's own invoice_date.
        fixed_invoice_primary_date: linkToFixedInvoiceId && additionalFixedInvoiceIds.length > 0
          ? (fixedInvoiceDates[linkToFixedInvoiceId] || null)
          : undefined,
        fixed_invoice_primary_placeholder_date: linkToFixedInvoiceId
          ? (fixedOpenInvoices.find(f => f.id === linkToFixedInvoiceId)?.invoice_date || null)
          : undefined,
        // Each entry carries the payment's amount so the approve handler can
        // split amount_allocated across payments without re-fetching them.
        link_to_unlinked_payments: linkToUnlinkedPaymentIds.length > 0
          ? linkToUnlinkedPaymentIds.map(id => {
              const p = unlinkedPayments.find(u => u.id === id);
              return { payment_id: id, total_amount: p?.total_amount ?? 0 };
            })
          : undefined,
        line_items: lineItems.length > 0 ? lineItems : undefined,
        merged_document_ids: mergedDocuments.length > 0 ? mergedDocuments.map(d => d.id) : undefined,
        attach_to_existing_id: attachToExistingId,
        attach_to_existing_kind: attachToExistingId ? (duplicateExisting?.kind ?? null) : null,
        ...(isPaid && {
          payment_method: inlinePaymentMethods[0]?.method || inlinePaymentMethod,
          payment_date: inlinePaymentDate,
          payment_installments: parseInt(inlinePaymentMethods[0]?.installments) || 1,
          payment_reference: inlinePaymentReference,
          payment_notes: inlinePaymentNotes,
          payment_methods: inlinePaymentMethods,
        }),
      };
      clearDraft();
      onApprove(formData);
    }
  };

  const handleReject = () => {
    if (document) {
      const finalReason = rejectReason === 'אחר' ? (rejectCustomText.trim() || 'אחר') : rejectReason;
      onReject(document.id, finalReason);
      setShowRejectModal(false);
      setRejectReason('');
      setRejectCustomText('');
    }
  };

  // Render payment methods section (reusable for both payment tab and inline)
  const renderPaymentMethodsSection = (
    methods: PaymentMethodEntry[],
    setter: React.Dispatch<React.SetStateAction<PaymentMethodEntry[]>>,
    dateStr: string,
    dateSetter?: (d: string) => void,
    activeSupplierId?: string,
    referenceNumber?: string,
  ) => (
    <div className="flex flex-col gap-[15px]">
      <div className="flex items-center justify-between">
        <span className="text-[15px] font-medium text-white">אמצעי תשלום</span>
        <Button
          type="button"
          onClick={() => addPaymentMethodEntry(setter, methods)}
          className="bg-[#29318A] text-white text-[14px] font-medium px-[12px] py-[6px] rounded-[7px] hover:bg-[#3D44A0] transition-colors h-auto"
        >
          + הוסף אמצעי תשלום
        </Button>
      </div>

      {methods.map((pm, pmIndex) => (
        <div key={pm.id} className="border border-[#727BA0] rounded-[10px] p-[10px] flex flex-col gap-[10px]">
          {methods.length > 1 && (
            <div className="flex items-center justify-between mb-[5px]">
              <span className="text-[14px] text-white/70">אמצעי תשלום {pmIndex + 1}</span>
              <Button
                type="button"
                variant="ghost"
                onClick={() => removePaymentMethodEntry(setter, methods, pm.id)}
                className="text-[14px] text-red-400 hover:text-red-300 transition-colors"
              >
                הסר
              </Button>
            </div>
          )}

          {/* Payment Method Select */}
          <Select
            value={pm.method || "__none__"}
            onValueChange={(val) => {
              const method = val === "__none__" ? "" : val;
              // When user picks credit_card and there's no card on this row yet,
              // resolve the supplier's default card so it gets auto-selected.
              let presetCardId: string | undefined;
              if (method === 'credit_card' && !pm.creditCardId && activeSupplierId) {
                const sup = suppliers.find(s => s.id === activeSupplierId);
                const defaultCardId = sup?.default_credit_card_id || '';
                if (defaultCardId && businessCreditCards.some(c => c.id === defaultCardId)) {
                  presetCardId = defaultCardId;
                }
              }
              updatePaymentMethodField(setter, methods, pm.id, 'method', method, dateStr, dateSetter, presetCardId, referenceNumber);
            }}
          >
            <SelectTrigger className="w-full h-[50px] bg-[#0F1535] text-[18px] text-white text-center rounded-[10px] border-[#4C526B] cursor-pointer">
              <SelectValue placeholder="בחר אמצעי תשלום..." />
            </SelectTrigger>
            <SelectContent>
              {PAYMENT_METHODS.map((method) => (
                <SelectItem key={method.value} value={method.value}>{method.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>

          {/* Credit Card Selection - only show when method is credit_card */}
          {pm.method === 'credit_card' && businessCreditCards.length > 0 && (
            <Select
              value={pm.creditCardId || "__none__"}
              onValueChange={(val) => {
                const cardId = val === "__none__" ? "" : val;
                // Auto-set payment date when credit card is selected
                if (dateSetter && cardId) {
                  const smartDate = getSmartPaymentDate('credit_card', documentDate, cardId);
                  if (smartDate) dateSetter(smartDate);
                }
                setter(prev => prev.map(p => {
                  if (p.id !== pm.id) return p;
                  const updated = { ...p, creditCardId: cardId };
                  const card = businessCreditCards.find(c => c.id === cardId);
                  // Pass documentDate (the invoice date) — calculateCreditCardDueDate
                  // uses it to derive the actual billing day. Using dateStr here
                  // would mean the previously-set payment date, which is stale
                  // (this same handler just called dateSetter above and dateStr
                  // is still the previous render's value).
                  const baseDate = documentDate || dateStr;
                  if (card && baseDate) {
                    const numInstallments = parseInt(p.installments) || 1;
                    const totalAmount = parseFloat(p.amount.replace(/[^\d.-]/g, '')) || 0;
                    if (totalAmount > 0) {
                      updated.customInstallments = generateCreditCardInstallments(numInstallments, totalAmount, baseDate, card.billing_day);
                    }
                  }
                  return updated;
                }));
              }}
            >
              <SelectTrigger className="w-full h-[50px] bg-[#0F1535] text-[18px] text-white text-center rounded-[10px] border-[#4C526B] cursor-pointer">
                <SelectValue placeholder="בחר כרטיס..." />
              </SelectTrigger>
              <SelectContent>
                {businessCreditCards.map(card => (
                  <SelectItem key={card.id} value={card.id}>
                    {card.card_name} (יורד ב-{card.billing_day} לחודש)
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          {/* Payment Amount */}
          <div className="border border-[#727BA0] rounded-[10px] min-h-[50px]">
            <Input
              type="text"
              inputMode="decimal"
              value={pm.amount}
              onFocus={(e) => e.target.select()}
              onChange={(e) => {
                // Strip everything except digits, dot, minus.
                let val = e.target.value.replace(/[^\d.-]/g, '');
                // If the user typed more than one dot, keep only the first
                // — KEEPING the digits that came after subsequent dots
                // (the previous regex `(\..*)\.` was greedy and silently
                // dropped the trailing portion, which scrambled the amount
                // when the user tried to insert a dot mid-string).
                const firstDot = val.indexOf('.');
                if (firstDot !== -1) {
                  const before = val.slice(0, firstDot + 1);
                  const after = val.slice(firstDot + 1).replace(/\./g, '');
                  val = before + after;
                }
                updatePaymentMethodField(setter, methods, pm.id, 'amount', val, dateStr);
              }}
              placeholder="סכום"
              className="w-full h-[50px] bg-transparent text-[18px] text-white text-center focus:outline-none px-[10px] rounded-[10px] ltr-num"
            />
          </div>

          {/* Installments */}
          <div className="flex flex-col gap-[3px]">
            <span className="text-[14px] text-white/70">כמות תשלומים</span>
            <div className="border border-[#727BA0] rounded-[10px] min-h-[50px] flex items-center">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                title="הפחת תשלום"
                onClick={() => updatePaymentMethodField(setter, methods, pm.id, 'installments', String(Math.max(1, parseInt(pm.installments) - 1)), dateStr, undefined, undefined, referenceNumber)}
                className="w-[50px] h-[50px] flex items-center justify-center text-white text-[24px] font-bold"
              >
                -
              </Button>
              <Input
                type="text"
                inputMode="numeric"
                title="כמות תשלומים"
                value={pm.installments}
                onChange={(e) => updatePaymentMethodField(setter, methods, pm.id, 'installments', e.target.value.replace(/\D/g, '') || '1', dateStr, undefined, undefined, referenceNumber)}
                className="flex-1 h-[50px] bg-transparent text-[18px] text-white text-center focus:outline-none"
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                title="הוסף תשלום"
                onClick={() => updatePaymentMethodField(setter, methods, pm.id, 'installments', String(parseInt(pm.installments) + 1), dateStr, undefined, undefined, referenceNumber)}
                className="w-[50px] h-[50px] flex items-center justify-center text-white text-[24px] font-bold"
              >
                +
              </Button>
            </div>

            {/* Installments Breakdown */}
            {pm.customInstallments.length > 0 && (
              <div className="mt-[10px] border border-[#727BA0] rounded-[10px] p-[10px]">
                <div className="flex items-center gap-[8px] border-b border-[#4C526B] pb-[8px] mb-[8px]">
                  <span className="text-[14px] font-medium text-white/70 flex-1 text-center">תשלום</span>
                  <span className="text-[14px] font-medium text-white/70 flex-1 text-center">תאריך</span>
                  {pm.method === 'check' && <span className="text-[14px] font-medium text-white/70 flex-1 text-center">מס׳ צ׳ק</span>}
                  <span className="text-[14px] font-medium text-white/70 flex-1 text-center">סכום</span>
                </div>
                <div className="flex flex-col gap-[8px] max-h-[200px] overflow-y-auto">
                  {pm.customInstallments.map((item, index) => (
                    <div key={item.number} className="flex items-center gap-[8px]">
                      <span className="text-[14px] text-white ltr-num flex-1 text-center">{item.number}/{pm.installments}</span>
                      <div className="flex-1">
                        <DatePickerField
                          value={item.dateForInput}
                          onChange={(val) => handleInstallmentDateChange(
                            setter,
                            pm.id,
                            index,
                            val,
                            // Only sync top-level date when editing the first installment of the first payment method
                            pm.id === methods[0].id ? dateSetter : undefined,
                          )}
                          className="h-[36px] rounded-[7px] text-[14px]"
                        />
                      </div>
                      {pm.method === 'check' && (
                        <div className="flex-1">
                          <Input
                            type="text"
                            inputMode="numeric"
                            title={`מספר צ׳ק תשלום ${item.number}`}
                            value={item.checkNumber || ''}
                            onChange={(e) => handleInstallmentCheckNumberChange(setter, pm.id, index, e.target.value)}
                            placeholder="מס׳ צ׳ק"
                            className="w-full h-[36px] bg-[#29318A]/30 border border-[#727BA0] rounded-[7px] text-[14px] text-white text-center focus:outline-none focus:border-white/50 px-[5px] ltr-num"
                          />
                        </div>
                      )}
                      <div className="flex-1 relative">
                        <Input
                          type="text"
                          inputMode="decimal"
                          title={`סכום תשלום ${item.number}`}
                          value={item.amountStr ?? (item.amount % 1 === 0 ? item.amount.toString() : item.amount.toFixed(2))}
                          onFocus={(e) => e.target.select()}
                          onChange={(e) => handleInstallmentAmountChange(setter, pm.id, index, e.target.value)}
                          className="w-full h-[36px] bg-[#29318A]/30 border border-[#727BA0] rounded-[7px] text-[14px] text-white text-center focus:outline-none focus:border-white/50 px-[5px] ltr-num"
                        />
                      </div>
                    </div>
                  ))}
                </div>
                {(() => {
                  const installmentsTotal = getInstallmentsTotal(pm.customInstallments);
                  const pmTotal = parseFloat(pm.amount.replace(/[^\d.-]/g, '')) || 0;
                  const isMismatch = Math.abs(installmentsTotal - pmTotal) > 0.01;
                  return (
                    <div className="flex items-center gap-[8px] border-t border-[#4C526B] pt-[8px] mt-[8px]">
                      <span className="text-[14px] font-bold text-white w-[50px] text-center flex-shrink-0">סה&quot;כ</span>
                      <span className="flex-1"></span>
                      {pm.method === 'check' && <span className="flex-1"></span>}
                      <span className={`text-[14px] font-bold ltr-num flex-1 text-center ${isMismatch ? 'text-red-400' : 'text-white'}`}>
                        ₪{installmentsTotal.toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </span>
                    </div>
                  );
                })()}
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );

  // Render Invoice / Delivery Note / Credit Note form (aligned with expenses new form)
  const renderInvoiceForm = () => (
    <div className="flex flex-col gap-[15px]">
      {/* Attach this scan to an EXISTING invoice (no new invoice created).
          For documents that just need their image filed onto an invoice
          that's already in the system. */}
      {onAttachToExistingInvoice && (
        <button
          type="button"
          onClick={() => { setAttachInvoiceSearch(''); setShowInvoiceAttachPicker(true); }}
          className="flex flex-row-reverse items-center justify-center gap-[8px] w-full h-[44px] rounded-[8px] border border-dashed border-[#727BA0] bg-[#29318A]/15 text-white text-[14px] font-medium hover:bg-[#29318A]/30 hover:border-[#9aa3c8] transition-colors"
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
          צרף מסמך זה לחשבונית קיימת
        </button>
      )}

      {/* Expense Type */}
      <div className="flex flex-col gap-[5px]">
        <label className="text-[15px] font-medium text-white text-right">סוג הוצאה</label>
        <div className="flex items-center justify-start gap-[20px]">
          <Button
            type="button"
            variant="ghost"
            onClick={() => setExpenseType('goods')}
            className="flex items-center gap-[3px]"
          >
            <svg width="16" height="16" viewBox="0 0 32 32" fill="none" className={expenseType === 'goods' ? 'text-white' : 'text-white/50'}>
              {expenseType === 'goods' ? (
                <circle cx="16" cy="16" r="10" stroke="currentColor" strokeWidth="2" fill="currentColor" />
              ) : (
                <circle cx="16" cy="16" r="10" stroke="currentColor" strokeWidth="2" />
              )}
            </svg>
            <span className={`text-[15px] font-semibold ${expenseType === 'goods' ? 'text-white' : 'text-white/50'}`}>
              קניות סחורה
            </span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => setExpenseType('current')}
            className="flex items-center gap-[3px]"
          >
            <svg width="16" height="16" viewBox="0 0 32 32" fill="none" className={expenseType === 'current' ? 'text-white' : 'text-white/50'}>
              {expenseType === 'current' ? (
                <circle cx="16" cy="16" r="10" stroke="currentColor" strokeWidth="2" fill="currentColor" />
              ) : (
                <circle cx="16" cy="16" r="10" stroke="currentColor" strokeWidth="2" />
              )}
            </svg>
            <span className={`text-[15px] font-semibold ${expenseType === 'current' ? 'text-white' : 'text-white/50'}`}>
              הוצאות שוטפות
            </span>
          </Button>
        </div>
      </div>

      {/* Invoice Date Field */}
      <div className="flex flex-col gap-[5px]">
        <label className="text-[15px] font-medium text-white text-right">תאריך חשבונית</label>
        <DatePickerField
          value={documentDate}
          onChange={(val) => {
            setDocumentDate(val);
            // Cascade to value-date ONLY when the user hasn't set it manually.
            // The previous unconditional cascade silently overwrote a manually-
            // edited "תאריך ערך" the moment the user touched "תאריך חשבונית" —
            // both fields ended up showing the same value even though they were
            // saved as different columns. valueDateManuallySet stays sticky
            // once true so subsequent invoice-date edits don't undo the user's
            // explicit choice.
            if (!valueDateManuallySet.current) {
              setValueDate(val);
            }
          }}
        />
        {(() => {
          // Stale-year warning: OCR occasionally pulls a date from a prior
          // year (handwritten/blurry digits, or a date printed elsewhere on
          // the document). Flag it so the user notices before saving — does
          // not block submission.
          if (!documentDate) return null;
          const parsed = new Date(documentDate);
          if (Number.isNaN(parsed.getTime())) return null;
          const docYear = parsed.getFullYear();
          const currentYear = new Date().getFullYear();
          if (docYear >= currentYear) return null;
          const yearsBack = currentYear - docYear;
          return (
            <span className="text-[12px] text-[#F2C94C] font-medium text-right">
              ⚠️ תאריך משנה {docYear} ({yearsBack === 1 ? 'שנה' : `${yearsBack} שנים`} אחורה) - לאמת מול המסמך
            </span>
          );
        })()}
        <span className="text-[12px] text-white/50 text-right">עבור הנהלת חשבונות</span>
      </div>

      {/* Value Date Field */}
      <div className="flex flex-col gap-[5px]">
        <label className="text-[15px] font-medium text-white text-right">תאריך ערך</label>
        <DatePickerField
          value={valueDate || documentDate}
          onChange={(val) => {
            valueDateManuallySet.current = true;
            setValueDate(val);
          }}
        />
      </div>

      {/* Supplier Select */}
      {document?.ocr_data?.supplier_name && !supplierId && (
        <div className="bg-[#29318A]/20 border border-[#29318A]/40 rounded-[8px] px-[10px] py-[6px]">
          <span className="text-[13px] text-[#00D4FF]">זוהה מ-OCR: </span>
          <span className="text-[13px] text-white font-medium">{document.ocr_data.supplier_name}</span>
        </div>
      )}
      {/* Wrap the supplier select with our own header row when the page
          gave us an "+ הוספת ספק חדש" handler. We render a label on the
          right and the link on the LEFT side of the same line (RTL: end
          edge), then suppress the built-in label on SupplierSearchSelect
          so it isn't duplicated. The link is a David-review request to
          avoid leaving /ocr just to add a new vendor. */}
      {onRequestAddSupplier ? (
        <div className="flex flex-col gap-[3px]">
          <div className="flex items-center justify-between">
            <label className="text-[15px] font-medium text-white text-right">שם ספק</label>
            <button
              type="button"
              onClick={onRequestAddSupplier}
              className="text-[12px] text-[#00D4FF] hover:text-white transition-colors flex items-center gap-1"
            >
              <span className="text-[14px] leading-none">+</span>
              <span>הוספת ספק חדש</span>
            </button>
          </div>
          <SupplierSearchSelect
            suppliers={suppliers}
            value={supplierId}
            label=""
            onChange={(id) => {
              setSupplierId(id);
              const sel = suppliers.find(s => s.id === id);
              // David's request: if the supplier is configured as a
              // "ממתין למרכזת" vendor, default the "שייך למרכזת" toggle to
              // ON the moment the supplier is picked — saves a click on
              // every delivery-note approval.
              setIsSummaryLinked(!!sel?.waiting_for_coordinator);
              if (sel?.default_discount_percentage && sel.default_discount_percentage > 0) {
                setDiscountPercentage(sel.default_discount_percentage.toString());
              } else {
                setDiscountPercentage('');
              }
              {
                const subtotalNum = parseFloat(amountBeforeVat) || 0;
                const override = resolveSupplierVatOverride(effectiveVatType(sel), subtotalNum);
                if (override) {
                  setPartialVat(override.partialVat);
                  setVatAmount(override.vatAmount);
                } else {
                  setPartialVat(false);
                  setVatAmount('');
                }
              }
              if (sel?.expense_type) {
                const mapped: ExpenseType | null =
                  sel.expense_type === 'current_expenses' ? 'current' :
                  sel.expense_type === 'goods_purchases' ? 'goods' :
                  sel.expense_type === 'employee_costs' ? 'employee_costs' : null;
                if (mapped) setExpenseType(mapped);
              }
            }}
          />
        </div>
      ) : (
      <SupplierSearchSelect
        suppliers={suppliers}
        value={supplierId}
        onChange={(id) => {
          setSupplierId(id);
          const sel = suppliers.find(s => s.id === id);
          // Default "שייך למרכזת" to ON whenever the supplier itself is
          // marked waiting_for_coordinator (delivery-note funnel).
          setIsSummaryLinked(!!sel?.waiting_for_coordinator);
          // Auto-fill discount from supplier defaults
          if (sel?.default_discount_percentage && sel.default_discount_percentage > 0) {
            setDiscountPercentage(sel.default_discount_percentage.toString());
          } else {
            setDiscountPercentage('');
          }
          // Apply the supplier's vat_type policy: 'none' → 0, 'two_thirds' →
          // 2/3 of the calculated VAT, 'partial' → manual entry (defaults to
          // 0), 'full' / unset → standard auto-calculated VAT.
          {
            const subtotalNum = parseFloat(amountBeforeVat) || 0;
            const override = resolveSupplierVatOverride(effectiveVatType(sel), subtotalNum);
            if (override) {
              setPartialVat(override.partialVat);
              setVatAmount(override.vatAmount);
            } else {
              setPartialVat(false);
              setVatAmount('');
            }
          }
          // Auto-sync expense type to match the supplier's classification so
          // the created invoice lands under the right bucket in the P&L
          // report. Without this the expense stayed on the form's default
          // ("קניות סחורה") even when the user picked a "הוצאות שוטפות"
          // supplier, silently breaking the P&L totals.
          if (sel?.expense_type) {
            const mapped: ExpenseType | null =
              sel.expense_type === 'current_expenses' ? 'current' :
              sel.expense_type === 'goods_purchases' ? 'goods' :
              sel.expense_type === 'employee_costs' ? 'employee_costs' : null;
            if (mapped) setExpenseType(mapped);
          }
        }}
      />
      )}

      {/* Link to summary invoice checkbox - only for suppliers marked as מרכזת */}
      {(() => {
        const sel = suppliers.find(s => s.id === supplierId);
        if (!sel?.waiting_for_coordinator) return null;
        return (
          <Button
            type="button"
            variant="ghost"
            onClick={() => setIsSummaryLinked(!isSummaryLinked)}
            className="flex items-center gap-[6px] min-h-[35px] w-full justify-start"
          >
            <svg width="21" height="21" viewBox="0 0 32 32" fill="none" className={isSummaryLinked ? 'text-[#A855F7]' : 'text-[#979797]'}>
              {isSummaryLinked ? (
                <>
                  <rect x="4" y="4" width="24" height="24" rx="2" stroke="currentColor" strokeWidth="2" fill="currentColor" />
                  <path d="M10 16L14 20L22 12" stroke="#0F1535" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                </>
              ) : (
                <rect x="4" y="4" width="24" height="24" rx="2" stroke="currentColor" strokeWidth="2" />
              )}
            </svg>
            <span className="text-[14px] font-medium text-white">שייך למרכזת (תעודת משלוח)</span>
          </Button>
        );
      })()}

      {/* Supplier Notes - show if selected supplier has notes */}
      {(() => {
        const selectedSupplier = suppliers.find(s => s.id === supplierId);
        if (selectedSupplier?.notes && selectedSupplier.notes.trim()) {
          return (
            <div className="bg-[#FFA500]/10 border border-[#FFA500]/40 rounded-[8px] px-[10px] py-[8px] flex items-start gap-[6px]">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#FFA500" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="flex-shrink-0 mt-[2px]">
                <circle cx="12" cy="12" r="10"/>
                <line x1="12" y1="8" x2="12" y2="12"/>
                <line x1="12" y1="16" x2="12.01" y2="16"/>
              </svg>
              <span className="text-[13px] text-white/90 text-right leading-[1.4]">{selectedSupplier.notes}</span>
            </div>
          );
        }
        return null;
      })()}

      {/* Fixed Expense — link to existing open monthly invoice(s) or create new.
          Supports multi-select for documents that cover more than one billing
          period (e.g. an electric bill spanning two months). The user picks the
          months and types how much of the document's amount belongs to each.
          All selected months end up with the same attachment + invoice_number;
          subtotals are split per the allocation column. */}
      {fixedOpenInvoices.length > 0 && (() => {
        const selectedSupplier = suppliers.find(s => s.id === supplierId);
        if (!selectedSupplier?.is_fixed_expense) return null;

        // Currently-selected ids: primary + extras. "Create new" mode = empty.
        const selectedIds = linkToFixedInvoiceId
          ? [linkToFixedInvoiceId, ...additionalFixedInvoiceIds]
          : [];

        const toggleSelection = (invId: string) => {
          if (selectedIds.includes(invId)) {
            // Deselect — if it was the primary, promote the next one.
            if (invId === linkToFixedInvoiceId) {
              const nextPrimary = additionalFixedInvoiceIds[0] || null;
              setLinkToFixedInvoiceId(nextPrimary);
              setAdditionalFixedInvoiceIds(additionalFixedInvoiceIds.slice(1));
            } else {
              setAdditionalFixedInvoiceIds(additionalFixedInvoiceIds.filter(id => id !== invId));
            }
            setFixedInvoiceAllocations(prev => {
              const next = { ...prev };
              delete next[invId];
              return next;
            });
            setFixedInvoiceDates(prev => {
              const next = { ...prev };
              delete next[invId];
              return next;
            });
          } else {
            // Add — first becomes primary if none picked yet.
            if (linkToFixedInvoiceId === null) {
              fixedOverwriteConfirmedRef.current = false;
              setLinkToFixedInvoiceId(invId);
              // Mimic single-select behaviour: seed amount-before-VAT from the
              // first picked month, so users keeping the default single-month
              // flow get the same prefill as before.
              const inv = fixedOpenInvoices.find(f => f.id === invId);
              if (inv) {
                setAmountBeforeVat(String(inv.subtotal));
                setTotalWithVatInput('');
                const override = resolveSupplierVatOverride(
                  effectiveVatType(selectedSupplier),
                  Number(inv.subtotal) || 0
                );
                if (override) {
                  setPartialVat(override.partialVat);
                  setVatAmount(override.vatAmount);
                }
              }
            } else {
              setAdditionalFixedInvoiceIds([...additionalFixedInvoiceIds, invId]);
            }
            // Seed the per-month date from the placeholder invoice's existing
            // invoice_date (YYYY-MM-DD). The user can override per row below.
            const inv = fixedOpenInvoices.find(f => f.id === invId);
            if (inv?.invoice_date) {
              const isoDate = inv.invoice_date.length > 10 ? inv.invoice_date.slice(0, 10) : inv.invoice_date;
              setFixedInvoiceDates(prev => ({ ...prev, [invId]: isoDate }));
            }
          }
        };

        // Total to split = the document's GROSS total (incl VAT). A payment
        // always arrives with VAT, so the per-month slices the user types here
        // are gross too; each month's subtotal + VAT are derived from its slice
        // on save. Rounded the same way total_amount is sent in formData.
        const totalToSplit = Math.round(totalWithVat * 100) / 100;
        const allocatedSum = selectedIds.reduce((sum, id) => {
          const raw = fixedInvoiceAllocations[id];
          if (raw !== undefined) return sum + (parseFloat(raw) || 0);
          // No explicit allocation yet → fall back to even split for the
          // running total so the validation banner is honest before the user
          // touches the inputs.
          return sum + totalToSplit / selectedIds.length;
        }, 0);
        const allocationMismatch = selectedIds.length > 1
          && totalToSplit > 0
          && Math.abs(allocatedSum - totalToSplit) > 0.01;

        // Default each newly-selected invoice's allocation to an even share
        // of the total once we know how many are selected. Only fills empty
        // entries — never overwrites a value the user typed.
        const splitEvenly = () => {
          if (selectedIds.length === 0 || totalToSplit <= 0) return;
          const share = (totalToSplit / selectedIds.length).toFixed(2);
          const next: Record<string, string> = {};
          for (const id of selectedIds) next[id] = share;
          setFixedInvoiceAllocations(next);
        };

        return (
          <div className="flex flex-col gap-[8px]">
            <div
              className="flex items-center gap-[5px] cursor-pointer"
              dir="rtl"
              onClick={() => setShowFixedInvoices(!showFixedInvoices)}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" className={`text-white/70 transition-transform ${showFixedInvoices ? 'rotate-180' : ''}`}>
                <path d="M6 9L12 15L18 9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
              <span className="text-[14px] font-medium text-[#bc76ff]">
                הוצאה חודשית קבועה - {fixedOpenInvoices.length} חשבוניות פתוחות
                {selectedIds.length > 1 ? ` · ${selectedIds.length} נבחרו` : ''}
              </span>
            </div>
            {showFixedInvoices && (
              <div className="flex flex-col gap-[6px] pr-[10px]">
                <Button
                  type="button"
                  onClick={() => {
                    setLinkToFixedInvoiceId(null);
                    setAdditionalFixedInvoiceIds([]);
                    setFixedInvoiceAllocations({});
                    setFixedInvoiceDates({});
                  }}
                  className={`w-full text-right px-[12px] py-[10px] rounded-[10px] text-[13px] transition-all ${
                    selectedIds.length === 0
                      ? 'bg-[#4F46E5] text-white border border-white/30'
                      : 'bg-[#1A2150] text-white/70 border border-white/10 hover:bg-[#1A2150]/80'
                  }`}
                >
                  פתח חשבונית חדשה
                </Button>
                {fixedOpenInvoices.map(inv => {
                  const isSelected = selectedIds.includes(inv.id);
                  return (
                    <Button
                      key={inv.id}
                      type="button"
                      onClick={() => toggleSelection(inv.id)}
                      className={`w-full text-right px-[12px] py-[10px] rounded-[10px] text-[13px] transition-all flex items-center gap-[8px] flex-row-reverse ${
                        isSelected
                          ? 'bg-[#4F46E5] text-white border border-white/30'
                          : 'bg-[#1A2150] text-white/70 border border-white/10 hover:bg-[#1A2150]/80'
                      }`}
                    >
                      <span className="flex-1 text-right">
                        {inv.month} - &#8362;{inv.total_amount.toLocaleString('he-IL')}
                      </span>
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" className="shrink-0">
                        {isSelected ? (
                          <>
                            <rect x="3" y="3" width="18" height="18" rx="3" fill="currentColor" />
                            <path d="M8 12l3 3 5-5" stroke="#0F1535" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                          </>
                        ) : (
                          <rect x="3" y="3" width="18" height="18" rx="3" stroke="currentColor" strokeWidth="2" />
                        )}
                      </svg>
                    </Button>
                  );
                })}

                {/* Allocation panel — only shows when 2+ months are picked. The
                    document's amount-before-VAT gets sliced into per-month
                    portions. Same attachment_url + invoice_number on all
                    rows. */}
                {selectedIds.length > 1 && (
                  <div className="flex flex-col gap-[6px] bg-[#0F1535] rounded-[10px] p-[10px] border border-[#727BA0]" dir="rtl">
                    <div className="flex items-center justify-between gap-[8px]">
                      <span className="text-[13px] text-white font-medium">חלוקת סכום בין חודשים (כולל מע&quot;מ)</span>
                      <Button
                        type="button"
                        onClick={splitEvenly}
                        className="text-[12px] text-[#0075FF] hover:text-[#00D4FF] transition-colors px-[8px] py-[2px]"
                      >
                        חלוקה שווה
                      </Button>
                    </div>
                    {selectedIds.map(id => {
                      const inv = fixedOpenInvoices.find(f => f.id === id);
                      if (!inv) return null;
                      const dateValue = fixedInvoiceDates[id]
                        ?? (inv.invoice_date ? (inv.invoice_date.length > 10 ? inv.invoice_date.slice(0, 10) : inv.invoice_date) : '');
                      return (
                        <div key={id} className="flex items-center gap-[8px]">
                          <span className="text-[12px] text-white/80 flex-1 text-right">{inv.month}</span>
                          <div className="w-[130px] shrink-0">
                            <DatePickerField
                              value={dateValue}
                              onChange={(val) => setFixedInvoiceDates(prev => ({ ...prev, [id]: val }))}
                              buttonClassName="h-[38px] rounded-[8px] text-[13px]"
                            />
                          </div>
                          <div className="border border-[#727BA0] rounded-[8px] h-[38px] w-[120px]">
                            <Input
                              type="text"
                              inputMode="decimal"
                              dir="ltr"
                              value={fixedInvoiceAllocations[id] ?? ''}
                              onChange={(e) => setFixedInvoiceAllocations(prev => ({ ...prev, [id]: e.target.value }))}
                              placeholder="0.00"
                              className="w-full h-full bg-transparent text-white text-[14px] text-center rounded-[8px] border-none outline-none px-[8px] placeholder:text-white/30"
                            />
                          </div>
                        </div>
                      );
                    })}
                    <div className={`flex items-center justify-between text-[12px] pt-[6px] border-t ${allocationMismatch ? 'border-[#F64E60]/40 text-[#F64E60]' : 'border-white/10 text-white/60'}`}>
                      <span>סה&quot;כ הוקצה</span>
                      <span className="ltr-num font-medium">
                        &#8362;{allocatedSum.toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        {' / '}
                        &#8362;{totalToSplit.toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </span>
                    </div>
                    {allocationMismatch && (
                      <span className="text-[11px] text-[#F64E60] text-right">
                        סכום ההקצאות חייב להיות שווה לסכום כולל מע&quot;מ של המסמך
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {/* Unlinked payments for this supplier — surfaces payments that were
          made on account and never tied to an invoice. Mirror image of the
          "חשבוניות פתוחות" picker in /payments. */}
      {unlinkedPayments.length > 0 && (
        <div className="flex flex-col gap-[8px]">
          <div
            className="flex items-center gap-[5px] cursor-pointer"
            dir="rtl"
            onClick={() => setShowUnlinkedPayments(!showUnlinkedPayments)}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" className={`text-white/70 transition-transform ${showUnlinkedPayments ? 'rotate-180' : ''}`}>
              <path d="M6 9L12 15L18 9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
            <span className="text-[14px] font-medium text-[#3CD856]">
              תשלומים לא משויכים - {unlinkedPayments.length} ממתינים לקישור
            </span>
          </div>
          {showUnlinkedPayments && (
            <div className="flex flex-col gap-[6px] pr-[10px]">
              <span className="text-[12px] text-white/60 text-right leading-[1.4]">
                לספק זה קיימים תשלומים שלא קושרו לאף חשבונית. ניתן לבחור תשלום אחד או יותר כדי לקשר אליהם את החשבונית הנוכחית (החשבונית תסומן כשולמה).
              </span>
              <Button
                type="button"
                onClick={() => setLinkToUnlinkedPaymentIds([])}
                className={`w-full text-right px-[12px] py-[10px] rounded-[10px] text-[13px] transition-all ${
                  linkToUnlinkedPaymentIds.length === 0
                    ? 'bg-[#4F46E5] text-white border border-white/30'
                    : 'bg-[#1A2150] text-white/70 border border-white/10 hover:bg-[#1A2150]/80'
                }`}
              >
                אל תקשר לתשלום קיים
              </Button>
              {unlinkedPayments.map((p) => {
                const d = new Date(p.payment_date);
                const dateStr = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
                const isSelected = linkToUnlinkedPaymentIds.includes(p.id);
                return (
                  <Button
                    key={p.id}
                    type="button"
                    onClick={() => setLinkToUnlinkedPaymentIds(prev =>
                      prev.includes(p.id) ? prev.filter(id => id !== p.id) : [...prev, p.id]
                    )}
                    className={`w-full text-right px-[12px] py-[10px] rounded-[10px] text-[13px] transition-all ${
                      isSelected
                        ? 'bg-[#4F46E5] text-white border border-white/30'
                        : 'bg-[#1A2150] text-white/70 border border-white/10 hover:bg-[#1A2150]/80'
                    }`}
                  >
                    <div className="flex items-center gap-[8px]">
                      {/* Checkbox — same V style as the multi-invoice picker in /payments */}
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" className="shrink-0">
                        {isSelected ? (
                          <>
                            <rect x="3" y="3" width="18" height="18" rx="3" fill="#29318A" stroke="white" strokeWidth="1.5"/>
                            <path d="M8 12L11 15L16 9" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                          </>
                        ) : (
                          <rect x="3" y="3" width="18" height="18" rx="3" stroke="rgba(255,255,255,0.5)" strokeWidth="1.5" fill="none"/>
                        )}
                      </svg>
                      <div className="flex flex-col gap-[2px] flex-1 min-w-0">
                        <div className="flex items-center justify-between">
                          <span className="ltr-num">&#8362;{p.total_amount.toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                          <span className="ltr-num text-white/70">{dateStr}</span>
                        </div>
                        {p.notes && (
                          <span className="text-[11px] text-white/50 truncate text-right">{p.notes}</span>
                        )}
                      </div>
                    </div>
                  </Button>
                );
              })}
              {linkToUnlinkedPaymentIds.length > 0 && (
                <span className="text-[12px] text-white/70 text-right" dir="rtl">
                  {linkToUnlinkedPaymentIds.length === 1 ? 'נבחר תשלום אחד' : `נבחרו ${linkToUnlinkedPaymentIds.length} תשלומים`} - סה&quot;כ{' '}
                  <span className="ltr-num">&#8362;{unlinkedPayments
                    .filter(p => linkToUnlinkedPaymentIds.includes(p.id))
                    .reduce((sum, p) => sum + p.total_amount, 0)
                    .toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Document Number */}
      <div className="flex flex-col gap-[5px]">
        <label className="text-[15px] font-normal text-white text-right">מספר חשבונית / תעודת משלוח</label>
        <div className="border border-[#727BA0] rounded-[10px] h-[50px]">
          <Input
            type="text"
            value={documentNumber}
            onChange={(e) => setDocumentNumber(e.target.value)}
            placeholder="מספר מסמך..."
            className="w-full h-full bg-transparent text-white text-[16px] text-center rounded-[10px] border-none outline-none px-[10px]"
          />
        </div>
      </div>

      {/* Amount Before VAT — dir="ltr" keeps the minus sign on the
          left for negative amounts (credit notes). Without it, the
          browser puts '-' at the trailing edge of an RTL text-direction
          input, which looks like it's on the wrong side of the digits. */}
      <div className="flex flex-col gap-[5px]">
        <label className="text-[15px] font-medium text-white text-right">סכום לפני מע&apos;&apos;מ</label>
        <div className="border border-[#727BA0] rounded-[10px] h-[50px]">
          <Input
            type="text"
            inputMode="decimal"
            dir="ltr"
            title="סכום לפני מע״מ"
            value={amountBeforeVat}
            onChange={(e) => { setAmountBeforeVat(e.target.value); setTotalWithVatInput(''); }}
            placeholder="0.00"
            className="w-full h-full bg-transparent text-white text-[16px] text-center rounded-[10px] border-none outline-none px-[10px]"
          />
        </div>
      </div>

      {/* Overall invoice discount moved down into the line-items panel —
          see 'הנחה כללית' there. It used to live here at the top of the form,
          which made users expect it to affect the header totals even though
          it was only applied to line items. Now it's next to the items and
          it DOES reduce the invoice before-VAT / VAT / total. */}

      {/* Partial VAT Checkbox and VAT Amount */}
      <div className="flex items-center justify-between gap-[15px]">
        <div className="flex flex-col gap-[5px]">
          <label className="text-[15px] font-medium text-white text-right">מע&quot;מ</label>
          <div className="border border-[#727BA0] rounded-[10px] h-[50px] w-[148px]">
            <Input
              type="text"
              inputMode="decimal"
              title="סכום מע״מ"
              placeholder="0.00"
              value={partialVat ? vatAmount : calculatedVat.toFixed(2)}
              onChange={(e) => {
                const raw = e.target.value;
                setVatAmount(raw);
                // If the user is anchoring on the total-with-VAT field, the
                // before-VAT amount has to follow when the VAT changes.
                if (totalWithVatInput !== '' && partialVat) {
                  const total = parseFloat(totalWithVatInput);
                  const vat = parseFloat(raw);
                  if (isFinite(total) && isFinite(vat)) {
                    const disc = parseFloat(discountAmount) || 0;
                    setAmountBeforeVat((total - vat + disc).toFixed(2));
                  }
                }
              }}
              disabled={!partialVat}
              className="w-full h-full bg-transparent text-white text-[16px] text-center rounded-[10px] border-none outline-none px-[10px] disabled:text-white/50"
            />
          </div>
        </div>
        <div className="flex flex-col items-center gap-[5px]">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            title="הזנת סכום מע״מ חלקי"
            onClick={() => setPartialVat(!partialVat)}
            className="text-[#979797]"
          >
            <svg width="21" height="21" viewBox="0 0 32 32" fill="none">
              {partialVat ? (
                <>
                  <rect x="4" y="4" width="24" height="24" rx="2" stroke="currentColor" strokeWidth="2" fill="currentColor" />
                  <path d="M10 16L14 20L22 12" stroke="#0F1535" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                </>
              ) : (
                <rect x="4" y="4" width="24" height="24" rx="2" stroke="currentColor" strokeWidth="2" />
              )}
            </svg>
          </Button>
          <span className="text-[15px] font-medium text-white">הזנת סכום מע&quot;מ חלקי</span>
        </div>
      </div>

      {/* Total with VAT — editable. Lots of invoices print the total-with-VAT
          as the headline number, so users want to enter that directly and have
          the before-VAT amount calculated for them. While the user is typing
          here we keep their raw string in totalWithVatInput and back-derive
          amountBeforeVat (respecting the partialVat / discount knobs). The
          moment they touch the before-VAT field we drop back to forward mode. */}
      <div className="flex flex-col gap-[5px]">
        <label className="text-[15px] font-medium text-white text-right">סכום כולל מע&quot;מ</label>
        <div className="border border-[#727BA0] rounded-[10px] h-[50px]">
          <Input
            type="text"
            inputMode="decimal"
            dir="ltr"
            title="סכום כולל מע״מ"
            placeholder="0.00"
            value={totalWithVatInput !== '' ? totalWithVatInput : totalWithVat.toFixed(2)}
            // Select existing content on focus so typing overwrites the
            // auto-calculated number instead of being appended to it.
            onFocus={(e) => e.target.select()}
            onChange={(e) => {
              const raw = e.target.value;
              setTotalWithVatInput(raw);
              const total = parseFloat(raw);
              if (!isFinite(total)) {
                // Empty / mid-typing — leave amountBeforeVat alone; the field
                // still shows whatever the user typed via totalWithVatInput.
                return;
              }
              const disc = parseFloat(discountAmount) || 0;
              let newBeforeVat: number;
              if (partialVat) {
                // VAT is fixed by the user → before = total - vat + discount.
                const vat = parseFloat(vatAmount) || 0;
                newBeforeVat = total - vat + disc;
              } else {
                // Auto VAT → amountAfterDiscount = total / (1+rate); add the
                // discount back to land on the before-VAT input value.
                newBeforeVat = total / (1 + businessVatRate) + disc;
              }
              setAmountBeforeVat(newBeforeVat.toFixed(2));
            }}
            className="w-full h-full bg-transparent text-white text-[16px] text-center rounded-[10px] border-none outline-none px-[10px]"
          />
        </div>
      </div>

      {/* מספר הקצאה — appears only once the total INCLUDING VAT reaches the
          legal threshold (ALLOCATION_NUMBER_MIN_TOTAL). The total shown in the
          field above is totalWithVatInput when the user is editing it, else the
          derived totalWithVat — so we mirror that same value here. */}
      {(() => {
        const effectiveTotalInclVat = totalWithVatInput !== ''
          ? (parseFloat(totalWithVatInput) || 0)
          : totalWithVat;
        if (effectiveTotalInclVat < ALLOCATION_NUMBER_MIN_TOTAL) return null;
        return (
          <div className="flex flex-col gap-[5px]">
            <label className="text-[15px] font-normal text-white text-right">מספר הקצאה</label>
            <div className="border border-[#727BA0] rounded-[10px] h-[50px]">
              <Input
                type="text"
                inputMode="numeric"
                value={allocationNumber}
                onChange={(e) => setAllocationNumber(e.target.value)}
                placeholder="מספר הקצאה מרשות המסים..."
                className="w-full h-full bg-transparent text-white text-[16px] text-center rounded-[10px] border-none outline-none px-[10px]"
              />
            </div>
            <span className="text-[12px] text-white/50 text-right">נדרש לחשבוניות מעל {ALLOCATION_NUMBER_MIN_TOTAL.toLocaleString('he-IL')} ש&quot;ח כולל מע&quot;מ</span>
          </div>
        );
      })()}

      {/* Overall invoice discount — extracted from the line-items panel so it
          remains visible even when the items table is hidden (e.g. in
          /ocr-business, where business owners need to enter the discount but
          shouldn't see the admin-only price-tracking machinery). Reduces the
          before-VAT amount and cascades into VAT and total. */}
      {(documentType === 'invoice' || documentType === 'delivery_note') && (
        <div className="flex flex-col gap-[4px] border border-[#727BA0] rounded-[10px] p-[10px]">
          <label className="text-[13px] font-medium text-white/80 text-right">הנחה כללית</label>
          <div className="flex items-center gap-[5px]">
            <div className="border border-[#727BA0] rounded-[8px] h-[40px] flex-1">
              <Input
                type="text"
                inputMode="decimal"
                title="הנחה על כל הסכום"
                value={discountAmount}
                onChange={(e) => {
                  const val = e.target.value.replace(/,/g, '');
                  setDiscountAmount(val);
                  const baseAmount = parseFloat(amountBeforeVat) || 0;
                  const discAmt = parseFloat(val) || 0;
                  if (baseAmount > 0 && discAmt > 0) {
                    setDiscountPercentage(((discAmt / baseAmount) * 100).toFixed(2));
                  } else {
                    setDiscountPercentage('');
                  }
                }}
                placeholder="0.00"
                className="w-full h-full bg-transparent text-white text-[14px] text-center rounded-[8px] border-none outline-none px-[8px]"
              />
            </div>
            <span className="text-white/60 text-[13px]">או</span>
            <div className="border border-[#727BA0] rounded-[8px] h-[40px] w-[90px] flex items-center">
              <Input
                type="text"
                inputMode="decimal"
                title="הנחה באחוזים"
                value={discountPercentage}
                onChange={(e) => {
                  const val = e.target.value.replace(/[^\d.-]/g, '');
                  setDiscountPercentage(val);
                  const baseAmount = parseFloat(amountBeforeVat) || 0;
                  const pct = parseFloat(val) || 0;
                  if (baseAmount > 0 && pct > 0) {
                    setDiscountAmount((baseAmount * (pct / 100)).toFixed(2));
                  } else if (!val) {
                    setDiscountAmount('');
                  }
                }}
                placeholder="0"
                className="w-full h-full bg-transparent text-white text-[14px] text-center rounded-[8px] border-none outline-none px-[5px]"
              />
              <span className="text-white/60 text-[13px] pe-[6px]">%</span>
            </div>
          </div>
        </div>
      )}

      {/* Line Items & Price Tracking — hidden when:
            1. /ocr-business explicitly passes hideLineItems
            2. The selected supplier has track_prices=false (opted out)
          Either way the OCR-extracted line_items still ride with the payload;
          they're just not surfaced for editing. */}
      {!hideLineItems && (suppliers.find(s => s.id === supplierId)?.track_prices !== false)
        && (lineItems.length > 0 || documentType === 'invoice' || documentType === 'delivery_note') && (
        <div className="flex flex-col gap-[8px] border border-[#727BA0] rounded-[10px] p-[10px]">
          <div className="flex items-center justify-between">
            <span className="text-[15px] font-medium text-white">פריטים ({lineItems.length})</span>
            <div className="flex items-center gap-[8px]">
              {priceAlerts.length > 0 && (
                <span className="text-[12px] font-medium bg-[#F64E60]/20 text-[#F64E60] px-[8px] py-[2px] rounded-full">
                  {priceAlerts.length} שינויי מחיר
                </span>
              )}
              {lineItems.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    if (window.confirm(`למחוק את כל ${lineItems.length} הפריטים?`)) {
                      setLineItems([]);
                    }
                  }}
                  className="text-[12px] font-medium text-[#F64E60] hover:bg-[#F64E60]/10 px-[8px] py-[2px] rounded-[6px] transition-colors flex items-center gap-[4px]"
                  title="מחיקת כל הפריטים"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="3 6 5 6 21 6" />
                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                  </svg>
                  <span>מחק הכל</span>
                </button>
              )}
            </div>
          </div>

          {/* Price alerts banner */}
          {priceCheckDone && priceAlerts.length > 0 && (
            <div className="bg-[#F64E60]/10 border border-[#F64E60]/30 rounded-[8px] p-[8px]">
              <p className="text-[12px] text-[#F64E60] font-medium text-right mb-[4px]">התראות שינוי מחיר:</p>
              {priceAlerts.map((li, idx) => (
                <div key={`alert-${li.description}-${idx}`} className="flex items-center justify-between text-[12px] py-[2px]">
                  <span className={`font-medium ltr-num ${(li.price_change_pct || 0) > 0 ? 'text-[#F64E60]' : 'text-[#3CD856]'}`}>
                    {(li.price_change_pct || 0) > 0 ? '+' : ''}{li.price_change_pct?.toFixed(1)}%
                  </span>
                  <span className="text-white/70">
                    {li.description}: &#8362;{li.previous_price?.toFixed(2)} &larr; &#8362;{li.unit_price?.toFixed(2)}
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Items table — editable quantity & price (#40) */}
          <div className="w-full text-[13px] overflow-x-auto" dir="rtl">
            {/* Header */}
            <div className="grid grid-cols-[1fr_50px_60px_75px_60px_28px] min-w-[320px] items-center border-b border-[#4C526B] text-white/60 py-[6px] px-[4px] gap-[2px]">
              <span className="text-right">פריט</span>
              <span className="text-center">כמות</span>
              <span className="text-center">מחיר</span>
              <span className="text-center">הנחה</span>
              <span className="text-center">סה&quot;כ</span>
              <span />
            </div>
            {/* Rows */}
            {lineItems.length === 0 && (
              <div className="text-center text-white/40 text-[13px] py-[10px]">אין פריטים - הוסף פריט ידנית</div>
            )}
            {lineItems.map((li, idx) => (
              <div key={`line-${idx}`} className="grid grid-cols-[1fr_50px_60px_75px_60px_28px] min-w-[320px] items-center border-b border-[#4C526B]/50 py-[6px] px-[4px] gap-[2px]">
                <span className="min-w-0 pr-[2px] relative">
                  <div className="flex items-center gap-[2px]">
                    <input
                      type="text"
                      value={li.description || ''}
                      onChange={(e) => {
                        setLineItems(prev => prev.map((item, i) => i !== idx ? item : { ...item, description: e.target.value }));
                      }}
                      className="flex-1 min-w-0 bg-transparent border border-[#727BA0]/50 focus:border-[#29318A] rounded-[4px] text-right text-white text-[13px] h-[28px] px-[3px] outline-none overflow-hidden text-ellipsis"
                      title={li.description || '-'}
                      dir="rtl"
                    />
                    {supplierId && (
                      <button
                        type="button"
                        onClick={() => {
                          setPickerOpenIdx(pickerOpenIdx === idx ? null : idx);
                          setPickerQuery('');
                        }}
                        className="flex-shrink-0 w-[24px] h-[28px] flex items-center justify-center bg-[#29318A]/40 hover:bg-[#29318A] border border-[#727BA0]/50 rounded-[4px] text-white/70 hover:text-white transition-colors"
                        title="בחר ממוצרים קיימים"
                        aria-label="בחר ממוצרים קיימים"
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M3 6h18M3 12h18M3 18h18" />
                        </svg>
                      </button>
                    )}
                  </div>
                  {pickerOpenIdx === idx && (
                    <>
                      <div
                        className="fixed inset-0 z-40"
                        onClick={() => setPickerOpenIdx(null)}
                      />
                      <div className="absolute z-50 top-full right-0 mt-[3px] w-[280px] max-w-[90vw] bg-[#0f1231] border border-[#727BA0] rounded-[8px] shadow-xl overflow-hidden">
                        <div className="p-[6px] border-b border-[#4C526B]/50">
                          <input
                            type="text"
                            value={pickerQuery}
                            onChange={(e) => setPickerQuery(e.target.value)}
                            placeholder="חיפוש מוצר..."
                            className="w-full h-[30px] bg-transparent border border-[#727BA0] rounded-[5px] px-[8px] text-white text-[12px] text-right outline-none focus:border-[#29318A]"
                            dir="rtl"
                            autoFocus
                          />
                        </div>
                        <div className="max-h-[260px] overflow-y-auto">
                          {(() => {
                            const q = pickerQuery.trim().toLowerCase();
                            const filtered = q
                              ? supplierItemsCache.filter(s => s.item_name.toLowerCase().includes(q))
                              : supplierItemsCache;
                            if (supplierItemsCache.length === 0) {
                              return (
                                <div className="text-center text-white/40 text-[12px] py-[14px]">
                                  אין מוצרים קיימים לספק זה
                                </div>
                              );
                            }
                            if (filtered.length === 0) {
                              return (
                                <div className="text-center text-white/40 text-[12px] py-[14px]">
                                  אין תוצאה ל-&quot;{pickerQuery}&quot;
                                </div>
                              );
                            }
                            return filtered.map((opt) => (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() => {
                                  setLineItems(prev => prev.map((item, i) => {
                                    if (i !== idx) return item;
                                    const newPrice = opt.current_price ?? item.unit_price;
                                    return {
                                      ...item,
                                      description: opt.item_name,
                                      unit_price: newPrice ?? undefined,
                                      matched_supplier_item_id: opt.id,
                                      previous_price: opt.current_price ?? undefined,
                                      price_change_pct: 0,
                                      is_new_item: false,
                                      total: calcLineTotal(item.quantity, newPrice ?? undefined, item.discount_amount, item.discount_type),
                                    };
                                  }));
                                  setPickerOpenIdx(null);
                                  setPickerQuery('');
                                }}
                                className="w-full text-right px-[10px] py-[7px] hover:bg-[#29318A]/40 border-b border-[#4C526B]/30 last:border-b-0 transition-colors"
                              >
                                <div className="text-white text-[12.5px] truncate">{opt.item_name}</div>
                                {opt.current_price != null && (
                                  <div className="text-white/50 text-[10.5px] ltr-num text-left">
                                    &#8362;{Number(opt.current_price).toFixed(2)}{opt.unit ? ` / ${opt.unit}` : ''}
                                  </div>
                                )}
                              </button>
                            ));
                          })()}
                        </div>
                      </div>
                    </>
                  )}
                </span>
                <span className="px-[1px]">
                  <input
                    type="number"
                    value={li.quantity ?? ''}
                    onChange={(e) => {
                      const qty = e.target.value === '' ? undefined : Number(e.target.value);
                      setLineItems(prev => prev.map((item, i) => i !== idx ? item : {
                        ...item,
                        quantity: qty,
                        total: calcLineTotal(qty, item.unit_price, item.discount_amount, item.discount_type),
                      }));
                    }}
                    className="w-full bg-transparent border border-[#727BA0]/50 rounded-[4px] text-center text-white ltr-num text-[12px] h-[28px] px-[2px] outline-none focus:border-[#29318A] [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                    dir="ltr"
                  />
                </span>
                <span className="px-[1px]">
                  <div className="relative">
                    <input
                      type="number"
                      step="0.01"
                      value={li.unit_price ?? ''}
                      onChange={(e) => {
                        const price = e.target.value === '' ? undefined : Number(e.target.value);
                        setLineItems(prev => prev.map((item, i) => {
                          if (i !== idx) return item;
                          // Recompute price_change_pct live when the user edits the unit price — so the
                          // inline ▲/▼ badge and the "התראות שינוי מחיר" banner stay in sync with the
                          // value the user just typed. Only recalculates when we have a matched
                          // supplier item with a previous_price to compare against.
                          const prev = item.previous_price;
                          let priceChangePct = item.price_change_pct;
                          if (prev != null && prev > 0 && price != null) {
                            const changePct = ((price - prev) / prev) * 100;
                            priceChangePct = Math.abs(changePct) < 0.01 ? 0 : changePct;
                          } else if (price == null) {
                            priceChangePct = undefined;
                          }
                          return {
                            ...item,
                            unit_price: price,
                            price_change_pct: priceChangePct,
                            total: calcLineTotal(item.quantity, price, item.discount_amount, item.discount_type),
                          };
                        }));
                      }}
                      className="w-full bg-transparent border border-[#727BA0]/50 rounded-[4px] text-center text-white ltr-num text-[12px] h-[28px] px-[2px] outline-none focus:border-[#29318A] [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                      dir="ltr"
                    />
                    {/* Always-rendered badge slot keeps the cell a stable 40px tall so toggling the badge doesn't jitter the row. */}
                    <span className="block h-[12px] leading-[12px] text-[9px] text-center">
                      {priceCheckDone && li.price_change_pct != null && li.price_change_pct !== 0 ? (
                        <span className={(li.price_change_pct || 0) > 0 ? 'text-[#F64E60]' : 'text-[#3CD856]'}>
                          {li.price_change_pct > 0 ? '▲' : '▼'}{Math.abs(li.price_change_pct).toFixed(1)}%
                        </span>
                      ) : priceCheckDone && li.is_new_item ? (
                        <span className="text-[#00D4FF]">חדש</span>
                      ) : ''}
                    </span>
                  </div>
                </span>
                <span className="px-[1px]">
                  <div className="flex items-center gap-[1px]">
                    <input
                      type="number"
                      step="0.01"
                      value={li.discount_amount ?? ''}
                      onChange={(e) => {
                        const disc = e.target.value === '' ? undefined : Number(e.target.value);
                        const dType = li.discount_type || 'percent'; // default: percent (most discounts are %)
                        setLineItems(prev => prev.map((item, i) => i !== idx ? item : {
                          ...item,
                          discount_amount: disc,
                          discount_type: dType,
                          total: calcLineTotal(item.quantity, item.unit_price, disc, dType),
                        }));
                      }}
                      className="w-[42px] bg-transparent border border-[#727BA0]/50 rounded-r-[4px] rounded-l-none text-center text-white ltr-num text-[12px] h-[28px] px-[1px] outline-none focus:border-[#29318A] [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                      dir="ltr"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const newType = (li.discount_type || 'percent') === 'amount' ? 'percent' : 'amount';
                        setLineItems(prev => prev.map((item, i) => i !== idx ? item : {
                          ...item,
                          discount_type: newType,
                          total: calcLineTotal(item.quantity, item.unit_price, item.discount_amount, newType),
                        }));
                      }}
                      className="h-[28px] w-[28px] flex items-center justify-center bg-[#29318A]/50 hover:bg-[#29318A] border border-[#727BA0]/50 rounded-l-[4px] rounded-r-none text-[10px] text-white/70 hover:text-white transition-colors flex-shrink-0"
                      title={`לחץ להחלפה: ${(li.discount_type || 'percent') === 'amount' ? '₪ → %' : '% → ₪'}`}
                    >
                      {(li.discount_type || 'percent') === 'amount' ? '₪' : '%'}
                    </button>
                  </div>
                </span>
                <span className="text-center text-white/70 ltr-num text-[12px]">&#8362;{li.total?.toFixed(2) || '0'}</span>
                <span className="text-center">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() => setLineItems(prev => prev.filter((_, i) => i !== idx))}
                    className="text-[#F64E60]/60 hover:text-[#F64E60] text-[14px] h-7 w-7"
                    title="הסר פריט"
                  >
                    &times;
                  </Button>
                </span>
              </div>
            ))}
            {/* Items total — display only, lets user verify amounts match */}
            {lineItems.length > 0 && (() => {
              const itemsTotal = lineItems.reduce((sum, li) => sum + (li.total || 0), 0);
              return (
                <div className="grid grid-cols-[1fr_50px_60px_75px_60px_28px] min-w-[320px] items-center border-t border-[#4C526B] py-[6px] px-[4px] gap-[2px]">
                  <span className="text-right text-white/70 text-[13px] font-medium">סה&quot;כ פריטים</span>
                  <span />
                  <span />
                  <span />
                  <span className="text-center text-white font-semibold ltr-num text-[13px]">&#8362;{itemsTotal.toFixed(2)}</span>
                  <span />
                </div>
              );
            })()}
            {/* "הנחה כללית" was here — now lives in its own block above the
                items panel so /ocr-business (which hides this whole table)
                still surfaces the discount input. */}
            {/* Add item button */}
            <Button
              type="button"
              variant="ghost"
              onClick={() => setLineItems(prev => [...prev, { description: '', quantity: 1, unit_price: 0, discount_amount: 0, discount_type: 'percent', total: 0 }])}
              className="w-full mt-[4px] text-[13px] text-[#00D4FF] hover:text-white hover:bg-[#29318A]/30 h-[32px] rounded-[6px] border border-dashed border-[#4C526B]/50"
            >
              + הוסף פריט
            </Button>
          </div>
        </div>
      )}

      {/* Notes */}
      <div className="flex flex-col gap-[5px]">
        <label className="text-[15px] font-medium text-white text-right">הערות למסמך</label>
        <div className="border border-[#727BA0] rounded-[10px] min-h-[100px]">
          <Textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="הערות למסמך..."
            className="w-full h-full min-h-[100px] bg-transparent text-white text-[16px] text-right rounded-[10px] border-none outline-none p-[10px] resize-none"
          />
        </div>
      </div>

      {/* Paid in Full Checkbox */}
      <div className="flex flex-col gap-[3px]" dir="rtl">
        <Button
          type="button"
          variant="ghost"
          onClick={() => {
            const newVal = !isPaid;
            setIsPaid(newVal);
            if (newVal) {
              const selectedSupplier = suppliers.find(s => s.id === supplierId);
              const defaultMethod = normalizeSupplierDefaultMethod(selectedSupplier?.default_payment_method);
              const defaultCardId = selectedSupplier?.default_credit_card_id || '';
              const supplierTerms = selectedSupplier?.payment_terms_days ?? null;
              const smartDate = defaultMethod
                ? getSmartPaymentDate(defaultMethod, documentDate, defaultCardId || undefined, supplierTerms)
                : new Date().toISOString().split('T')[0];
              setInlinePaymentDate(smartDate);
              if (defaultMethod) setInlinePaymentMethod(defaultMethod);
              // Round to 2 decimals before pushing into the payment-method
              // input — totalWithVat is a float sum that picks up noise like
              // 2724.5599999999999 when the user typed the total directly and
              // we back-derived amountBeforeVat from it. Without the round the
              // payment fields render with 10+ digits after the dot.
              const roundedTotal = Math.round(totalWithVat * 100) / 100;
              const amount = roundedTotal > 0 ? roundedTotal.toFixed(2) : '';
              setInlinePaymentMethods([{
                id: 1,
                method: defaultMethod,
                amount,
                installments: '1',
                checkNumber: '',
                creditCardId: defaultCardId,
                customInstallments: amount ? generateInstallments(1, roundedTotal, smartDate) : [],
              }]);
              if (!inlinePaymentReference.trim() && documentNumber.trim()) {
                setInlinePaymentReference(documentNumber.trim());
              }
            }
          }}
          className="flex items-center gap-[3px] min-h-[35px]"
        >
          <svg width="21" height="21" viewBox="0 0 32 32" fill="none" className="text-[#979797]">
            {isPaid ? (
              <>
                <rect x="4" y="4" width="24" height="24" rx="2" stroke="currentColor" strokeWidth="2" fill="currentColor" />
                <path d="M10 16L14 20L22 12" stroke="#0F1535" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </>
            ) : (
              <rect x="4" y="4" width="24" height="24" rx="2" stroke="currentColor" strokeWidth="2" />
            )}
          </svg>
          <span className="text-[15px] font-medium text-white">התעודה שולמה במלואה</span>
        </Button>

        <Button
          type="button"
          variant="ghost"
          onClick={() => setIsDisputed(!isDisputed)}
          className="flex items-center gap-[3px] min-h-[35px]"
        >
          <svg width="21" height="21" viewBox="0 0 32 32" fill="none" className={isDisputed ? 'text-[#F59E0B]' : 'text-[#979797]'}>
            {isDisputed ? (
              <>
                <rect x="4" y="4" width="24" height="24" rx="2" stroke="currentColor" strokeWidth="2" fill="currentColor" />
                <path d="M10 16L14 20L22 12" stroke="#0F1535" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </>
            ) : (
              <rect x="4" y="4" width="24" height="24" rx="2" stroke="currentColor" strokeWidth="2" />
            )}
          </svg>
          <span className="text-[15px] font-medium text-white">מסמך בבירור</span>
        </Button>

        {isDisputed && (
          <div className="flex flex-col gap-[8px] bg-[#F59E0B]/10 border border-[#F59E0B]/30 rounded-[10px] p-[10px]">
            <span className="text-[13px] font-medium text-[#F59E0B] text-right">סיבת הבירור:</span>
            <div className="flex flex-wrap gap-[6px]">
              {['מחיר שגוי', 'כמות לא תואמת', 'פריט חסר', 'חשבונית כפולה', 'סחורה לא התקבלה', 'חסר מספר הקצאה'].map((reason) => (
                <Button
                  key={reason}
                  type="button"
                  variant="ghost"
                  onClick={() => setDisputeReason(disputeReason === reason ? '' : reason)}
                  className={`h-[32px] px-[10px] rounded-[8px] text-[12px] font-medium transition-colors ${
                    disputeReason === reason
                      ? 'bg-[#F59E0B] text-[#0F1535] border border-[#F59E0B]'
                      : 'bg-transparent text-white/60 border border-[#727BA0] hover:border-[#F59E0B]/50'
                  }`}
                >
                  {reason}
                </Button>
              ))}
            </div>
            <Textarea
              placeholder="או כתוב סיבה אחרת..."
              value={!['מחיר שגוי', 'כמות לא תואמת', 'פריט חסר', 'חשבונית כפולה', 'סחורה לא התקבלה', 'חסר מספר הקצאה'].includes(disputeReason) ? disputeReason : ''}
              onChange={(e) => setDisputeReason(e.target.value)}
              className="w-full h-[60px] bg-transparent text-white text-[13px] text-right border border-[#727BA0] rounded-[8px] p-2 resize-none placeholder:text-white/30"
            />
          </div>
        )}

        {/* Payment Details Section - aligned with expenses page payment section */}
        {isPaid && (
          <div className="bg-[#0F1535] rounded-[10px] p-[25px_5px_5px] mt-[15px]">
            <h3 className="text-[18px] font-semibold text-white text-center mb-[20px]">הוספת הוצאה - קליטת תשלום</h3>

            <div className="flex flex-col gap-[15px]">
              {/* Payment Methods */}
              {renderPaymentMethodsSection(inlinePaymentMethods, setInlinePaymentMethods, inlinePaymentDate, setInlinePaymentDate, supplierId, inlinePaymentReference)}

              {/* Payment Date — hidden once installments table is shown (each row has its own date there) */}
              {inlinePaymentMethods.every(pm => pm.customInstallments.length === 0) && (
                <div className="flex flex-col gap-[3px]">
                  <label className="text-[15px] font-medium text-white text-right">תאריך תשלום</label>
                  <DatePickerField
                    value={inlinePaymentDate}
                    onChange={(val) => {
                      setInlinePaymentDate(val);
                      setInlinePaymentMethods(prev => prev.map(p => {
                        const numInstallments = parseInt(p.installments) || 1;
                        const totalAmount = parseFloat(p.amount.replace(/[^\d.-]/g, '')) || 0;
                        if (numInstallments >= 1 && totalAmount > 0) {
                          return { ...p, customInstallments: generateInstallments(numInstallments, totalAmount, val) };
                        }
                        return { ...p, customInstallments: [] };
                      }));
                    }}
                  />
                </div>
              )}

              {/* Payment Reference */}
              <div className="flex flex-col gap-[3px]">
                <label className="text-[15px] font-medium text-white text-right">אסמכתא</label>
                <div className="border border-[#727BA0] rounded-[10px] min-h-[50px]">
                  <Input
                    type="text"
                    placeholder="מספר אסמכתא..."
                    value={inlinePaymentReference}
                    onChange={(e) => setInlinePaymentReference(e.target.value)}
                    className="w-full h-[50px] bg-transparent text-[18px] text-white text-right focus:outline-none px-[10px] rounded-[10px]"
                  />
                </div>
              </div>

              {/* Payment Notes */}
              <div className="flex flex-col gap-[3px]">
                <label className="text-[15px] font-medium text-white text-right">הערות</label>
                <div className="border border-[#727BA0] rounded-[10px] min-h-[100px]">
                  <Textarea
                    value={inlinePaymentNotes}
                    onChange={(e) => setInlinePaymentNotes(e.target.value)}
                    placeholder="הערות..."
                    className="w-full h-[100px] bg-transparent text-[18px] text-white text-right focus:outline-none px-[10px] py-[10px] rounded-[10px] resize-none"
                  />
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  // Render Daily Entry tab form (רישום יומי)
  const renderDailyEntryForm = () => {
    if (dailyDataLoading) {
      return (
        <div className="flex items-center justify-center py-8">
          <div className="w-6 h-6 border-2 border-white/30 border-t-white rounded-full animate-spin" />
          <span className="mr-2 text-[#7B91B0]">טוען נתונים...</span>
        </div>
      );
    }

    const handleDailyPearlaChange = (field: string, value: string) => {
      setDailyPearlaData(prev => ({ ...prev, [field]: value }));
    };

    return (
      <div className="flex flex-col gap-4">
        {/* תאריך */}
        <div className="flex flex-col gap-[3px]">
          <label className="text-white text-[15px] font-medium text-right">תאריך</label>
          <DatePickerField
            value={dailyEntryDate}
            onChange={(val) => {
              setDailyEntryDate(val);
              checkDailyEntryDate(val);
            }}
            buttonClassName={dailyDateWarning ? 'border-[#FFA500]' : undefined}
          />
          {dailyDateWarning && <span className="text-[12px] text-[#FFA500] text-right mt-[3px]">{dailyDateWarning}</span>}
        </div>

        {/* יום חלקי/יום מלא */}
        <div className="flex flex-col gap-[3px]">
          <label className="text-white text-[15px] font-medium text-right">יום חלקי/יום מלא</label>
          <Input
            type="number"
            inputMode="decimal"
            step="0.1"
            min="0"
            max="1"
            value={dailyDayFactor}
            onChange={(e) => {
              const val = parseFloat(e.target.value);
              if (e.target.value === '' || (val >= 0 && val <= 1)) {
                setDailyDayFactor(e.target.value);
              }
            }}
            className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
          />
        </div>

        {isPearla ? (
          <>
            {/* Pearla-specific fields */}
            <div className="flex flex-col gap-[3px]">
              <label className="text-white text-[15px] font-medium text-right">כמות מנות</label>
              <Input
                type="number"
                inputMode="decimal"
                value={dailyPearlaData.portions_count}
                onChange={(e) => handleDailyPearlaChange('portions_count', e.target.value)}
                className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
              />
            </div>

            <div className="flex flex-col gap-[3px]">
              <label className="text-white text-[15px] font-medium text-right">תוספת הגשה בש&quot;ח</label>
              <Input
                type="tel"
                inputMode="numeric"
                value={dailyPearlaData.serving_supplement}
                onChange={(e) => handleDailyPearlaChange('serving_supplement', e.target.value)}
                className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
              />
            </div>

            <div className="flex flex-col gap-[3px]">
              <label className="text-white text-[15px] font-medium text-right">סה&quot;כ הכנסות אקסטרות</label>
              <Input
                type="number"
                inputMode="decimal"
                value={dailyPearlaData.extras_income}
                onChange={(e) => handleDailyPearlaChange('extras_income', e.target.value)}
                className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
              />
            </div>

            <div className="flex flex-col gap-[3px]">
              <label className="text-white text-[15px] font-medium text-right">סה&quot;כ עלות עובדים שכירים</label>
              <Input
                type="number"
                inputMode="decimal"
                value={dailyPearlaData.salaried_labor_cost}
                onChange={(e) => handleDailyPearlaChange('salaried_labor_cost', e.target.value)}
                className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
              />
            </div>

            <div className="flex flex-col gap-[3px]">
              <label className="text-white text-[15px] font-medium text-right">סה&quot;כ עלות עובדי כ&quot;א</label>
              <Input
                type="number"
                inputMode="decimal"
                value={dailyPearlaData.manpower_labor_cost}
                onChange={(e) => handleDailyPearlaChange('manpower_labor_cost', e.target.value)}
                className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
              />
            </div>
          </>
        ) : (
          <>
            {/* Regular business fields */}
            <div className="flex flex-col gap-[3px]">
              <label className="text-white text-[15px] font-medium text-right">סה&quot;כ קופה</label>
              <Input
                type="number"
                inputMode="decimal"
                placeholder="0"
                value={dailyTotalRegister}
                onChange={(e) => setDailyTotalRegister(e.target.value)}
                className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
              />
            </div>

            {/* מקורות הכנסה */}
            {dailyIncomeSources.length > 0 && (
              <div className="flex flex-col gap-4 mt-2">
                <div className="text-[#7B91B0] border-b border-[#4C526B] pb-2 text-right"><span className="font-medium">מקורות הכנסה</span></div>
                {dailyIncomeSources.map((source) => (
                  <div key={source.id} className="flex flex-col gap-3">
                    <div className="flex flex-col gap-[3px]">
                      <label className="text-white text-[15px] font-medium text-right">סה&quot;כ {source.name}</label>
                      <Input
                        type="number"
                        inputMode="decimal"
                        placeholder="0"
                        value={dailyIncomeData[source.id]?.amount || ''}
                        onChange={(e) => setDailyIncomeData(prev => ({ ...prev, [source.id]: { ...prev[source.id], amount: e.target.value } }))}
                        className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
                      />
                    </div>
                    <div className="flex flex-col gap-[3px]">
                      <label className="text-white text-[15px] font-medium text-right">כמות הזמנות {source.name}</label>
                      <Input
                        type="number"
                        inputMode="numeric"
                        placeholder="0"
                        value={dailyIncomeData[source.id]?.orders_count || ''}
                        onChange={(e) => setDailyIncomeData(prev => ({ ...prev, [source.id]: { ...prev[source.id], orders_count: e.target.value } }))}
                        className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* תקבולים */}
            {dailyReceiptTypes.length > 0 && (
              <div className="flex flex-col gap-4 mt-2">
                <div className="text-[#7B91B0] border-b border-[#4C526B] pb-2 text-right"><span className="font-medium">תקבולים</span></div>
                {dailyReceiptTypes.map((receipt) => (
                  <div key={receipt.id} className="flex flex-col gap-[3px]">
                    <label className="text-white text-[15px] font-medium text-right">{receipt.name}</label>
                    <Input
                      type="number"
                      inputMode="decimal"
                      placeholder="0"
                      value={dailyReceiptData[receipt.id] || ''}
                      onChange={(e) => setDailyReceiptData(prev => ({ ...prev, [receipt.id]: e.target.value }))}
                      className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
                    />
                  </div>
                ))}
              </div>
            )}

            {/* פרמטרים נוספים */}
            {dailyCustomParameters.length > 0 && (
              <div className="flex flex-col gap-4 mt-2">
                <div className="text-[#7B91B0] border-b border-[#4C526B] pb-2 text-right"><span className="font-medium">פרמטרים נוספים</span></div>
                {dailyCustomParameters.map((param) => (
                  <div key={param.id} className="flex flex-col gap-[3px]">
                    <label className="text-white text-[15px] font-medium text-right">{param.name}</label>
                    <Input
                      type="number"
                      inputMode="decimal"
                      placeholder="0"
                      value={dailyParameterData[param.id] || ''}
                      onChange={(e) => setDailyParameterData(prev => ({ ...prev, [param.id]: e.target.value }))}
                      className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
                    />
                  </div>
                ))}
              </div>
            )}

            {/* עלויות עובדים */}
            <div className="flex flex-col gap-[3px]">
              <label className="text-white text-[15px] font-medium text-right">סה&quot;כ עלות עובדים יומית</label>
              <Input
                type="number"
                inputMode="decimal"
                placeholder="0"
                value={dailyLaborCost}
                onChange={(e) => setDailyLaborCost(e.target.value)}
                className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
              />
            </div>

            <div className="flex flex-col gap-[3px]">
              <label className="text-white text-[15px] font-medium text-right">כמות שעות עובדים</label>
              <Input
                type="number"
                inputMode="decimal"
                placeholder="0"
                value={dailyLaborHours}
                onChange={(e) => setDailyLaborHours(e.target.value)}
                className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
              />
            </div>

            <div className="flex flex-col gap-[3px]">
              <label className="text-white text-[15px] font-medium text-right">זיכויים+ביטולים+הנחות ב-₪</label>
              <Input
                type="number"
                inputMode="decimal"
                placeholder="0"
                value={dailyDiscounts}
                onChange={(e) => setDailyDiscounts(e.target.value)}
                className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
              />
            </div>

            {/* מוצרים מנוהלים */}
            {dailyManagedProducts.length > 0 && (
              <div className="flex flex-col gap-4 mt-2">
                <div className="text-[#7B91B0] border-b border-[#4C526B] pb-2 text-right"><span className="font-medium">מוצרים מנוהלים</span></div>
                {dailyManagedProducts.map((product) => (
                  <div key={product.id} className="border border-[#727BA0] rounded-[10px] p-4 flex flex-col gap-3">
                    <div className="text-white font-medium text-right"><span>{product.name}</span></div>
                    <div className="flex flex-col gap-[3px]">
                      <label className="text-white text-[15px] font-medium text-right">מלאי פתיחה ({product.unit})</label>
                      <Input
                        type="number"
                        inputMode="decimal"
                        placeholder="0"
                        value={dailyProductUsage[product.id]?.opening_stock || ''}
                        onChange={(e) => setDailyProductUsage(prev => ({ ...prev, [product.id]: { ...prev[product.id], opening_stock: e.target.value } }))}
                        className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
                      />
                    </div>
                    <div className="flex flex-col gap-[3px]">
                      <label className="text-white text-[15px] font-medium text-right">כמה {product.unit} {product.name} קיבלנו היום?</label>
                      <Input
                        type="number"
                        inputMode="decimal"
                        placeholder="0"
                        value={dailyProductUsage[product.id]?.received_quantity || ''}
                        onChange={(e) => setDailyProductUsage(prev => ({ ...prev, [product.id]: { ...prev[product.id], received_quantity: e.target.value } }))}
                        className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
                      />
                    </div>
                    <div className="flex flex-col gap-[3px]">
                      <label className="text-white text-[15px] font-medium text-right">כמה {product.unit} {product.name} נשאר?</label>
                      <Input
                        type="number"
                        inputMode="decimal"
                        placeholder="0"
                        value={dailyProductUsage[product.id]?.closing_stock || ''}
                        onChange={(e) => setDailyProductUsage(prev => ({ ...prev, [product.id]: { ...prev[product.id], closing_stock: e.target.value } }))}
                        className="w-full h-[50px] bg-transparent border border-[#727BA0] text-white text-right rounded-[10px] px-[10px]"
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    );
  };

  // Render Payment tab form (aligned with payments page new payment form)
  const renderPaymentForm = () => (
    <div className="flex flex-col gap-[15px]">
      {/* Attach this scan to an EXISTING payment (no new payment created).
          For documents that just need their image filed onto a payment that's
          already in the system. */}
      {onAttachToExistingPayment && (
        <button
          type="button"
          onClick={() => { setAttachPaymentSearch(''); setShowPaymentAttachPicker(true); }}
          className="flex flex-row-reverse items-center justify-center gap-[8px] w-full h-[44px] rounded-[8px] border border-dashed border-[#727BA0] bg-[#29318A]/15 text-white text-[14px] font-medium hover:bg-[#29318A]/30 hover:border-[#9aa3c8] transition-colors"
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
          צרף מסמך זה לתשלום קיים
        </button>
      )}

      {/* Payment Date */}
      <div className="flex flex-col gap-[5px]">
        <label className="text-[16px] font-medium text-white text-right">תאריך קבלה</label>
        <DatePickerField
          value={paymentTabDate}
          onChange={(val) => setPaymentTabDate(val)}
        />
      </div>

      {/* Expense Type */}
      <div className="flex flex-col gap-[3px]">
        <label className="text-[16px] font-medium text-white text-right">סוג הוצאה</label>
        <div dir="rtl" className="flex items-start gap-[20px] flex-wrap">
          {([
            { key: 'all' as const, label: 'הכל' },
            { key: 'purchases' as const, label: 'קניות סחורה' },
            { key: 'expenses' as const, label: 'הוצאות שוטפות' },
            { key: 'employees' as const, label: 'עלות עובדים' },
          ]).map(({ key, label }) => (
            <Button
              key={key}
              type="button"
              variant="ghost"
              onClick={() => setPaymentTabExpenseType(key)}
              className="flex flex-row-reverse items-center gap-[3px] cursor-pointer"
            >
              <span className={`text-[16px] font-semibold ${paymentTabExpenseType === key ? 'text-white' : 'text-[#979797]'}`}>
                {label}
              </span>
              <svg width="16" height="16" viewBox="0 0 32 32" fill="none" className={paymentTabExpenseType === key ? 'text-white' : 'text-[#979797]'}>
                {paymentTabExpenseType === key ? (
                  <circle cx="16" cy="16" r="10" stroke="currentColor" strokeWidth="2" fill="currentColor" />
                ) : (
                  <circle cx="16" cy="16" r="10" stroke="currentColor" strokeWidth="2" />
                )}
              </svg>
            </Button>
          ))}
        </div>
      </div>

      {/* Supplier */}
      {document?.ocr_data?.supplier_name && !paymentTabSupplierId && (
        <div className="bg-[#29318A]/20 border border-[#29318A]/40 rounded-[8px] px-[10px] py-[6px]">
          <span className="text-[13px] text-[#00D4FF]">זוהה מ-OCR: </span>
          <span className="text-[13px] text-white font-medium">{document.ocr_data.supplier_name}</span>
        </div>
      )}
      <SupplierSearchSelect
        suppliers={suppliers}
        value={paymentTabSupplierId}
        onChange={(id) => {
          setPaymentTabSupplierId(id);
          const sup = suppliers.find(s => s.id === id);
          // Sync the payment-tab expense type filter with the supplier's
          // own classification (same reason as the invoice tab).
          if (sup?.expense_type) {
            const mapped: 'expenses' | 'purchases' | 'employees' | null =
              sup.expense_type === 'current_expenses' ? 'expenses' :
              sup.expense_type === 'goods_purchases' ? 'purchases' :
              sup.expense_type === 'employee_costs' ? 'employees' : null;
            if (mapped) setPaymentTabExpenseType(mapped);
          }
          if (sup?.default_payment_method && paymentMethods.length > 0 && !paymentMethods[0].method) {
            const defaultMethod = normalizeSupplierDefaultMethod(sup.default_payment_method);
            const defaultCardId = sup.default_credit_card_id || '';
            const smartDate = getSmartPaymentDate(defaultMethod, paymentTabDate, defaultCardId || undefined, sup.payment_terms_days ?? null);
            if (smartDate) setPaymentTabDate(smartDate);
            setPaymentMethods(prev => prev.map((pm, i) => i === 0 ? { ...pm, method: defaultMethod, creditCardId: defaultCardId } : pm));
          }
        }}
      />

      {/* Supplier Notes - show if selected supplier has notes */}
      {(() => {
        const sup = suppliers.find(s => s.id === paymentTabSupplierId);
        if (!sup?.notes || !sup.notes.trim()) return null;
        return (
          <div className="bg-[#FFA500]/10 border border-[#FFA500]/40 rounded-[8px] px-[10px] py-[8px] flex items-start gap-[6px]">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#FFA500" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="flex-shrink-0 mt-[2px]">
              <circle cx="12" cy="12" r="10"/>
              <line x1="12" y1="8" x2="12" y2="12"/>
              <line x1="12" y1="16" x2="12.01" y2="16"/>
            </svg>
            <span className="text-[13px] text-white/90 text-right leading-[1.4] whitespace-pre-wrap">{sup.notes}</span>
          </div>
        );
      })()}

      {/* Open invoices to link payment to — grouped by month */}
      {paymentTabSupplierId && (
        <div className="flex flex-col gap-[10px] border border-[#727BA0] rounded-[10px] p-[10px]">
          {/* Label on the right (DOM order first inside dir="rtl"),
              selection summary + partial-payment button on the left. */}
          <div className="flex items-center justify-between gap-[8px]">
            <label className="text-[15px] font-medium text-white">
              חשבוניות פתוחות ({paymentOpenInvoices.length})
            </label>
            <div className="flex items-center gap-[10px]">
              <span className="text-[13px] text-white/60 ltr-num">
                {paymentSelectedInvoiceIds.size > 0 && (
                  <>נבחרו {paymentSelectedInvoiceIds.size} - &#8362;{paymentSelectedInvoicesTotal.toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</>
                )}
              </span>
              <button
                type="button"
                disabled={paymentSelectedInvoiceIds.size === 0}
                onClick={() => setShowPartialModal(true)}
                className="text-[12px] px-[10px] py-[5px] rounded-[8px] bg-[#FFC107]/15 text-[#FFC107] border border-[#FFC107]/40 disabled:opacity-40"
              >
                תשלום חלקי
              </button>
            </div>
          </div>

          <PartialPaymentModal
            open={showPartialModal}
            onClose={() => setShowPartialModal(false)}
            initialAmount={paymentSelectedInvoicesTotal}
            invoices={paymentOpenInvoices
              .filter((i) => paymentSelectedInvoiceIds.has(i.id))
              .map<PartialModalInvoice>((i) => ({
                id: i.id,
                invoice_number: i.invoice_number,
                invoice_date: i.invoice_date,
                total_amount: i.total_amount,
                balance: i.total_amount - (i.amount_paid || 0),
              }))}
            onConfirm={({ paymentAmount, selectedInvoiceIds }) => {
              setPaymentSelectedInvoiceIds(new Set(selectedInvoiceIds));
              setIsPartialPayment(true);
              setPaymentMethods((prev) =>
                prev.map((pm, i) => (i === 0 ? { ...pm, amount: paymentAmount.toFixed(2) } : pm))
              );
              setShowPartialModal(false);
            }}
          />

          <OpenInvoiceEditModal
            open={!!editingOpenInvoice}
            invoice={editingOpenInvoice}
            onClose={() => setEditingOpenInvoice(null)}
            onSave={saveOpenInvoiceEdit}
          />

          {paymentIsLoadingInvoices ? (
            <div className="flex justify-center py-[15px]">
              <svg className="animate-spin w-5 h-5 text-white/40" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" strokeDasharray="30 70" strokeLinecap="round"/></svg>
            </div>
          ) : paymentOpenInvoices.length === 0 ? (
            <p className="text-[12px] text-white/40 text-center py-[10px]">אין חשבוניות פתוחות לספק זה</p>
          ) : (
            <div className="flex flex-col gap-[6px] max-h-[360px] overflow-y-auto">
              {groupByMonth(paymentOpenInvoices, 'invoice_date').map(([monthKey, monthInvs]) => {
                const isExpanded = paymentExpandedMonths.has(monthKey);
                const monthTotal = monthInvs.reduce((s, i) => s + i.total_amount, 0);
                const monthIds = monthInvs.filter(i => i.status !== 'clarification').map(i => i.id);
                const monthAllSelected = monthIds.length > 0 && monthIds.every(id => paymentSelectedInvoiceIds.has(id));
                const monthSomeSelected = monthIds.some(id => paymentSelectedInvoiceIds.has(id));
                return (
                  <div key={monthKey} className="flex flex-col gap-[4px]">
                    {/* Month header */}
                    <button
                      type="button"
                      onClick={() => setPaymentExpandedMonths(prev => {
                        const next = new Set(prev);
                        if (next.has(monthKey)) next.delete(monthKey); else next.add(monthKey);
                        return next;
                      })}
                      className={`flex items-center justify-between p-[8px_10px] rounded-[8px] border ${monthSomeSelected ? 'bg-[#29318A]/20 border-[#29318A]' : 'bg-[#1a1f42] border-[#4C526B]/50'} hover:border-white/30 transition-colors`}
                    >
                      <div className="flex items-center gap-[8px]">
                        <span className="text-[13px] text-white/80 font-semibold ltr-num">
                          &#8362;{monthTotal.toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </span>
                        <span className="text-[11px] text-white/40">({monthInvs.length})</span>
                      </div>
                      <div className="flex items-center gap-[8px]">
                        <span className="text-[14px] text-white font-medium">{getMonthYearLabel(monthKey)}</span>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" className={`text-white/60 transition-transform ${isExpanded ? 'rotate-180' : ''}`}>
                          <path d="M6 9L12 15L18 9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                        </svg>
                      </div>
                    </button>

                    {/* Month items */}
                    {isExpanded && (
                      <div className="flex flex-col gap-[4px] pr-[6px]">
                        {monthIds.length > 0 && (
                          <Button
                            type="button"
                            variant="ghost"
                            onClick={() => {
                              setPaymentSelectedInvoiceIds(prev => {
                                const next = new Set(prev);
                                if (monthAllSelected) {
                                  monthIds.forEach(id => next.delete(id));
                                } else {
                                  monthIds.forEach(id => next.add(id));
                                }
                                return next;
                              });
                            }}
                            className="text-[12px] text-[#0075FF] hover:text-[#00D4FF] transition-colors self-start"
                          >
                            {monthAllSelected ? 'בטל הכל בחודש' : 'בחר הכל בחודש'}
                          </Button>
                        )}
                        {monthInvs.map(inv => {
                          const isSelected = paymentSelectedInvoiceIds.has(inv.id);
                          const disabled = inv.status === 'clarification';
                          // Reason can live in either clarification_reason (new flow) or notes (legacy /expenses).
                          const reasonText = disabled
                            ? ((inv.clarification_reason && inv.clarification_reason.trim())
                                || (inv.notes && inv.notes.trim())
                                || null)
                            : null;
                          // Outer card framing — single rounded container that holds the row, the dispute
                          // notice, and the status changer. Avoids the previous "stacked-floating-pieces" look.
                          const outerClasses = disabled
                            ? 'rounded-[10px] border border-[#F59E0B]/40 bg-[#1a1f42] overflow-hidden'
                            : isSelected
                              ? 'rounded-[10px] border border-[#29318A] bg-[#29318A]/30 overflow-hidden'
                              : 'rounded-[10px] border border-[#727BA0]/40 bg-[#1a1f42] hover:border-white/20 overflow-hidden';
                          return (
                            <div key={inv.id} className={`flex flex-col ${outerClasses}`}>
                              {/* Row = selection button + a document-preview button.
                                  The preview button lives OUTSIDE the selection button
                                  (buttons can't nest) and sits at the row's left edge
                                  (last DOM child in RTL). */}
                              <div className="flex items-stretch">
                              <button
                                type="button"
                                disabled={disabled}
                                onClick={() => {
                                  if (disabled) return;
                                  setPaymentSelectedInvoiceIds(prev => {
                                    const next = new Set(prev);
                                    if (next.has(inv.id)) next.delete(inv.id); else next.add(inv.id);
                                    return next;
                                  });
                                }}
                                className={`flex-1 min-w-0 flex items-center justify-between p-[10px] transition-colors ${
                                  disabled ? 'opacity-70 cursor-not-allowed' : 'cursor-pointer hover:bg-white/[0.03]'
                                }`}
                              >
                                <div className="flex items-center gap-[8px]">
                                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" className={isSelected ? 'text-[#3CD856]' : disabled ? 'text-[#F59E0B]/40' : 'text-white/30'}>
                                    {isSelected ? (
                                      <><rect x="3" y="3" width="18" height="18" rx="3" stroke="currentColor" strokeWidth="2" fill="currentColor"/><path d="M8 12l3 3 5-5" stroke="#0F1535" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></>
                                    ) : (
                                      <rect x="3" y="3" width="18" height="18" rx="3" stroke="currentColor" strokeWidth="2"/>
                                    )}
                                  </svg>
                                  <span className="text-[14px] text-white font-medium ltr-num">
                                    &#8362;{inv.total_amount.toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                  </span>
                                  {inv.status === 'partial' && (
                                    <span className="text-[10px] text-[#FFC107] ltr-num">
                                      תשלום חלקי · נותר &#8362;{(inv.total_amount - (inv.amount_paid || 0)).toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                    </span>
                                  )}
                                </div>
                                <div className="flex flex-col items-end">
                                  <span className="text-[14px] text-white">{inv.invoice_number || '(ללא מספר)'}</span>
                                  <span className="text-[11px] text-white/50">
                                    {inv.invoice_date ? new Date(inv.invoice_date + 'T00:00:00').toLocaleDateString('he-IL', { day: '2-digit', month: '2-digit', year: 'numeric' }) : ''}
                                  </span>
                                </div>
                              </button>
                              {inv.attachment_urls.length > 0 && (
                                <button
                                  type="button"
                                  title={inv.attachment_urls.length > 1 ? `צפייה במסמך (${inv.attachment_urls.length} דפים)` : 'צפייה במסמך'}
                                  aria-label="צפייה במסמך"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    const url = inv.attachment_urls[0];
                                    // PDFs open in a new tab (the inline lightbox is <img>-only);
                                    // images use the existing full-screen preview overlay.
                                    if (isPdfUrl(url)) {
                                      window.open(url, '_blank', 'noopener,noreferrer');
                                    } else {
                                      setMergePreviewUrl(url);
                                    }
                                  }}
                                  className="relative flex-shrink-0 px-[10px] flex items-center justify-center text-white/50 hover:text-white hover:bg-white/[0.06] transition-colors border-s border-white/[0.06]"
                                >
                                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
                                    <circle cx="8.5" cy="8.5" r="1.5"/>
                                    <polyline points="21 15 16 10 5 21"/>
                                  </svg>
                                  {inv.attachment_urls.length > 1 && (
                                    <span className="absolute top-[4px] end-[2px] min-w-[14px] h-[14px] px-[3px] rounded-full bg-[#29318A] text-white text-[9px] font-bold flex items-center justify-center ltr-num leading-none">
                                      {inv.attachment_urls.length}
                                    </span>
                                  )}
                                </button>
                              )}
                              </div>

                              {disabled && (
                                <div className="flex items-start gap-[8px] px-[10px] py-[8px] bg-[#F59E0B]/10 border-t border-[#F59E0B]/25" dir="rtl">
                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" className="text-[#F59E0B] flex-shrink-0 mt-[2px]">
                                    <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2"/>
                                    <line x1="12" y1="8" x2="12" y2="12" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
                                    <line x1="12" y1="16" x2="12.01" y2="16" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
                                  </svg>
                                  <div className="flex flex-col gap-[2px] flex-1 text-right min-w-0">
                                    <span className="text-[11px] font-semibold text-[#F59E0B]">בבירור - לא ניתן לתשלום</span>
                                    <span className="text-[11px] text-white/80 leading-[1.4] break-words">
                                      {reasonText
                                        ? <><span className="text-white/50">סיבה: </span>{reasonText}</>
                                        : <span className="text-white/40 italic">לא צוינה סיבה</span>}
                                    </span>
                                  </div>
                                </div>
                              )}

                              {/* Edit action — same pencil as /expenses, on every row, anchored to
                                  the bottom of the card with a soft divider so it reads as a
                                  meta-action rather than a floating control. Opens the quick-edit
                                  popup (date / number / total / status) so a wrong document can be
                                  fixed without leaving the payment flow. */}
                              <button
                                type="button"
                                title="עריכת מסמך"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setEditingOpenInvoice(inv);
                                }}
                                className="w-full flex items-center justify-between gap-[8px] px-[10px] py-[6px] border-t border-white/[0.06] bg-white/[0.02] hover:bg-white/[0.06] transition-colors"
                                dir="rtl"
                              >
                                <span className="text-[11px] text-white/50">עריכת מסמך</span>
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="text-white/70">
                                  <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                                  <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                                </svg>
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Payment Methods Section */}
      {renderPaymentMethodsSection(paymentMethods, setPaymentMethods, paymentTabDate, setPaymentTabDate, paymentTabSupplierId, paymentTabReference)}

      {/* Reference (upload button removed — the receipt is already attached from OCR) */}
      <div className="flex flex-col gap-[3px]">
        <label className="text-[16px] font-medium text-white text-right">אסמכתא</label>
        <div className="border border-[#727BA0] rounded-[10px] min-h-[50px]">
          <Input
            type="text"
            value={paymentTabReference}
            onChange={(e) => setPaymentTabReference(e.target.value)}
            placeholder="מספר אסמכתא..."
            className="w-full h-[50px] bg-transparent text-[18px] text-white text-right focus:outline-none px-[10px] rounded-[10px]"
          />
        </div>
      </div>

      {/* Notes */}
      <div className="flex flex-col gap-[3px]">
        <label className="text-[16px] font-medium text-white text-right">הערות</label>
        <div className="border border-[#727BA0] rounded-[10px] min-h-[100px]">
          <Textarea
            value={paymentTabNotes}
            onChange={(e) => setPaymentTabNotes(e.target.value)}
            placeholder="הערות..."
            className="w-full h-[100px] bg-transparent text-[18px] text-white text-right focus:outline-none px-[10px] py-[10px] rounded-[10px] resize-none"
          />
        </div>
      </div>
    </div>
  );

  // Render Summary (מרכזת) tab - aligned with ConsolidatedInvoiceModal
  const renderSummaryForm = () => (
    <div className="flex flex-col gap-[15px]">
      {/* Coordinator Supplier Select */}
      <SupplierSearchSelect
        suppliers={coordinatorSuppliers}
        value={summarySupplierId}
        onChange={setSummarySupplierId}
        label="בחירת ספק מרכזת"
        disabled={!selectedBusinessId}
        emptyMessage={selectedBusinessId ? 'אין ספקי מרכזת' : undefined}
      />
      {selectedBusinessId && coordinatorSuppliers.length === 0 && (
        <p className="text-[12px] text-[#F64E60] text-right">
          אין ספקים מוגדרים כמרכזת. יש לסמן ספק כ&quot;מרכזת&quot; בהגדרות הספק.
        </p>
      )}

      {/* Supplier Notes - show if selected supplier has notes */}
      {(() => {
        const sup = coordinatorSuppliers.find(s => s.id === summarySupplierId)
          || suppliers.find(s => s.id === summarySupplierId);
        if (!sup?.notes || !sup.notes.trim()) return null;
        return (
          <div className="bg-[#FFA500]/10 border border-[#FFA500]/40 rounded-[8px] px-[10px] py-[8px] flex items-start gap-[6px]">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#FFA500" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="flex-shrink-0 mt-[2px]">
              <circle cx="12" cy="12" r="10"/>
              <line x1="12" y1="8" x2="12" y2="12"/>
              <line x1="12" y1="16" x2="12.01" y2="16"/>
            </svg>
            <span className="text-[13px] text-white/90 text-right leading-[1.4] whitespace-pre-wrap">{sup.notes}</span>
          </div>
        );
      })()}

      {/* Date Field */}
      <div className="flex flex-col gap-[5px]">
        <label className="text-[15px] font-medium text-white text-right">תאריך מרכזת</label>
        <DatePickerField
          value={summaryDate}
          onChange={(val) => setSummaryDate(val)}
        />
      </div>

      {/* Invoice Number */}
      <div className="flex flex-col gap-[5px]">
        <label className="text-[15px] font-medium text-white text-right">מספר חשבונית מרכזת</label>
        <div className="border border-[#727BA0] rounded-[10px] h-[50px]">
          <Input
            type="text"
            value={summaryInvoiceNumber}
            onChange={(e) => setSummaryInvoiceNumber(e.target.value)}
            placeholder="מספר חשבונית..."
            className="w-full h-full bg-transparent text-white text-[16px] text-center rounded-[10px] border-none outline-none px-[10px] placeholder:text-white/30"
          />
        </div>
      </div>

      {/* Total Amount */}
      <div className="flex flex-col gap-[5px]">
        <label className="text-[15px] font-medium text-white text-right">סכום כולל מע&quot;מ</label>
        <div className="border border-[#727BA0] rounded-[10px] h-[50px]">
          <Input
            type="text"
            inputMode="decimal"
            value={summaryTotalAmount}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setSummaryTotalAmount(e.target.value)}
            placeholder="0.00"
            className="w-full h-full bg-transparent text-white text-[16px] text-center rounded-[10px] border-none outline-none px-[10px] placeholder:text-white/30"
          />
        </div>
      </div>

      {/* Open Delivery Notes from DB */}
      <div className="flex flex-col gap-[10px] border border-[#727BA0] rounded-[10px] p-[10px]">
        <DeliveryNoteEditModal
          open={!!editingDeliveryNote}
          note={editingDeliveryNote}
          onClose={() => setEditingDeliveryNote(null)}
          onSave={saveDeliveryNoteEdit}
        />

        {/* Label on the right (RTL natural), action button on the left. */}
        <div className="flex items-center justify-between">
          <label className="text-[15px] font-medium text-white">תעודות משלוח פתוחות ({openDeliveryNotes.length})</label>
          {openDeliveryNotes.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                if (selectedDeliveryNoteIds.size === openDeliveryNotes.length) {
                  setSelectedDeliveryNoteIds(new Set());
                } else {
                  setSelectedDeliveryNoteIds(new Set(openDeliveryNotes.map(n => n.id)));
                }
              }}
              className="text-[13px] text-[#0075FF] hover:text-[#00D4FF] transition-colors"
            >
              {selectedDeliveryNoteIds.size === openDeliveryNotes.length ? 'בטל הכל' : 'בחר הכל'}
            </Button>
          )}
        </div>

        {isLoadingDeliveryNotes ? (
          <div className="flex justify-center py-[15px]">
            <svg className="animate-spin w-5 h-5 text-white/40" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" strokeDasharray="30 70" strokeLinecap="round"/></svg>
          </div>
        ) : !summarySupplierId ? (
          <p className="text-[12px] text-white/40 text-center py-[10px]">בחר ספק כדי לראות תעודות</p>
        ) : openDeliveryNotes.length === 0 ? (
          <p className="text-[12px] text-white/40 text-center py-[10px]">אין תעודות משלוח פתוחות לספק זה</p>
        ) : (
          <div className="flex flex-col gap-[6px] max-h-[360px] overflow-y-auto">
            {groupByMonth(openDeliveryNotes, 'delivery_date').map(([monthKey, monthNotes]) => {
              const isExpanded = summaryExpandedMonths.has(monthKey);
              const monthTotal = monthNotes.reduce((sum, n) => sum + n.total_amount, 0);
              const monthIds = monthNotes.map(n => n.id);
              const monthAllSelected = monthIds.length > 0 && monthIds.every(id => selectedDeliveryNoteIds.has(id));
              const monthSomeSelected = monthIds.some(id => selectedDeliveryNoteIds.has(id));
              return (
                <div key={monthKey} className="flex flex-col gap-[4px]">
                  {/* Month header */}
                  <button
                    type="button"
                    onClick={() => setSummaryExpandedMonths(prev => {
                      const next = new Set(prev);
                      if (next.has(monthKey)) next.delete(monthKey); else next.add(monthKey);
                      return next;
                    })}
                    className={`flex items-center justify-between p-[8px_10px] rounded-[8px] border ${monthSomeSelected ? 'bg-[#29318A]/20 border-[#29318A]' : 'bg-[#1a1f42] border-[#4C526B]/50'} hover:border-white/30 transition-colors`}
                  >
                    <div className="flex items-center gap-[8px]">
                      <span className="text-[13px] text-white/80 font-semibold ltr-num">
                        &#8362;{monthTotal.toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </span>
                      <span className="text-[11px] text-white/40">({monthNotes.length})</span>
                    </div>
                    <div className="flex items-center gap-[8px]">
                      <span className="text-[14px] text-white font-medium">{getMonthYearLabel(monthKey)}</span>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" className={`text-white/60 transition-transform ${isExpanded ? 'rotate-180' : ''}`}>
                        <path d="M6 9L12 15L18 9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                      </svg>
                    </div>
                  </button>

                  {/* Month items */}
                  {isExpanded && (
                    <div className="flex flex-col gap-[4px] pr-[6px]">
                      {/* Select all within month */}
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => {
                          setSelectedDeliveryNoteIds(prev => {
                            const next = new Set(prev);
                            if (monthAllSelected) {
                              monthIds.forEach(id => next.delete(id));
                            } else {
                              monthIds.forEach(id => next.add(id));
                            }
                            return next;
                          });
                        }}
                        className="text-[12px] text-[#0075FF] hover:text-[#00D4FF] transition-colors self-start"
                      >
                        {monthAllSelected ? 'בטל הכל בחודש' : 'בחר הכל בחודש'}
                      </Button>
                      {monthNotes.map(note => {
                        const isSelected = selectedDeliveryNoteIds.has(note.id);
                        return (
                          // Row = selection button + document-preview + quick-edit.
                          // The two action buttons live OUTSIDE the selection
                          // button (buttons can't nest) and sit at the row's left
                          // edge (last DOM children in RTL), same as the payment
                          // tab's open-invoices list.
                          <div
                            key={note.id}
                            className={`flex items-stretch rounded-[8px] overflow-hidden transition-colors ${isSelected ? 'bg-[#29318A]/40 border border-[#29318A]' : 'bg-[#1a1f42] border border-transparent hover:border-white/20'}`}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedDeliveryNoteIds(prev => {
                                  const next = new Set(prev);
                                  if (next.has(note.id)) next.delete(note.id); else next.add(note.id);
                                  return next;
                                });
                              }}
                              className="flex-1 min-w-0 flex items-center justify-between p-[10px] cursor-pointer hover:bg-white/[0.03] transition-colors"
                            >
                              <div className="flex items-center gap-[8px]">
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" className={isSelected ? 'text-[#3CD856]' : 'text-white/30'}>
                                  {isSelected ? (
                                    <><rect x="3" y="3" width="18" height="18" rx="3" stroke="currentColor" strokeWidth="2" fill="currentColor"/><path d="M8 12l3 3 5-5" stroke="#0F1535" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></>
                                  ) : (
                                    <rect x="3" y="3" width="18" height="18" rx="3" stroke="currentColor" strokeWidth="2"/>
                                  )}
                                </svg>
                                <span className="text-[14px] text-white font-medium ltr-num">
                                  &#8362;{note.total_amount.toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </span>
                              </div>
                              <div className="flex flex-col items-end min-w-0">
                                <span className="text-[14px] text-white truncate">{note.delivery_note_number}</span>
                                <span className="text-[11px] text-white/50">
                                  {note.delivery_date ? new Date(note.delivery_date + 'T00:00:00').toLocaleDateString('he-IL', { day: '2-digit', month: '2-digit', year: 'numeric' }) : ''}
                                </span>
                              </div>
                            </button>
                            {note.attachment_urls.length > 0 && (
                              <button
                                type="button"
                                title={note.attachment_urls.length > 1 ? `צפייה במסמך (${note.attachment_urls.length} דפים)` : 'צפייה במסמך'}
                                aria-label="צפייה במסמך"
                                onClick={() => {
                                  const url = note.attachment_urls[0];
                                  // PDFs open in a new tab (the inline lightbox is <img>-only);
                                  // images use the existing full-screen preview overlay.
                                  if (isPdfUrl(url)) {
                                    window.open(url, '_blank', 'noopener,noreferrer');
                                  } else {
                                    setMergePreviewUrl(url);
                                  }
                                }}
                                className="relative flex-shrink-0 px-[10px] flex items-center justify-center text-white/50 hover:text-white hover:bg-white/[0.06] transition-colors border-s border-white/[0.06]"
                              >
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                  <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
                                  <circle cx="8.5" cy="8.5" r="1.5"/>
                                  <polyline points="21 15 16 10 5 21"/>
                                </svg>
                                {note.attachment_urls.length > 1 && (
                                  <span className="absolute top-[4px] end-[2px] min-w-[14px] h-[14px] px-[3px] rounded-full bg-[#29318A] text-white text-[9px] font-bold flex items-center justify-center ltr-num leading-none">
                                    {note.attachment_urls.length}
                                  </span>
                                )}
                              </button>
                            )}
                            <button
                              type="button"
                              title="עריכת תעודה"
                              aria-label="עריכת תעודה"
                              onClick={() => setEditingDeliveryNote(note)}
                              className="flex-shrink-0 px-[10px] flex items-center justify-center text-white/50 hover:text-white hover:bg-white/[0.06] transition-colors border-s border-white/[0.06]"
                            >
                              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M12 20h9"/>
                                <path d="M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/>
                              </svg>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {selectedDeliveryNoteIds.size > 0 && (
          <div className="flex items-center justify-between bg-[#29318A]/20 rounded-[7px] p-[8px] border border-[#29318A]">
            <span className="text-[14px] text-white font-bold ltr-num">
              ₪{selectedDeliveryNotesTotal.toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </span>
            <span className="text-[13px] text-white/70">
              {selectedDeliveryNoteIds.size} תעודות נבחרו
            </span>
          </div>
        )}
      </div>

      {/* Manual Delivery Notes (legacy) */}
      <div className="flex flex-col gap-[10px] border border-[#727BA0] rounded-[10px] p-[10px]" style={{ display: openDeliveryNotes.length > 0 ? 'none' : undefined }}>
        {/* Label on the right, action button on the left (RTL natural). */}
        <div className="flex items-center justify-between">
          <label className="text-[15px] font-medium text-white">תעודות משלוח</label>
          <Button
            type="button"
            variant="ghost"
            onClick={() => setShowAddDeliveryNote(!showAddDeliveryNote)}
            className="text-[14px] text-[#0075FF] hover:text-[#00D4FF] transition-colors"
          >
            + הוספת תעודה
          </Button>
        </div>

        {/* Add Delivery Note Form */}
        {showAddDeliveryNote && (
          <div className="flex flex-col gap-[10px] bg-[#1a1f42] rounded-[8px] p-[10px]">
            <div className="grid grid-cols-2 gap-[10px]">
              <div className="flex flex-col gap-[3px]">
                <label className="text-[12px] text-white/60 text-right">מספר תעודה</label>
                <Input
                  type="text"
                  value={newDeliveryNote.delivery_note_number}
                  onChange={(e) => setNewDeliveryNote(prev => ({ ...prev, delivery_note_number: e.target.value }))}
                  placeholder="מספר..."
                  className="h-[40px] bg-[#0F1535] border border-[#727BA0] rounded-[8px] text-white text-[14px] text-center px-[8px] placeholder:text-white/30"
                />
              </div>
              <div className="flex flex-col gap-[3px]">
                <label className="text-[12px] text-white/60 text-right">תאריך</label>
                <DatePickerField
                  value={newDeliveryNote.delivery_date}
                  onChange={(val) => setNewDeliveryNote(prev => ({ ...prev, delivery_date: val }))}
                  className="h-[40px] rounded-[8px] text-[14px]"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-[10px]">
              <div className="flex flex-col gap-[3px]">
                <label className="text-[12px] text-white/60 text-right">סכום כולל</label>
                <Input
                  type="text"
                  inputMode="decimal"
                  value={newDeliveryNote.total_amount}
                  onChange={(e) => setNewDeliveryNote(prev => ({ ...prev, total_amount: e.target.value }))}
                  placeholder="0.00"
                  className="h-[40px] bg-[#0F1535] border border-[#727BA0] rounded-[8px] text-white text-[14px] text-center px-[8px] placeholder:text-white/30"
                />
              </div>
              <div className="flex flex-col gap-[3px]">
                <label className="text-[12px] text-white/60 text-right">הערה</label>
                <Input
                  type="text"
                  value={newDeliveryNote.notes}
                  onChange={(e) => setNewDeliveryNote(prev => ({ ...prev, notes: e.target.value }))}
                  placeholder="הערה..."
                  className="h-[40px] bg-[#0F1535] border border-[#727BA0] rounded-[8px] text-white text-[14px] text-center px-[8px] placeholder:text-white/30"
                />
              </div>
            </div>
            <div className="flex gap-[10px]">
              <Button
                type="button"
                variant="outline"
                onClick={() => setShowAddDeliveryNote(false)}
                className="flex-1 h-[36px] border border-white/30 rounded-[8px] text-white/60 text-[14px] hover:bg-white/5"
              >
                ביטול
              </Button>
              <Button
                type="button"
                onClick={handleAddDeliveryNote}
                className="flex-1 h-[36px] bg-[#3CD856] rounded-[8px] text-white text-[14px] font-medium hover:bg-[#34c04c]"
              >
                הוסף
              </Button>
            </div>
          </div>
        )}

        {/* Delivery Notes List */}
        {summaryDeliveryNotes.length > 0 && (
          <div className="flex flex-col gap-[8px]">
            {summaryDeliveryNotes.map((note, index) => (
              <div
                key={`dn-${note.delivery_note_number}-${note.delivery_date}`}
                className="flex items-center justify-between bg-[#1a1f42] rounded-[8px] p-[10px]"
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => handleRemoveDeliveryNote(index)}
                  className="text-[#F64E60] text-[18px] font-bold hover:opacity-80"
                >
                  &times;
                </Button>
                <div className="flex flex-col items-end flex-1 mr-[10px]">
                  <div className="flex items-center gap-[10px]">
                    <span className="text-[14px] text-white font-medium">
                      &#8362;{formatNumber(parseFloat(note.total_amount))}
                    </span>
                    <span className="text-[14px] text-white">{note.delivery_note_number}</span>
                  </div>
                  <span className="text-[12px] text-white/50">
                    {note.delivery_date ? new Date(note.delivery_date).toLocaleDateString('he-IL', { day: '2-digit', month: '2-digit', year: 'numeric' }) : ''}
                  </span>
                </div>
              </div>
            ))}

            {/* Total of delivery notes */}
            <div className="flex items-center justify-between pt-[8px] border-t border-white/10">
              <span className={`text-[14px] font-bold ${summaryTotalsMatch ? 'text-[#3CD856]' : 'text-[#F64E60]'}`}>
                &#8362;{formatNumber(summaryDeliveryNotesTotal)}
              </span>
              <span className="text-[14px] text-white/60">סה&quot;כ תעודות:</span>
            </div>
            {!summaryTotalsMatch && summaryTotalAmount && (
              <p className="text-[12px] text-[#F64E60] text-right">
                הפרש: &#8362;{formatNumber(Math.abs((parseFloat(summaryTotalAmount) || 0) - summaryDeliveryNotesTotal))}
              </p>
            )}
          </div>
        )}

        {summaryDeliveryNotes.length === 0 && !showAddDeliveryNote && (
          <p className="text-[12px] text-white/40 text-center py-[10px]">
            לא נוספו תעודות משלוח
          </p>
        )}
      </div>

      {/* Is Closed */}
      <div className="flex flex-col gap-[3px] border border-[#F64E60] rounded-[10px] p-[8px]">
        <label className="text-[15px] font-medium text-white text-right">האם נסגר?</label>
        <p className="text-[12px] text-white/50 text-right mb-[5px]">
          אם כן - החשבונית תעבור לממתינות לתשלום
        </p>
        <Select
          value={summaryIsClosed || "__none__"}
          onValueChange={(val) => setSummaryIsClosed(val === "__none__" ? "" : val)}
        >
          <SelectTrigger className="w-full h-[48px] bg-[#0F1535] text-[16px] text-center rounded-[10px] border-[#727BA0]">
            <SelectValue placeholder="כן/לא" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="yes">כן</SelectItem>
            <SelectItem value="no">לא</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {/* Notes */}
      <div className="flex flex-col gap-[5px]">
        <label className="text-[15px] font-medium text-white text-right">הערות</label>
        <div className="border border-[#727BA0] rounded-[10px]">
          <Textarea
            value={summaryNotes}
            onChange={(e) => setSummaryNotes(e.target.value)}
            placeholder="הערות..."
            rows={3}
            className="w-full min-h-[80px] bg-transparent text-white text-[16px] text-right rounded-[10px] border-none outline-none p-[10px] placeholder:text-white/30 resize-none"
          />
        </div>
      </div>
    </div>
  );

  if (!document) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-white/60 px-6">
        <svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          <line x1="16" y1="13" x2="8" y2="13" />
          <line x1="16" y1="17" x2="8" y2="17" />
          <polyline points="10 9 9 9 8 9" />
        </svg>
        <p className="mt-4 text-lg">בחר מסמך לעריכה</p>
        <p className="mt-1 text-sm">בחר מסמך מהתור בתחתית המסך</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full bg-[#0F1535] rounded-[10px] overflow-hidden">
      <ConfirmDialog />
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-3 bg-[#0F1535] border-b border-[#4C526B]">
        <h2 className="text-[18px] font-bold text-white">פרטי מסמך</h2>
      </div>

      {/* Rejection reason banner for archived documents */}
      {document.status === 'archived' && document.rejection_reason && (
        <div className="flex items-center gap-2 px-4 py-2.5 bg-[#EB5757]/15 border-b border-[#EB5757]/30" dir="rtl">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#EB5757" strokeWidth="2" className="shrink-0">
            <circle cx="12" cy="12" r="10" />
            <line x1="15" y1="9" x2="9" y2="15" />
            <line x1="9" y1="9" x2="15" y2="15" />
          </svg>
          <span className="text-[13px] text-[#EB5757] font-medium">סיבת דחיה: {document.rejection_reason}</span>
        </div>
      )}

      {/* OCR failed / no business warning */}
      {document && !document.business_id && (
        <div className="flex items-center gap-2 px-4 py-2.5 bg-[#FFA412]/15 border-b border-[#FFA412]/30" dir="rtl">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#FFA412" strokeWidth="2" className="shrink-0">
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
            <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
          </svg>
          <span className="text-[13px] text-[#FFA412] font-medium">לא זוהה עסק אוטומטית - בחר עסק ידנית</span>
        </div>
      )}

      {/* Business Selector */}
      <div className="px-4 py-2 bg-[#0F1535] border-b border-[#4C526B]" dir="rtl">
        <Select
          value={selectedBusinessId || "__none__"}
          onValueChange={(val) => onBusinessChange(val === "__none__" ? "" : val)}
        >
          <SelectTrigger className="w-full h-[42px] bg-[#0F1535] text-white text-[15px] text-center rounded-[10px] border-[#4C526B] font-medium">
            <SelectValue placeholder="בחר/י עסק..." />
          </SelectTrigger>
          <SelectContent>
            {businesses.map((business) => (
              <SelectItem key={business.id} value={business.id}>
                {business.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Document Type Tabs */}
      <div className="flex border-b border-[#4C526B]" dir="rtl">
        {DOCUMENT_TABS.map((tab) => (
          <Button
            key={tab.value}
            type="button"
            variant="ghost"
            onClick={() => { setActiveView('document'); setDocumentType(tab.value); }}
            className={`flex-1 py-[12px] text-[12px] font-medium transition-colors ${
              activeView === 'document' && documentType === tab.value
                ? 'text-white border-b-2 border-[#29318A] bg-[#29318A]/10'
                : 'text-white/50 border-b-2 border-transparent hover:text-white/70'
            }`}
          >
            {tab.label}
          </Button>
        ))}
        {/* "בדיקת כרטסת" — statement reconciliation tool, not a doc type. */}
        <Button
          type="button"
          variant="ghost"
          onClick={() => setActiveView('karteset_check')}
          className={`flex-1 py-[12px] text-[12px] font-medium transition-colors ${
            activeView === 'karteset_check'
              ? 'text-emerald-300 border-b-2 border-emerald-400 bg-emerald-500/10'
              : 'text-white/50 border-b-2 border-transparent hover:text-white/70'
          }`}
        >
          בדיקת כרטסת
        </Button>
      </div>

      {/* Merge documents section */}
      {document && onMergeDocuments && (
        <div className="px-4 py-2 border-b border-[#4C526B]" dir="rtl">
          <div className="flex items-center gap-2 flex-wrap">
            <Button
              type="button"
              onClick={() => {
                setMergeSelectedIds(new Set());
                setShowMergePicker(true);
              }}
              className="bg-[#29318A]/30 hover:bg-[#29318A]/50 text-white text-[12px] font-medium px-3 py-1.5 rounded-[7px] transition-colors h-auto"
            >
              + צרף עמודים נוספים
            </Button>
            {mergedDocuments.map((md) => {
              const isPdf = md.file_type === 'pdf' || md.image_url?.toLowerCase().endsWith('.pdf');
              const totalAmount = md.ocr_data?.total_amount;
              return (
                <span
                  key={md.id}
                  className="inline-flex items-center gap-1.5 bg-[#29318A]/20 border border-[#29318A]/40 text-white text-[11px] px-2 py-1 rounded-[6px]"
                >
                  {/* Click on the chip body opens a preview of the merged doc.
                      Critical for the user to verify what's actually attached
                      - earlier the chip showed only a filename and the file
                      contents were unreachable from the form. */}
                  <button
                    type="button"
                    onClick={() => {
                      if (isPdf && md.image_url) {
                        window.open(md.image_url, '_blank', 'noopener,noreferrer');
                      } else if (md.image_url) {
                        setMergePreviewUrl(md.image_url);
                      }
                    }}
                    className="flex items-center gap-1.5 hover:text-[#bc76ff] transition-colors"
                    title={isPdf ? "פתח PDF" : "צפה בתמונה"}
                  >
                    {/* Tiny thumbnail (image only — PDFs show an icon) */}
                    {isPdf ? (
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#818cf8" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
                    ) : md.image_url ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={md.image_url} alt="" className="w-[20px] h-[20px] object-cover rounded-[3px] border border-white/20" />
                    ) : null}
                    <span className="truncate max-w-[120px]">
                      {md.ocr_data?.supplier_name || md.original_filename || md.source_sender_name || md.id.slice(0, 8)}
                    </span>
                    {totalAmount != null && totalAmount > 0 && (
                      <span className="text-[#17DB4E] text-[10px] font-semibold ltr-num" dir="ltr">
                        ₪{totalAmount.toLocaleString('he-IL')}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => onMergeDocuments(mergedDocuments.filter(d => d.id !== md.id))}
                    className="text-white/50 hover:text-white pr-0.5 border-r border-white/10"
                    title="הסר מצירוף"
                  >
                    <X size={12} />
                  </button>
                </span>
              );
            })}
          </div>
          {/* Sum totals from merged docs — shown only when there's data and the
              user might want to combine. We deliberately DON'T auto-merge into
              amountBeforeVat to avoid confusion when the user attached pages
              of the SAME invoice (e.g. a multi-page scan) - adding them would
              double-count. The button gives the user explicit control. */}
          {mergedDocuments.some(md => md.ocr_data?.subtotal != null && md.ocr_data.subtotal !== 0) && (() => {
            const sumSubtotal = mergedDocuments.reduce((s, md) => s + (Number(md.ocr_data?.subtotal) || 0), 0);
            const currentSubtotal = parseFloat(amountBeforeVat) || 0;
            const combined = currentSubtotal + sumSubtotal;
            if (sumSubtotal === 0) return null;
            return (
              <div className="mt-2 flex items-center justify-between gap-2 bg-[#bc76ff]/10 border border-[#bc76ff]/30 rounded-[7px] px-3 py-2">
                <div className="flex flex-col text-right text-[11px] text-white/80 flex-1 min-w-0">
                  <span>
                    סכום במסמכים המצורפים: <span className="text-[#17DB4E] font-semibold ltr-num" dir="ltr">₪{sumSubtotal.toLocaleString('he-IL', { maximumFractionDigits: 2 })}</span>
                  </span>
                  <span className="text-white/40 text-[10px]">
                    אם זו אותה חשבונית בכמה עמודים - אל תוסיף. אם אלה חשבוניות שונות שאתה מאחד - לחץ &quot;חבר סכומים&quot;.
                  </span>
                </div>
                <Button
                  type="button"
                  onClick={() => { setAmountBeforeVat(String(combined.toFixed(2))); setTotalWithVatInput(''); }}
                  className="bg-[#bc76ff]/30 hover:bg-[#bc76ff]/50 text-white text-[11px] font-medium px-3 py-1 rounded-[6px] transition-colors h-auto whitespace-nowrap"
                >
                  חבר סכומים
                </Button>
              </div>
            );
          })()}
        </div>
      )}

      {/* Merge picker Sheet */}
      <Sheet open={showMergePicker} onOpenChange={setShowMergePicker}>
        <SheetContent side="right" className="w-full sm:max-w-full bg-[#0F1535] border-l border-[#4C526B] p-0 flex flex-col">
          <SheetHeader className="px-4 py-3 border-b border-[#4C526B]">
            <SheetTitle className="text-white text-[15px] text-right">בחר מסמכים לצירוף</SheetTitle>
          </SheetHeader>
          <div className="flex-1 overflow-y-auto p-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2 content-start" dir="rtl">
            {pendingDocuments.filter(d => d.id !== document?.id && !mergedDocuments.some(m => m.id === d.id) && (!document?.business_id || d.business_id === document.business_id)).length === 0 ? (
              <p className="text-white/50 text-[13px] text-center py-8">אין מסמכים ממתינים נוספים</p>
            ) : (
              pendingDocuments
                .filter(d => d.id !== document?.id && !mergedDocuments.some(m => m.id === d.id) && (!document?.business_id || d.business_id === document.business_id))
                .map((pd) => (
                  <label
                    key={pd.id}
                    className={`flex flex-col gap-2 p-2 rounded-[8px] cursor-pointer transition-colors ${
                      mergeSelectedIds.has(pd.id) ? 'bg-[#29318A]/30 border border-[#29318A]' : 'bg-[#1A1F3D] border border-[#727BA0]/50 hover:border-[#4C526B]'
                    }`}
                  >
                    {/* Top: checkbox + meta */}
                    <div className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        checked={mergeSelectedIds.has(pd.id)}
                        onChange={() => {
                          setMergeSelectedIds(prev => {
                            const next = new Set(prev);
                            if (next.has(pd.id)) next.delete(pd.id);
                            else next.add(pd.id);
                            return next;
                          });
                        }}
                        className="w-4 h-4 rounded accent-[#29318A] shrink-0 mt-1"
                      />
                      <div className="flex-1 min-w-0">
                        <p className="text-white text-[13px] truncate font-medium">
                          {pd.ocr_data?.supplier_name || pd.source_sender_name || pd.original_filename || 'מסמך'}
                        </p>
                        {pd.ocr_data?.total_amount != null && pd.ocr_data.total_amount > 0 && (
                          <p className="text-[#17DB4E] text-[12px] font-semibold ltr-num" dir="ltr">
                            ₪{pd.ocr_data.total_amount.toLocaleString('he-IL')}
                          </p>
                        )}
                        <p className="text-white/40 text-[10px]">
                          {new Date(pd.created_at).toLocaleDateString('he-IL')}
                          {pd.ocr_data?.document_number ? ` · ${pd.ocr_data.document_number}` : ''}
                        </p>
                      </div>
                    </div>

                    {/* Big preview */}
                    <div className="relative w-full h-[180px] rounded-[6px] overflow-hidden bg-[#0a0d1f] flex items-center justify-center group">
                      {pd.file_type === 'pdf' || pd.image_url?.toLowerCase().endsWith('.pdf') ? (
                        <a
                          href={pd.image_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          className="flex flex-col items-center gap-2 hover:opacity-80 transition-opacity"
                        >
                          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#818cf8" strokeWidth="1.5"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
                          <span className="text-[12px] text-indigo-400 font-bold">פתח PDF</span>
                        </a>
                      ) : (
                        <>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={pd.image_url} alt="" className="w-full h-full object-contain" />
                          <button
                            type="button"
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              if (pd.image_url) setMergePreviewUrl(pd.image_url);
                            }}
                            className="absolute inset-0 flex items-center justify-center bg-black/0 group-hover:bg-black/40 transition-colors"
                            title="הגדל"
                            aria-label="הגדל תמונה"
                          >
                            <span className="opacity-0 group-hover:opacity-100 transition-opacity bg-[#29318A] text-white text-[12px] font-medium px-3 py-1.5 rounded-[6px] flex items-center gap-1.5">
                              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/></svg>
                              הגדל
                            </span>
                          </button>
                        </>
                      )}
                    </div>
                  </label>
                ))
            )}
          </div>
          <div className="px-4 py-3 border-t border-[#4C526B]">
            <Button
              type="button"
              disabled={mergeSelectedIds.size === 0}
              onClick={() => {
                const selected = pendingDocuments.filter(d => mergeSelectedIds.has(d.id));
                onMergeDocuments?.([...mergedDocuments, ...selected]);
                setShowMergePicker(false);
              }}
              className="w-full h-[40px] bg-[#29318A] hover:bg-[#3D44A0] text-white text-[14px] font-medium rounded-[8px] transition-colors disabled:opacity-40"
            >
              צרף {mergeSelectedIds.size > 0 ? `(${mergeSelectedIds.size})` : ''}
            </Button>
          </div>

        </SheetContent>
      </Sheet>

      {/* "צרף לתשלום קיים" picker Sheet */}
      <Sheet open={showPaymentAttachPicker} onOpenChange={setShowPaymentAttachPicker}>
        <SheetContent side="right" className="w-full sm:max-w-[480px] bg-[#0F1535] border-l border-[#4C526B] p-0 flex flex-col">
          <SheetHeader className="px-4 py-3 border-b border-[#4C526B]">
            <SheetTitle className="text-white text-[15px] text-right">צרף לתשלום קיים</SheetTitle>
          </SheetHeader>
          <div className="px-4 py-3 border-b border-[#4C526B]">
            <input
              type="text"
              value={attachPaymentSearch}
              onChange={(e) => setAttachPaymentSearch(e.target.value)}
              placeholder="חיפוש לפי ספק / סכום / הערה"
              dir="rtl"
              className="w-full h-[38px] bg-[#29318A]/30 border border-[#727BA0] rounded-[7px] text-[14px] text-white text-right px-[10px] focus:outline-none focus:border-white/50 placeholder:text-white/30"
            />
            {!paymentTabSupplierId && (
              <p className="text-white/40 text-[11px] mt-2 text-right">מוצגים תשלומים אחרונים של העסק. בחר ספק בטופס כדי לצמצם לרשימת התשלומים שלו.</p>
            )}
          </div>
          <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-2" dir="rtl">
            {attachPaymentsLoading ? (
              <p className="text-white/50 text-[13px] text-center py-8">טוען תשלומים…</p>
            ) : (() => {
              const q = attachPaymentSearch.trim().toLowerCase();
              const filtered = attachPayments.filter((p) => {
                if (!q) return true;
                const hay = [
                  p.supplier_name || '',
                  p.notes || '',
                  String(p.total_amount),
                  p.payment_date,
                ].join(' ').toLowerCase();
                return hay.includes(q);
              });
              if (filtered.length === 0) {
                return <p className="text-white/50 text-[13px] text-center py-8">לא נמצאו תשלומים</p>;
              }
              return filtered.map((p) => {
                const busy = attachingPaymentId === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    disabled={attachingPaymentId !== null}
                    onClick={async () => {
                      setAttachingPaymentId(p.id);
                      try {
                        await onAttachToExistingPayment?.(p.id);
                        setShowPaymentAttachPicker(false);
                      } finally {
                        setAttachingPaymentId(null);
                      }
                    }}
                    className={`w-full text-right p-3 rounded-[8px] border transition-colors ${
                      busy ? 'bg-[#29318A]/40 border-[#29318A]' : 'bg-[#1A1F3D] border-[#727BA0]/50 hover:border-[#9aa3c8]'
                    } disabled:opacity-50`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-white text-[14px] font-medium truncate">{p.supplier_name || 'ללא ספק'}</span>
                      <span className="text-[#17DB4E] text-[14px] font-semibold ltr-num shrink-0" dir="ltr">₪{p.total_amount.toLocaleString('he-IL')}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-1">
                      <span className="text-white/50 text-[12px]">{new Date(p.payment_date).toLocaleDateString('he-IL')}</span>
                      {p.receipt_url && (
                        <span className="text-[#F2C94C] text-[11px]">כבר יש מסמך מצורף - יתווסף</span>
                      )}
                    </div>
                    {p.notes && <p className="text-white/40 text-[12px] mt-1 truncate">{p.notes}</p>}
                    {busy && <p className="text-white/70 text-[12px] mt-1">מצרף…</p>}
                  </button>
                );
              });
            })()}
          </div>
        </SheetContent>
      </Sheet>

      {/* "צרף לחשבונית קיימת" picker Sheet */}
      <Sheet open={showInvoiceAttachPicker} onOpenChange={setShowInvoiceAttachPicker}>
        <SheetContent side="right" className="w-full sm:max-w-[480px] bg-[#0F1535] border-l border-[#4C526B] p-0 flex flex-col">
          <SheetHeader className="px-4 py-3 border-b border-[#4C526B]">
            <SheetTitle className="text-white text-[15px] text-right">צרף לחשבונית קיימת</SheetTitle>
          </SheetHeader>
          <div className="px-4 py-3 border-b border-[#4C526B]">
            <input
              type="text"
              value={attachInvoiceSearch}
              onChange={(e) => setAttachInvoiceSearch(e.target.value)}
              placeholder="חיפוש לפי ספק / מספר / סכום"
              dir="rtl"
              className="w-full h-[38px] bg-[#29318A]/30 border border-[#727BA0] rounded-[7px] text-[14px] text-white text-right px-[10px] focus:outline-none focus:border-white/50 placeholder:text-white/30"
            />
            {!supplierId && (
              <p className="text-white/40 text-[11px] mt-2 text-right">מוצגות חשבוניות אחרונות של העסק. בחר ספק בטופס כדי לצמצם לרשימת החשבוניות שלו.</p>
            )}
          </div>
          <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-2" dir="rtl">
            {attachInvoicesLoading ? (
              <p className="text-white/50 text-[13px] text-center py-8">טוען חשבוניות…</p>
            ) : (() => {
              const q = attachInvoiceSearch.trim().toLowerCase();
              const filtered = attachInvoices.filter((inv) => {
                if (!q) return true;
                const hay = [
                  inv.supplier_name || '',
                  inv.invoice_number || '',
                  String(inv.total_amount),
                  inv.invoice_date,
                ].join(' ').toLowerCase();
                return hay.includes(q);
              });
              if (filtered.length === 0) {
                return <p className="text-white/50 text-[13px] text-center py-8">לא נמצאו חשבוניות</p>;
              }
              const statusLabel = (s: string | null) =>
                s === 'paid' ? 'שולמה' : s === 'pending' ? 'ממתינה' : s === 'clarification' ? 'בבירור' : (s || '');
              return filtered.map((inv) => {
                const busy = attachingInvoiceId === inv.id;
                return (
                  <button
                    key={inv.id}
                    type="button"
                    disabled={attachingInvoiceId !== null}
                    onClick={async () => {
                      setAttachingInvoiceId(inv.id);
                      try {
                        await onAttachToExistingInvoice?.(inv.id);
                        setShowInvoiceAttachPicker(false);
                      } finally {
                        setAttachingInvoiceId(null);
                      }
                    }}
                    className={`w-full text-right p-3 rounded-[8px] border transition-colors ${
                      busy ? 'bg-[#29318A]/40 border-[#29318A]' : 'bg-[#1A1F3D] border-[#727BA0]/50 hover:border-[#9aa3c8]'
                    } disabled:opacity-50`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-white text-[14px] font-medium truncate">{inv.supplier_name || 'ללא ספק'}</span>
                      <span className="text-[#17DB4E] text-[14px] font-semibold ltr-num shrink-0" dir="ltr">₪{inv.total_amount.toLocaleString('he-IL')}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-1">
                      <span className="text-white/50 text-[12px]">
                        {new Date(inv.invoice_date).toLocaleDateString('he-IL')}
                        {inv.invoice_number ? ` · ${inv.invoice_number}` : ''}
                        {inv.status ? ` · ${statusLabel(inv.status)}` : ''}
                      </span>
                      {inv.attachment_url && (
                        <span className="text-[#F2C94C] text-[11px] shrink-0">כבר יש מסמך מצורף - יתווסף</span>
                      )}
                    </div>
                    {busy && <p className="text-white/70 text-[12px] mt-1">מצרף…</p>}
                  </button>
                );
              });
            })()}
          </div>
        </SheetContent>
      </Sheet>

      {/* Full-screen image preview overlay. Rendered through a portal to
          document.body so it escapes the Radix Sheet's modal layer - when it
          lived inside the Sheet's React subtree, Radix's pointer-events
          blocker (the dialog overlay) sat on top of it and swallowed clicks,
          so the X (and click-to-close) did nothing. The portal puts the
          overlay as a direct child of <body>, above everything. */}
      {mergePreviewUrl && typeof globalThis !== 'undefined' && globalThis.document && createPortal(
        <div
          role="dialog"
          aria-label="תצוגה מוגדלת"
          onClick={() => setMergePreviewUrl(null)}
          className="fixed inset-0 z-[9999] bg-black/90 flex items-center justify-center p-4 cursor-zoom-out"
        >
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); setMergePreviewUrl(null); }}
            className="absolute top-4 right-4 w-11 h-11 rounded-full bg-white/15 hover:bg-white/30 text-white flex items-center justify-center transition-colors z-[10000]"
            aria-label="סגור"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6L6 18"/><path d="M6 6l12 12"/></svg>
          </button>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={mergePreviewUrl}
            alt="תצוגה מוגדלת"
            onClick={(e) => e.stopPropagation()}
            className="max-w-full max-h-full object-contain rounded-[8px] cursor-default"
          />
        </div>,
        globalThis.document.body
      )}

      {/* Duplicate warning banner */}
      {duplicateWarning && (
        <div
          className={`mx-4 mt-2 p-3 rounded-[8px] text-[13px] font-medium text-right border ${
            attachToExistingId
              ? 'bg-[#22C55E]/15 border-[#22C55E]/40 text-[#22C55E]'
              : 'bg-[#F59E0B]/15 border-[#F59E0B]/40 text-[#F59E0B]'
          }`}
          dir="rtl"
        >
          <div className="flex flex-row-reverse items-center gap-2 flex-wrap">
            {duplicateExisting && !attachToExistingId && (
              <button
                type="button"
                onClick={() => setAttachToExistingId(duplicateExisting.id)}
                className="px-3 py-1 rounded-[6px] bg-[#29318A] hover:bg-[#3D44A0] text-white text-[12px] font-semibold whitespace-nowrap touch-manipulation"
              >
                צרף דף לחשבונית הקיימת
              </button>
            )}
            {attachToExistingId && (
              <button
                type="button"
                onClick={() => setAttachToExistingId(null)}
                className="px-3 py-1 rounded-[6px] bg-[#29318A] hover:bg-[#3D44A0] text-white text-[12px] font-semibold whitespace-nowrap touch-manipulation"
              >
                בטל צירוף
              </button>
            )}
            <span className="flex-1 min-w-0 text-right">
              {attachToExistingId
                ? `הדף יצורף לחשבונית הקיימת ${duplicateExisting?.documentNumber ?? ''} בעת אישור`
                : duplicateWarning}
            </span>
          </div>
        </div>
      )}

      {/* Form content - scrollable */}
      <div className="flex-1 overflow-y-auto px-4 py-4" dir="rtl">
        {activeView === 'karteset_check' ? (
          <KartesetCheckPanel
            businessId={selectedBusinessId}
            suppliers={suppliers.map(s => ({ id: s.id, name: s.name }))}
            initialSupplierId={supplierId || undefined}
          />
        ) : (
          <>
            {(documentType === 'invoice' || documentType === 'credit_note') && renderInvoiceForm()}
            {documentType === 'payment' && renderPaymentForm()}
            {documentType === 'summary' && renderSummaryForm()}
            {documentType === 'daily_entry' && renderDailyEntryForm()}
          </>
        )}
      </div>

      {/* Calculator popup — draggable */}
      {showCalculator && (
        <div
          data-calc-popup
          className="z-50 bg-[#1A1F3D] border border-[#727BA0] rounded-[12px] shadow-2xl p-3 w-[240px]"
          dir="rtl"
          style={calcPos ? { position: 'fixed', left: calcPos.x, top: calcPos.y } : { position: 'fixed', top: 60, left: 16 }}
        >
          <div
            className="flex items-center justify-between mb-2 cursor-grab active:cursor-grabbing select-none"
            dir="ltr"
            onMouseDown={handleCalcDragStart}
            onTouchStart={handleCalcDragStart}
          >
            <span className="text-white/60 text-[12px]">מחשבון ⠿</span>
            <button onClick={() => { onCalculatorToggle?.(); setCalcPos(null); }} className="text-white/40 hover:text-white">
              <X size={14} />
            </button>
          </div>
          <div className="bg-[#0F1535] rounded-[8px] p-2 mb-2" dir="ltr">
            <div className="text-white/40 text-[11px] h-[16px] overflow-hidden text-right">{calcExpression || '\u00A0'}</div>
            <div className="text-white text-[22px] font-mono font-semibold text-right">{calcDisplay}</div>
          </div>
          <div className="grid grid-cols-4 gap-1" dir="ltr">
            {['C', '⌫', '/', '*',
              '7', '8', '9', '-',
              '4', '5', '6', '+',
              '1', '2', '3', '=',
              '0', '.', 'מע"מ', ''].map((btn, i) => btn ? (
              <button
                key={i}
                onClick={() => calcInput(btn)}
                className={`h-[38px] rounded-[6px] font-medium transition-colors ${
                  btn === '=' ? 'bg-[#22c55e] text-white row-span-1 hover:bg-[#16a34a] text-[16px]'
                  : ['C', '⌫'].includes(btn) ? 'bg-[#EB5757]/20 text-[#EB5757] hover:bg-[#EB5757]/30 text-[16px]'
                  : btn === 'מע"מ' ? 'bg-[#F2C94C]/20 text-[#F2C94C] hover:bg-[#F2C94C]/30 text-[13px] font-bold'
                  : ['+', '-', '*', '/'].includes(btn) ? 'bg-[#29318A] text-white hover:bg-[#3D44A0] text-[16px]'
                  : 'bg-[#4C526B]/30 text-white hover:bg-[#4C526B]/50 text-[16px]'
                }`}
                title={btn === 'מע"מ' ? 'הכנס 1.18 (מע"מ ישראלי)' : undefined}
              >
                {btn}
              </button>
            ) : <div key={i} />)}
          </div>
        </div>
      )}

      {/* Action buttons - fixed at bottom, single row */}
      <div className="px-4 py-3 bg-[#0F1535] border-t border-[#4C526B]">
        <div className="flex gap-2 items-center">
          <Button
            id="onboarding-ocr-approve"
            type="button"
            onClick={activeView === 'karteset_check' ? handleKartesetArchive : handleSubmit}
            disabled={isLoading || (activeView === 'karteset_check' && !document) || (documentType === 'summary' && (!selectedBusinessId || !summarySupplierId || !summaryInvoiceNumber || !summaryTotalAmount || !summaryIsClosed)) || (documentType === 'daily_entry' && (!selectedBusinessId || !dailyEntryDate))}
            className={`flex-1 h-[44px] text-white text-[15px] font-semibold rounded-[10px] transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
              activeView === 'karteset_check'
                ? 'bg-emerald-500 hover:bg-emerald-600'
                : documentType === 'summary' || documentType === 'daily_entry'
                ? 'bg-gradient-to-r from-[#0075FF] to-[#00D4FF]'
                : 'bg-[#22c55e] hover:bg-[#16a34a]'
            }`}
          >
            {isLoading ? 'שומר...' : activeView === 'karteset_check' ? 'שמור וארכב כרטסת' : documentType === 'summary' || documentType === 'daily_entry' ? 'שמירה' : 'אישור וקליטה'}
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => setShowRejectModal(true)}
            disabled={isLoading}
            className="h-[44px] px-3 bg-[#EB5757]/20 hover:bg-[#EB5757]/30 text-[#EB5757] text-[14px] font-semibold rounded-[10px] transition-colors disabled:opacity-50 flex-shrink-0"
          >
            דחייה
          </Button>
          {onSkip && (
            <Button
              type="button"
              variant="ghost"
              onClick={onSkip}
              disabled={isLoading}
              className="h-[44px] px-3 bg-[#4C526B]/30 hover:bg-[#4C526B]/50 text-white/70 text-[14px] font-semibold rounded-[10px] transition-colors disabled:opacity-50 flex-shrink-0"
            >
              דלג
            </Button>
          )}
          {onDelete && document && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => {
                confirm('האם אתה בטוח שברצונך למחוק את המסמך לצמיתות?', () => {
                  onDelete(document.id);
                });
              }}
              disabled={isLoading}
              className="h-[44px] w-[44px] bg-transparent hover:bg-[#EB5757]/10 text-[#EB5757]/40 hover:text-[#EB5757] rounded-[10px] transition-colors disabled:opacity-50 flex-shrink-0 p-0"
              title="מחק מסמך"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <polyline points="3 6 5 6 21 6" />
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                <line x1="10" y1="11" x2="10" y2="17" />
                <line x1="14" y1="11" x2="14" y2="17" />
              </svg>
            </Button>
          )}
        </div>
      </div>

      {/* Reject Modal */}
      <Sheet open={showRejectModal} onOpenChange={(open) => !open && setShowRejectModal(false)}>
        <SheetContent
          side="bottom"
          className="h-[calc(100vh-60px)] h-[calc(100dvh-60px)] bg-[#0f1535] border-t border-[#4C526B] overflow-y-auto rounded-t-[20px]"
          showCloseButton={false}
        >
          <SheetHeader className="border-b border-[#4C526B] pb-4">
            <div className="flex justify-between items-center flex-row-reverse">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => setShowRejectModal(false)}
                className="text-[#7B91B0] hover:text-white transition-colors"
                title="סגור"
                aria-label="סגור"
              >
                <X className="w-6 h-6" />
              </Button>
              <SheetTitle className="text-white text-xl font-bold">דחיית מסמך</SheetTitle>
              <div className="w-[24px]" />
            </div>
          </SheetHeader>
          <div className="flex flex-col gap-3 p-4" dir="rtl">
            {['מסמך לא קריא', 'מסמך כפול', 'לא מסמך עסקי', 'אחר'].map((reason) => (
              <Button
                key={reason}
                type="button"
                variant="ghost"
                onClick={() => setRejectReason(reason)}
                className={`h-[44px] rounded-[10px] text-[14px] font-medium transition-colors ${
                  rejectReason === reason
                    ? 'bg-[#29318A] text-white border border-[#29318A]'
                    : 'bg-transparent text-white/60 border border-[#727BA0] hover:border-[#29318A]/50'
                }`}
              >
                {reason}
              </Button>
            ))}
            {rejectReason === 'אחר' && (
              <div>
                <Textarea
                  placeholder="פרט את סיבת הדחייה..."
                  value={rejectCustomText}
                  onChange={(e) => setRejectCustomText(e.target.value)}
                  className="w-full h-[80px] bg-transparent text-white text-[14px] text-right border border-[#727BA0] rounded-[10px] p-3 resize-none"
                />
              </div>
            )}
            <div className="flex gap-3 mt-2">
              <Button
                type="button"
                onClick={handleReject}
                className="flex-1 h-[44px] bg-[#EB5757] hover:bg-[#d64545] text-white text-[14px] font-semibold rounded-[10px] transition-colors"
              >
                דחה מסמך
              </Button>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setShowRejectModal(false)}
                className="flex-1 h-[44px] bg-[#4C526B]/30 hover:bg-[#4C526B]/50 text-white/70 text-[14px] font-semibold rounded-[10px] transition-colors"
              >
                ביטול
              </Button>
            </div>
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
