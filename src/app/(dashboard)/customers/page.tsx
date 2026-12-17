"use client";

import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { createClient } from "@/lib/supabase/client";
import { useMultiTableRealtime } from "@/hooks/useRealtimeSubscription";
import { ChevronLeft, ChevronRight, Receipt, X } from "lucide-react";
import { useDashboard } from "../layout";
import { useToast } from "@/components/ui/toast";
import { uploadFile } from "@/lib/uploadFile";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useFormDraft } from "@/hooks/useFormDraft";
import { generateUUID } from "@/lib/utils";
import {
  allocateCustomerPayment,
  grossToNet,
  netToGross,
  type InstallmentInput,
  type OpenMonth,
} from "@/lib/customerPayments/allocate";
import { isAdhocInvoice, countsAsPaymentRecord, billingMonthAmounts } from "@/lib/customerPayments/adhocExpected";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DatePickerField } from "@/components/ui/date-picker-field";
import { CustomersHelpButton } from "@/components/onboarding/CustomersHelpButton";

// Business from businesses table
interface Business {
  id: string;
  name: string;
  business_type: string | null;
  status: string | null;
  tax_id: string | null;
  address: string | null;
  city: string | null;
  phone: string | null;
  email: string | null;
  logo_url: string | null;
  vat_percentage?: number | null;
  created_at: string;
  deleted_at: string | null;
}

// Customer record linked to a business
interface Customer {
  id: string;
  business_id: string | null;
  contact_name: string;
  business_name: string;
  company_name: string | null;
  tax_id: string | null;
  work_start_date: string | null;
  setup_fee: string | null;
  payment_terms: string | null;
  agreement_url: string | null;
  notes: string | null;
  is_active: boolean;
  is_foreign: boolean;
  payment_method: string | null;
  business_type: string | null;
  business_type_other: string | null;
  phone: string | null;
  email: string | null;
  referral_source: string | null; // "facebook" | "google" | "referral" | "instagram" | "other:<text>"
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  // Retainer fields
  retainer_amount: number | null;
  retainer_type: 'monthly' | 'one_time' | 'fixed_term' | null;
  retainer_months: number | null;
  retainer_start_date: string | null;
  retainer_end_date: string | null;
  retainer_day_of_month: number | null;
  retainer_status: 'active' | 'paused' | 'completed' | null;
  linked_income_source_id: string | null;
  labor_type: 'global' | 'hourly' | null;
  labor_monthly_salary: number | null;
  labor_hourly_rate: number | null;
}

// Combined display item
interface CustomerDisplay {
  business: Business;
  customer: Customer | null;
  members: BusinessMember[];
}

// Customer service type
interface CustomerService {
  id: string;
  customer_id: string;
  name: string;
  amount: number;
  service_date: string;
  notes: string | null;
  created_at: string;
  deleted_at: string | null;
}

// Customer payment type
interface CustomerPayment {
  id: string;
  customer_id: string;
  payment_date: string;
  // First day of the month this payment covers. NULL on legacy rows, in
  // which case readers fall back to payment_date's month.
  billing_month: string | null;
  amount: number;
  description: string | null;
  payment_method: string | null;
  notes: string | null;
  reference_number?: string | null;
  receipt_url?: string | null;
  installments_count?: number | null;
  installment_number?: number | null;
  payment_group_id?: string | null;
  created_at: string;
  deleted_at: string | null;
}

// Customer document type
interface CustomerDocument {
  id: string;
  customer_id: string;
  description: string;
  document_url: string;
  created_at: string;
}

// Minimal customer_invoices shape the billing math needs. subtotal is NET
// (pre-VAT). auto_retainer rows ARE the retainer forecast, so only manual
// rows are added on top of it.
interface BillingInvoiceInput {
  issue_date: string;
  subtotal: number;
  source: "manual" | "auto_retainer";
  // ADHOC-* rows are made by the DB trigger for a payment with no open
  // invoice; see lib/customerPayments/adhocExpected.ts.
  invoice_number?: string | null;
  status?: string | null;
}

// Computed monthly billing row (derived from retainer + payments + manual invoices)
type BillingRowStatus = 'paid' | 'partial' | 'open' | 'overpaid' | 'no-charge';

interface BillingRow {
  key: string;            // "2026-3"
  year: number;
  month: number;          // 0-11
  label: string;          // "מרץ 2026"
  expected: number;       // VAT-inclusive (net if customer.is_foreign)
  paid: number;
  open: number;           // max(0, expected - paid)
  overpaid: number;       // max(0, paid - expected)
  status: BillingRowStatus;
}

interface BillingSummary {
  totalExpected: number;
  totalPaid: number;
  totalOpen: number;
  rows: BillingRow[];     // newest first
}

// Business member
interface BusinessMember {
  user_id: string;
  role: string;
  profiles: {
    id: string;
    full_name: string | null;
    email: string;
  };
}

// Which billing month does a payment settle? "YYYY-M" key (month 0-indexed),
// matching BillingRow.key. Explicit billing_month wins; legacy rows
// (billing_month NULL) fall back to the month the money arrived in.
function paymentCoveredMonthKey(p: Pick<CustomerPayment, "payment_date" | "billing_month">): string | null {
  if (p.billing_month) {
    // "YYYY-MM-DD" -> parse the parts directly, no timezone drift.
    const [yStr, mStr] = String(p.billing_month).split("-");
    const y = parseInt(yStr, 10);
    const m = parseInt(mStr, 10);
    if (!isNaN(y) && !isNaN(m)) return `${y}-${m - 1}`;
  }
  if (!p.payment_date) return null;
  const d = new Date(p.payment_date);
  if (isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${d.getMonth()}`;
}

// Pure helper used by both the in-Sheet monthly table and the per-card
// debt indicator. Returns null when there's nothing to bill (no retainer,
// no payments and no manual invoices). All amounts are VAT-inclusive unless
// customer.is_foreign. Derived from retainer + payments + manual invoices:
// manual customer_invoices rows are ADDITIVE on top of the retainer forecast
// (auto_retainer rows are the forecast itself and are skipped).
function computeBillingSummary(
  customer: Customer,
  businessVatPercentage: number | null,
  customerPayments: CustomerPayment[],
  customerInvoices: BillingInvoiceInput[] = [],
): BillingSummary | null {
  const retainerAmount = Number(customer.retainer_amount) || 0;
  const hasRetainer = retainerAmount > 0;
  const hasPayments = customerPayments.length > 0;
  const manualInvoices = customerInvoices.filter((inv) => inv.source === "manual");
  const hasManualInvoices = manualInvoices.length > 0;
  if (!hasRetainer && !hasPayments && !hasManualInvoices) return null;

  // Convention: customer_payments.amount and customer.retainer_amount are
  // both stored as pre-VAT (net). The DB trigger
  // bridge_customer_payment_to_daily_income() multiplies by (1+vat_percentage)
  // when posting to daily_entries for services-type businesses. This keeps a
  // single source of truth in customer_payments.
  void businessVatPercentage; // kept in signature for callers; not needed here
  const monthlyExpectedGross = retainerAmount;

  const parseDate = (s: string | null | undefined): Date | null => {
    if (!s) return null;
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  };

  // Start from the EARLIEST anchor we know about — the user wants to see the
  // full customer history, not just from the retainer start date. So we take
  // the min of work_start_date and retainer_start_date (defensively).
  const workStart = parseDate(customer.work_start_date);
  const retainerStart = parseDate(customer.retainer_start_date);
  let startDate: Date | null = null;
  if (workStart && retainerStart) {
    startDate = workStart < retainerStart ? workStart : retainerStart;
  } else {
    startDate = workStart || retainerStart;
  }
  if (!startDate && (hasPayments || hasManualInvoices)) {
    const earliest = [
      ...customerPayments.map((p) => parseDate(p.payment_date)),
      ...manualInvoices.map((inv) => parseDate(inv.issue_date)),
    ]
      .filter((d): d is Date => d !== null)
      .sort((a, b) => a.getTime() - b.getTime())[0];
    if (earliest) startDate = earliest;
  }
  if (!startDate) return null;

  const today = new Date();
  const endCap = parseDate(customer.retainer_end_date);
  const endDate = endCap && endCap < today ? endCap : today;

  const startAnchor = new Date(startDate.getFullYear(), startDate.getMonth(), 1);
  const endAnchor = new Date(endDate.getFullYear(), endDate.getMonth(), 1);
  if (startAnchor > endAnchor) {
    return { totalExpected: 0, totalPaid: 0, totalOpen: 0, rows: [] };
  }

  const monthsAsc: { year: number; month: number }[] = [];
  const cursor = new Date(startAnchor);
  let safety = 0;
  while (cursor <= endAnchor && safety < 120) {
    monthsAsc.push({ year: cursor.getFullYear(), month: cursor.getMonth() });
    cursor.setMonth(cursor.getMonth() + 1);
    safety++;
  }

  // Bucket payments by the month they COVER: explicit billing_month wins,
  // legacy rows (billing_month NULL) fall back to payment_date's month.
  // customer_payments.amount is stored pre-VAT (net) to match the retainer
  // convention; the DB trigger handles VAT when posting into daily_entries.
  const paidByMonth = new Map<string, number>();
  for (const p of customerPayments) {
    const key = paymentCoveredMonthKey(p);
    if (!key) continue;
    paidByMonth.set(key, (paidByMonth.get(key) || 0) + Number(p.amount));
  }

  // Bucket manual invoices by issue month (same key as the payments above).
  // These are extra work billed on top of the retainer, so their NET
  // subtotal is added to that month's expected amount. auto_retainer rows
  // are the retainer itself and would double count - they are filtered out.
  // ADHOC invoices (made by the DB trigger for a payment that found no open
  // invoice) are kept apart: they only cover payments beyond what the month
  // already expected, so paying an open month always closes it.
  const manualByMonth = new Map<string, number>();
  const adhocByMonth = new Map<string, number>();
  for (const inv of manualInvoices) {
    const d = parseDate(inv.issue_date);
    if (!d) continue;
    const key = `${d.getFullYear()}-${d.getMonth()}`;
    const bucket = countsAsPaymentRecord(inv) ? adhocByMonth : manualByMonth;
    bucket.set(key, (bucket.get(key) || 0) + Number(inv.subtotal));
  }

  const currentYear = today.getFullYear();
  const currentMonth = today.getMonth();
  const startKey = `${startAnchor.getFullYear()}-${startAnchor.getMonth()}`;

  // Make sure any month that has a payment or a manual invoice is included
  // in the iteration, even if it falls outside the retainer window (e.g.
  // setup-fee payment recorded on work_start_date when work_start_date <
  // retainer_start_date, or an extra-work invoice issued for a future month).
  for (const extraKey of [...paidByMonth.keys(), ...manualByMonth.keys(), ...adhocByMonth.keys()]) {
    if (monthsAsc.some((m) => `${m.year}-${m.month}` === extraKey)) continue;
    const [yStr, mStr] = extraKey.split("-");
    monthsAsc.push({ year: parseInt(yStr, 10), month: parseInt(mStr, 10) });
  }
  // Re-sort ascending after potential additions
  monthsAsc.sort((a, b) => a.year !== b.year ? a.year - b.year : a.month - b.month);

  const rows: BillingRow[] = [];
  for (const m of monthsAsc) {
    const key = `${m.year}-${m.month}`;
    const isStartMonth = key === startKey;
    const isCurrentOrFuture =
      m.year > currentYear ||
      (m.year === currentYear && m.month >= currentMonth);

    let expected = 0;
    if (hasRetainer) {
      if (customer.retainer_status === 'paused') {
        expected = isCurrentOrFuture ? 0 : monthlyExpectedGross;
      } else if (customer.retainer_type === 'one_time') {
        expected = isStartMonth ? monthlyExpectedGross : 0;
      } else if (
        customer.retainer_type === 'monthly' ||
        customer.retainer_type === 'fixed_term'
      ) {
        expected = monthlyExpectedGross;
      }
    }
    // Manual invoices are additive on top of the retainer forecast.
    expected += manualByMonth.get(key) || 0;

    // expected / open / status come from one helper with one rounding rule,
    // so a paid month never shows a ₪0.01 crumb (adhocExpected.ts).
    const amounts = billingMonthAmounts(expected, paidByMonth.get(key) || 0, adhocByMonth.get(key) || 0);
    const { paid, open, overpaid, status } = amounts;
    expected = amounts.expected;

    if (expected === 0 && paid === 0) continue;

    const label = new Date(m.year, m.month, 1).toLocaleDateString('he-IL', {
      month: 'long',
      year: 'numeric',
    });

    rows.push({ key, year: m.year, month: m.month, label, expected, paid, open, overpaid, status });
  }

  rows.reverse();

  const totalExpected = rows.reduce((s, r) => s + r.expected, 0);
  const totalPaid = rows.reduce((s, r) => s + r.paid, 0);
  const totalOpen = rows.reduce((s, r) => s + r.open, 0);

  return { totalExpected, totalPaid, totalOpen, rows };
}

const paymentMethodLabels: Record<string, string> = {
  bank_transfer: "העברה בנקאית",
  credit: "אשראי",
  cash: "מזומן",
  bit: "ביט",
  paybox: "פייבוקס",
  check: "צ׳ק",
  other: "אחר",
};

// Small trailer line under a customer-payment row: "N/M" installments, the
// reference number and a receipt link - only rendered when there is
// something to show.
function PaymentRowExtras({ payment }: { payment: CustomerPayment }) {
  const count = Number(payment.installments_count) || 1;
  const number = Number(payment.installment_number) || 1;
  const hasInstallments = count > 1;
  const reference = payment.reference_number?.trim();
  const receiptUrl = payment.receipt_url;
  if (!hasInstallments && !reference && !receiptUrl) return null;
  return (
    <div className="flex items-center gap-[10px] text-[11px] text-white/50">
      {hasInstallments && (
        <span dir="ltr" className="ltr-num">תשלום {number}/{count}</span>
      )}
      {reference && <span>אסמכתא: {reference}</span>}
      {receiptUrl && (
        <a
          href={receiptUrl}
          target="_blank"
          rel="noopener noreferrer"
          title="פתח קבלה"
          className="text-[#3F97FF] hover:text-[#3F97FF]/80 transition-colors"
        >
          <Receipt className="w-[14px] h-[14px]" />
        </a>
      )}
    </div>
  );
}

const customerBusinessTypes: { id: string; label: string }[] = [
  { id: "restaurant", label: "מסעדה" },
  { id: "cafe", label: "בית קפה" },
  { id: "retail", label: "קמעונאות" },
  { id: "services", label: "שירותים" },
  { id: "manufacturing", label: "ייצור" },
  { id: "municipality", label: "עירייה" },
  { id: "other", label: "אחר" },
];

export default function CustomersPage() {
  const { showToast } = useToast();
  const { confirm, ConfirmDialog } = useConfirmDialog();
  const { selectedBusinesses } = useDashboard();

  // Draft persistence
  const draftKey = "customerForm:draft";
  const { saveDraft, restoreDraft, clearDraft, resetCleared } = useFormDraft(draftKey);
  const draftRestored = useRef(false);

  // List state
  const [displayItems, setDisplayItems] = useState<CustomerDisplay[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [refreshTrigger, setRefreshTrigger] = useState(0);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Add/Edit form state
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [isEditMode, setIsEditMode] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<Customer | null>(null);
  const [formBusinessId, setFormBusinessId] = useState<string | null>(null);
  const [formBusinessName, setFormBusinessName] = useState("");

  // Form fields
  const [fContactName, setFContactName] = useState("");
  const [fBusinessName, setFBusinessName] = useState("");
  const [fCompanyName, setFCompanyName] = useState("");
  const [fTaxId, setFTaxId] = useState("");
  const [fWorkStartDate, setFWorkStartDate] = useState("");
  const [fSetupFee, setFSetupFee] = useState("");
  const [fPaymentTerms, setFPaymentTerms] = useState("");
  const [fNotes, setFNotes] = useState("");
  const [fIsActive, setFIsActive] = useState(true);
  const [fIsForeign, setFIsForeign] = useState(false);
  const [fCustomerPaymentMethod, setFCustomerPaymentMethod] = useState("");
  const [fCustomerBusinessType, setFCustomerBusinessType] = useState("");
  const [fCustomerBusinessTypeOther, setFCustomerBusinessTypeOther] = useState("");
  const [agreementFile, setAgreementFile] = useState<File | null>(null);
  const [fRetainerAmount, setFRetainerAmount] = useState("");
  const [fRetainerType, setFRetainerType] = useState<string>("");
  const [fRetainerMonths, setFRetainerMonths] = useState("");
  const [fRetainerStartDate, setFRetainerStartDate] = useState("");
  const [fRetainerDayOfMonth, setFRetainerDayOfMonth] = useState("1");

  // ── New field state: contact info, referral source, "more details" toggle ──
  const [fPhone, setFPhone] = useState("");
  const [fEmail, setFEmail] = useState("");
  const [fReferralSource, setFReferralSource] = useState(""); // "facebook" | "google" | "referral" | "instagram" | "other"
  const [fReferralSourceOther, setFReferralSourceOther] = useState("");
  const [showMoreDetails, setShowMoreDetails] = useState(false);

  // ── "Paid on setup" — initial retainer payment recorded when the customer is created ──
  const [fPaidOnSetup, setFPaidOnSetup] = useState(false);
  const [fPaidOnSetupMethod, setFPaidOnSetupMethod] = useState(""); // bank_transfer | credit | cash | bit | paybox | check | other

  // ── Additional setup payments (setup fees, one-offs) added during customer creation ──
  type SetupExtraPayment = {
    tempId: string;       // for React key only
    name: string;         // e.g. "דמי הקמה"
    amount: string;       // gross, VAT-inclusive
    paymentMethod: string;
    isPaid: boolean;      // create a customer_payment if true
    date: string;         // YYYY-MM-DD
  };
  const [fSetupExtraPayments, setFSetupExtraPayments] = useState<SetupExtraPayment[]>([]);

  // All payments for currently-selected businesses (for per-card debt computation)
  const [allPayments, setAllPayments] = useState<CustomerPayment[]>([]);
  // All MANUAL customer_invoices for currently-selected businesses - same scope
  // as allPayments, so the per-card debt sees extra-work invoices too.
  const [allInvoices, setAllInvoices] = useState<Array<InvoiceRow & { customer_id: string }>>([]);

  // Detail popup state
  const [isDetailOpen, setIsDetailOpen] = useState(false);
  const [selectedItem, setSelectedItem] = useState<CustomerDisplay | null>(null);
  const [payments, setPayments] = useState<CustomerPayment[]>([]);
  // Real customer_invoices rows for the open customer (services flow). Populated alongside payments.
  const [customerInvoices, setCustomerInvoices] = useState<Array<{
    id: string;
    invoice_number: string | null;
    issue_date: string;
    subtotal: number;
    vat_amount: number;
    total_amount: number;
    amount_paid: number;
    status: "open" | "partial" | "paid" | "cancelled";
    source: "manual" | "auto_retainer";
    notes?: string | null;
  }>>([]);
  // Month-detail modal: key is "YYYY-M" (month 0-indexed) matching billingRow.key
  const [monthDetailKey, setMonthDetailKey] = useState<string | null>(null);
  // Invoice-detail modal: when set, filter payments to those linked to this invoice
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<string | null>(null);
  // Map payment_id → { invoice_id, invoice_number, notes, amount_allocated } for the
  // linkage badge under each payment and the invoice popup. amount_allocated is
  // the GROSS amount the trigger credited to that invoice.
  const [paymentInvoiceLinks, setPaymentInvoiceLinks] = useState<Map<string, { invoice_id: string; invoice_number: string | null; notes: string | null; amount_allocated: number }>>(new Map());
  // Inline modal targets for invoice CRUD + paid-in-full flows
  type InvoiceRow = { id: string; invoice_number: string | null; issue_date: string; subtotal: number; vat_amount: number; total_amount: number; amount_paid: number; status: "open" | "partial" | "paid" | "cancelled"; source: "manual" | "auto_retainer"; notes?: string | null };
  const [editInvoice, setEditInvoice] = useState<InvoiceRow | null>(null);
  const [createInvoiceOpen, setCreateInvoiceOpen] = useState(false);
  const [paidInFullInvoice, setPaidInFullInvoice] = useState<InvoiceRow | null>(null);
  // Invoice form draft
  const [invForm, setInvForm] = useState({ invoice_number: "", issue_date: "", subtotal: "", notes: "" });
  // Paid-in-full form draft
  const [pifForm, setPifForm] = useState({ payment_date: "", payment_method: "" });
  // Tab strip on customer detail panel — mirrors /suppliers detail layout
  const [activeDetailTab, setActiveDetailTab] = useState<"invoices" | "payments" | "documents">("invoices");
  // Bulk-pay open billing months (services): selected row keys + inline confirm form
  const [selectedOpenMonths, setSelectedOpenMonths] = useState<Set<string>>(new Set());
  const [bulkPayOpen, setBulkPayOpen] = useState(false);
  // Bulk-pay form: mirrors the "הוספת תשלום חדש" sheet on /payments - one or
  // more payment-method entries, each split into installments (date + amount),
  // plus reference / receipt file / notes shared by the whole save.
  type BulkPayInstallment = {
    number: number;
    dateForInput: string;   // YYYY-MM-DD
    amount: number;         // gross (incl. VAT unless foreign)
    amountStr?: string;     // raw text while editing (lets the user type "1250.50")
    manuallyEdited?: boolean;
  };
  type BulkPayEntry = {
    id: number;
    method: string;
    amount: string;         // gross total for this entry, as typed
    amountTouched: boolean; // once the user types, stop re-defaulting from the selection
    installments: string;   // "1".."36"
    customInstallments: BulkPayInstallment[];
  };
  const [bulkPayEntries, setBulkPayEntries] = useState<BulkPayEntry[]>([]);
  const [bulkPayReference, setBulkPayReference] = useState("");
  const [bulkPayReceiptFile, setBulkPayReceiptFile] = useState<File | null>(null);
  const [bulkPayNotes, setBulkPayNotes] = useState("");
  const [detailMonth, setDetailMonth] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });

  // Add payment sub-form
  const [isAddPaymentOpen, setIsAddPaymentOpen] = useState(false);
  const [newPaymentDate, setNewPaymentDate] = useState("");
  const [newPaymentAmount, setNewPaymentAmount] = useState("");
  const [newPaymentDescription, setNewPaymentDescription] = useState("");
  const [newPaymentMethod, setNewPaymentMethod] = useState("");
  const [newPaymentNotes, setNewPaymentNotes] = useState("");

  // Services state
  const [services, setServices] = useState<CustomerService[]>([]);
  const [isAddServiceOpen, setIsAddServiceOpen] = useState(false);
  const [newServiceName, setNewServiceName] = useState("");
  const [newServiceAmount, setNewServiceAmount] = useState("");
  const [newServiceDate, setNewServiceDate] = useState("");
  const [newServiceNotes, setNewServiceNotes] = useState("");
  // Add-product/service form now mirrors the main customer form: a type picker
  // (one-time vs retainer) drives whether we create a customer_services row or
  // set the customer's retainer (same single-retainer model as the main form).
  const [newServiceType, setNewServiceType] = useState<'one_time' | 'monthly' | 'fixed_term'>('one_time');
  const [newServiceMonths, setNewServiceMonths] = useState("");
  const [newServiceDayOfMonth, setNewServiceDayOfMonth] = useState("1");
  const [newServiceStartDate, setNewServiceStartDate] = useState("");

  // Labor cost form state
  const [fLaborType, setFLaborType] = useState<string>("");
  const [fLaborMonthlySalary, setFLaborMonthlySalary] = useState("");
  const [fLaborHourlyRate, setFLaborHourlyRate] = useState("");

  // Form validation errors
  const [formErrors, setFormErrors] = useState<Set<string>>(new Set());

  // Survey state
  const [customerSurvey, setCustomerSurvey] = useState<{id: string; token: string; is_completed: boolean; created_at: string} | null>(null);
  const [surveyResponses, setSurveyResponses] = useState<{question_key: string; answer_value: string}[]>([]);

  // Documents state
  const [customerDocuments, setCustomerDocuments] = useState<CustomerDocument[]>([]);
  const [isAddDocumentOpen, setIsAddDocumentOpen] = useState(false);
  const [newDocDescription, setNewDocDescription] = useState("");
  const [newDocFile, setNewDocFile] = useState<File | null>(null);
  const [isUploadingDoc, setIsUploadingDoc] = useState(false);
  const [previewDocUrl, setPreviewDocUrl] = useState<string | null>(null);

  // Available businesses for "add standalone" form
  const [allBusinesses, setAllBusinesses] = useState<Business[]>([]);

  // Income sources for retainer linking (#35)
  const [incomeSources, setIncomeSources] = useState<Array<{ id: string; name: string; business_id: string }>>([]);
  const [fLinkedIncomeSourceId, setFLinkedIncomeSourceId] = useState("");

  // Stop-retainer-at-date dialog state (David #1: כפתור עצירת ריטיינר מתאריך X)
  const [stopRetainerOpen, setStopRetainerOpen] = useState(false);
  const [stopRetainerDate, setStopRetainerDate] = useState<string>("");

  // Dynamic VAT multiplier based on selected business (0 for foreign customers)
  const vatMultiplier = useMemo(() => {
    if (fIsForeign) return 1; // No VAT for foreign customers
    const biz = formBusinessId ? allBusinesses.find(b => b.id === formBusinessId) : null;
    const rate = Number(biz?.vat_percentage) || 0.18;
    return 1 + rate;
  }, [formBusinessId, allBusinesses, fIsForeign]);

  // ─── Data Fetching ─────────────────────────────────────────

  // Manual customer_invoices for all customers in scope - the per-card debt
  // and the header KPI add these on top of the retainer forecast, exactly
  // like the in-Sheet table does. Re-run whenever allPayments is refreshed
  // and after an invoice is created / edited / deleted.
  const fetchAllInvoices = useCallback(async (customerIds: string[]) => {
    if (customerIds.length === 0) {
      setAllInvoices([]);
      return;
    }
    const supabase = createClient();
    const { data: invs } = await supabase
      .from("customer_invoices")
      .select("id, customer_id, invoice_number, issue_date, subtotal, vat_amount, total_amount, amount_paid, status, source")
      .in("customer_id", customerIds)
      .eq("source", "manual")
      .is("deleted_at", null);
    setAllInvoices(
      (invs || []).map((r) => ({
        id: r.id as string,
        customer_id: r.customer_id as string,
        invoice_number: (r.invoice_number as string | null) ?? null,
        issue_date: r.issue_date as string,
        subtotal: Number(r.subtotal) || 0,
        vat_amount: Number(r.vat_amount) || 0,
        total_amount: Number(r.total_amount) || 0,
        amount_paid: Number(r.amount_paid) || 0,
        status: r.status as "open" | "partial" | "paid" | "cancelled",
        source: r.source as "manual" | "auto_retainer",
      })),
    );
  }, []);

  useEffect(() => {
    async function fetchData() {
      setIsLoading(true);
      const supabase = createClient();

      // The customers page is scoped to the currently-selected service
      // businesses. Admin no longer gets a special "all businesses + all
      // customers" view here — that was a leftover from the legacy
      // amazpen-internal CRM and confused service-business owners.
      if (selectedBusinesses.length === 0) {
        setDisplayItems([]);
        setAllBusinesses([]);
        setIsLoading(false);
        return;
      }

      const [
        { data: customers },
        { data: businesses },
      ] = await Promise.all([
        supabase
          .from("customers")
          .select("*")
          .is("deleted_at", null)
          .in("business_id", selectedBusinesses)
          .order("created_at", { ascending: true }),
        supabase
          .from("businesses")
          .select("*")
          .is("deleted_at", null)
          .in("id", selectedBusinesses),
      ]);

      // Dedupe by customer id defensively (guards against rare duplicate
      // rows or a stale realtime payload arriving mid-fetch).
      const seenIds = new Set<string>();
      const customerList = (customers || []).filter((c) => {
        if (!c?.id || seenIds.has(c.id)) return false;
        seenIds.add(c.id);
        return true;
      });
      const businessList = businesses || [];
      setAllBusinesses(businessList);

      const items: CustomerDisplay[] = customerList.map((c) => {
        const biz = businessList.find(b => b.id === c.business_id);
        return {
          business: biz || { id: c.business_id, name: c.business_name } as Business,
          customer: c,
          members: [],
        };
      });

      setDisplayItems(items);

      // Fetch payments for all customers in scope — needed to compute the
      // open-debt amount shown on every customer card and the total-debt
      // KPI in the page header. We fetch only id/customer_id/payment_date/
      // billing_month/amount since that's all the debt math uses.
      const customerIds = customerList.map((c) => c.id);
      if (customerIds.length > 0) {
        const { data: pmts } = await supabase
          .from("customer_payments")
          .select("id, customer_id, payment_date, billing_month, amount, deleted_at")
          .in("customer_id", customerIds)
          .is("deleted_at", null);
        // Cast — we only selected a subset of fields but the debt math
        // doesn't touch the others.
        setAllPayments((pmts as CustomerPayment[]) || []);
      } else {
        setAllPayments([]);
      }
      // Manual invoices for the same customers - same scope as allPayments.
      await fetchAllInvoices(customerIds);

      // Fetch income sources for retainer linking (#35)
      const bizIds = selectedBusinesses;
      if (bizIds.length > 0) {
        const { data: sources } = await supabase
          .from("income_sources")
          .select("id, name, business_id")
          .in("business_id", bizIds)
          .eq("is_active", true)
          .is("deleted_at", null)
          .order("name");
        setIncomeSources(sources || []);
      }

      setIsLoading(false);
    }
    fetchData();
  }, [selectedBusinesses, refreshTrigger, showToast, fetchAllInvoices]);

  // Realtime — auto-refresh when customers/payments/services/businesses
  // change in any of the selected businesses (e.g. another tab adds a
  // customer, or a coworker edits one). Bumps refreshTrigger which the
  // fetch effect already depends on.
  const bumpRefresh = useCallback(() => setRefreshTrigger(prev => prev + 1), []);
  useMultiTableRealtime(
    ["customers", "customer_payments", "customer_services", "customer_documents", "businesses", "income_sources"],
    bumpRefresh,
    selectedBusinesses.length > 0,
  );

  // ─── Detail Fetching ───────────────────────────────────────

  const fetchPayments = useCallback(async (customerId: string) => {
    const supabase = createClient();
    const { data } = await supabase
      .from("customer_payments")
      .select("*")
      .eq("customer_id", customerId)
      .is("deleted_at", null)
      .order("payment_date", { ascending: false });
    setPayments(data || []);
  }, []);

  const fetchCustomerInvoices = useCallback(async (customerId: string) => {
    const supabase = createClient();
    const [{ data: invData }, { data: linkData }] = await Promise.all([
      supabase
        .from("customer_invoices")
        .select("id, invoice_number, issue_date, subtotal, vat_amount, total_amount, amount_paid, status, source, notes")
        .eq("customer_id", customerId)
        .is("deleted_at", null)
        .order("issue_date", { ascending: false }),
      // Fetch all links for invoices of this customer (small set, scoped via inner join via FK + RLS)
      supabase
        .from("customer_payment_invoice_links")
        .select("payment_id, invoice_id, amount_allocated, customer_invoices!inner(invoice_number, notes, customer_id)")
        .eq("customer_invoices.customer_id", customerId),
    ]);
    setCustomerInvoices(
      (invData || []).map((r) => ({
        id: r.id as string,
        invoice_number: (r.invoice_number as string | null) ?? null,
        issue_date: r.issue_date as string,
        subtotal: Number(r.subtotal) || 0,
        vat_amount: Number(r.vat_amount) || 0,
        total_amount: Number(r.total_amount) || 0,
        amount_paid: Number(r.amount_paid) || 0,
        status: r.status as "open" | "partial" | "paid" | "cancelled",
        source: r.source as "manual" | "auto_retainer",
        notes: (r.notes as string | null) ?? null,
      })),
    );
    const linkMap = new Map<string, { invoice_id: string; invoice_number: string | null; notes: string | null; amount_allocated: number }>();
    type LinkedInv = { invoice_number: string | null; notes: string | null };
    for (const row of (linkData || []) as Array<{ payment_id: string; invoice_id: string; amount_allocated: number | string | null; customer_invoices?: LinkedInv | LinkedInv[] | null }>) {
      const inv = Array.isArray(row.customer_invoices) ? row.customer_invoices[0] : row.customer_invoices;
      linkMap.set(row.payment_id, {
        invoice_id: row.invoice_id,
        invoice_number: inv?.invoice_number ?? null,
        notes: inv?.notes ?? null,
        amount_allocated: Number(row.amount_allocated) || 0,
      });
    }
    setPaymentInvoiceLinks(linkMap);
  }, []);

  const fetchServices = useCallback(async (customerId: string) => {
    const supabase = createClient();
    const { data } = await supabase
      .from("customer_services")
      .select("*")
      .eq("customer_id", customerId)
      .is("deleted_at", null)
      .order("service_date", { ascending: false });
    setServices(data || []);
  }, []);

  const fetchDocuments = useCallback(async (customerId: string) => {
    const supabase = createClient();
    const { data } = await supabase
      .from("customer_documents")
      .select("*")
      .eq("customer_id", customerId)
      .order("created_at", { ascending: false });
    setCustomerDocuments(data || []);
  }, []);

  const handleAddDocument = async () => {
    if (!selectedItem?.customer || !newDocDescription.trim() || !newDocFile) return;
    setIsUploadingDoc(true);
    try {
      const ext = newDocFile.name.split(".").pop() || "pdf";
      const path = `customer-documents/${generateUUID()}.${ext}`;
      const result = await uploadFile(newDocFile, path, "assets");
      if (!result.publicUrl) throw new Error("Upload failed");

      const supabase = createClient();
      const { error } = await supabase.from("customer_documents").insert({
        customer_id: selectedItem.customer.id,
        description: newDocDescription.trim(),
        document_url: result.publicUrl,
      });
      if (error) throw error;

      await fetchDocuments(selectedItem.customer.id);
      setNewDocDescription("");
      setNewDocFile(null);
      setIsAddDocumentOpen(false);
      showToast("המסמך נוסף בהצלחה", "success");
    } catch {
      showToast("שגיאה בהעלאת המסמך", "error");
    } finally {
      setIsUploadingDoc(false);
    }
  };

  const handleDeleteDocument = (docId: string) => {
    if (!selectedItem?.customer) return;
    const customerId = selectedItem.customer.id;
    confirm("האם למחוק את המסמך?", async () => {
      const supabase = createClient();
      await supabase.from("customer_documents").delete().eq("id", docId);
      await fetchDocuments(customerId);
      showToast("המסמך נמחק", "success");
    });
  };

  // ─── Monthly payments computed ─────────────────────────────

  const monthlyPayments = payments.filter((p) => {
    const d = new Date(p.payment_date);
    return d.getFullYear() === detailMonth.getFullYear() && d.getMonth() === detailMonth.getMonth();
  });
  const monthlyTotal = monthlyPayments.reduce((sum, p) => sum + Number(p.amount), 0);
  const totalIncome = payments.reduce((sum, p) => sum + Number(p.amount), 0);
  // Services display: customer_payments.amount is stored NET; show GROSS (incl.
  // VAT) in the income section to match the invoices tab / cashflow / dashboard.
  // Foreign customers are VAT-exempt, and non-services keep the raw value.
  const svcGrossMul =
    selectedItem?.business?.business_type === "services" && !selectedItem?.customer?.is_foreign
      ? 1 + (Number(selectedItem?.business?.vat_percentage) || 0.18)
      : 1;

  // Per-customer monthly billing breakdown. Returns null when the section
  // should not render (no retainer + no payments). All amounts are
  // VAT-inclusive unless customer.is_foreign === true.
  // Services flow only: manual invoices are added on top of the retainer
  // forecast. The non-services flow lists customer_invoices directly.
  const billingSummary = useMemo<BillingSummary | null>(() => {
    const customer = selectedItem?.customer;
    if (!customer) return null;
    const isServices = selectedItem?.business?.business_type === "services";
    return computeBillingSummary(
      customer,
      selectedItem?.business?.vat_percentage ?? null,
      payments,
      isServices ? customerInvoices : [],
    );
  }, [selectedItem, payments, customerInvoices]);

  // Open-debt per customer for ALL customers in scope — drives the red
  // "חייב ₪X" line on each card and the total-debt KPI in the page header.
  // Uses the same computeBillingSummary helper as the in-Sheet table.
  // computeBillingSummary works in NET; the cards and the header show GROSS,
  // so apply the same rule as the invoices table: x(1+vat) unless is_foreign.
  const debtByCustomerId = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of displayItems) {
      if (!item.customer) continue;
      const customerPayments = allPayments.filter((p) => p.customer_id === item.customer!.id);
      // Services flow only: manual invoices add to the expected amount.
      const customerManualInvoices = item.business?.business_type === "services"
        ? allInvoices.filter((inv) => inv.customer_id === item.customer!.id)
        : [];
      const summary = computeBillingSummary(
        item.customer,
        item.business?.vat_percentage ?? null,
        customerPayments,
        customerManualInvoices,
      );
      const vatRate = Number(item.business?.vat_percentage) || 0.18;
      const grossMul = item.customer.is_foreign ? 1 : 1 + vatRate;
      map.set(item.customer.id, (summary?.totalOpen ?? 0) * grossMul);
    }
    return map;
  }, [displayItems, allPayments, allInvoices]);

  const totalDebtAllCustomers = useMemo(() => {
    let sum = 0;
    for (const debt of debtByCustomerId.values()) sum += debt;
    return sum;
  }, [debtByCustomerId]);

  // ─── Handlers ──────────────────────────────────────────────

  const handleOpenDetail = async (item: CustomerDisplay) => {
    setSelectedItem(item);
    setSelectedOpenMonths(new Set());
    setBulkPayOpen(false);
    setBulkPayEntries([]);
    setBulkPayReference("");
    setBulkPayReceiptFile(null);
    setBulkPayNotes("");
    setDetailMonth(new Date(new Date().getFullYear(), new Date().getMonth(), 1));
    setIsAddPaymentOpen(false);
    setIsAddServiceOpen(false);
    setIsAddDocumentOpen(false);
    setCustomerSurvey(null);
    setSurveyResponses([]);
    setIsDetailOpen(true);
    if (item.customer) {
      await Promise.all([
        fetchPayments(item.customer.id),
        fetchServices(item.customer.id),
        fetchDocuments(item.customer.id),
        fetchCustomerInvoices(item.customer.id),
      ]);

      // Fetch survey if retainer completed
      if (item.customer.retainer_status === 'completed') {
        const supabase = createClient();
        const { data: survey } = await supabase
          .from("customer_surveys")
          .select("id, token, is_completed, created_at")
          .eq("customer_id", item.customer.id)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        setCustomerSurvey(survey);
        if (survey?.is_completed) {
          const { data: responses } = await supabase
            .from("customer_survey_responses")
            .select("question_key, answer_value")
            .eq("survey_id", survey.id);
          setSurveyResponses(responses || []);
        }
      }
    } else {
      setPayments([]);
      setServices([]);
      setCustomerInvoices([]);
    }
  };

  const handleCloseDetail = () => {
    setIsDetailOpen(false);
    setSelectedItem(null);
    setSelectedOpenMonths(new Set());
    setBulkPayOpen(false);
    setBulkPayEntries([]);
    setBulkPayReceiptFile(null);
    setPayments([]);
    setServices([]);
    setCustomerInvoices([]);
    setCustomerSurvey(null);
    setSurveyResponses([]);
    setCustomerDocuments([]);
    setIsAddDocumentOpen(false);
  };

  const getTodayStr = () => new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD local tz

  const resetForm = () => {
    const today = getTodayStr();
    setFContactName("");
    setFBusinessName("");
    setFCompanyName("");
    setFTaxId("");
    setFWorkStartDate(today);
    setFSetupFee("");
    setFPaymentTerms("");
    setFNotes("");
    setFIsActive(true);
    setFIsForeign(false);
    setFCustomerPaymentMethod("");
    setFCustomerBusinessType("");
    setFCustomerBusinessTypeOther("");
    setFLinkedIncomeSourceId("");
    setAgreementFile(null);
    setFormBusinessId(null);
    setFormBusinessName("");
    setFRetainerAmount("");
    setFRetainerType("");
    setFRetainerMonths("");
    setFRetainerStartDate(today);
    setFRetainerDayOfMonth("1");
    setFLaborType("");
    setFLaborMonthlySalary("");
    setFLaborHourlyRate("");
    setFPhone("");
    setFEmail("");
    setFReferralSource("");
    setFReferralSourceOther("");
    setShowMoreDetails(false);
    setFPaidOnSetup(false);
    setFPaidOnSetupMethod("");
    setFSetupExtraPayments([]);
    setFormErrors(new Set());
  };

  const handleCloseForm = () => {
    setIsFormOpen(false);
    setIsEditMode(false);
    setEditingCustomer(null);
    resetForm();
  };

  // Open form to create/edit customer record for a business
  const handleSetupCustomer = (item: CustomerDisplay) => {
    setFormBusinessId(item.business.id);
    setFormBusinessName(item.business.name);

    if (item.customer) {
      // Edit existing customer record
      setFContactName(item.customer.contact_name);
      setFBusinessName(item.customer.business_name);
      setFCompanyName(item.customer.company_name || "");
      setFTaxId(item.customer.tax_id || item.business.tax_id || "");
      setFWorkStartDate(item.customer.work_start_date || "");
      setFSetupFee(item.customer.setup_fee || "");
      setFPaymentTerms(item.customer.payment_terms || "");
      setFNotes(item.customer.notes || "");
      setFIsActive(item.customer.is_active);
      setFIsForeign(item.customer.is_foreign || false);
      setFCustomerPaymentMethod(item.customer.payment_method || "");
      setFCustomerBusinessType(item.customer.business_type || "");
      setFCustomerBusinessTypeOther(item.customer.business_type_other || "");
      setFLinkedIncomeSourceId(item.customer.linked_income_source_id || "");
      setFRetainerAmount(item.customer.retainer_amount != null ? String(item.customer.retainer_amount) : "");
      setFRetainerType(item.customer.retainer_type || "");
      setFRetainerMonths(item.customer.retainer_months != null ? String(item.customer.retainer_months) : "");
      setFRetainerStartDate(item.customer.retainer_start_date || item.customer.work_start_date || "");
      setFRetainerDayOfMonth(item.customer.retainer_day_of_month != null ? String(item.customer.retainer_day_of_month) : "1");
      setFLaborType(item.customer.labor_type || "");
      setFLaborMonthlySalary(item.customer.labor_monthly_salary != null ? String(item.customer.labor_monthly_salary) : "");
      setFLaborHourlyRate(item.customer.labor_hourly_rate != null ? String(item.customer.labor_hourly_rate) : "");
      setFPhone(item.customer.phone || "");
      setFEmail(item.customer.email || "");
      // referral_source is stored as "facebook" | "google" | "referral" | "instagram" | "other:<text>"
      const rs = item.customer.referral_source || "";
      if (rs.startsWith("other:")) {
        setFReferralSource("other");
        setFReferralSourceOther(rs.substring("other:".length));
      } else {
        setFReferralSource(rs);
        setFReferralSourceOther("");
      }
      // In edit mode, "more details" should auto-expand only if we have data for it.
      setShowMoreDetails(Boolean(item.customer.phone || item.customer.email || item.customer.referral_source));
      // Edit mode never re-creates initial payments — clear those toggles.
      setFPaidOnSetup(false);
      setFPaidOnSetupMethod("");
      setFSetupExtraPayments([]);
      setEditingCustomer(item.customer);
      setIsEditMode(true);
    } else {
      // New customer record for this business
      resetForm();
      setFormBusinessId(item.business.id);
      setFormBusinessName(item.business.name);
      setFBusinessName(item.business.name);
      setFTaxId(item.business.tax_id || "");
      setIsEditMode(false);
    }

    setIsDetailOpen(false);
    setIsFormOpen(true);
  };

  // Open form for new customer
  const handleAddStandaloneCustomer = () => {
    resetForm();
    resetCleared();
    if (selectedBusinesses.length > 0) {
      // Link to selected business (both admin and regular users)
      const biz = allBusinesses.find(b => b.id === selectedBusinesses[0]);
      setFormBusinessId(selectedBusinesses[0]);
      setFormBusinessName(biz?.name || "");
      setFBusinessName(biz?.name || "");
    } else {
      setFormBusinessId(null);
      setFormBusinessName("");
    }
    setIsEditMode(false);
    setEditingCustomer(null);
    setIsFormOpen(true);
  };

  const handleEditCustomer = () => {
    if (!selectedItem) return;
    handleSetupCustomer(selectedItem);
  };

  const handleSaveCustomer = async () => {
    const errors = new Set<string>();
    if (!fContactName.trim()) errors.add("contactName");
    if (!fBusinessName.trim()) errors.add("businessName");
    if (errors.size > 0) {
      setFormErrors(errors);
      const missing: string[] = [];
      if (errors.has("contactName")) missing.push("שם הלקוח");
      if (errors.has("businessName")) missing.push("שם העסק");
      showToast(`חובה למלא: ${missing.join(", ")}`, "error");
      // Scroll to first error
      const firstErrorEl = document.querySelector('[data-field-error="true"]');
      if (firstErrorEl) firstErrorEl.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    setFormErrors(new Set());

    setIsSubmitting(true);
    const supabase = createClient();

    try {
      let agreementUrl = isEditMode ? editingCustomer?.agreement_url || null : null;

      if (agreementFile) {
        const ext = agreementFile.name.split(".").pop() || "pdf";
        const path = `customer-agreements/${generateUUID()}.${ext}`;
        const result = await uploadFile(agreementFile, path, "assets");
        if (result.success && result.publicUrl) {
          agreementUrl = result.publicUrl;
        } else {
          showToast(result.error || "שגיאה בהעלאת הקובץ", "error");
          setIsSubmitting(false);
          return;
        }
      }

      // Parse retainer fields
      const retainerAmount = fRetainerAmount ? parseFloat(fRetainerAmount) : null;
      const retainerType = (fRetainerType as 'monthly' | 'one_time' | 'fixed_term') || null;
      const retainerMonths = fRetainerMonths ? parseInt(fRetainerMonths, 10) : null;
      const retainerDayOfMonth = fRetainerDayOfMonth ? parseInt(fRetainerDayOfMonth, 10) : null;

      // Compute end date for fixed_term
      let retainerEndDate: string | null = null;
      if (retainerType === 'fixed_term' && fRetainerStartDate && retainerMonths) {
        const startDate = new Date(fRetainerStartDate);
        startDate.setMonth(startDate.getMonth() + retainerMonths);
        retainerEndDate = startDate.toISOString().split('T')[0];
      }

      // Encode referral_source as "facebook" | "google" | "referral" | "instagram" | "other:<text>"
      let referralSourceValue: string | null = null;
      if (fReferralSource === "other") {
        const otherText = fReferralSourceOther.trim();
        referralSourceValue = otherText ? `other:${otherText}` : "other";
      } else if (fReferralSource) {
        referralSourceValue = fReferralSource;
      }

      const customerData = {
        business_id: formBusinessId || null,
        contact_name: fContactName.trim(),
        business_name: fBusinessName.trim(),
        company_name: fCompanyName.trim() || null,
        tax_id: fTaxId.trim() || null,
        work_start_date: fWorkStartDate || null,
        setup_fee: fSetupFee.trim() || null,
        payment_terms: fPaymentTerms.trim() || null,
        agreement_url: agreementUrl,
        notes: fNotes.trim() || null,
        is_active: fIsActive,
        is_foreign: fIsForeign,
        payment_method: fCustomerPaymentMethod || null,
        business_type: fCustomerBusinessType || null,
        business_type_other: fCustomerBusinessType === "other" ? (fCustomerBusinessTypeOther.trim() || null) : null,
        phone: fPhone.trim() || null,
        email: fEmail.trim() || null,
        referral_source: referralSourceValue,
        retainer_amount: retainerAmount,
        retainer_type: retainerType,
        retainer_months: retainerMonths,
        retainer_start_date: fRetainerStartDate || null,
        retainer_end_date: retainerEndDate,
        retainer_day_of_month: retainerDayOfMonth,
        retainer_status: retainerAmount && retainerAmount > 0 ? (isEditMode && editingCustomer?.retainer_status ? editingCustomer.retainer_status : 'active' as const) : null,
        labor_type: fLaborType || null,
        labor_monthly_salary: fLaborMonthlySalary ? parseFloat(fLaborMonthlySalary) : null,
        labor_hourly_rate: fLaborHourlyRate ? parseFloat(fLaborHourlyRate) : null,
      };

      let savedCustomerId: string | null = null;
      let existingLinkedSourceId: string | null = null;

      if (isEditMode && editingCustomer) {
        savedCustomerId = editingCustomer.id;
        existingLinkedSourceId = editingCustomer.linked_income_source_id || null;

        const { error } = await supabase
          .from("customers")
          .update(customerData)
          .eq("id", editingCustomer.id);

        if (error) {
          showToast("שגיאה בעדכון לקוח", "error");
          console.error(error);
          setIsSubmitting(false);
          return;
        }
        showToast("הלקוח עודכן בהצלחה", "success");
      } else {
        savedCustomerId = generateUUID();
        const { error } = await supabase
          .from("customers")
          .insert({ id: savedCustomerId, ...customerData });

        if (error) {
          showToast(`שגיאה בשמירת לקוח: ${error.message}`, "error");
          console.error("Customer insert error:", error, "Data:", customerData);
          setIsSubmitting(false);
          return;
        }
        showToast("הלקוח נשמר בהצלחה", "success");
        clearDraft();
      }

      // Link or create income_source for retainer (#35)
      if (retainerAmount && retainerAmount > 0 && formBusinessId && savedCustomerId) {
        if (fLinkedIncomeSourceId) {
          // User chose an existing income source — link it directly
          await supabase
            .from("customers")
            .update({ linked_income_source_id: fLinkedIncomeSourceId })
            .eq("id", savedCustomerId);
        } else if (!existingLinkedSourceId) {
          // Auto-create a new income source
          const incomeSourceId = generateUUID();
          const { error: incomeError } = await supabase
            .from("income_sources")
            .insert({
              id: incomeSourceId,
              business_id: formBusinessId,
              name: `ריטיינר - ${fBusinessName.trim()}`,
              is_active: true,
            });

          if (!incomeError) {
            await supabase
              .from("customers")
              .update({ linked_income_source_id: incomeSourceId })
              .eq("id", savedCustomerId);
          } else {
            console.error("Error creating income source:", incomeError);
          }
        }
      }

      // ── Create initial retainer payment if "האם שולם?" was checked ──
      // Only on new-customer creation (not edit) — and only when there's a
      // retainer to compute against (no retainer → nothing to bill, the
      // checkbox is effectively a no-op).
      if (
        !isEditMode &&
        savedCustomerId &&
        fPaidOnSetup &&
        retainerAmount &&
        retainerAmount > 0
      ) {
        // Convention: customer_payments.amount is pre-VAT (net). DB trigger
        // bridge_customer_payment_to_daily_income() handles the VAT math when
        // posting to daily_entries for services-type businesses.
        const initialPaymentDate = fRetainerStartDate || fWorkStartDate || new Date().toISOString().split("T")[0];
        const { error: initialPaymentError } = await supabase
          .from("customer_payments")
          .insert({
            id: generateUUID(),
            customer_id: savedCustomerId,
            payment_date: initialPaymentDate,
            amount: retainerAmount,
            description: "תשלום ראשוני (הקמה)",
            payment_method: fPaidOnSetupMethod || null,
            notes: null,
          });
        if (initialPaymentError) {
          console.error("Initial payment insert error:", initialPaymentError);
        }
      }

      // ── Create extra setup payments (e.g. setup fee + one-offs) ──
      // For each extra: create customer_service + (if isPaid) customer_payment.
      // Edit mode skips this — extras are creation-only to avoid double-charging
      // when a user re-opens the form.
      if (!isEditMode && savedCustomerId && fSetupExtraPayments.length > 0) {
        for (const extra of fSetupExtraPayments) {
          const amt = parseFloat(extra.amount);
          if (!extra.name.trim() || isNaN(amt) || amt <= 0) continue;
          const serviceDate = extra.date || fWorkStartDate || new Date().toISOString().split("T")[0];
          await supabase.from("customer_services").insert({
            id: generateUUID(),
            customer_id: savedCustomerId,
            name: extra.name.trim(),
            amount: amt,
            service_date: serviceDate,
            notes: null,
          });
          if (extra.isPaid) {
            await supabase.from("customer_payments").insert({
              id: generateUUID(),
              customer_id: savedCustomerId,
              payment_date: serviceDate,
              amount: amt,
              description: extra.name.trim(),
              payment_method: extra.paymentMethod || null,
              notes: null,
            });
          }
        }
      }

      setRefreshTrigger((prev) => prev + 1);
      handleCloseForm();
    } catch (err) {
      console.error("Save error:", err);
      showToast("שגיאה בשמירת לקוח", "error");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteCustomer = () => {
    if (!selectedItem?.customer) return;
    const hasHistory = payments.length > 0 || services.length > 0;
    const message = hasHistory
      ? "ללקוח יש תשלומים/שירותים. למחוק את הלקוח ואת כל הרשומות הקשורות?"
      : "האם למחוק את רשומת הלקוח?";
    confirm(message, async () => {
      const supabase = createClient();
      const customerId = selectedItem!.customer!.id;
      const now = new Date().toISOString();

      // Cascade soft-delete: payments, services, invoices, then the customer
      // itself. Run in parallel; ignore individual errors so a missing table
      // doesn't block the customer delete.
      await Promise.all([
        supabase.from("customer_payments").update({ deleted_at: now }).eq("customer_id", customerId).is("deleted_at", null),
        supabase.from("customer_services").update({ deleted_at: now }).eq("customer_id", customerId).is("deleted_at", null),
        supabase.from("customer_invoices").update({ deleted_at: now }).eq("customer_id", customerId).is("deleted_at", null),
      ]);

      const { error } = await supabase
        .from("customers")
        .update({ deleted_at: now })
        .eq("id", customerId);

      if (error) {
        showToast("שגיאה במחיקת לקוח", "error");
      } else {
        showToast("הלקוח נמחק", "success");
        handleCloseDetail();
        setRefreshTrigger((prev) => prev + 1);
      }
    });
  };

  // ─── Payment Handlers ─────────────────────────────────────

  const handleAddPayment = async () => {
    if (!selectedItem?.customer || !newPaymentDate || !newPaymentAmount) return;

    const amount = parseFloat(newPaymentAmount);
    if (isNaN(amount) || amount <= 0) {
      showToast("יש להזין סכום תקין", "error");
      return;
    }

    setIsSubmitting(true);
    const supabase = createClient();
    const { error } = await supabase.from("customer_payments").insert({
      id: generateUUID(),
      customer_id: selectedItem.customer.id,
      payment_date: newPaymentDate,
      amount,
      description: newPaymentDescription.trim() || null,
      payment_method: newPaymentMethod || null,
      notes: newPaymentNotes.trim() || null,
    });

    if (error) {
      showToast("שגיאה בשמירת תשלום", "error");
      console.error(error);
    } else {
      showToast("התשלום נשמר", "success");
      setNewPaymentDate("");
      setNewPaymentAmount("");
      setNewPaymentDescription("");
      setNewPaymentMethod("");
      setNewPaymentNotes("");
      setIsAddPaymentOpen(false);
      await Promise.all([
        fetchPayments(selectedItem.customer.id),
        fetchCustomerInvoices(selectedItem.customer.id),
      ]);
    }
    setIsSubmitting(false);
  };

  // ─── Bulk-pay (services): pay selected open months ───────────────────
  //
  // The money's arrival date (payment_date) and the month it covers
  // (billing_month) are now separate. The user enters what the customer paid
  // (gross), optionally split into installments; allocateCustomerPayment()
  // pours it into the selected months oldest-first and returns one
  // customer_payments row per (installment, month).

  const BULK_PAY_MAX_INSTALLMENTS = 36;

  const round2 = (n: number) => Math.round(n * 100) / 100;
  const toYmd = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const parseAmountStr = (s: string) => parseFloat(String(s).replace(/[^\d.]/g, "")) || 0;
  const amountToStr = (n: number) => (n % 1 === 0 ? String(n) : n.toFixed(2));

  // Effective VAT rate for the open customer (0 for foreign customers).
  const bulkPayVatRate = (() => {
    if (selectedItem?.customer?.is_foreign) return 0;
    return Number(selectedItem?.business?.vat_percentage) || 0.18;
  })();

  // Selected open months (net) + their gross total - the default amount of the first entry.
  const bulkPaySelectedRows = useMemo(
    () => (billingSummary ? billingSummary.rows.filter((r) => selectedOpenMonths.has(r.key) && r.open > 0) : []),
    [billingSummary, selectedOpenMonths],
  );
  const bulkPaySelectedNet = bulkPaySelectedRows.reduce((s, r) => s + r.open, 0);
  const bulkPaySelectedGross = netToGross(bulkPaySelectedNet, bulkPayVatRate);

  // Split `total` into `count` installments. Rows the user edited by hand keep
  // their amount; the rest share the remainder equally (last one absorbs the
  // rounding). Existing dates are kept; new rows continue +1 month from the
  // first installment's date.
  const buildBulkPayInstallments = (
    count: number,
    total: number,
    startDate: string,
    previous: BulkPayInstallment[] = [],
  ): BulkPayInstallment[] => {
    const n = Math.min(BULK_PAY_MAX_INSTALLMENTS, Math.max(1, count));
    const baseDate = previous[0]?.dateForInput || startDate;
    const [by, bm, bd] = baseDate.split("-").map(Number);

    const rows: BulkPayInstallment[] = [];
    for (let i = 0; i < n; i++) {
      const prev = previous[i];
      let dateForInput = prev?.dateForInput;
      if (!dateForInput) {
        // Always compute from the base date to avoid cumulative month overflow.
        const d = new Date(by, (bm - 1) + i, bd);
        dateForInput = toYmd(d);
      }
      rows.push({
        number: i + 1,
        dateForInput,
        amount: prev?.manuallyEdited ? prev.amount : 0,
        amountStr: prev?.manuallyEdited ? prev.amountStr : undefined,
        manuallyEdited: prev?.manuallyEdited || false,
      });
    }

    const manualSum = rows.filter((r) => r.manuallyEdited).reduce((s, r) => s + r.amount, 0);
    const autoIdx = rows.map((r, i) => (r.manuallyEdited ? -1 : i)).filter((i) => i >= 0);
    if (autoIdx.length > 0) {
      const remainder = Math.max(0, round2(total - manualSum));
      const each = round2(remainder / autoIdx.length);
      autoIdx.forEach((idx, k) => {
        rows[idx].amount = k === autoIdx.length - 1 ? round2(remainder - each * (autoIdx.length - 1)) : each;
      });
    }
    return rows;
  };

  const makeBulkPayEntry = (id: number, method: string, gross: number): BulkPayEntry => ({
    id,
    method,
    amount: gross > 0 ? amountToStr(gross) : "",
    amountTouched: false,
    installments: "1",
    customInstallments: buildBulkPayInstallments(1, gross, toYmd(new Date())),
  });

  const openBulkPay = () => {
    setBulkPayEntries([makeBulkPayEntry(1, selectedItem?.customer?.payment_method || "", bulkPaySelectedGross)]);
    setBulkPayReference("");
    setBulkPayReceiptFile(null);
    setBulkPayNotes("");
    setBulkPayOpen(true);
  };

  const closeBulkPay = () => {
    setBulkPayOpen(false);
    setBulkPayEntries([]);
    setBulkPayReference("");
    setBulkPayReceiptFile(null);
    setBulkPayNotes("");
  };

  // Re-default the first entry's amount when the month selection changes, but
  // only while the user has not typed in it.
  useEffect(() => {
    if (!bulkPayOpen) return;
    setBulkPayEntries((prev) => {
      if (prev.length === 0 || prev[0].amountTouched) return prev;
      const first = prev[0];
      const nextStr = bulkPaySelectedGross > 0 ? amountToStr(bulkPaySelectedGross) : "";
      if (first.amount === nextStr) return prev;
      const count = parseInt(first.installments, 10) || 1;
      return [
        { ...first, amount: nextStr, customInstallments: buildBulkPayInstallments(count, bulkPaySelectedGross, toYmd(new Date()), first.customInstallments) },
        ...prev.slice(1),
      ];
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bulkPayOpen, bulkPaySelectedGross]);

  const addBulkPayEntry = () => {
    setBulkPayEntries((prev) => {
      const newId = prev.length > 0 ? Math.max(...prev.map((p) => p.id)) + 1 : 1;
      const allocated = prev.reduce((s, p) => s + parseAmountStr(p.amount), 0);
      const remaining = Math.max(0, round2(bulkPaySelectedGross - allocated));
      const startDate = prev[0]?.customInstallments[0]?.dateForInput || toYmd(new Date());
      return [
        ...prev,
        {
          id: newId,
          method: "",
          amount: remaining > 0 ? amountToStr(remaining) : "",
          amountTouched: true,
          installments: "1",
          customInstallments: buildBulkPayInstallments(1, remaining, startDate),
        },
      ];
    });
  };

  const removeBulkPayEntry = (id: number) => {
    setBulkPayEntries((prev) => (prev.length > 1 ? prev.filter((p) => p.id !== id) : prev));
  };

  const updateBulkPayEntryMethod = (id: number, method: string) => {
    setBulkPayEntries((prev) => prev.map((p) => (p.id === id ? { ...p, method } : p)));
  };

  const updateBulkPayEntryAmount = (id: number, raw: string) => {
    // Allow only digits and a single decimal point.
    let val = raw.replace(/[^\d.]/g, "");
    const firstDot = val.indexOf(".");
    if (firstDot !== -1) val = val.slice(0, firstDot + 1) + val.slice(firstDot + 1).replace(/\./g, "");
    setBulkPayEntries((prev) => prev.map((p) => {
      if (p.id !== id) return p;
      const total = parseAmountStr(val);
      const count = parseInt(p.installments, 10) || 1;
      return {
        ...p,
        amount: val,
        amountTouched: true,
        customInstallments: buildBulkPayInstallments(count, total, toYmd(new Date()), p.customInstallments),
      };
    }));
  };

  const updateBulkPayEntryInstallments = (id: number, raw: string) => {
    const count = Math.min(BULK_PAY_MAX_INSTALLMENTS, Math.max(1, parseInt(raw, 10) || 1));
    setBulkPayEntries((prev) => prev.map((p) => {
      if (p.id !== id) return p;
      const total = parseAmountStr(p.amount);
      return {
        ...p,
        installments: String(count),
        customInstallments: buildBulkPayInstallments(count, total, toYmd(new Date()), p.customInstallments),
      };
    }));
  };

  const updateBulkPayInstallmentDate = (id: number, index: number, date: string) => {
    setBulkPayEntries((prev) => prev.map((p) => {
      if (p.id !== id) return p;
      const rows = [...p.customInstallments];
      if (rows[index]) rows[index] = { ...rows[index], dateForInput: date };
      return { ...p, customInstallments: rows };
    }));
  };

  // Each installment is independent: editing one never rewrites another. The
  // entry total follows the sum of its installments (same as /payments).
  const updateBulkPayInstallmentAmount = (id: number, index: number, raw: string) => {
    const cleaned = raw.replace(/[^\d.]/g, "");
    const amount = round2(parseFloat(cleaned) || 0);
    setBulkPayEntries((prev) => prev.map((p) => {
      if (p.id !== id) return p;
      const rows = [...p.customInstallments];
      if (rows[index]) rows[index] = { ...rows[index], amount, amountStr: cleaned, manuallyEdited: true };
      const sum = round2(rows.reduce((s, r) => s + (Number(r.amount) || 0), 0));
      return { ...p, amount: amountToStr(sum), amountTouched: true, customInstallments: rows };
    }));
  };

  const handleBulkPayMonths = async () => {
    if (!selectedItem?.customer || !billingSummary) return;
    const customer = selectedItem.customer;

    // ── Validation ──
    const rows = bulkPaySelectedRows;
    if (rows.length === 0) {
      showToast("יש לבחור לפחות חודש אחד", "error");
      return;
    }
    for (const entry of bulkPayEntries) {
      if (!entry.method) {
        showToast("יש לבחור אמצעי תשלום", "error");
        return;
      }
      const total = parseAmountStr(entry.amount);
      if (total <= 0) {
        showToast("יש להזין סכום תקין", "error");
        return;
      }
      if (entry.customInstallments.some((i) => !i.dateForInput)) {
        showToast("יש להזין תאריך לכל תשלום", "error");
        return;
      }
      const sum = entry.customInstallments.reduce((s, i) => s + (Number(i.amount) || 0), 0);
      if (Math.abs(sum - total) > 0.01) {
        showToast("סכום התשלומים אינו תואם לסכום הכולל", "error");
        return;
      }
    }
    if (bulkPayEntries.length === 0) {
      showToast("יש להוסיף אמצעי תשלום", "error");
      return;
    }

    setIsSubmitting(true);
    try {
      // ── Receipt upload (optional, no OCR) ──
      let receiptUrl: string | null = null;
      if (bulkPayReceiptFile) {
        const safeName = bulkPayReceiptFile.name.replace(/[^\w.\-]+/g, "_");
        const path = `customers/${customer.id}/payments/${generateUUID()}-${safeName}`;
        const result = await uploadFile(bulkPayReceiptFile, path, "assets");
        if (!result.publicUrl) throw new Error(result.error || "Upload failed");
        receiptUrl = result.publicUrl;
      }

      // ── Allocate installments into the selected months ──
      const openMonths: OpenMonth[] = rows.map((r) => ({ year: r.year, month: r.month, openNet: r.open }));
      const installments: InstallmentInput[] = bulkPayEntries.flatMap((entry) =>
        entry.customInstallments.map((i) => ({
          paymentMethod: entry.method,
          date: i.dateForInput,
          amountGross: Number(i.amount) || 0,
          installmentsCount: entry.customInstallments.length,
          installmentNumber: i.number,
        })),
      );
      const allocated = allocateCustomerPayment(openMonths, installments, bulkPayVatRate);
      if (allocated.length === 0) {
        showToast("אין סכום לרישום", "error");
        setIsSubmitting(false);
        return;
      }

      const labelByKey = new Map(rows.map((r) => [r.key, r.label]));
      const groupId = generateUUID();
      const inserts = allocated.map((row) => ({
        id: generateUUID(),
        customer_id: customer.id,
        payment_date: row.paymentDate,
        billing_month: row.billingMonth,
        amount: row.amountNet,
        description: `תשלום ${labelByKey.get(`${row.year}-${row.month}`) || row.billingMonth}`,
        payment_method: row.paymentMethod,
        installments_count: row.installmentsCount,
        installment_number: row.installmentNumber,
        reference_number: bulkPayReference.trim() || null,
        receipt_url: receiptUrl,
        notes: bulkPayNotes.trim() || null,
        payment_group_id: groupId,
      }));

      const supabase = createClient();
      const { error } = await supabase.from("customer_payments").insert(inserts);
      if (error) throw error;

      showToast(rows.length > 1 ? `${rows.length} חשבוניות שולמו` : "החשבונית שולמה", "success");
      setSelectedOpenMonths(new Set());
      closeBulkPay();
      await Promise.all([
        fetchPayments(customer.id),
        fetchCustomerInvoices(customer.id),
      ]);
    } catch (err) {
      console.error(err);
      showToast("שגיאה בתשלום החשבוניות", "error");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeletePayment = (paymentId: string) => {
    if (!selectedItem?.customer) return;
    confirm("האם למחוק את התשלום?", async () => {
      const supabase = createClient();
      const { error } = await supabase
        .from("customer_payments")
        .update({ deleted_at: new Date().toISOString() })
        .eq("id", paymentId);

      if (error) {
        showToast("שגיאה במחיקת תשלום", "error");
      } else {
        showToast("התשלום נמחק", "success");
        await Promise.all([
          fetchPayments(selectedItem!.customer!.id),
          fetchCustomerInvoices(selectedItem!.customer!.id),
        ]);
      }
    });
  };

  // ─── Service Handlers ────────────────────────────────────

  const resetServiceForm = () => {
    setNewServiceName("");
    setNewServiceAmount("");
    setNewServiceDate("");
    setNewServiceNotes("");
    setNewServiceType('one_time');
    setNewServiceMonths("");
    setNewServiceDayOfMonth("1");
    setNewServiceStartDate("");
    setIsAddServiceOpen(false);
  };

  // Find-or-revive an income source by (business_id, name). income_sources has a
  // partial UNIQUE(business_id, name) WHERE deleted_at IS NULL, so a plain INSERT
  // 409s when an active OR soft-deleted row with that name exists. Returns id|null.
  const ensureIncomeSource = async (
    supabase: ReturnType<typeof createClient>,
    businessId: string,
    name: string
  ): Promise<string | null> => {
    const { data: existing } = await supabase
      .from("income_sources")
      .select("id, deleted_at")
      .eq("business_id", businessId)
      .eq("name", name)
      .order("deleted_at", { ascending: true, nullsFirst: true }) // prefer active row
      .limit(1)
      .maybeSingle();
    if (existing) {
      if (existing.deleted_at) {
        await supabase.from("income_sources")
          .update({ deleted_at: null, is_active: true })
          .eq("id", existing.id);
      }
      return existing.id;
    }
    const id = generateUUID();
    const { error } = await supabase
      .from("income_sources")
      .insert({ id, business_id: businessId, name, is_active: true });
    if (error) { console.error("ensureIncomeSource insert error:", error); return null; }
    return id;
  };

  const handleAddService = async () => {
    if (!selectedItem?.customer || !newServiceName.trim() || !newServiceAmount) return;

    const amount = parseFloat(newServiceAmount);
    if (isNaN(amount) || amount <= 0) {
      showToast("יש להזין סכום תקין", "error");
      return;
    }

    const supabase = createClient();
    const customer = selectedItem.customer;
    const customerId = customer.id;

    // ── Retainer (recurring) — mirrors the main customer form. Sets the
    // customer's single retainer rather than creating a one-off service row. ──
    if (newServiceType === 'monthly' || newServiceType === 'fixed_term') {
      const dayOfMonth = parseInt(newServiceDayOfMonth, 10) || 1;
      const months = newServiceType === 'fixed_term' ? (parseInt(newServiceMonths, 10) || null) : null;
      if (newServiceType === 'fixed_term' && (!months || months <= 0)) {
        showToast("יש להזין כמות חודשים", "error");
        return;
      }
      const startDate = newServiceStartDate || new Date().toISOString().split('T')[0];
      let endDate: string | null = null;
      if (months) {
        const d = new Date(startDate);
        d.setMonth(d.getMonth() + months);
        endDate = d.toISOString().split('T')[0];
      }

      setIsSubmitting(true);
      const { error } = await supabase.from("customers").update({
        retainer_amount: amount,
        retainer_type: newServiceType,
        retainer_months: months,
        retainer_day_of_month: dayOfMonth,
        retainer_start_date: startDate,
        retainer_end_date: endDate,
        retainer_status: 'active',
      }).eq("id", customerId);

      if (error) {
        showToast("שגיאה בשמירת ריטיינר", "error");
        console.error(error);
        setIsSubmitting(false);
        return;
      }

      // Link an income source (robust against the partial-unique 409).
      let linkedId = customer.linked_income_source_id || null;
      if (!linkedId && customer.business_id) {
        linkedId = await ensureIncomeSource(supabase, customer.business_id, `ריטיינר - ${(customer.business_name || '').trim()}`);
        if (linkedId) {
          await supabase.from("customers").update({ linked_income_source_id: linkedId }).eq("id", customerId);
        }
      }

      // Optimistically reflect the new retainer in the open detail panel.
      setSelectedItem((prev) => prev && prev.customer ? {
        ...prev,
        customer: {
          ...prev.customer,
          retainer_amount: amount,
          retainer_type: newServiceType,
          retainer_months: months,
          retainer_day_of_month: dayOfMonth,
          retainer_start_date: startDate,
          retainer_end_date: endDate,
          retainer_status: 'active',
          linked_income_source_id: linkedId,
        },
      } : prev);

      showToast("הריטיינר נשמר", "success");
      resetServiceForm();
      setRefreshTrigger((prev) => prev + 1);
      setIsSubmitting(false);
      return;
    }

    // ── One-time product/service (creates a customer_services row) ──
    setIsSubmitting(true);
    const serviceId = generateUUID();
    const { error } = await supabase.from("customer_services").insert({
      id: serviceId,
      customer_id: customerId,
      name: newServiceName.trim(),
      amount,
      service_date: newServiceDate || new Date().toISOString().split('T')[0],
      notes: newServiceNotes.trim() || null,
    });

    if (error) {
      showToast("שגיאה בשמירת שירות", "error");
      console.error(error);
    } else {
      // Income recording into daily_entries/daily_income_breakdown (gross incl.
      // VAT) is handled server-side by the trg_bridge_customer_service trigger,
      // mirroring the customer_payments bridge. No client-side insert needed.
      showToast("השירות נשמר", "success");
      resetServiceForm();
      await fetchServices(customerId);
    }
    setIsSubmitting(false);
  };

  const handleDeleteService = (serviceId: string) => {
    if (!selectedItem?.customer) return;
    confirm("האם למחוק את השירות?", async () => {
      const supabase = createClient();
      const { error } = await supabase
        .from("customer_services")
        .update({ deleted_at: new Date().toISOString() })
        .eq("id", serviceId);

      if (error) {
        showToast("שגיאה במחיקת שירות", "error");
      } else {
        showToast("השירות נמחק", "success");
        await fetchServices(selectedItem!.customer!.id);
      }
    });
  };

  // ─── Draft Persistence ────────────────────────────────────

  const saveDraftData = useCallback(() => {
    if (!isFormOpen || isEditMode) return;
    saveDraft({
      fContactName, fBusinessName, fCompanyName, fTaxId,
      fWorkStartDate, fSetupFee, fPaymentTerms, fNotes,
      fRetainerAmount, fRetainerType, fRetainerMonths, fRetainerStartDate, fRetainerDayOfMonth,
      fLaborType, fLaborMonthlySalary, fLaborHourlyRate,
    });
  }, [saveDraft, isFormOpen, isEditMode, fContactName, fBusinessName, fCompanyName, fTaxId, fWorkStartDate, fSetupFee, fPaymentTerms, fNotes, fRetainerAmount, fRetainerType, fRetainerMonths, fRetainerStartDate, fRetainerDayOfMonth, fLaborType, fLaborMonthlySalary, fLaborHourlyRate]);

  useEffect(() => {
    if (draftRestored.current) saveDraftData();
  }, [saveDraftData]);

  useEffect(() => {
    if (isFormOpen && !isEditMode && !formBusinessId) {
      resetCleared();
      draftRestored.current = false;
      setTimeout(() => {
        const draft = restoreDraft();
        if (draft) {
          if (draft.fContactName) setFContactName(draft.fContactName as string);
          if (draft.fBusinessName) setFBusinessName(draft.fBusinessName as string);
          if (draft.fCompanyName) setFCompanyName(draft.fCompanyName as string);
          if (draft.fTaxId) setFTaxId(draft.fTaxId as string);
          if (draft.fWorkStartDate) setFWorkStartDate(draft.fWorkStartDate as string);
          if (draft.fSetupFee) setFSetupFee(draft.fSetupFee as string);
          if (draft.fPaymentTerms) setFPaymentTerms(draft.fPaymentTerms as string);
          if (draft.fNotes) setFNotes(draft.fNotes as string);
          if (draft.fRetainerAmount) setFRetainerAmount(draft.fRetainerAmount as string);
          if (draft.fRetainerType) setFRetainerType(draft.fRetainerType as string);
          if (draft.fRetainerMonths) setFRetainerMonths(draft.fRetainerMonths as string);
          if (draft.fRetainerStartDate) setFRetainerStartDate(draft.fRetainerStartDate as string);
          if (draft.fRetainerDayOfMonth) setFRetainerDayOfMonth(draft.fRetainerDayOfMonth as string);
          if (draft.fLaborType) setFLaborType(draft.fLaborType as string);
          if (draft.fLaborMonthlySalary) setFLaborMonthlySalary(draft.fLaborMonthlySalary as string);
          if (draft.fLaborHourlyRate) setFLaborHourlyRate(draft.fLaborHourlyRate as string);
        }
        draftRestored.current = true;
      }, 0);
    } else {
      draftRestored.current = true;
    }
  }, [isFormOpen, isEditMode, formBusinessId, restoreDraft, resetCleared]);

  // ─── Filtering ─────────────────────────────────────────────

  const filteredItems = useMemo(() => {
    const q = searchQuery.toLowerCase();
    const matched = displayItems.filter(
      (item) =>
        !searchQuery ||
        item.business.name.toLowerCase().includes(q) ||
        (item.customer?.contact_name?.toLowerCase().includes(q) ?? false) ||
        (item.customer?.business_name?.toLowerCase().includes(q) ?? false) ||
        (item.business.tax_id?.includes(searchQuery) ?? false)
    );
    // Final dedupe — never render the same customer card twice.
    const seen = new Set<string>();
    return matched.filter((item) => {
      const key = item.customer?.id ?? `biz:${item.business.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [displayItems, searchQuery]);

  // standaloneCustomers (customers without a business_id) are no longer
  // surfaced — see the fetch effect for the rationale.
  const totalCount = filteredItems.length;

  // ─── Render ────────────────────────────────────────────────

  return (
    <div dir="rtl" className="flex flex-col min-h-[calc(100vh-52px)] min-h-[calc(100dvh-52px)] text-white px-[5px] md:px-[20px] lg:px-[40px] py-[5px] pb-[80px] gap-[10px] mx-auto w-full max-w-[1600px]">
      <ConfirmDialog />

      {/* Document Preview Dialog */}
      <Dialog open={!!previewDocUrl} onOpenChange={(open) => !open && setPreviewDocUrl(null)}>
        <DialogContent className="max-w-[90vw] max-h-[90vh] w-[900px] h-[80vh] p-0 bg-[#1E1E2E] border-[#4C526B] overflow-hidden flex flex-col">
          <div className="flex items-center justify-between px-[16px] py-[10px] border-b border-[#4C526B]">
            <h3 className="text-[15px] font-bold text-white">תצוגת מסמך</h3>
            <div className="flex items-center gap-[8px]">
              <a
                href={previewDocUrl || "#"}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[13px] text-[#3F97FF] hover:underline"
              >
                פתח בלשונית חדשה
              </a>
            </div>
          </div>
          <div className="flex-1 overflow-hidden">
            {previewDocUrl && (
              <iframe
                src={previewDocUrl}
                title="תצוגת מסמך"
                className="w-full h-full border-0"
              />
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Header with financial summary (#31) */}
      <div className="flex flex-col gap-[7px] p-[5px]">
        {/* Financial Summary */}
        {(() => {
          const allCustomers = displayItems
            .filter(d => d.customer)
            .map(d => d.customer!);
          const activeRetainerTotal = allCustomers
            .filter(c => c.retainer_status === "active" && c.retainer_amount && c.retainer_amount > 0)
            .reduce((sum, c) => sum + (c.retainer_amount || 0), 0);
          const activeCount = allCustomers.filter(c => c.is_active).length;
          // Show header if there's any KPI worth showing — including total debt
          const shouldShow = activeRetainerTotal > 0 || totalDebtAllCustomers > 0;
          return shouldShow ? (
            <div id="onboarding-customers-summary" className="bg-[#6B21A8]/30 rounded-[10px] p-[12px] flex flex-row-reverse items-center justify-between gap-[10px]">
              <div className="flex flex-col items-center">
                <span className="text-[12px] text-white/60">הכנסה חודשית מריטיינרים</span>
                <span className="text-[20px] font-bold text-white ltr-num">₪{activeRetainerTotal.toLocaleString("he-IL")}</span>
              </div>
              {totalDebtAllCustomers > 0 && (
                <div className="flex flex-col items-center">
                  <span className="text-[12px] text-white/60">חייבים לי</span>
                  <span className="text-[20px] font-bold text-[#F64E60] ltr-num">₪{totalDebtAllCustomers.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}</span>
                </div>
              )}
              <div className="flex flex-col items-center">
                <span className="text-[12px] text-white/60">לקוחות פעילים</span>
                <span className="text-[18px] font-bold text-white">{activeCount}</span>
              </div>
            </div>
          ) : null;
        })()}
        {/* Add Standalone Customer Button */}
        <Button
          id="onboarding-customers-add"
          variant="default"
          type="button"
          onClick={handleAddStandaloneCustomer}
          className="w-full md:w-auto min-h-[50px] bg-[#6B21A8] text-white text-[16px] font-semibold rounded-[5px] px-[24px] py-[12px] transition-colors duration-200 hover:bg-[#7C3AED] shadow-[0_7px_30px_-10px_rgba(41,49,138,0.1)]"
        >
          הוספת לקוח/הכנסה חדשה
        </Button>
      </div>

      {/* Main Content Container */}
      <div className="flex-1 flex flex-col bg-[#0F1535] rounded-[10px] p-[5px_7px]">
        {/* Count and Search */}
        <div id="onboarding-customers-search" className="flex items-center gap-[10px] mb-[10px]">
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            title="חיפוש"
            onClick={() => {
              setIsSearchOpen(!isSearchOpen);
              if (isSearchOpen) setSearchQuery("");
            }}
            className="w-[30px] h-[30px] flex items-center justify-center text-white opacity-45 hover:opacity-100 transition-opacity"
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
              <circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="2" />
              <path d="M16 16L20 20" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </Button>
          {isSearchOpen ? (
            <Input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="חיפוש לקוח..."
              className="bg-[#6B21A8]/30 border border-[#6B6B6B] rounded-[7px] px-[12px] py-[6px] text-white text-[14px] placeholder:text-white/50 focus:outline-none focus:border-[#6B21A8] flex-1 text-right"
              autoFocus
            />
          ) : (
            <span className="text-[18px] font-bold text-white">{totalCount} לקוחות</span>
          )}
          <div className="ms-auto">
            <CustomersHelpButton />
          </div>
        </div>

        {/* Grid */}
        <div id="onboarding-customers-grid" className="flex-1 overflow-auto mt-[15px] mx-0">
          {isLoading ? (
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-[26px]">
              {[...Array(6)].map((_, i) => (
                <div
                  key={`skeleton-${i}`}
                  className="bg-[#6B21A8] rounded-[10px] p-[7px] min-h-[170px] flex flex-col items-center justify-center gap-[10px] animate-pulse"
                >
                  <div className="w-[120px] flex justify-center">
                    <div className="h-[16px] bg-white/20 rounded w-[100px]" />
                  </div>
                  <div className="w-[80px] flex justify-center">
                    <div className="h-[14px] bg-white/10 rounded w-[70px]" />
                  </div>
                </div>
              ))}
            </div>
          ) : totalCount === 0 ? (
            <div className="flex flex-col items-center justify-center py-[50px]">
              <svg width="60" height="60" viewBox="0 0 24 24" fill="none" className="text-[#979797] mb-[10px]">
                <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                <circle cx="9" cy="7" r="4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                <path d="M22 21v-2a4 4 0 0 0-3-3.87" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                <path d="M16 3.13a4 4 0 0 1 0 7.75" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
              <span className="text-[14px] text-[#979797]">
                {searchQuery ? "לא נמצאו לקוחות" : "אין לקוחות עדיין"}
              </span>
            </div>
          ) : (
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-[26px]">
              {/* Business-linked cards */}
              {filteredItems.map((item) => (
                <Button
                  variant="ghost"
                  key={item.customer?.id ?? `biz:${item.business.id}`}
                  type="button"
                  onClick={() => handleOpenDetail(item)}
                  className={`bg-[#6B21A8] rounded-[10px] p-[7px] min-h-[170px] h-auto flex flex-col items-center justify-center gap-[10px] transition-colors duration-200 hover:bg-[#7C3AED] cursor-pointer relative ${item.customer && !item.customer.is_active ? "opacity-40" : ""}`}
                >
                  {/* Setup badge */}
                  {!item.customer && (
                    <Badge className="absolute top-[6px] left-[6px] text-[10px] bg-[#F6A609]/80 text-white px-[6px] py-[2px] rounded-full font-bold">
                      טרם הוקם
                    </Badge>
                  )}

                  {/* Inactive badge */}
                  {item.customer && !item.customer.is_active && (
                    <Badge className="absolute top-[6px] left-[6px] text-[10px] bg-[#F64E60]/80 text-white px-[6px] py-[2px] rounded-full font-bold">
                      לא פעיל
                    </Badge>
                  )}

                  {/* The customer's own identity — prefer business_name, fall
                      back to contact_name. We avoid item.business.name (the
                      service provider's business) and also reject business_name
                      if it accidentally matches the provider's name - bad data
                      from imports/typos used to render "בדיקות" on every card. */}
                  {(() => {
                    const customerBizName = item.customer?.business_name?.trim();
                    const contact = item.customer?.contact_name?.trim();
                    const ownerName = item.business.name?.trim();
                    const usableBizName = customerBizName && customerBizName !== ownerName
                      ? customerBizName
                      : null;
                    const primary = usableBizName || contact || ownerName || "";
                    const secondary = usableBizName && contact ? contact : null;
                    return (
                      <>
                        <div className="w-[60px] h-[60px] rounded-full bg-white/10 flex items-center justify-center border-2 border-white/20">
                          <span className="text-[22px] font-bold text-white/60">
                            {primary.charAt(0)}
                          </span>
                        </div>
                        <div className="w-full max-w-[160px] text-center px-[4px]">
                          <span className="text-[18px] font-bold text-white leading-[1.4]">
                            {primary}
                          </span>
                        </div>
                        {secondary && (
                          <span className="text-[14px] text-white/70 text-center">{secondary}</span>
                        )}
                      </>
                    );
                  })()}

                  {/* Retainer info */}
                  {item.customer?.retainer_amount && item.customer.retainer_amount > 0 && (
                    <div className="flex flex-col items-center gap-[4px]">
                      <span className="text-[13px] text-purple-300 font-medium">
                        ₪{item.customer.retainer_amount.toLocaleString("he-IL")}
                      </span>
                      {item.customer.retainer_status && (
                        <Badge className={`text-[10px] px-[6px] py-[1px] rounded-full font-bold ${
                          item.customer.retainer_status === 'active'
                            ? 'bg-[#0BB783]/20 text-[#0BB783]'
                            : item.customer.retainer_status === 'paused'
                            ? 'bg-[#F6A609]/20 text-[#F6A609]'
                            : 'bg-white/10 text-white/50'
                        }`}>
                          {item.customer.retainer_status === 'active' ? 'פעיל' : item.customer.retainer_status === 'paused' ? 'מושהה' : 'הסתיים'}
                        </Badge>
                      )}
                    </div>
                  )}

                  {/* Open debt — only if > 0 */}
                  {item.customer && (debtByCustomerId.get(item.customer.id) ?? 0) > 0 && (
                    <span className="text-[12px] text-[#F64E60] font-bold" dir="rtl">
                      חייב ₪{(debtByCustomerId.get(item.customer.id) ?? 0).toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}
                    </span>
                  )}
                </Button>
              ))}

              {/* Standalone customers (no linked business) used to render
                  here for admins as part of the legacy amazpen-internal CRM.
                  The customers page is now scoped strictly to a service
                  business's own clients, so there's no admin-only branch. */}
            </div>
          )}
        </div>
      </div>

      {/* ═══ Add/Edit Customer Form Sheet ═══ */}
      <Sheet open={isFormOpen} onOpenChange={(open) => !open && handleCloseForm()}>
        <SheetContent
          side="bottom"
          className="h-[calc(100vh-60px)] h-[calc(100dvh-60px)] bg-[#0f1535] border-t border-[#4C526B] overflow-y-auto rounded-t-[20px]"
          showCloseButton={false}
        >
          <SheetHeader className="border-b border-[#4C526B] pb-4">
            <div className="flex justify-between items-center flex-row-reverse">
              <Button
                variant="ghost"
                size="icon"
                type="button"
                onClick={handleCloseForm}
                className="text-[#7B91B0] hover:text-white transition-colors"
                title="סגור"
                aria-label="סגור"
              >
                <X className="w-6 h-6" />
              </Button>
              <SheetTitle className="text-white text-xl font-bold">
                {isEditMode ? "עריכת לקוח" : formBusinessId ? `הקמת לקוח - ${formBusinessName}` : "הוספת לקוח חדש"}
              </SheetTitle>
              <div className="w-[24px]" />
            </div>
          </SheetHeader>

          <div className="flex flex-col gap-[10px] px-[5px]" dir="rtl">
            {/* שם הלקוח */}
            <div className="flex flex-col gap-[5px]" data-field-error={formErrors.has("contactName") || undefined}>
              <label className={`text-[15px] font-medium text-right ${formErrors.has("contactName") ? "text-[#F64E60]" : "text-white"}`}>שם לקוח / שם העסק *</label>
              <div className={`border rounded-[10px] h-[50px] transition-colors ${formErrors.has("contactName") ? "border-[#F64E60] ring-1 ring-[#F64E60]/50" : "border-[#4C526B]"}`}>
                <Input
                  type="text"
                  title="שם הלקוח"
                  value={fContactName}
                  onChange={(e) => {
                    setFContactName(e.target.value);
                    if (formErrors.has("contactName")) setFormErrors(prev => { const n = new Set(prev); n.delete("contactName"); return n; });
                  }}
                  placeholder="שם העסק..."
                  className="w-full h-full bg-transparent text-white text-[14px] text-center rounded-[10px] border-none outline-none px-[10px] placeholder:text-white/30"
                />
              </div>
            </div>

            {/* שם העסק — מוצג רק בלקוח חדש ללא עסק מקושר; כשהעסק כבר נבחר השדה מיותר ומוסתר */}
            {!formBusinessId && (
              <div className="flex flex-col gap-[5px]" data-field-error={formErrors.has("businessName") || undefined}>
                <label className={`text-[15px] font-medium text-right ${formErrors.has("businessName") ? "text-[#F64E60]" : "text-white"}`}>שם העסק *</label>
                <div className={`border rounded-[10px] h-[50px] transition-colors ${formErrors.has("businessName") ? "border-[#F64E60] ring-1 ring-[#F64E60]/50" : "border-[#4C526B]"}`}>
                  <Input
                    type="text"
                    title="שם העסק"
                    value={fBusinessName}
                    onChange={(e) => {
                      setFBusinessName(e.target.value);
                      if (formErrors.has("businessName")) setFormErrors(prev => { const n = new Set(prev); n.delete("businessName"); return n; });
                    }}
                    placeholder='לדוגמה: פרגו נ"צ'
                    className="w-full h-full bg-transparent text-white text-[14px] text-center rounded-[10px] border-none outline-none px-[10px] placeholder:text-white/30"
                  />
                </div>
              </div>
            )}

            {/* תאריך תחילת עבודה */}
            <div className="flex flex-col gap-[5px]">
              <label className="text-[15px] font-medium text-white text-right">תאריך תחילת עבודה</label>
              <DatePickerField
                value={fWorkStartDate}
                onChange={(val) => {
                  setFWorkStartDate(val);
                  if (!fRetainerStartDate || fRetainerStartDate === fWorkStartDate) {
                    setFRetainerStartDate(val);
                  }
                }}
              />
            </div>

            {/* ── Retainer Section ── */}
            <div className="flex flex-col gap-[10px] mt-[10px] border border-[#7C3AED]/40 rounded-[10px] p-[12px] bg-[#6B21A8]/10">
              <h3 className="text-[15px] font-bold text-[#C4B5FD] text-right">תנאי התשלום</h3>

              {/* סכום */}
              <div className="flex flex-col gap-[5px]">
                <label className="text-[14px] font-medium text-white/80 text-right">{fIsForeign ? 'סכום (ללא מע"מ)' : 'סכום לפני מע"מ'}</label>
                <div className="border border-[#727BA0] rounded-[10px] h-[50px]">
                  <Input
                    type="tel"
                    title="סכום ריטיינר"
                    value={fRetainerAmount}
                    onChange={(e) => setFRetainerAmount(e.target.value)}
                    placeholder="0"
                    className="w-full h-full bg-transparent text-white text-[14px] text-center rounded-[10px] border-none outline-none px-[10px] placeholder:text-white/30"
                  />
                </div>
                {fRetainerAmount && parseFloat(fRetainerAmount) > 0 && (
                  <span className="text-[13px] text-[#C4B5FD] text-center">
                    {fIsForeign
                      ? `₪${parseFloat(fRetainerAmount).toLocaleString("he-IL")} (ללא מע"מ)`
                      : `₪${parseFloat(fRetainerAmount).toLocaleString("he-IL")} + מע"מ = ₪${(parseFloat(fRetainerAmount) * vatMultiplier).toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`
                    }
                  </span>
                )}
              </div>

              {/* ללא מע"מ: לקוח חו"ל או עוסק פטור (is_foreign) */}
              <div className="flex items-center gap-[10px] py-[5px]">
                <Button
                  variant="ghost"
                  type="button"
                  onClick={() => {
                    // Existing customer: the flag re-prices every past month
                    // on screen (display multiplies live), while invoices
                    // already written keep their VAT. Ask before changing it.
                    const next = !fIsForeign;
                    if (isEditMode && editingCustomer && next !== !!editingCustomer.is_foreign) {
                      confirm(
                        'שינוי המע"מ ללקוח קיים ישנה גם את הסכומים של החודשים הקודמים במסך הלקוח, בדשבורד ובתזרים. חשבוניות שכבר נוצרו לא ישתנו. להמשיך?',
                        () => setFIsForeign(next),
                      );
                      return;
                    }
                    setFIsForeign(next);
                  }}
                  className="flex items-center gap-[8px] px-0 hover:bg-transparent"
                >
                  <div className={`w-[20px] h-[20px] rounded-[4px] border-2 flex items-center justify-center transition-colors ${fIsForeign ? 'bg-[#3F97FF] border-[#3F97FF]' : 'border-[#4C526B]'}`}>
                    {fIsForeign && (
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                        <path d="M5 12L10 17L20 7" stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"/>
                      </svg>
                    )}
                  </div>
                  <span className="text-[14px] text-white">ללא מע&quot;מ (לקוח חו&quot;ל או עוסק פטור)</span>
                </Button>
              </div>

              {/* סוג תשלום */}
              <div className="flex flex-col gap-[5px]">
                <label className="text-[14px] font-medium text-white/80 text-right">סוג תשלום</label>
                <Select value={fRetainerType || "__none__"} onValueChange={(val) => setFRetainerType(val === "__none__" ? "" : val)}>
                  <SelectTrigger className="w-full bg-[#0F1535] border border-[#727BA0] rounded-[10px] h-[50px] px-[10px] text-[14px] text-white text-center">
                    <SelectValue placeholder="בחר סוג" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">בחר סוג</SelectItem>
                    <SelectItem value="monthly">ריטיינר חודשי</SelectItem>
                    <SelectItem value="one_time">חד פעמי</SelectItem>
                    <SelectItem value="fixed_term">מתמשך ל-X חודשים</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {/* כמות חודשים - only for fixed_term */}
              {fRetainerType === "fixed_term" && (
                <div className="flex flex-col gap-[5px]">
                  <label className="text-[14px] font-medium text-white/80 text-right">כמות חודשים</label>
                  <div className="border border-[#727BA0] rounded-[10px] h-[50px]">
                    <Input
                      type="tel"
                      title="כמות חודשים"
                      value={fRetainerMonths}
                      onChange={(e) => setFRetainerMonths(e.target.value)}
                      placeholder="12"
                      className="w-full h-full bg-transparent text-white text-[14px] text-center rounded-[10px] border-none outline-none px-[10px] placeholder:text-white/30"
                    />
                  </div>
                </div>
              )}

              {/* יום חיוב בחודש - for monthly or fixed_term */}
              {(fRetainerType === "monthly" || fRetainerType === "fixed_term") && (
                <div className="flex flex-col gap-[5px]">
                  <label className="text-[14px] font-medium text-white/80 text-right">יום חיוב בחודש</label>
                  <Select value={fRetainerDayOfMonth} onValueChange={setFRetainerDayOfMonth}>
                    <SelectTrigger className="w-full bg-[#0F1535] border border-[#727BA0] rounded-[10px] h-[50px] px-[10px] text-[14px] text-white text-center">
                      <SelectValue placeholder="בחר יום" />
                    </SelectTrigger>
                    <SelectContent>
                      {Array.from({ length: 28 }, (_, i) => i + 1).map((day) => (
                        <SelectItem key={day} value={String(day)}>
                          {day}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              {/* תאריך תחילת ריטיינר */}
              <div className="flex flex-col gap-[5px]">
                <label className="text-[14px] font-medium text-white/80 text-right">תאריך תחילת ריטיינר</label>
              <DatePickerField
                value={fRetainerStartDate}
                onChange={(val) => setFRetainerStartDate(val)}
              />
              </div>

              {/* מקור הכנסה מקושר (#35) */}
              {(() => {
                const bizSources = incomeSources.filter(s => s.business_id === formBusinessId);
                return bizSources.length > 0 ? (
                  <div className="flex flex-col gap-[5px]">
                    <label className="text-[14px] font-medium text-white/80 text-right">מקור הכנסה מקושר</label>
                    <Select value={fLinkedIncomeSourceId || "__none__"} onValueChange={(val) => setFLinkedIncomeSourceId(val === "__none__" ? "" : val)}>
                      <SelectTrigger className="w-full bg-[#0F1535] border border-[#727BA0] rounded-[10px] h-[50px] px-[10px] text-[14px] text-white text-center">
                        <SelectValue placeholder="ייצור אוטומטי" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">ייצור אוטומטי</SelectItem>
                        {bizSources.map((s) => (
                          <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ) : null;
              })()}

            </div>

            {/* ── Paid-on-setup checkbox (creation only — always visible) ── */}
            {!isEditMode && (
              <div className="flex flex-col gap-[8px] mt-[5px] border border-[#727BA0]/40 rounded-[10px] p-[12px] bg-white/5">
                <Button
                  variant="ghost"
                  type="button"
                  onClick={() => setFPaidOnSetup(!fPaidOnSetup)}
                  className="flex items-center gap-[8px] px-0 hover:bg-transparent justify-start"
                >
                  <div className={`w-[20px] h-[20px] rounded-[4px] border-2 flex items-center justify-center transition-colors ${fPaidOnSetup ? 'bg-[#0BB783] border-[#0BB783]' : 'border-[#4C526B]'}`}>
                    {fPaidOnSetup && (
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                        <path d="M5 12L10 17L20 7" stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"/>
                      </svg>
                    )}
                  </div>
                  <span className="text-[14px] text-white font-medium">התשלום הראשון כבר שולם</span>
                </Button>
                {fPaidOnSetup && (
                  <div className="flex flex-col gap-[5px]">
                    <label className="text-[13px] font-medium text-white/70 text-right">אמצעי תשלום</label>
                    <Select value={fPaidOnSetupMethod || "__none__"} onValueChange={(val) => setFPaidOnSetupMethod(val === "__none__" ? "" : val)}>
                      <SelectTrigger className="w-full bg-[#0F1535] border border-[#727BA0] rounded-[10px] h-[50px] px-[10px] text-[14px] text-white text-center">
                        <SelectValue placeholder="בחר אמצעי תשלום (אשראי/העברה/מזומן וכו׳)" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">בחר אמצעי תשלום</SelectItem>
                        {Object.entries(paymentMethodLabels).map(([key, label]) => (
                          <SelectItem key={key} value={key}>{label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>
            )}

            {/* ── Additional Setup Payments (creation only) ── */}
            {!isEditMode && (
              <div className="flex flex-col gap-[10px] mt-[10px] border border-[#727BA0]/40 rounded-[10px] p-[12px] bg-white/5">
                <h3 className="text-[15px] font-bold text-white text-right">תשלומים נוספים</h3>
                <span className="text-[12px] text-white/50 text-right">לדוגמה: דמי הקמה או כל תשלום חד-פעמי נוסף.</span>

                {fSetupExtraPayments.map((extra, idx) => (
                  <div key={extra.tempId} className="flex flex-col gap-[6px] bg-[#0F1535]/60 border border-[#4C526B] rounded-[10px] p-[10px]">
                    <div className="flex items-center justify-between">
                      <span className="text-[12px] text-white/50">תשלום #{idx + 1}</span>
                      <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        onClick={() => setFSetupExtraPayments((arr) => arr.filter((p) => p.tempId !== extra.tempId))}
                        className="text-[#F64E60]/70 hover:text-[#F64E60] text-[12px]"
                      >
                        הסר
                      </Button>
                    </div>
                    <div className="flex flex-col gap-[3px]">
                      <label className="text-[12px] text-white/70 text-right">סוג / שם תשלום</label>
                      <div className="border border-[#727BA0] rounded-[7px] h-[40px]">
                        <Input
                          type="text"
                          title="סוג תשלום"
                          value={extra.name}
                          onChange={(e) => setFSetupExtraPayments((arr) => arr.map((p) => p.tempId === extra.tempId ? { ...p, name: e.target.value } : p))}
                          placeholder="לדוגמה: דמי הקמה"
                          className="w-full h-full bg-transparent text-white text-[13px] text-center rounded-[7px] border-none outline-none px-[8px] placeholder:text-white/30"
                        />
                      </div>
                    </div>
                    <div className="flex flex-col gap-[3px]">
                      <label className="text-[12px] text-white/70 text-right">סכום (לפני מע&quot;מ)</label>
                      <div className="border border-[#727BA0] rounded-[7px] h-[40px]">
                        <Input
                          type="tel"
                          title="סכום"
                          value={extra.amount}
                          onChange={(e) => setFSetupExtraPayments((arr) => arr.map((p) => p.tempId === extra.tempId ? { ...p, amount: e.target.value } : p))}
                          placeholder="0"
                          className="w-full h-full bg-transparent text-white text-[13px] text-center rounded-[7px] border-none outline-none px-[8px] placeholder:text-white/30"
                        />
                      </div>
                    </div>
                    <div className="flex flex-col gap-[3px]">
                      <label className="text-[12px] text-white/70 text-right">תאריך</label>
                      <DatePickerField
                        value={extra.date}
                        onChange={(val) => setFSetupExtraPayments((arr) => arr.map((p) => p.tempId === extra.tempId ? { ...p, date: val } : p))}
                        className="h-[40px] rounded-[7px] text-[13px]"
                      />
                    </div>
                    <Button
                      variant="ghost"
                      type="button"
                      onClick={() => setFSetupExtraPayments((arr) => arr.map((p) => p.tempId === extra.tempId ? { ...p, isPaid: !p.isPaid } : p))}
                      className="flex items-center gap-[8px] px-0 hover:bg-transparent justify-start"
                    >
                      <div className={`w-[18px] h-[18px] rounded-[4px] border-2 flex items-center justify-center transition-colors ${extra.isPaid ? 'bg-[#0BB783] border-[#0BB783]' : 'border-[#4C526B]'}`}>
                        {extra.isPaid && (
                          <svg width="11" height="11" viewBox="0 0 24 24" fill="none">
                            <path d="M5 12L10 17L20 7" stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"/>
                          </svg>
                        )}
                      </div>
                      <span className="text-[13px] text-white">כבר שולם</span>
                    </Button>
                    {extra.isPaid && (
                      <div className="flex flex-col gap-[3px]">
                        <label className="text-[12px] text-white/70 text-right">אמצעי תשלום</label>
                        <Select value={extra.paymentMethod || "__none__"} onValueChange={(val) => setFSetupExtraPayments((arr) => arr.map((p) => p.tempId === extra.tempId ? { ...p, paymentMethod: val === "__none__" ? "" : val } : p))}>
                          <SelectTrigger className="w-full bg-[#0F1535] border border-[#727BA0] rounded-[7px] h-[40px] px-[8px] text-[13px] text-white text-center">
                            <SelectValue placeholder="בחר אמצעי תשלום" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="__none__">בחר אמצעי תשלום</SelectItem>
                            {Object.entries(paymentMethodLabels).map(([key, label]) => (
                              <SelectItem key={key} value={key}>{label}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    )}
                  </div>
                ))}

                <Button
                  variant="ghost"
                  type="button"
                  onClick={() => setFSetupExtraPayments((arr) => [...arr, {
                    tempId: generateUUID(),
                    name: "",
                    amount: "",
                    paymentMethod: "",
                    isPaid: false,
                    date: fWorkStartDate || new Date().toISOString().split("T")[0],
                  }])}
                  className="bg-white/5 hover:bg-white/10 text-white text-[13px] font-semibold py-[8px] rounded-[7px] border border-dashed border-[#727BA0]"
                >
                  + הוסף תשלום נוסף
                </Button>
              </div>
            )}

            {/* הערות */}
            <div className="flex flex-col gap-[5px]">
              <label className="text-[15px] font-medium text-white text-right">הערות</label>
              <div className="border border-[#727BA0] rounded-[10px] min-h-[80px] px-[10px] py-[8px]">
                <Textarea
                  title="הערות"
                  value={fNotes}
                  onChange={(e) => setFNotes(e.target.value)}
                  placeholder="הערות נוספות..."
                  className="w-full h-full min-h-[60px] bg-transparent text-white text-[14px] text-right rounded-[10px] border-none outline-none resize-none placeholder:text-white/30"
                />
              </div>
            </div>

            {/* ── More Details (collapsible) ── */}
            <div className="flex flex-col gap-[10px] mt-[5px]">
              <Button
                variant="ghost"
                type="button"
                onClick={() => setShowMoreDetails(!showMoreDetails)}
                className="flex items-center gap-[8px] px-0 hover:bg-transparent justify-start"
              >
                <div className={`w-[20px] h-[20px] rounded-[4px] border-2 flex items-center justify-center transition-colors ${showMoreDetails ? 'bg-[#3F97FF] border-[#3F97FF]' : 'border-[#4C526B]'}`}>
                  {showMoreDetails && (
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                      <path d="M5 12L10 17L20 7" stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"/>
                    </svg>
                  )}
                </div>
                <span className="text-[14px] text-white font-medium">לעדכון פרטים נוספים</span>
              </Button>

              {showMoreDetails && (
                <div className="flex flex-col gap-[10px] border border-[#727BA0]/40 rounded-[10px] p-[12px] bg-white/5">
                  {/* שם החברה */}
                  <div className="flex flex-col gap-[5px]">
                    <label className="text-[14px] font-medium text-white text-right">שם החברה</label>
                    <div className="border border-[#727BA0] rounded-[10px] h-[50px]">
                      <Input
                        type="text"
                        title="שם החברה"
                        value={fCompanyName}
                        onChange={(e) => setFCompanyName(e.target.value)}
                        placeholder="לא רלוונטי"
                        className="w-full h-full bg-transparent text-white text-[14px] text-center rounded-[10px] border-none outline-none px-[10px] placeholder:text-white/30"
                      />
                    </div>
                  </div>

                  {/* ע.מ/ח.פ */}
                  <div className="flex flex-col gap-[5px]">
                    <label className="text-[14px] font-medium text-white text-right">ע.מ/ח.פ</label>
                    <div className="border border-[#727BA0] rounded-[10px] h-[50px]">
                      <Input
                        type="tel"
                        title="ע.מ/ח.פ"
                        value={fTaxId}
                        onChange={(e) => setFTaxId(e.target.value)}
                        placeholder="123456789"
                        className="w-full h-full bg-transparent text-white text-[14px] text-center rounded-[10px] border-none outline-none px-[10px] placeholder:text-white/30"
                      />
                    </div>
                  </div>

                  {/* טלפון לקוח */}
                  <div className="flex flex-col gap-[5px]">
                    <label className="text-[14px] font-medium text-white text-right">טלפון לקוח</label>
                    <div className="border border-[#727BA0] rounded-[10px] h-[50px]">
                      <Input
                        type="tel"
                        title="טלפון"
                        value={fPhone}
                        onChange={(e) => setFPhone(e.target.value)}
                        placeholder="050-0000000"
                        dir="ltr"
                        className="w-full h-full bg-transparent text-white text-[14px] text-center rounded-[10px] border-none outline-none px-[10px] placeholder:text-white/30"
                      />
                    </div>
                  </div>

                  {/* אי-מייל לקוח */}
                  <div className="flex flex-col gap-[5px]">
                    <label className="text-[14px] font-medium text-white text-right">אי-מייל לקוח</label>
                    <div className="border border-[#727BA0] rounded-[10px] h-[50px]">
                      <Input
                        type="email"
                        title="אי-מייל"
                        value={fEmail}
                        onChange={(e) => setFEmail(e.target.value)}
                        placeholder="customer@example.com"
                        dir="ltr"
                        className="w-full h-full bg-transparent text-white text-[14px] text-center rounded-[10px] border-none outline-none px-[10px] placeholder:text-white/30"
                      />
                    </div>
                  </div>

                  {/* הסכם עבודה */}
                  <div className="flex flex-col gap-[5px]">
                    <label className="text-[14px] font-medium text-white text-right">הסכם עבודה</label>
                    <label className="border border-[#727BA0] border-dashed rounded-[10px] min-h-[70px] px-[10px] py-[12px] flex flex-col items-center justify-center gap-[6px] cursor-pointer hover:border-[#6B21A8] transition-colors">
                      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" className="text-[#979797]">
                        <path d="M12 16V8M12 8L9 11M12 8L15 11" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                        <path d="M3 15V16C3 18.2091 4.79086 20 7 20H17C19.2091 20 21 18.2091 21 16V15" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                      </svg>
                      <span className="text-[13px] text-[#979797]">
                        {agreementFile ? agreementFile.name : isEditMode && editingCustomer?.agreement_url ? "הסכם קיים - לחץ להחלפה" : "לחץ להעלאת קובץ"}
                      </span>
                      <input
                        type="file"
                        title="העלאת הסכם"
                        onChange={(e) => setAgreementFile(e.target.files?.[0] || null)}
                        className="hidden"
                        accept=".pdf,.doc,.docx,.jpg,.jpeg,.png"
                      />
                    </label>
                    {isEditMode && editingCustomer?.agreement_url && (
                      <button
                        type="button"
                        onClick={() => setPreviewDocUrl(editingCustomer.agreement_url)}
                        className="text-[13px] text-[#3F97FF] hover:underline text-right cursor-pointer"
                      >
                        צפה בהסכם הנוכחי
                      </button>
                    )}
                  </div>

                  {/* מקור הגעה */}
                  <div className="flex flex-col gap-[5px]">
                    <label className="text-[14px] font-medium text-white text-right">מקור הגעה</label>
                    <Select value={fReferralSource || "__none__"} onValueChange={(val) => setFReferralSource(val === "__none__" ? "" : val)}>
                      <SelectTrigger className="w-full bg-[#0F1535] border border-[#727BA0] rounded-[10px] h-[50px] px-[10px] text-[14px] text-white text-center">
                        <SelectValue placeholder="בחר מקור הגעה" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">בחר מקור הגעה</SelectItem>
                        <SelectItem value="facebook">פייסבוק</SelectItem>
                        <SelectItem value="google">גוגל</SelectItem>
                        <SelectItem value="referral">חבר מביא חבר</SelectItem>
                        <SelectItem value="instagram">אינסטגרם</SelectItem>
                        <SelectItem value="other">אחר</SelectItem>
                      </SelectContent>
                    </Select>
                    {fReferralSource === "other" && (
                      <div className="border border-[#727BA0] rounded-[10px] h-[50px] mt-[5px]">
                        <Input
                          type="text"
                          title="פרט מקור הגעה"
                          value={fReferralSourceOther}
                          onChange={(e) => setFReferralSourceOther(e.target.value)}
                          placeholder="פרט מקור הגעה..."
                          className="w-full h-full bg-transparent text-white text-[14px] text-center rounded-[10px] border-none outline-none px-[10px] placeholder:text-white/30"
                        />
                      </div>
                    )}
                  </div>

                  {/* דמי הקמה */}
                  <div className="flex flex-col gap-[5px]">
                    <label className="text-[14px] font-medium text-white text-right">דמי הקמה</label>
                    <div className="border border-[#727BA0] rounded-[10px] h-[50px]">
                      <Input
                        type="text"
                        title="דמי הקמה"
                        value={fSetupFee}
                        onChange={(e) => setFSetupFee(e.target.value)}
                        placeholder="לדוגמה: 600 במקום 1200"
                        className="w-full h-full bg-transparent text-white text-[14px] text-center rounded-[10px] border-none outline-none px-[10px] placeholder:text-white/30"
                      />
                    </div>
                  </div>

                  {/* סוג עסק */}
                  <div className="flex flex-col gap-[5px]">
                    <label className="text-[14px] font-medium text-white text-right">סוג עסק</label>
                    <Select value={fCustomerBusinessType || "__none__"} onValueChange={(val) => setFCustomerBusinessType(val === "__none__" ? "" : val)}>
                      <SelectTrigger className="w-full bg-[#0F1535] border border-[#727BA0] rounded-[10px] h-[50px] px-[10px] text-[14px] text-white text-center">
                        <SelectValue placeholder="בחר סוג עסק" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">בחר סוג עסק</SelectItem>
                        {customerBusinessTypes.map((bt) => (
                          <SelectItem key={bt.id} value={bt.id}>{bt.label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {fCustomerBusinessType === "other" && (
                      <div className="border border-[#727BA0] rounded-[10px] h-[50px] mt-[5px]">
                        <Input
                          type="text"
                          title="פרט סוג עסק"
                          value={fCustomerBusinessTypeOther}
                          onChange={(e) => setFCustomerBusinessTypeOther(e.target.value)}
                          placeholder="פרט סוג עסק..."
                          className="w-full h-full bg-transparent text-white text-[14px] text-center rounded-[10px] border-none outline-none px-[10px] placeholder:text-white/30"
                        />
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>


            {/* Active/Inactive toggle - edit mode only */}
            {isEditMode && (
              <div className="flex flex-col gap-[10px] items-start" dir="rtl">
                <Button
                  variant="ghost"
                  type="button"
                  onClick={() => setFIsActive(!fIsActive)}
                  className="flex items-center gap-[3px]"
                >
                  <svg width="20" height="20" viewBox="0 0 32 32" fill="none" className={fIsActive ? "text-[#0BB783]" : "text-[#F64E60]"}>
                    {fIsActive ? (
                      <>
                        <rect x="4" y="4" width="24" height="24" rx="2" stroke="currentColor" strokeWidth="2" fill="currentColor"/>
                        <path d="M10 16L14 20L22 12" stroke="#0F1535" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                      </>
                    ) : (
                      <rect x="4" y="4" width="24" height="24" rx="2" stroke="currentColor" strokeWidth="2"/>
                    )}
                  </svg>
                  <span className={`text-[15px] font-semibold ${fIsActive ? "text-[#0BB783]" : "text-[#F64E60]"}`}>
                    {fIsActive ? "לקוח פעיל" : "לקוח לא פעיל"}
                  </span>
                </Button>
              </div>
            )}

            {/* Submit and Cancel Buttons */}
            <div className="flex gap-[10px] mt-[15px] mb-[10px]">
              <Button
                variant="default"
                type="button"
                onClick={handleSaveCustomer}
                disabled={isSubmitting}
                className="flex-1 bg-[#6B21A8] text-white text-[18px] font-semibold py-[14px] rounded-[10px] transition-colors hover:bg-[#7C3AED] disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-[8px]"
              >
                {isSubmitting ? (
                  <>
                    <svg className="animate-spin h-5 w-5 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                    </svg>
                    {isEditMode ? "מעדכן..." : "שומר..."}
                  </>
                ) : (
                  isEditMode ? "עדכן לקוח" : "שמור לקוח"
                )}
              </Button>
              <Button
                variant="outline"
                type="button"
                onClick={handleCloseForm}
                disabled={isSubmitting}
                className="flex-1 bg-transparent border border-[#727BA0] text-white text-[18px] font-semibold py-[14px] rounded-[10px] transition-colors hover:bg-white/10 disabled:opacity-50"
              >
                ביטול
              </Button>
            </div>
          </div>
        </SheetContent>
      </Sheet>

      {/* ═══ Customer Detail Popup Sheet ═══ */}
      <Sheet open={isDetailOpen && !!selectedItem} onOpenChange={(open) => !open && handleCloseDetail()}>
        <SheetContent
          side="bottom"
          className="h-[calc(100vh-60px)] h-[calc(100dvh-60px)] bg-[#0f1535] border-t border-[#4C526B] overflow-y-auto rounded-t-[20px]"
          showCloseButton={false}
        >
          <SheetHeader className="border-b border-[#4C526B] pb-4">
            <div className="flex justify-between items-center flex-row-reverse">
              <Button
                variant="ghost"
                size="icon"
                type="button"
                onClick={handleCloseDetail}
                className="text-[#7B91B0] hover:text-white transition-colors"
                title="סגור"
                aria-label="סגור"
              >
                <X className="w-6 h-6" />
              </Button>
              <SheetTitle className="text-white text-xl font-bold">פרטי לקוח</SheetTitle>
              <div className="flex items-center gap-[8px]">
                {/* Delete button - available for any existing customer record.
                    handleDeleteCustomer cascades payments/services/invoices and
                    shows a stronger confirm when there's history. */}
                {selectedItem?.customer && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    type="button"
                    title="מחיקת לקוח"
                    onClick={handleDeleteCustomer}
                    className="w-[24px] h-[24px] flex items-center justify-center text-[#F64E60]/70 hover:text-[#F64E60] transition-colors"
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="3 6 5 6 21 6"/>
                      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                      <line x1="10" y1="11" x2="10" y2="17"/>
                      <line x1="14" y1="11" x2="14" y2="17"/>
                    </svg>
                  </Button>
                )}
                {/* Edit / Setup button */}
                <Button
                  variant="ghost"
                  size="icon-sm"
                  type="button"
                  title={selectedItem?.customer ? "עריכה" : "הקמת לקוח"}
                  onClick={handleEditCustomer}
                  className="w-[24px] h-[24px] flex items-center justify-center text-white/70 hover:text-white"
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
                    <path d="M11 4H4C3.46957 4 2.96086 4.21071 2.58579 4.58579C2.21071 4.96086 2 5.46957 2 6V20C2 20.5304 2.21071 21.0391 2.58579 21.4142C2.96086 21.7893 3.46957 22 4 22H18C18.5304 22 19.0391 21.7893 19.4142 21.4142C19.7893 21.0391 20 20.5304 20 20V13" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                    <path d="M18.5 2.50001C18.8978 2.10219 19.4374 1.87869 20 1.87869C20.5626 1.87869 21.1022 2.10219 21.5 2.50001C21.8978 2.89784 22.1213 3.4374 22.1213 4.00001C22.1213 4.56262 21.8978 5.10219 21.5 5.50001L12 15L8 16L9 12L18.5 2.50001Z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                </Button>
              </div>
            </div>
          </SheetHeader>

          {selectedItem && (
            <div className="p-4" dir="rtl">
              {/* ── Section 1: Customer Info Grid ──────────────── */}
              <div className="bg-[#6B21A8]/30 rounded-[10px] p-[15px] mb-[15px]">
                {/* Customer identity — same fallback as the cards: prefer
                    customer.business_name unless it equals the provider's
                    business name; fall through to contact_name. */}
                <div className="flex flex-col items-center text-center mb-[15px]">
                  {(() => {
                    const ownerName = selectedItem.business.name?.trim();
                    const customerBizName = selectedItem.customer?.business_name?.trim();
                    const contact = selectedItem.customer?.contact_name?.trim();
                    const usableBizName = customerBizName && customerBizName !== ownerName
                      ? customerBizName
                      : null;
                    const heading = usableBizName || contact || ownerName || "";
                    return <span className="text-[20px] text-white font-bold">{heading}</span>;
                  })()}
                </div>

                {selectedItem.customer ? (
                  <>
                    {/* Row 1 */}
                    <div className="grid grid-cols-2 gap-[10px] mb-[15px]">
                      <div className="flex flex-col items-center text-center">
                        <span className="text-[12px] text-white/60">שם לקוח / נותן שירות</span>
                        <span className="text-[14px] text-white font-medium">{selectedItem.customer.contact_name}</span>
                      </div>
                      <div className="flex flex-col items-center text-center">
                        <span className="text-[12px] text-white/60">שם החברה</span>
                        <span className="text-[14px] text-white font-medium">{selectedItem.customer.company_name || "לא רלוונטי"}</span>
                      </div>
                    </div>
                    {/* Row 2 */}
                    <div className="grid grid-cols-2 gap-[10px] mb-[15px]">
                      <div className="flex flex-col items-center text-center">
                        <span className="text-[12px] text-white/60">ע.מ/ח.פ</span>
                        <span dir="ltr" className="text-[14px] text-white font-medium">{selectedItem.customer.tax_id || selectedItem.business.tax_id || "-"}</span>
                      </div>
                      <div className="flex flex-col items-center text-center">
                        <span className="text-[12px] text-white/60">תאריך תחילת עבודה</span>
                        <span dir="ltr" className="text-[14px] text-white font-medium">
                          {selectedItem.customer.work_start_date
                            ? new Date(selectedItem.customer.work_start_date).toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit", year: "numeric" })
                            : "-"}
                        </span>
                      </div>
                    </div>
                    {/* Row 3 */}
                    <div className="grid grid-cols-2 gap-[10px] mb-[15px]">
                      <div className="flex flex-col items-center text-center">
                        <span className="text-[12px] text-white/60">תנאי תשלום</span>
                        <span className="text-[14px] text-white font-medium">{selectedItem.customer.payment_terms || "-"}</span>
                      </div>
                      {selectedItem.customer.setup_fee && (
                        <div className="flex flex-col items-center text-center">
                          <span className="text-[12px] text-white/60">דמי הקמה</span>
                          <span className="text-[14px] text-white font-medium">{selectedItem.customer.setup_fee}</span>
                        </div>
                      )}
                    </div>
                    {/* Row 4 - Business Type, Payment Method, Foreign */}
                    <div className="grid grid-cols-2 gap-[10px] mb-[15px]">
                      {selectedItem.customer.business_type && (
                        <div className="flex flex-col items-center text-center">
                          <span className="text-[12px] text-white/60">סוג עסק</span>
                          <span className="text-[14px] text-white font-medium">
                            {selectedItem.customer.business_type === "other" && selectedItem.customer.business_type_other
                              ? selectedItem.customer.business_type_other
                              : (customerBusinessTypes.find(bt => bt.id === selectedItem.customer!.business_type)?.label || selectedItem.customer.business_type)}
                          </span>
                        </div>
                      )}
                      {selectedItem.customer.payment_method && (
                        <div className="flex flex-col items-center text-center">
                          <span className="text-[12px] text-white/60">אמצעי תשלום</span>
                          <span className="text-[14px] text-white font-medium">
                            {paymentMethodLabels[selectedItem.customer.payment_method] || selectedItem.customer.payment_method}
                          </span>
                        </div>
                      )}
                    </div>
                    {selectedItem.customer.is_foreign && (
                      <div className="flex items-center justify-center gap-[6px] mb-[15px]">
                        <Badge className="bg-[#3F97FF]/20 text-[#3F97FF] text-[12px] px-[10px] py-[3px] rounded-full font-bold">
                          ללא מע&quot;מ
                        </Badge>
                      </div>
                    )}
                    {/* Contact info + referral source */}
                    {(selectedItem.customer.phone || selectedItem.customer.email || selectedItem.customer.referral_source) && (
                      <div className="grid grid-cols-2 gap-[10px] mb-[15px]">
                        {selectedItem.customer.phone && (
                          <div className="flex flex-col items-center text-center">
                            <span className="text-[12px] text-white/60">טלפון</span>
                            <a
                              href={`tel:${selectedItem.customer.phone}`}
                              dir="ltr"
                              className="text-[14px] text-[#3F97FF] hover:underline font-medium"
                            >
                              {selectedItem.customer.phone}
                            </a>
                          </div>
                        )}
                        {selectedItem.customer.email && (
                          <div className="flex flex-col items-center text-center">
                            <span className="text-[12px] text-white/60">אי-מייל</span>
                            <a
                              href={`mailto:${selectedItem.customer.email}`}
                              dir="ltr"
                              className="text-[14px] text-[#3F97FF] hover:underline font-medium break-all"
                            >
                              {selectedItem.customer.email}
                            </a>
                          </div>
                        )}
                        {selectedItem.customer.referral_source && (
                          <div className="flex flex-col items-center text-center">
                            <span className="text-[12px] text-white/60">מקור הגעה</span>
                            <span className="text-[14px] text-white font-medium">
                              {(() => {
                                const rs = selectedItem.customer.referral_source;
                                if (rs.startsWith("other:")) return rs.substring("other:".length) || "אחר";
                                if (rs === "facebook") return "פייסבוק";
                                if (rs === "google") return "גוגל";
                                if (rs === "referral") return "חבר מביא חבר";
                                if (rs === "instagram") return "אינסטגרם";
                                if (rs === "other") return "אחר";
                                return rs;
                              })()}
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                    {/* Notes */}
                    {selectedItem.customer.notes && (
                      <div className="mt-[10px] bg-[#6B21A8]/20 rounded-[10px] p-[10px] border border-[#727BA0]">
                        <span className="text-[12px] text-white/60">הערות</span>
                        <p className="text-[14px] text-white mt-[4px] text-right whitespace-pre-wrap">{selectedItem.customer.notes}</p>
                      </div>
                    )}
                    {/* "Create business from customer" used to live here for
                        admins as part of the legacy amazpen-internal CRM
                        (turning a paying client into a tracked business).
                        Removed - irrelevant to a service-business owner
                        managing their own customer list. */}
                  </>
                ) : (
                  <div className="flex flex-col items-center gap-[10px] py-[10px]">
                    <span className="text-[14px] text-[#F6A609]">לקוח טרם הוקם במערכת</span>
                    <Button
                      variant="default"
                      type="button"
                      onClick={() => handleSetupCustomer(selectedItem)}
                      className="bg-[#6B21A8] text-white text-[14px] font-semibold px-[20px] py-[8px] rounded-[10px] hover:bg-[#7C3AED] transition-colors"
                    >
                      הקמת לקוח
                    </Button>
                  </div>
                )}
              </div>

              {/* ── Retainer Section ──────────────── */}
              {selectedItem.customer?.retainer_amount && selectedItem.customer.retainer_amount > 0 && (
                <div className="bg-[#6B21A8]/15 border border-[#7C3AED]/30 rounded-[10px] p-[15px] mb-[15px]">
                  <div className="flex items-center gap-[8px] mb-[12px]">
                    <h3 className="text-[15px] font-bold text-[#C4B5FD]">תנאי התשלום</h3>
                    {selectedItem.customer.retainer_status && (
                      <Badge className={`text-[11px] px-[8px] py-[2px] rounded-full font-bold ${
                        selectedItem.customer.retainer_status === 'active'
                          ? 'bg-[#0BB783]/20 text-[#0BB783]'
                          : selectedItem.customer.retainer_status === 'paused'
                          ? 'bg-[#F6A609]/20 text-[#F6A609]'
                          : 'bg-white/10 text-white/50'
                      }`}>
                        {selectedItem.customer.retainer_status === 'active' ? 'פעיל' : selectedItem.customer.retainer_status === 'paused' ? 'מושהה' : 'הסתיים'}
                      </Badge>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-[10px] mb-[10px]">
                    <div className="flex flex-col items-center text-center">
                      <span className="text-[12px] text-white/60">{selectedItem.customer.is_foreign ? 'סכום (ללא מע"מ)' : 'סכום לפני מע"מ'}</span>
                      <span className="text-[14px] text-white font-medium">₪{selectedItem.customer.retainer_amount.toLocaleString("he-IL")}</span>
                    </div>
                    {!selectedItem.customer.is_foreign && (
                      <div className="flex flex-col items-center text-center">
                        <span className="text-[12px] text-white/60">סכום כולל מע&quot;מ</span>
                        <span className="text-[14px] text-[#C4B5FD] font-bold">₪{(selectedItem.customer.retainer_amount * (1 + (Number(selectedItem.business.vat_percentage) || 0.18))).toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</span>
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-[10px] mb-[10px]">
                    <div className="flex flex-col items-center text-center">
                      <span className="text-[12px] text-white/60">סוג</span>
                      <span className="text-[14px] text-white font-medium">
                        {selectedItem.customer.retainer_type === 'monthly' ? 'חודשי' : selectedItem.customer.retainer_type === 'one_time' ? 'חד פעמי' : selectedItem.customer.retainer_type === 'fixed_term' ? `מתמשך (${selectedItem.customer.retainer_months} חודשים)` : '-'}
                      </span>
                    </div>
                    {selectedItem.customer.retainer_day_of_month && (
                      <div className="flex flex-col items-center text-center">
                        <span className="text-[12px] text-white/60">יום חיוב</span>
                        <span className="text-[14px] text-white font-medium">{selectedItem.customer.retainer_day_of_month} לחודש</span>
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-[10px]">
                    {selectedItem.customer.retainer_start_date && (
                      <div className="flex flex-col items-center text-center">
                        <span className="text-[12px] text-white/60">תאריך התחלה</span>
                        <span dir="ltr" className="text-[14px] text-white font-medium">
                          {new Date(selectedItem.customer.retainer_start_date).toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit", year: "numeric" })}
                        </span>
                      </div>
                    )}
                    {selectedItem.customer.retainer_end_date && (
                      <div className="flex flex-col items-center text-center">
                        <span className="text-[12px] text-white/60">תאריך סיום</span>
                        <span dir="ltr" className="text-[14px] text-white font-medium">
                          {new Date(selectedItem.customer.retainer_end_date).toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit", year: "numeric" })}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Action buttons */}
                  <div className="flex gap-[8px] mt-[12px]">
                    {selectedItem.customer.retainer_status === 'active' && (
                      <Button
                        variant="outline"
                        type="button"
                        onClick={() => {
                          confirm("האם להשהות את הריטיינר?", async () => {
                            const supabase = createClient();
                            await supabase.from("customers").update({ retainer_status: 'paused' }).eq("id", selectedItem!.customer!.id);
                            showToast("הריטיינר הושהה", "success");
                            setRefreshTrigger((prev) => prev + 1);
                            handleCloseDetail();
                          });
                        }}
                        className="flex-1 text-[13px] border-[#F6A609]/50 text-[#F6A609] hover:bg-[#F6A609]/10"
                      >
                        השהה ריטיינר
                      </Button>
                    )}
                    {selectedItem.customer.retainer_status === 'paused' && (
                      <Button
                        variant="outline"
                        type="button"
                        onClick={() => {
                          confirm("האם לחדש את הריטיינר?", async () => {
                            const supabase = createClient();
                            await supabase.from("customers").update({ retainer_status: 'active' }).eq("id", selectedItem!.customer!.id);
                            showToast("הריטיינר חודש", "success");
                            setRefreshTrigger((prev) => prev + 1);
                            handleCloseDetail();
                          });
                        }}
                        className="flex-1 text-[13px] border-[#0BB783]/50 text-[#0BB783] hover:bg-[#0BB783]/10"
                      >
                        חדש ריטיינר
                      </Button>
                    )}
                    {(selectedItem.customer.retainer_status === 'active' || selectedItem.customer.retainer_status === 'paused') && (
                      <Button
                        variant="outline"
                        type="button"
                        onClick={() => {
                          // Default to today; user can pick a future or past
                          // date so we know exactly when retainer billing
                          // should stop (David's request: "stop from date X").
                          const today = new Date();
                          const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
                          setStopRetainerDate(selectedItem.customer?.retainer_end_date || todayStr);
                          setStopRetainerOpen(true);
                        }}
                        className="flex-1 text-[13px] border-[#F64E60]/50 text-[#F64E60] hover:bg-[#F64E60]/10"
                      >
                        עצור ריטיינר מתאריך
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {/* ── Tabs strip: חשבוניות / תשלומים / מסמכים ─────────── */}
              <div className="flex w-full h-[40px] border border-[#6B6B6B] rounded-[7px] overflow-hidden mb-[15px]">
                <button
                  type="button"
                  onClick={() => setActiveDetailTab("invoices")}
                  className={`flex-1 flex items-center justify-center transition-colors duration-200 ${
                    activeDetailTab === "invoices" ? "bg-[#29318A] text-white" : "text-[#979797] hover:bg-white/5"
                  }`}
                >
                  <span className="text-[13px] font-bold">חשבוניות</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveDetailTab("payments")}
                  className={`flex-1 flex items-center justify-center transition-colors duration-200 ${
                    activeDetailTab === "payments" ? "bg-[#29318A] text-white" : "text-[#979797] hover:bg-white/5"
                  }`}
                >
                  <span className="text-[13px] font-bold">תשלומים</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveDetailTab("documents")}
                  className={`flex-1 flex items-center justify-center transition-colors duration-200 ${
                    activeDetailTab === "documents" ? "bg-[#29318A] text-white" : "text-[#979797] hover:bg-white/5"
                  }`}
                >
                  <span className="text-[13px] font-bold">מסמכים</span>
                </button>
              </div>

              {/* ── חשבוניות tab (services): merged view — every billing month,
                     paid (real AUTO invoice) or open (from the retainer forecast),
                     all gross. Mirrors the תשלומים open-list so the totals agree. ── */}
              {activeDetailTab === "invoices" && selectedItem.business?.business_type === "services" && billingSummary && (() => {
                const vatRate = Number(selectedItem.business?.vat_percentage) || 0.18;
                const isForeign = !!selectedItem.customer?.is_foreign;
                const grossMul = isForeign ? 1 : 1 + vatRate;
                const billingDay = Math.max(1, Number(selectedItem.customer?.retainer_day_of_month) || 1);
                // Map real invoices by month key ("YYYY-M", month 0-indexed) to
                // enrich the matching forecast row with its invoice number.
                // When a month has several invoices (e.g. a duplicate AUTO row or
                // a manual extra-work invoice), prefer the auto_retainer one, and
                // among those the earliest issued - never let a later row silently
                // win. All of the month's invoices are kept in invoicesByMonth so
                // the cell can show "+N" and the row click can open the month.
                const invByMonth = new Map<string, InvoiceRow>();
                const invoicesByMonth = new Map<string, InvoiceRow[]>();
                for (const inv of customerInvoices) {
                  const d = new Date(inv.issue_date);
                  const key = `${d.getFullYear()}-${d.getMonth()}`;
                  invoicesByMonth.set(key, [...(invoicesByMonth.get(key) || []), inv]);
                  const cur = invByMonth.get(key);
                  if (!cur) { invByMonth.set(key, inv); continue; }
                  const curIsAuto = cur.source === "auto_retainer";
                  const invIsAuto = inv.source === "auto_retainer";
                  if (invIsAuto && !curIsAuto) { invByMonth.set(key, inv); continue; }
                  if (invIsAuto === curIsAuto && inv.issue_date < cur.issue_date) invByMonth.set(key, inv);
                }
                const totalExpected = billingSummary.totalExpected * grossMul;
                const totalPaid = billingSummary.totalPaid * grossMul;
                const totalOpen = Math.max(0, totalExpected - totalPaid);
                return (
                  <div className="bg-[#6B21A8]/15 border border-[#7C3AED]/30 rounded-[10px] p-[15px] mb-[15px]">
                    <div className="flex items-center justify-between mb-[12px]">
                      <h3 className="text-[15px] font-bold text-[#C4B5FD] text-right">חשבוניות הכנסה</h3>
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => {
                          const today = new Date();
                          setInvForm({
                            invoice_number: "",
                            issue_date: `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`,
                            // Manual invoices are ADDED on top of the retainer, so
                            // prefilling the retainer amount would double the month.
                            subtotal: "",
                            notes: "",
                          });
                          setCreateInvoiceOpen(true);
                        }}
                        className="bg-[#3CD856] text-white text-[12px] font-semibold px-[10px] py-[6px] rounded-[7px] hover:bg-[#2FB847]"
                      >
                        + הוסף חשבונית
                      </Button>
                    </div>
                    <div className="grid grid-cols-3 gap-[10px] mb-[15px]">
                      <div className="bg-white/5 rounded-[7px] p-[10px] flex flex-col items-center">
                        <span className="text-[12px] text-white/60 text-center">סה&quot;כ צריך לשלם</span>
                        <span dir="ltr" className="text-[18px] font-bold text-white">₪{totalExpected.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</span>
                      </div>
                      <div className="bg-white/5 rounded-[7px] p-[10px] flex flex-col items-center">
                        <span className="text-[12px] text-white/60 text-center">סה&quot;כ שולם</span>
                        <span dir="ltr" className="text-[18px] font-bold text-[#0BB783]">₪{totalPaid.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</span>
                      </div>
                      <div className="bg-white/5 rounded-[7px] p-[10px] flex flex-col items-center">
                        <span className="text-[12px] text-white/60 text-center">פתוח לתשלום</span>
                        <span dir="ltr" className={`text-[18px] font-bold ${totalOpen > 0 ? "text-[#F64E60]" : "text-white/50"}`}>₪{totalOpen.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</span>
                      </div>
                    </div>
                    <h4 className="text-[14px] font-semibold text-white text-right mb-[8px]">חשבוניות</h4>
                    <div className="w-full flex flex-col">
                      <div className="grid grid-cols-[1.4fr_1.6fr_0.9fr_0.9fr_0.9fr_1fr] bg-[#29318A] rounded-t-[7px] p-[10px_5px] pe-[13px] items-center text-[12px] font-semibold text-white">
                        <div className="text-center">תאריך</div>
                        <div className="text-center">אסמכתא</div>
                        <div className="text-center">לפני מע&quot;מ</div>
                        <div className="text-center">כולל מע&quot;מ</div>
                        <div className="text-center">שולם</div>
                        <div className="text-center">סטטוס</div>
                      </div>
                      <div className="max-h-[320px] overflow-y-auto flex flex-col gap-[3px] mt-[3px]">
                        {billingSummary.rows.map((row) => {
                          const inv = invByMonth.get(row.key);
                          const monthInvoices = invoicesByMonth.get(row.key) || [];
                          const extraCount = Math.max(0, monthInvoices.length - 1);
                          // Preferred invoice's number, plus " +N" when the month has more.
                          const invLabel = `${inv?.invoice_number || "—"}${extraCount > 0 ? ` +${extraCount}` : ""}`;
                          const invTitle = monthInvoices.map((i) => i.invoice_number || "").filter(Boolean).join(", ");
                          const [yStr, mStr] = row.key.split("-");
                          const yr = parseInt(yStr, 10);
                          const mi = parseInt(mStr, 10);
                          const dim = new Date(yr, mi + 1, 0).getDate();
                          const day = Math.min(billingDay, dim);
                          const dateLabel = `${String(day).padStart(2, "0")}.${String(mi + 1).padStart(2, "0")}.${String(yr).slice(2)}`;
                          const grossExpected = row.expected * grossMul;
                          const grossPaid = row.paid * grossMul;
                          const badgeClasses = row.status === "paid" ? "bg-[#0BB783]/20 text-[#0BB783]"
                            : row.status === "partial" ? "bg-[#F6A609]/20 text-[#F6A609]"
                            : row.status === "overpaid" ? "bg-[#3F97FF]/20 text-[#3F97FF]"
                            : row.status === "open" ? "bg-[#F64E60]/20 text-[#F64E60]"
                            : "bg-white/10 text-white/50";
                          const badgeLabel = row.status === "paid" ? "✓ שולם" : row.status === "partial" ? "חלקי"
                            : row.status === "overpaid" ? "עודף" : row.status === "open" ? "פתוח" : "—";
                          return (
                            <button
                              key={row.key}
                              type="button"
                              onClick={() => (inv && monthInvoices.length === 1) ? setSelectedInvoiceId(inv.id) : setMonthDetailKey(row.key)}
                              title={(inv && monthInvoices.length === 1) ? "הצג תשלומים מקושרים לחשבונית זו" : "הצג פירוט תשלומים לחודש זה"}
                              className="grid grid-cols-[1.4fr_1.6fr_0.9fr_0.9fr_0.9fr_1fr] w-full p-[8px_5px] bg-white/5 hover:bg-white/10 rounded-[5px] items-center text-right cursor-pointer"
                            >
                              <div dir="ltr" className="text-center text-[12px] text-white">{dateLabel}</div>
                              <div className="text-center text-[11px] text-white/70 truncate" title={invTitle}>{invLabel}</div>
                              <div dir="ltr" className="text-center text-[12px] text-white">₪{row.expected.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</div>
                              <div dir="ltr" className="text-center text-[12px] text-white">₪{grossExpected.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</div>
                              <div dir="ltr" className="text-center text-[12px] text-[#0BB783]">₪{grossPaid.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</div>
                              <div className="text-center">
                                <span className={`text-[10px] px-[6px] py-[2px] rounded-full font-bold ${badgeClasses}`}>{badgeLabel}</span>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* ── חשבוניות tab: real customer_invoices (non-services flow) ─────── */}
              {activeDetailTab === "invoices" && selectedItem.business?.business_type !== "services" && customerInvoices.length > 0 && (() => {
                const totalExpected = customerInvoices.reduce((s, i) => s + i.total_amount, 0);
                const totalPaid = customerInvoices.reduce((s, i) => s + i.amount_paid, 0);
                const totalOpen = Math.max(0, totalExpected - totalPaid);
                return (
                  <div className="bg-[#6B21A8]/15 border border-[#7C3AED]/30 rounded-[10px] p-[15px] mb-[15px]">
                    <div className="flex items-center justify-between mb-[12px]">
                      <h3 className="text-[15px] font-bold text-[#C4B5FD] text-right">חשבוניות הכנסה</h3>
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => {
                          const today = new Date();
                          setInvForm({
                            invoice_number: "",
                            issue_date: `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`,
                            subtotal: selectedItem?.customer?.retainer_amount ? String(selectedItem.customer.retainer_amount) : "",
                            notes: "",
                          });
                          setCreateInvoiceOpen(true);
                        }}
                        className="bg-[#3CD856] text-white text-[12px] font-semibold px-[10px] py-[6px] rounded-[7px] hover:bg-[#2FB847]"
                      >
                        + הוסף חשבונית
                      </Button>
                    </div>
                    <div className="grid grid-cols-3 gap-[10px] mb-[15px]">
                      <div className="bg-white/5 rounded-[7px] p-[10px] flex flex-col items-center">
                        <span className="text-[12px] text-white/60 text-center">סה&quot;כ צריך לשלם</span>
                        <span dir="ltr" className="text-[18px] font-bold text-white">
                          ₪{totalExpected.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                        </span>
                      </div>
                      <div className="bg-white/5 rounded-[7px] p-[10px] flex flex-col items-center">
                        <span className="text-[12px] text-white/60 text-center">סה&quot;כ שולם</span>
                        <span dir="ltr" className="text-[18px] font-bold text-[#0BB783]">
                          ₪{totalPaid.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                        </span>
                      </div>
                      <div className="bg-white/5 rounded-[7px] p-[10px] flex flex-col items-center">
                        <span className="text-[12px] text-white/60 text-center">פתוח לתשלום</span>
                        <span dir="ltr" className={`text-[18px] font-bold ${totalOpen > 0 ? "text-[#F64E60]" : "text-white/50"}`}>
                          ₪{totalOpen.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                        </span>
                      </div>
                    </div>
                    <h4 className="text-[14px] font-semibold text-white text-right mb-[8px]">חשבוניות</h4>
                    <div className="w-full flex flex-col">
                      <div className="grid grid-cols-[1.4fr_1.6fr_0.9fr_0.9fr_0.9fr_1fr] bg-[#29318A] rounded-t-[7px] p-[10px_5px] pe-[13px] items-center text-[12px] font-semibold text-white">
                        <div className="text-center">תאריך</div>
                        <div className="text-center">אסמכתא</div>
                        <div className="text-center">לפני מע&quot;מ</div>
                        <div className="text-center">כולל מע&quot;מ</div>
                        <div className="text-center">שולם</div>
                        <div className="text-center">סטטוס</div>
                      </div>
                      <div className="max-h-[320px] overflow-y-auto flex flex-col gap-[3px] mt-[3px]">
                        {customerInvoices.map((inv) => {
                          const issue = new Date(inv.issue_date);
                          const dateLabel = issue.toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit", year: "2-digit" });
                          const monthKey = `${issue.getFullYear()}-${issue.getMonth()}`;
                          const badgeClasses = inv.status === "paid"
                            ? "bg-[#0BB783]/20 text-[#0BB783]"
                            : inv.status === "partial"
                            ? "bg-[#F6A609]/20 text-[#F6A609]"
                            : inv.status === "cancelled"
                            ? "bg-white/10 text-white/40"
                            : "bg-[#F64E60]/20 text-[#F64E60]";
                          const badgeLabel = inv.status === "paid" ? "✓ שולם" : inv.status === "partial" ? "חלקי" : inv.status === "cancelled" ? "בוטל" : "פתוח";
                          return (
                            <button
                              key={inv.id}
                              type="button"
                              onClick={() => { void monthKey; setSelectedInvoiceId(inv.id); }}
                              title="הצג תשלומים מקושרים לחשבונית זו"
                              className="grid grid-cols-[1.4fr_1.6fr_0.9fr_0.9fr_0.9fr_1fr] w-full p-[8px_5px] bg-white/5 hover:bg-white/10 rounded-[5px] items-center text-right cursor-pointer"
                            >
                              <div dir="ltr" className="text-center text-[12px] text-white">{dateLabel}</div>
                              <div className="text-center text-[11px] text-white/70 truncate" title={inv.invoice_number || ""}>{inv.invoice_number || "—"}</div>
                              <div dir="ltr" className="text-center text-[12px] text-white">₪{inv.subtotal.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</div>
                              <div dir="ltr" className="text-center text-[12px] text-white">₪{inv.total_amount.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</div>
                              <div dir="ltr" className="text-center text-[12px] text-[#0BB783]">₪{inv.amount_paid.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</div>
                              <div className="text-center">
                                <span className={`text-[10px] px-[6px] py-[2px] rounded-full font-bold ${badgeClasses}`}>{badgeLabel}</span>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* ── Fallback: computed monthly summary (non-services, no invoices yet) ──── */}
              {activeDetailTab === "invoices" && selectedItem.business?.business_type !== "services" && customerInvoices.length === 0 && billingSummary && (
                <div className="bg-[#6B21A8]/15 border border-[#7C3AED]/30 rounded-[10px] p-[15px] mb-[15px]">
                  <h3 className="text-[15px] font-bold text-[#C4B5FD] text-right mb-[12px]">
                    סיכום הכנסות
                  </h3>

                  {/* Summary cards — RTL: first child renders right */}
                  <div className="grid grid-cols-3 gap-[10px] mb-[15px]">
                    {/* Right: total expected */}
                    <div className="bg-white/5 rounded-[7px] p-[10px] flex flex-col items-center">
                      <span className="text-[12px] text-white/60 text-center">סה&quot;כ צריך לשלם</span>
                      <span dir="ltr" className="text-[18px] font-bold text-white">
                        ₪{billingSummary.totalExpected.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                      </span>
                    </div>
                    {/* Center: total paid */}
                    <div className="bg-white/5 rounded-[7px] p-[10px] flex flex-col items-center">
                      <span className="text-[12px] text-white/60 text-center">סה&quot;כ שולם</span>
                      <span dir="ltr" className="text-[18px] font-bold text-[#0BB783]">
                        ₪{billingSummary.totalPaid.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                      </span>
                    </div>
                    {/* Left: open */}
                    <div className="bg-white/5 rounded-[7px] p-[10px] flex flex-col items-center">
                      <span className="text-[12px] text-white/60 text-center">פתוח לתשלום</span>
                      <span dir="ltr" className={`text-[18px] font-bold ${billingSummary.totalOpen > 0 ? "text-[#F64E60]" : "text-white/50"}`}>
                        ₪{billingSummary.totalOpen.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                      </span>
                    </div>
                  </div>

                  {/* Monthly table — only if there are rows */}
                  {billingSummary.rows.length > 0 && (
                    <>
                      <h4 className="text-[14px] font-semibold text-white text-right mb-[8px]">
                        פירוט חודשי
                      </h4>
                      <div className="w-full flex flex-col">
                        {/* Header — RTL: first child renders right */}
                        <div className="grid grid-cols-[2fr_1fr_1fr_1fr_1.2fr] bg-[#29318A] rounded-t-[7px] p-[10px_5px] pe-[13px] items-center text-[13px] font-semibold text-white">
                          <div className="text-center">חודש</div>
                          <div className="text-center">סכום לתשלום</div>
                          <div className="text-center">שולם</div>
                          <div className="text-center">פתוח לתשלום</div>
                          <div className="text-center">סטטוס</div>
                        </div>

                        {/* Rows */}
                        <div className="max-h-[320px] overflow-y-auto flex flex-col gap-[3px] mt-[3px]">
                          {billingSummary.rows.map((row) => {
                            const badgeClasses =
                              row.status === "paid"
                                ? "bg-[#0BB783]/20 text-[#0BB783]"
                                : row.status === "partial"
                                ? "bg-[#F6A609]/20 text-[#F6A609]"
                                : row.status === "open"
                                ? "bg-[#F64E60]/20 text-[#F64E60]"
                                : row.status === "overpaid"
                                ? "bg-[#3F97FF]/20 text-[#3F97FF]"
                                : "bg-white/10 text-white/50";
                            const badgeLabel =
                              row.status === "paid"
                                ? "✓ שולם"
                                : row.status === "partial"
                                ? "חלקי"
                                : row.status === "open"
                                ? "פתוח"
                                : row.status === "overpaid"
                                ? "עודף"
                                : "—";
                            return (
                              <button
                                key={row.key}
                                type="button"
                                onClick={() => setMonthDetailKey(row.key)}
                                title="הצג פירוט תשלומים לחודש זה"
                                className="grid grid-cols-[2fr_1fr_1fr_1fr_1.2fr] w-full p-[8px_5px] bg-white/5 hover:bg-white/10 rounded-[5px] items-center text-right cursor-pointer"
                              >
                                <div className="text-center text-[13px] text-white">{row.label}</div>
                                <div dir="ltr" className="text-center text-[13px] text-white">
                                  {row.expected > 0
                                    ? `₪${row.expected.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`
                                    : "—"}
                                </div>
                                <div dir="ltr" className="text-center text-[13px] text-white">
                                  {row.paid > 0
                                    ? `₪${row.paid.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`
                                    : "—"}
                                </div>
                                <div dir="ltr" className={`text-center text-[13px] font-medium ${row.open > 0 ? "text-[#F64E60]" : "text-white/40"}`}>
                                  {row.open > 0
                                    ? `₪${row.open.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`
                                    : "—"}
                                </div>
                                <div className="text-center">
                                  <span className={`text-[11px] px-[8px] py-[2px] rounded-full font-bold ${badgeClasses}`}>
                                    {badgeLabel}
                                  </span>
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}


              {/* ── Services Section ──────────────── */}
              {selectedItem.customer && (
                <div className="bg-purple-900/10 border border-purple-500/30 rounded-[10px] p-[15px] mb-[15px]">
                  <h3 className="text-[16px] font-bold text-purple-300 text-center mb-[10px]">מוצרים ושירותים</h3>

                  {services.length === 0 ? (
                    <div className="flex items-center justify-center py-[15px]">
                      <span className="text-[14px] text-white/50">אין מוצרים/שירותים</span>
                    </div>
                  ) : (
                    <>
                      <div className="flex flex-col gap-[8px] mb-[10px]">
                        {services.map((service) => (
                          <div key={service.id} className="flex flex-col gap-[4px] bg-white/5 rounded-[7px] p-[10px]">
                            <div className="flex items-center justify-between">
                              <span className="text-[14px] text-white font-medium">{service.name}</span>
                              <span dir="ltr" className="text-[14px] text-purple-300 font-medium">
                                ₪{Number(service.amount).toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                              </span>
                            </div>
                            <div className="flex items-center justify-between">
                              <span dir="ltr" className="text-[12px] text-white/60">
                                {new Date(service.service_date).toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit", year: "2-digit" })}
                              </span>
                              <Button
                                variant="ghost"
                                size="sm"
                                type="button"
                                onClick={() => handleDeleteService(service.id)}
                                className="text-[#F64E60]/50 hover:text-[#F64E60] transition-colors text-[11px]"
                              >
                                מחק
                              </Button>
                            </div>
                            {service.notes && (
                              <span className="text-[12px] text-white/40 text-right">{service.notes}</span>
                            )}
                          </div>
                        ))}
                      </div>
                      {/* Total */}
                      <div className="flex items-center justify-between border-t border-white/10 pt-[8px] mb-[10px]">
                        <span className="text-[13px] text-white/60">סה&quot;כ</span>
                        <span dir="ltr" className="text-[16px] text-purple-300 font-bold">
                          ₪{services.reduce((sum, s) => sum + Number(s.amount), 0).toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                        </span>
                      </div>
                    </>
                  )}

                  {/* Add Service Toggle */}
                  <Button
                    variant="default"
                    type="button"
                    onClick={() => setIsAddServiceOpen(!isAddServiceOpen)}
                    className="w-full mt-[5px] bg-purple-700 text-white text-[14px] font-semibold py-[10px] rounded-[10px] hover:bg-purple-600 transition-colors"
                  >
                    {isAddServiceOpen ? "ביטול" : "+ הוסף מוצר/שירות"}
                  </Button>

                  {/* Add Service Sub-form */}
                  {isAddServiceOpen && (
                    <div className="flex flex-col gap-[8px] mt-[10px] border border-[#727BA0] rounded-[10px] p-[10px]">
                      {/* סוג — חד פעמי / ריטיינר (כמו הטופס הרגיל) */}
                      <div className="flex flex-col gap-[3px]">
                        <label className="text-[13px] text-white/70 text-right">סוג</label>
                        <Select value={newServiceType} onValueChange={(val) => setNewServiceType(val as 'one_time' | 'monthly' | 'fixed_term')}>
                          <SelectTrigger className="w-full bg-[#0F1535] border border-[#727BA0] rounded-[7px] h-[40px] px-[8px] text-[13px] text-white text-center">
                            <SelectValue placeholder="בחר סוג" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="one_time">חד פעמי</SelectItem>
                            <SelectItem value="monthly">ריטיינר חודשי</SelectItem>
                            <SelectItem value="fixed_term">מתמשך ל-X חודשים</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="flex flex-col gap-[3px]">
                        <label className="text-[13px] text-white/70 text-right">שם השירות/מוצר</label>
                        <div className="border border-[#727BA0] rounded-[7px] h-[40px]">
                          <Input
                            type="text"
                            title="שם שירות"
                            value={newServiceName}
                            onChange={(e) => setNewServiceName(e.target.value)}
                            placeholder="לדוגמה: עיצוב לוגו"
                            className="w-full h-full bg-transparent text-white text-[13px] text-center rounded-[7px] border-none outline-none px-[8px] placeholder:text-white/30"
                          />
                        </div>
                      </div>
                      <div className="flex flex-col gap-[3px]">
                        <label className="text-[13px] text-white/70 text-right">סכום (₪) לפני מע&quot;מ</label>
                        <div className="border border-[#727BA0] rounded-[7px] h-[40px]">
                          <Input
                            type="tel"
                            title="סכום"
                            value={newServiceAmount}
                            onChange={(e) => setNewServiceAmount(e.target.value)}
                            placeholder="0"
                            className="w-full h-full bg-transparent text-white text-[13px] text-center rounded-[7px] border-none outline-none px-[8px] placeholder:text-white/30"
                          />
                        </div>
                        {newServiceAmount && parseFloat(newServiceAmount) > 0 && (
                          <span className="text-[12px] text-purple-300 text-center">
                            + מע&quot;מ = ₪{(parseFloat(newServiceAmount) * (1 + (Number(selectedItem.business.vat_percentage) || 0.18))).toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                          </span>
                        )}
                      </div>
                      {newServiceType === 'one_time' ? (
                        <>
                          <div className="flex flex-col gap-[3px]">
                            <label className="text-[13px] text-white/70 text-right">תאריך</label>
                            <DatePickerField
                              value={newServiceDate}
                              onChange={(val) => setNewServiceDate(val)}
                              className="h-[40px] rounded-[7px] text-[13px]"
                            />
                          </div>
                          <div className="flex flex-col gap-[3px]">
                            <label className="text-[13px] text-white/70 text-right">הערות</label>
                            <div className="border border-[#727BA0] rounded-[7px] min-h-[40px] px-[8px] py-[6px]">
                              <Textarea
                                title="הערות"
                                value={newServiceNotes}
                                onChange={(e) => setNewServiceNotes(e.target.value)}
                                placeholder="הערות..."
                                className="w-full bg-transparent text-white text-[13px] text-right rounded-[7px] border-none outline-none resize-none min-h-[28px] placeholder:text-white/30"
                              />
                            </div>
                          </div>
                        </>
                      ) : (
                        <>
                          {newServiceType === 'fixed_term' && (
                            <div className="flex flex-col gap-[3px]">
                              <label className="text-[13px] text-white/70 text-right">כמות חודשים</label>
                              <div className="border border-[#727BA0] rounded-[7px] h-[40px]">
                                <Input
                                  type="tel"
                                  title="כמות חודשים"
                                  value={newServiceMonths}
                                  onChange={(e) => setNewServiceMonths(e.target.value)}
                                  placeholder="12"
                                  className="w-full h-full bg-transparent text-white text-[13px] text-center rounded-[7px] border-none outline-none px-[8px] placeholder:text-white/30"
                                />
                              </div>
                            </div>
                          )}
                          <div className="flex flex-col gap-[3px]">
                            <label className="text-[13px] text-white/70 text-right">יום חיוב בחודש</label>
                            <Select value={newServiceDayOfMonth} onValueChange={setNewServiceDayOfMonth}>
                              <SelectTrigger className="w-full bg-[#0F1535] border border-[#727BA0] rounded-[7px] h-[40px] px-[8px] text-[13px] text-white text-center">
                                <SelectValue placeholder="בחר יום" />
                              </SelectTrigger>
                              <SelectContent>
                                {Array.from({ length: 28 }, (_, i) => i + 1).map((day) => (
                                  <SelectItem key={day} value={String(day)}>{day}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="flex flex-col gap-[3px]">
                            <label className="text-[13px] text-white/70 text-right">תאריך תחילת ריטיינר</label>
                            <DatePickerField
                              value={newServiceStartDate}
                              onChange={(val) => setNewServiceStartDate(val)}
                              className="h-[40px] rounded-[7px] text-[13px]"
                            />
                          </div>
                        </>
                      )}
                      <Button
                        variant="default"
                        type="button"
                        onClick={handleAddService}
                        disabled={!newServiceName.trim() || !newServiceAmount || isSubmitting}
                        className="w-full bg-purple-600 text-white text-[14px] font-semibold py-[10px] rounded-[10px] hover:bg-purple-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-[6px]"
                      >
                        {isSubmitting ? (
                          <>
                            <svg className="animate-spin h-4 w-4 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                            </svg>
                            שומר...
                          </>
                        ) : (
                          newServiceType === 'one_time' ? "שמור שירות" : "שמור ריטיינר"
                        )}
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* ── Survey Section (Churned clients) ──────────────── */}
              {selectedItem.customer?.retainer_status === 'completed' && (
                <div className="bg-[#6B21A8]/15 border border-[#7C3AED]/30 rounded-[10px] p-[15px] mb-[15px]">
                  <h3 className="text-[15px] font-bold text-[#C4B5FD] mb-[10px]">סקר לקוח יוצא</h3>

                  {!customerSurvey ? (
                    <Button
                      variant="default"
                      type="button"
                      onClick={async () => {
                        if (!selectedItem.customer) return;
                        const supabase = createClient();
                        const token = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
                        const { data: survey, error } = await supabase
                          .from("customer_surveys")
                          .insert({ customer_id: selectedItem.customer.id, token })
                          .select("id, token")
                          .single();
                        if (error) {
                          showToast("שגיאה ביצירת סקר", "error");
                          return;
                        }
                        const surveyUrl = `${window.location.origin}/survey/${token}`;
                        navigator.clipboard.writeText(surveyUrl);
                        showToast("לינק הסקר הועתק ללוח", "success");
                        setCustomerSurvey({ id: survey.id, token: survey.token, is_completed: false, created_at: new Date().toISOString() });
                      }}
                      className="w-full bg-[#6B21A8] text-white text-[14px] font-semibold py-[10px] rounded-[10px] hover:bg-[#7C3AED] transition-colors"
                    >
                      שלח סקר
                    </Button>
                  ) : !customerSurvey.is_completed ? (
                    <div className="flex flex-col gap-[8px]">
                      <div className="flex items-center justify-between">
                        <span className="text-[13px] text-white/70">לינק הסקר:</span>
                        <Badge className="text-[11px] bg-[#F6A609]/20 text-[#F6A609] px-[8px] py-[2px] rounded-full font-bold">
                          הלינק נשלח
                        </Badge>
                      </div>
                      <Button
                        variant="outline"
                        type="button"
                        onClick={() => {
                          const surveyUrl = `${window.location.origin}/survey/${customerSurvey.token}`;
                          navigator.clipboard.writeText(surveyUrl);
                          showToast("הלינק הועתק ללוח", "success");
                        }}
                        className="w-full text-[13px] border-[#4C526B] text-white/70 hover:bg-white/5"
                      >
                        העתק לינק
                      </Button>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-[10px]">
                      <Badge className="self-start text-[11px] bg-[#0BB783]/20 text-[#0BB783] px-[8px] py-[2px] rounded-full font-bold">
                        הסקר הושלם
                      </Badge>

                      {/* Service Rating */}
                      {surveyResponses.find(r => r.question_key === 'service_rating') && (
                        <div className="flex items-center justify-between bg-white/5 rounded-[7px] p-[10px]">
                          <span className="text-[13px] text-white/70">דירוג שירות</span>
                          <div className="flex gap-[2px]">
                            {Array.from({ length: 5 }, (_, i) => (
                              <svg key={i} width="16" height="16" viewBox="0 0 24 24" fill={i < Number(surveyResponses.find(r => r.question_key === 'service_rating')?.answer_value || 0) ? "#F6A609" : "none"} stroke="#F6A609" strokeWidth="2">
                                <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                              </svg>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Leave Reason */}
                      {surveyResponses.find(r => r.question_key === 'leave_reason') && (
                        <div className="flex flex-col gap-[4px] bg-white/5 rounded-[7px] p-[10px]">
                          <span className="text-[13px] text-white/70">סיבת עזיבה</span>
                          <div className="flex flex-wrap gap-[4px]">
                            {(surveyResponses.find(r => r.question_key === 'leave_reason')?.answer_value || '').split(',').map((reason, i) => (
                              <Badge key={i} className="text-[11px] bg-white/10 text-white/80 px-[8px] py-[2px] rounded-full">
                                {reason.trim()}
                              </Badge>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* NPS */}
                      {surveyResponses.find(r => r.question_key === 'nps') && (() => {
                        const nps = Number(surveyResponses.find(r => r.question_key === 'nps')?.answer_value || 0);
                        const npsColor = nps <= 6 ? 'text-[#F64E60]' : nps <= 8 ? 'text-[#F6A609]' : 'text-[#0BB783]';
                        return (
                          <div className="flex items-center justify-between bg-white/5 rounded-[7px] p-[10px]">
                            <span className="text-[13px] text-white/70">NPS</span>
                            <span className={`text-[18px] font-bold ${npsColor}`}>{nps}</span>
                          </div>
                        );
                      })()}

                      {/* Free Text */}
                      {surveyResponses.find(r => r.question_key === 'free_text') && (
                        <div className="flex flex-col gap-[4px] bg-white/5 rounded-[7px] p-[10px]">
                          <span className="text-[13px] text-white/70">הערות חופשיות</span>
                          <p className="text-[14px] text-white/80 text-right italic border-r-2 border-purple-500/50 pr-[8px]">
                            &ldquo;{surveyResponses.find(r => r.question_key === 'free_text')?.answer_value}&rdquo;
                          </p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* ── Section 2: Agreement Document ──────────────── */}
              {selectedItem.customer?.agreement_url && (
                <div className="bg-[#6B21A8]/30 rounded-[10px] p-[15px] mb-[15px]">
                  <h3 className="text-[14px] font-bold text-white mb-[10px]">הסכם עבודה</h3>
                  <div className="flex items-center gap-[10px]">
                    <button
                      onClick={() => setPreviewDocUrl(selectedItem.customer!.agreement_url)}
                      className="text-[#3F97FF] text-[14px] underline cursor-pointer"
                    >
                      צפה בהסכם
                    </button>
                  </div>
                </div>
              )}

              {/* ── Section 2.5: Customer Documents (מסמכים tab) ─────────────── */}
              {activeDetailTab === "documents" && selectedItem.customer && (
                <div className="bg-[#6B21A8]/30 rounded-[10px] p-[15px] mb-[15px]">
                  <div className="flex items-center justify-between mb-[10px]">
                    <h3 className="text-[14px] font-bold text-white">מסמכים</h3>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setIsAddDocumentOpen(!isAddDocumentOpen)}
                      className="text-[12px] text-[#3F97FF] hover:text-[#3F97FF]/80 h-[28px] px-[8px]"
                    >
                      {isAddDocumentOpen ? "ביטול" : "+ הוסף מסמך"}
                    </Button>
                  </div>

                  {/* Add document form */}
                  {isAddDocumentOpen && (
                    <div className="bg-[#1E1E2E] rounded-[8px] p-[12px] mb-[10px] flex flex-col gap-[8px]">
                      <Input
                        type="text"
                        title="תיאור המסמך"
                        placeholder="תיאור המסמך (למשל: חוזה עבודה 2025)"
                        value={newDocDescription}
                        onChange={(e) => setNewDocDescription(e.target.value)}
                        className="bg-transparent border-[#4C526B] text-white text-[14px] h-[40px] text-right placeholder:text-white/30"
                      />
                      <label className="border border-[#727BA0] border-dashed rounded-[8px] h-[40px] px-[10px] flex items-center justify-center cursor-pointer hover:border-[#6B21A8] transition-colors">
                        <span className="text-[13px] text-[#979797]">
                          {newDocFile ? newDocFile.name : "לחץ לבחירת קובץ"}
                        </span>
                        <input
                          type="file"
                          title="העלאת מסמך"
                          onChange={(e) => setNewDocFile(e.target.files?.[0] || null)}
                          className="hidden"
                          accept=".pdf,.doc,.docx,.jpg,.jpeg,.png,.xls,.xlsx"
                        />
                      </label>
                      <Button
                        size="sm"
                        onClick={handleAddDocument}
                        disabled={!newDocDescription.trim() || !newDocFile || isUploadingDoc}
                        className="bg-[#6B21A8] hover:bg-[#7C3AED] text-white h-[36px] text-[13px]"
                      >
                        {isUploadingDoc ? "מעלה..." : "העלה מסמך"}
                      </Button>
                    </div>
                  )}

                  {/* Documents list */}
                  {customerDocuments.length > 0 ? (
                    <div className="flex flex-col gap-[6px]">
                      {customerDocuments.map((doc) => (
                        <div key={doc.id} className="flex items-center justify-between bg-[#1E1E2E] rounded-[8px] px-[12px] py-[8px]">
                          <button
                            onClick={() => setPreviewDocUrl(doc.document_url)}
                            className="text-[13px] text-[#3F97FF] hover:underline text-right flex-1 cursor-pointer"
                          >
                            {doc.description}
                          </button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => handleDeleteDocument(doc.id)}
                            className="text-red-400 hover:text-red-300 h-[24px] w-[24px] p-0 mr-[8px]"
                          >
                            <X className="w-3.5 h-3.5" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    !isAddDocumentOpen && (
                      <p className="text-[13px] text-white/40 text-center">אין מסמכים</p>
                    )
                  )}
                </div>
              )}

              {/* ── Section 3: Active Users ────────────────────── */}
              {selectedItem.members.length > 0 && (
                <div className="bg-[#6B21A8]/30 rounded-[10px] p-[15px] mb-[15px]">
                  <div className="flex items-center gap-[8px] mb-[12px]">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" className="text-white/60">
                      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                      <circle cx="9" cy="7" r="4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                      <path d="M22 21v-2a4 4 0 0 0-3-3.87" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                      <path d="M16 3.13a4 4 0 0 1 0 7.75" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                    </svg>
                    <h3 className="text-[15px] font-bold text-white">משתמשים פעילים</h3>
                    <span className="text-[13px] text-white/50">({selectedItem.members.length})</span>
                  </div>
                  <div className="flex flex-col gap-[10px]">
                    {selectedItem.members.map((member) => (
                      <div key={member.user_id} className="flex items-center gap-[10px] bg-white/5 rounded-[8px] p-[10px]">
                        {/* Avatar circle */}
                        <div className="w-[36px] h-[36px] rounded-full bg-[#4A56D4]/30 flex items-center justify-center flex-shrink-0">
                          <span className="text-[14px] font-bold text-white/80">
                            {(member.profiles?.full_name || member.profiles?.email || "?").charAt(0)}
                          </span>
                        </div>
                        {/* Name + Email */}
                        <div className="flex flex-col flex-1 min-w-0">
                          <span className="text-[14px] text-white font-medium truncate">
                            {member.profiles?.full_name || member.profiles?.email}
                          </span>
                          <span className="text-[12px] text-white/40 truncate">{member.profiles?.email}</span>
                        </div>
                        {/* Role badge */}
                        <Badge
                          className={`text-[11px] font-bold px-[10px] py-[4px] rounded-full flex-shrink-0 ${
                            member.role === "owner"
                              ? "bg-[#4A56D4] text-white"
                              : member.role === "admin"
                              ? "bg-[#3CD856]/20 text-[#3CD856]"
                              : "bg-white/10 text-white/60"
                          }`}
                        >
                          {member.role === "owner" ? "בעלים" : member.role === "admin" ? "מנהל" : "עובד"}
                        </Badge>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* ── Open invoices to pay (services flow, תשלומים tab) ─────── */}
              {activeDetailTab === "payments" && selectedItem.customer && selectedItem.business?.business_type === "services" && billingSummary && billingSummary.rows.some((r) => r.open > 0) && (
                <div className="bg-[#6B21A8]/15 border border-[#7C3AED]/30 rounded-[10px] p-[15px] mb-[15px]">
                  <h3 className="text-[15px] font-bold text-[#C4B5FD] text-right mb-[12px]">חשבוניות פתוחות לתשלום</h3>
                  <div className="w-full flex flex-col">
                    {/* Header */}
                    <div className="grid grid-cols-[0.6fr_1.6fr_1.1fr_1fr] bg-[#29318A] rounded-t-[7px] p-[10px_5px] pe-[13px] items-center text-[12px] font-semibold text-white">
                      <div className="text-center">בחר</div>
                      <div className="text-center">חודש</div>
                      <div className="text-center">פתוח לתשלום</div>
                      <div className="text-center">סטטוס</div>
                    </div>
                    {/* Rows */}
                    <div className="max-h-[240px] overflow-y-auto flex flex-col gap-[3px] mt-[3px]">
                      {billingSummary.rows.filter((r) => r.open > 0).map((r) => {
                        const checked = selectedOpenMonths.has(r.key);
                        return (
                          <label
                            key={r.key}
                            className="grid grid-cols-[0.6fr_1.6fr_1.1fr_1fr] w-full p-[8px_5px] bg-white/5 hover:bg-white/10 rounded-[5px] items-center cursor-pointer"
                          >
                            <div className="flex items-center justify-center">
                              <input
                                type="checkbox"
                                title={`בחר ${r.label}`}
                                checked={checked}
                                onChange={() => {
                                  setSelectedOpenMonths((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(r.key)) next.delete(r.key);
                                    else next.add(r.key);
                                    return next;
                                  });
                                }}
                                className="w-4 h-4 accent-[#7C3AED]"
                              />
                            </div>
                            <div className="text-center text-[13px] text-white">{r.label}</div>
                            <div dir="ltr" className="text-center text-[13px] font-medium text-[#F64E60]">
                              ₪{r.open.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                            </div>
                            <div className="text-center">
                              <span className={`text-[11px] px-[8px] py-[2px] rounded-full font-bold ${r.status === "partial" ? "bg-[#F6A609]/20 text-[#F6A609]" : "bg-[#F64E60]/20 text-[#F64E60]"}`}>
                                {r.status === "partial" ? "חלקי" : "פתוח"}
                              </span>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  {/* Footer: selected total + pay action */}
                  {selectedOpenMonths.size > 0 && (() => {
                    const sel = bulkPaySelectedRows;
                    const totalNet = bulkPaySelectedNet;
                    const isForeign = !!selectedItem.customer?.is_foreign;
                    const totalGross = bulkPaySelectedGross;
                    return (
                      <div className="mt-[12px] flex flex-col gap-[8px]">
                        <div className="flex items-center justify-between text-[13px] border-t border-white/10 pt-[10px]">
                          <span className="text-white/70">נבחרו {sel.length} חודשים</span>
                          <span dir="ltr" className="text-white font-bold">
                            ₪{totalNet.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                            {!isForeign && ` (₪${totalGross.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} כולל מע"מ)`}
                          </span>
                        </div>

                        {!bulkPayOpen ? (
                          <Button
                            type="button"
                            onClick={openBulkPay}
                            className="w-full bg-[#3CD856] text-white text-[14px] font-semibold py-[10px] rounded-[10px] hover:bg-[#2FB847] transition-colors"
                          >
                            ✓ שלם נבחרים
                          </Button>
                        ) : (
                          <div className="flex flex-col gap-[15px] border border-[#727BA0] rounded-[10px] p-[10px]">
                            {/* Payment Methods Section - same layout as the /payments "הוספת תשלום חדש" sheet */}
                            <div className="flex flex-col gap-[15px]">
                              <div className="flex items-center">
                                <span className="text-[16px] font-medium text-white">אמצעי תשלום</span>
                              </div>

                              {bulkPayEntries.map((pm, pmIndex) => {
                                const pmTotal = parseAmountStr(pm.amount);
                                const installmentsTotal = pm.customInstallments.reduce((s, i) => s + (Number(i.amount) || 0), 0);
                                const isMismatch = Math.abs(installmentsTotal - pmTotal) > 0.01;
                                return (
                                  <div key={pm.id} className="border border-[#4C526B] rounded-[10px] p-[10px] flex flex-col gap-[10px]">
                                    {/* Header with remove button */}
                                    {bulkPayEntries.length > 1 && (
                                      <div className="flex items-center justify-between mb-[5px]">
                                        <span className="text-[14px] text-white/70">אמצעי תשלום {pmIndex + 1}</span>
                                        <Button
                                          type="button"
                                          title="הסר אמצעי תשלום"
                                          onClick={() => removeBulkPayEntry(pm.id)}
                                          className="text-[14px] text-red-400 hover:text-red-300 transition-colors"
                                        >
                                          <X className="w-4 h-4" />
                                        </Button>
                                      </div>
                                    )}

                                    {/* Payment Method Select */}
                                    <Select value={pm.method || "__none__"} onValueChange={(val) => updateBulkPayEntryMethod(pm.id, val === "__none__" ? "" : val)}>
                                      <SelectTrigger className="w-full bg-transparent border border-[#727BA0] rounded-[10px] !h-[50px] px-[12px] text-[18px] text-white text-center">
                                        <SelectValue placeholder="...בחר אמצעי תשלום" />
                                      </SelectTrigger>
                                      <SelectContent>
                                        <SelectItem value="__none__" disabled>...בחר אמצעי תשלום</SelectItem>
                                        {Object.entries(paymentMethodLabels).map(([k, l]) => (<SelectItem key={k} value={k}>{l}</SelectItem>))}
                                      </SelectContent>
                                    </Select>

                                    {/* Payment Amount (gross) */}
                                    <div className="flex flex-col gap-[3px]">
                                      <span className="text-[14px] text-white/70">{isForeign ? "סכום" : 'סכום (כולל מע"מ)'}</span>
                                      <div className="border border-[#727BA0] rounded-[10px] min-h-[50px]">
                                        <Input
                                          type="text"
                                          inputMode="decimal"
                                          title={isForeign ? "סכום" : 'סכום (כולל מע"מ)'}
                                          value={(() => {
                                            const raw = pm.amount.replace(/,/g, "");
                                            const num = parseFloat(raw);
                                            if (!raw || isNaN(num)) return pm.amount;
                                            const [intPart, decPart] = raw.split(".");
                                            const formatted = Number(intPart).toLocaleString("he-IL");
                                            return decPart !== undefined ? `${formatted}.${decPart}` : formatted;
                                          })()}
                                          onFocus={(e) => e.target.select()}
                                          onChange={(e) => updateBulkPayEntryAmount(pm.id, e.target.value)}
                                          placeholder="סכום"
                                          className="w-full h-[50px] bg-transparent text-[18px] text-white text-center focus:outline-none px-[10px] rounded-[10px] ltr-num"
                                        />
                                      </div>
                                      {!isForeign && (
                                        <span dir="ltr" className="text-[12px] text-white/50 text-center">
                                          לפני מע&quot;מ: ₪{grossToNet(pmTotal, bulkPayVatRate).toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                                        </span>
                                      )}
                                    </div>

                                    {/* Installments */}
                                    <div className="flex flex-col gap-[3px]">
                                      <span className="text-[14px] text-white/70">כמות תשלומים</span>
                                      <div className="border border-[#727BA0] rounded-[10px] min-h-[50px] flex items-center">
                                        <Button
                                          type="button"
                                          title="הפחת תשלום"
                                          onClick={() => updateBulkPayEntryInstallments(pm.id, String((parseInt(pm.installments, 10) || 1) - 1))}
                                          className="w-[50px] h-[50px] flex items-center justify-center text-white text-[24px] font-bold"
                                        >
                                          -
                                        </Button>
                                        <Input
                                          type="text"
                                          inputMode="numeric"
                                          title="כמות תשלומים"
                                          value={pm.installments}
                                          onChange={(e) => updateBulkPayEntryInstallments(pm.id, e.target.value.replace(/\D/g, "") || "1")}
                                          className="flex-1 h-[50px] bg-transparent text-[18px] text-white text-center focus:outline-none"
                                        />
                                        <Button
                                          type="button"
                                          title="הוסף תשלום"
                                          onClick={() => updateBulkPayEntryInstallments(pm.id, String((parseInt(pm.installments, 10) || 1) + 1))}
                                          className="w-[50px] h-[50px] flex items-center justify-center text-white text-[24px] font-bold"
                                        >
                                          +
                                        </Button>
                                      </div>

                                      {/* Installments Breakdown */}
                                      {pm.customInstallments.length > 0 && (
                                        <div className="mt-[10px] border border-[#727BA0] rounded-[10px] p-[10px]">
                                          <div className="flex items-center gap-[8px] border-b border-[#4C526B] pb-[8px] mb-[8px]">
                                            {pm.customInstallments.length > 1 && (
                                              <span className="text-[14px] font-medium text-white/70 flex-1 text-center">תשלום</span>
                                            )}
                                            <span className="text-[14px] font-medium text-white/70 flex-1 text-center">תאריך</span>
                                            <span className="text-[14px] font-medium text-white/70 flex-1 text-center">סכום</span>
                                          </div>
                                          <div className="flex flex-col gap-[8px]">
                                            {pm.customInstallments.map((item, index) => (
                                              <div key={item.number} className="flex items-center gap-[8px]">
                                                {pm.customInstallments.length > 1 && (
                                                  <span className="text-[14px] text-white ltr-num flex-1 text-center">{item.number}/{pm.installments}</span>
                                                )}
                                                <div className="flex-1">
                                                  <DatePickerField
                                                    value={item.dateForInput}
                                                    onChange={(val) => updateBulkPayInstallmentDate(pm.id, index, val)}
                                                    className="h-[36px] rounded-[7px] text-[14px]"
                                                  />
                                                </div>
                                                <div className="flex-1 relative">
                                                  <Input
                                                    type="text"
                                                    inputMode="decimal"
                                                    title={`סכום תשלום ${item.number}`}
                                                    value={item.amountStr ?? (item.amount === 0 ? "" : amountToStr(item.amount))}
                                                    onFocus={(e) => e.target.select()}
                                                    onChange={(e) => updateBulkPayInstallmentAmount(pm.id, index, e.target.value)}
                                                    className="w-full h-[36px] bg-[#29318A]/30 border border-[#727BA0] rounded-[7px] text-[14px] text-white text-center focus:outline-none focus:border-white/50 px-[5px] ltr-num"
                                                  />
                                                </div>
                                              </div>
                                            ))}
                                          </div>
                                          {pm.customInstallments.length > 1 && (
                                            <div className="flex items-center gap-[8px] border-t border-[#4C526B] pt-[8px] mt-[8px]">
                                              <span className="text-[14px] font-bold text-white flex-1 text-center">סה&quot;כ</span>
                                              <span className="flex-1"></span>
                                              <span className={`text-[14px] font-bold ltr-num flex-1 text-center ${isMismatch ? "text-red-400" : "text-white"}`}>
                                                ₪{installmentsTotal.toLocaleString("he-IL", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                              </span>
                                            </div>
                                          )}
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                              <Button
                                type="button"
                                onClick={addBulkPayEntry}
                                className="w-full bg-[#29318A] text-white text-[16px] font-medium h-[50px] rounded-[10px] hover:bg-[#3D44A0] transition-colors"
                              >
                                + הוסף אמצעי תשלום
                              </Button>
                            </div>

                            {/* Reference + Receipt Upload - single row */}
                            <div className="flex flex-col gap-[3px]">
                              <div className="flex items-start">
                                <span className="text-[16px] font-medium text-white">אסמכתא</span>
                              </div>
                              <div className="flex gap-[8px] items-center">
                                <div className="flex-1 border border-[#727BA0] rounded-[10px] min-h-[50px]">
                                  <Input
                                    type="text"
                                    title="אסמכתא"
                                    value={bulkPayReference}
                                    onChange={(e) => setBulkPayReference(e.target.value)}
                                    placeholder="מספר אסמכתא..."
                                    className="w-full h-[50px] bg-transparent text-[18px] text-white text-right focus:outline-none px-[10px] rounded-[10px]"
                                  />
                                </div>
                                <label className="shrink-0 border border-[#727BA0] border-dashed rounded-[10px] w-[50px] h-[50px] flex items-center justify-center cursor-pointer hover:bg-white/5 transition-colors" title="העלאת קבלה" onPointerDown={(e) => e.stopPropagation()}>
                                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-white/50">
                                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                                    <polyline points="17 8 12 3 7 8"/>
                                    <line x1="12" y1="3" x2="12" y2="15"/>
                                  </svg>
                                  <input
                                    type="file"
                                    accept="image/*,.pdf"
                                    onChange={(e) => {
                                      const file = e.target.files?.[0] || null;
                                      if (file) setBulkPayReceiptFile(file);
                                      e.target.value = "";
                                    }}
                                    className="hidden"
                                  />
                                </label>
                              </div>
                              {bulkPayReceiptFile && (
                                <div className="flex items-center justify-between gap-[8px] bg-white/5 border border-[#727BA0] rounded-[7px] px-[10px] py-[6px]">
                                  <span className="text-[13px] text-white/80 truncate" dir="ltr">{bulkPayReceiptFile.name}</span>
                                  <Button
                                    type="button"
                                    title="הסר קובץ"
                                    onClick={() => setBulkPayReceiptFile(null)}
                                    className="shrink-0 text-[#F64E60]/70 hover:text-[#F64E60] transition-colors"
                                  >
                                    <X className="w-4 h-4" />
                                  </Button>
                                </div>
                              )}
                            </div>

                            {/* Notes */}
                            <div className="flex flex-col gap-[3px]">
                              <div className="flex items-start">
                                <span className="text-[16px] font-medium text-white">הערות</span>
                              </div>
                              <div className="border border-[#727BA0] rounded-[10px] min-h-[100px]">
                                <Textarea
                                  value={bulkPayNotes}
                                  onChange={(e) => setBulkPayNotes(e.target.value)}
                                  placeholder="הערות..."
                                  className="w-full h-[100px] bg-transparent text-[18px] text-white text-right focus:outline-none px-[10px] py-[10px] rounded-[10px] resize-none"
                                />
                              </div>
                            </div>

                            <div className="flex gap-[8px]">
                              <Button
                                type="button"
                                onClick={handleBulkPayMonths}
                                disabled={isSubmitting}
                                className="flex-1 bg-[#3CD856] text-white text-[14px] font-semibold py-[10px] rounded-[10px] hover:bg-[#2FB847] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                              >
                                {isSubmitting ? "שומר..." : "אשר תשלום"}
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                onClick={closeBulkPay}
                                className="flex-1 text-[14px] border-[#727BA0] text-white/80"
                              >
                                ביטול
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              )}

              {/* ── Section 4: Income / Monthly Payments (תשלומים tab) ─────── */}
              {activeDetailTab === "payments" && selectedItem.customer && (
                <div className="bg-[#6B21A8]/30 rounded-[10px] p-[15px]">
                  <h3 className="text-[16px] font-bold text-white text-center mb-[10px]">הכנסות</h3>

                  {/* Total all-time */}
                  <div className="flex items-center justify-between border-b border-white/10 pb-[8px] mb-[10px]">
                    <span className="text-[13px] text-white/60">סה&quot;כ כל התקופה</span>
                    <span dir="ltr" className="text-[16px] text-[#0BB783] font-bold">
                      ₪{(totalIncome * svcGrossMul).toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                    </span>
                  </div>

                  {/* Month Navigator */}
                  <div className="flex items-center justify-center gap-[10px] mb-[15px]">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      type="button"
                      onClick={() => setDetailMonth(new Date(detailMonth.getFullYear(), detailMonth.getMonth() + 1, 1))}
                      className="text-white/60 hover:text-white transition-colors"
                    >
                      <ChevronRight className="w-5 h-5" />
                    </Button>
                    <span className="text-[14px] text-white font-medium min-w-[120px] text-center">
                      {detailMonth.toLocaleDateString("he-IL", { month: "long", year: "numeric" })}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      type="button"
                      onClick={() => setDetailMonth(new Date(detailMonth.getFullYear(), detailMonth.getMonth() - 1, 1))}
                      className="text-white/60 hover:text-white transition-colors"
                    >
                      <ChevronLeft className="w-5 h-5" />
                    </Button>
                  </div>

                  {/* Monthly Total */}
                  <div className="flex items-center justify-between border-b border-white/20 pb-[10px] mb-[10px]">
                    <span className="text-[13px] text-[#3CD856] font-medium">סה&quot;כ התקבל בחודש</span>
                    <span dir="ltr" className="text-[18px] text-[#3CD856] font-bold">
                      ₪{(monthlyTotal * svcGrossMul).toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                    </span>
                  </div>

                  {/* Payment items list */}
                  {monthlyPayments.length === 0 ? (
                    <div className="flex items-center justify-center py-[20px]">
                      <span className="text-[14px] text-white/50">אין תשלומים בחודש זה</span>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-[8px]">
                      {monthlyPayments.map((payment) => {
                        const link = paymentInvoiceLinks.get(payment.id);
                        return (
                        <div key={payment.id} className="flex flex-col gap-[4px] bg-white/5 rounded-[7px] p-[10px]">
                          <div className="flex items-center justify-between">
                            <span dir="ltr" className="text-[14px] text-white font-medium">
                              ₪{(Number(payment.amount) * svcGrossMul).toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                            </span>
                            <span dir="ltr" className="text-[12px] text-white/60">
                              {new Date(payment.payment_date).toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit", year: "2-digit" })}
                            </span>
                          </div>
                          {payment.description && (
                            <span className="text-[13px] text-white/80 text-right">{payment.description}</span>
                          )}
                          {payment.payment_method && (
                            <span className="text-[12px] text-white/50 text-right">
                              {paymentMethodLabels[payment.payment_method] || payment.payment_method}
                            </span>
                          )}
                          <PaymentRowExtras payment={payment} />
                          {link && (
                            <button
                              type="button"
                              onClick={() => { setSelectedInvoiceId(link.invoice_id); setActiveDetailTab("invoices"); }}
                              className="text-[11px] text-[#3F97FF] hover:text-[#3F97FF]/80 text-right self-end"
                              title="פתח חשבונית מקושרת"
                            >
                              → חשבונית {link.invoice_number || "—"}
                            </button>
                          )}
                          {payment.notes && (
                            <span className="text-[12px] text-white/40 text-right">{payment.notes}</span>
                          )}
                          <Button
                            variant="ghost"
                            size="sm"
                            type="button"
                            onClick={() => handleDeletePayment(payment.id)}
                            className="self-end text-[#F64E60]/50 hover:text-[#F64E60] transition-colors text-[11px] mt-[4px]"
                          >
                            מחק
                          </Button>
                        </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Add Payment Toggle */}
                  <Button
                    variant="default"
                    type="button"
                    onClick={() => {
                      // When opening the form, prefill defaults from the
                      // customer's profile so the user doesn't re-pick what
                      // they already configured (David's request: "the system
                      // should already know how the customer pays").
                      if (!isAddPaymentOpen && selectedItem?.customer) {
                        if (!newPaymentMethod) {
                          setNewPaymentMethod(selectedItem.customer.payment_method || "");
                        }
                        if (!newPaymentDate) {
                          const today = new Date();
                          const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
                          setNewPaymentDate(ymd);
                        }
                        if (!newPaymentAmount && selectedItem.customer.retainer_amount) {
                          // Pre-fill with pre-VAT (net) amount. The DB trigger
                          // bridge_customer_payment_to_daily_income() multiplies
                          // by (1+vat) when posting to daily_income_breakdown,
                          // so storing net here keeps a single source of truth.
                          setNewPaymentAmount(String(selectedItem.customer.retainer_amount));
                        }
                      }
                      setIsAddPaymentOpen(!isAddPaymentOpen);
                    }}
                    className="w-full mt-[15px] bg-[#6B21A8] text-white text-[14px] font-semibold py-[10px] rounded-[10px] hover:bg-[#7C3AED] transition-colors"
                  >
                    {isAddPaymentOpen ? "ביטול" : "+ הוספת תשלום"}
                  </Button>

                  {/* Add Payment Sub-form */}
                  {isAddPaymentOpen && (
                    <div className="flex flex-col gap-[8px] mt-[10px] border border-[#727BA0] rounded-[10px] p-[10px]">
                      <div className="flex flex-col gap-[3px]">
                        <label className="text-[13px] text-white/70 text-right">תאריך</label>
                        <DatePickerField
                          value={newPaymentDate}
                          onChange={(val) => setNewPaymentDate(val)}
                          className="h-[40px] rounded-[7px] text-[13px]"
                        />
                      </div>
                      <div className="flex flex-col gap-[3px]">
                        <label className="text-[13px] text-white/70 text-right">
                          {selectedItem.customer?.is_foreign ? 'סכום (₪, ללא מע"מ)' : 'סכום (₪, לפני מע"מ)'}
                        </label>
                        <div className="border border-[#727BA0] rounded-[7px] h-[40px]">
                          <Input
                            type="tel"
                            title="סכום"
                            value={newPaymentAmount}
                            onChange={(e) => setNewPaymentAmount(e.target.value)}
                            placeholder="0"
                            className="w-full h-full bg-transparent text-white text-[13px] text-center rounded-[7px] border-none outline-none px-[8px] placeholder:text-white/30"
                          />
                        </div>
                        {(() => {
                          // Helper: input is pre-VAT — show gross so user can
                          // sanity-check that gross matches the customer's retainer.
                          const amt = parseFloat(newPaymentAmount);
                          if (!amt || amt <= 0 || !selectedItem.customer) return null;
                          if (selectedItem.customer.is_foreign) return null;
                          const vatRate = Number(selectedItem.business?.vat_percentage) || 0.18;
                          const vatPart = amt * vatRate;
                          const gross = amt + vatPart;
                          return (
                            <span className="text-[11px] text-white/50 text-center">
                              ₪{amt.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} + מע&quot;מ ₪{vatPart.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} = ₪{gross.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} כולל
                            </span>
                          );
                        })()}
                      </div>
                      <div className="flex flex-col gap-[3px]">
                        <label className="text-[13px] text-white/70 text-right">עבור מה</label>
                        <div className="border border-[#727BA0] rounded-[7px] h-[40px]">
                          <Input
                            type="text"
                            title="תיאור"
                            value={newPaymentDescription}
                            onChange={(e) => setNewPaymentDescription(e.target.value)}
                            placeholder="לדוגמה: ריטיינר חודשי"
                            className="w-full h-full bg-transparent text-white text-[13px] text-center rounded-[7px] border-none outline-none px-[8px] placeholder:text-white/30"
                          />
                        </div>
                      </div>
                      <div className="flex flex-col gap-[3px]">
                        <label className="text-[13px] text-white/70 text-right">אמצעי תשלום</label>
                        <Select value={newPaymentMethod || "__none__"} onValueChange={(val) => setNewPaymentMethod(val === "__none__" ? "" : val)}>
                          <SelectTrigger className="w-full bg-[#0F1535] border border-[#727BA0] rounded-[7px] h-[40px] px-[8px] text-[13px] text-white text-center">
                            <SelectValue placeholder="בחר" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="__none__">בחר</SelectItem>
                            <SelectItem value="bank_transfer">העברה בנקאית</SelectItem>
                            <SelectItem value="credit">אשראי</SelectItem>
                            <SelectItem value="cash">מזומן</SelectItem>
                            <SelectItem value="bit">ביט</SelectItem>
                            <SelectItem value="paybox">פייבוקס</SelectItem>
                            <SelectItem value="check">צ׳ק</SelectItem>
                            <SelectItem value="other">אחר</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="flex flex-col gap-[3px]">
                        <label className="text-[13px] text-white/70 text-right">הערות</label>
                        <div className="border border-[#727BA0] rounded-[7px] min-h-[40px] px-[8px] py-[6px]">
                          <Textarea
                            title="הערות"
                            value={newPaymentNotes}
                            onChange={(e) => setNewPaymentNotes(e.target.value)}
                            placeholder="הערות..."
                            className="w-full bg-transparent text-white text-[13px] text-right rounded-[7px] border-none outline-none resize-none min-h-[28px] placeholder:text-white/30"
                          />
                        </div>
                      </div>
                      <Button
                        variant="default"
                        type="button"
                        onClick={handleAddPayment}
                        disabled={!newPaymentDate || !newPaymentAmount || isSubmitting}
                        className="w-full bg-[#3CD856] text-white text-[14px] font-semibold py-[10px] rounded-[10px] hover:bg-[#2FB847] transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-[6px]"
                      >
                        {isSubmitting ? (
                          <>
                            <svg className="animate-spin h-4 w-4 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                            </svg>
                            שומר...
                          </>
                        ) : (
                          "שמור תשלום"
                        )}
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </SheetContent>
      </Sheet>

      {/* Stop-retainer-from-date dialog (David #1) */}
      <Dialog open={stopRetainerOpen} onOpenChange={setStopRetainerOpen}>
        <DialogContent className="bg-[#0F1535] border-[#4C526B] text-white sm:max-w-[400px] rounded-[20px] p-[20px]" dir="rtl">
          <h3 className="text-[16px] font-bold mb-[10px]">עצירת ריטיינר</h3>
          <p className="text-[13px] text-white/70 mb-[15px]">
            ההפסקה תיכנס לתוקף החל מהתאריך שתבחר. זה גם יעדכן את &quot;תאריך סיום&quot; של הריטיינר.
          </p>
          <div className="flex flex-col gap-[5px] mb-[20px]">
            <label className="text-[13px] text-white/60">תאריך עצירה</label>
            <DatePickerField
              value={stopRetainerDate}
              onChange={setStopRetainerDate}
            />
          </div>
          <div className="flex gap-[10px]">
            <Button
              variant="outline"
              onClick={() => setStopRetainerOpen(false)}
              className="flex-1 border-white/30 text-white hover:bg-white/10"
            >
              ביטול
            </Button>
            <Button
              onClick={async () => {
                if (!selectedItem?.customer || !stopRetainerDate) return;
                const supabase = createClient();
                const { error } = await supabase
                  .from("customers")
                  .update({
                    retainer_status: 'completed',
                    retainer_end_date: stopRetainerDate,
                  })
                  .eq("id", selectedItem.customer.id);
                if (error) {
                  showToast("שגיאה בעצירת הריטיינר", "error");
                  return;
                }
                showToast(`הריטיינר נעצר מתאריך ${stopRetainerDate}`, "success");
                setStopRetainerOpen(false);
                setRefreshTrigger((prev) => prev + 1);
                handleCloseDetail();
              }}
              className="flex-1 bg-[#F64E60] text-white hover:bg-[#F64E60]/90"
            >
              עצור מתאריך זה
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Month-detail modal: lists individual customer_payments for the chosen
          month from the billing table. Answers "where did the ₪5,500 paid
          come from" without forcing a full tab redesign. */}
      <Dialog open={!!monthDetailKey} onOpenChange={(open) => !open && setMonthDetailKey(null)}>
        <DialogContent className="bg-[#0F1535] border-[#4C526B] text-white sm:max-w-[460px] rounded-[20px] p-[20px]" dir="rtl">
          {(() => {
            if (!monthDetailKey) return null;
            const [yStr, mStr] = monthDetailKey.split("-");
            const y = parseInt(yStr, 10);
            const m = parseInt(mStr, 10);
            const monthLabel = new Date(y, m, 1).toLocaleDateString("he-IL", { month: "long", year: "numeric" });
            // Same bucketing as computeBillingSummary: the month the payment
            // covers (billing_month), falling back to payment_date for legacy rows.
            const monthPayments = payments
              .filter((p) => paymentCoveredMonthKey(p) === `${y}-${m}`)
              .sort((a, b) => (a.payment_date || "").localeCompare(b.payment_date || ""));
            const totalNet = monthPayments.reduce((s, p) => s + Number(p.amount || 0), 0);
            return (
              <>
                <div className="flex items-center justify-between mb-[12px]">
                  <h3 className="text-[16px] font-bold text-white">פירוט תשלומים - {monthLabel}</h3>
                  <span className="text-[11px] text-white/50">{monthPayments.length} תשלום{monthPayments.length === 1 ? "" : "ים"}</span>
                </div>
                <div className="flex items-center justify-between bg-[#29318A]/40 rounded-[7px] p-[10px] mb-[12px]">
                  <span className="text-[13px] text-white/70">סה&quot;כ שולם בחודש (לפני מע&quot;מ)</span>
                  <span dir="ltr" className="text-[16px] font-bold text-[#3CD856]">
                    ₪{totalNet.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                  </span>
                </div>
                {monthPayments.length === 0 ? (
                  <div className="flex items-center justify-center py-[20px]">
                    <span className="text-[13px] text-white/50">אין תשלומים בחודש זה</span>
                  </div>
                ) : (
                  <div className="flex flex-col gap-[8px] max-h-[60vh] overflow-y-auto">
                    {monthPayments.map((p) => (
                      <div key={p.id} className="flex flex-col gap-[4px] bg-white/5 rounded-[7px] p-[10px]">
                        <div className="flex items-center justify-between">
                          <span dir="ltr" className="text-[14px] text-white font-medium">
                            ₪{Number(p.amount).toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                          </span>
                          <span dir="ltr" className="text-[12px] text-white/60">
                            {new Date(p.payment_date).toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit", year: "2-digit" })}
                          </span>
                        </div>
                        {p.description && (
                          <span className="text-[13px] text-white/80 text-right">{p.description}</span>
                        )}
                        {p.payment_method && (
                          <span className="text-[12px] text-white/50 text-right">
                            {paymentMethodLabels[p.payment_method] || p.payment_method}
                          </span>
                        )}
                        <PaymentRowExtras payment={p} />
                        {p.notes && (
                          <span className="text-[12px] text-white/40 text-right">{p.notes}</span>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          onClick={() => handleDeletePayment(p.id)}
                          className="self-end text-[#F64E60]/50 hover:text-[#F64E60] transition-colors text-[11px] mt-[4px]"
                        >
                          מחק
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
                <Button
                  variant="outline"
                  type="button"
                  onClick={() => setMonthDetailKey(null)}
                  className="w-full mt-[15px] border-white/30 text-white hover:bg-white/10"
                >
                  סגור
                </Button>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* Invoice-detail modal: header + linked payments + "שולם במלואו" + edit + delete */}
      <Dialog open={!!selectedInvoiceId} onOpenChange={(open) => !open && setSelectedInvoiceId(null)}>
        <DialogContent className="bg-[#0F1535] border-[#4C526B] text-white sm:max-w-[520px] rounded-[20px] p-[20px]" dir="rtl">
          {(() => {
            const inv = customerInvoices.find((i) => i.id === selectedInvoiceId);
            if (!inv) return null;
            const linkedPayments = payments.filter((p) => paymentInvoiceLinks.get(p.id)?.invoice_id === inv.id);
            const issueLabel = new Date(inv.issue_date).toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit", year: "numeric" });
            // Every payment covering the invoice's month (same bucketing as the
            // חשבוניות table row), shown GROSS with the table's multiplier so
            // the popup total equals the row's "שולם".
            const invIssue = new Date(inv.issue_date);
            const invMonthKey = `${invIssue.getFullYear()}-${invIssue.getMonth()}`;
            const invMonthLabel = new Date(invIssue.getFullYear(), invIssue.getMonth(), 1).toLocaleDateString("he-IL", { month: "long", year: "numeric" });
            const monthPayments = payments
              .filter((p) => paymentCoveredMonthKey(p) === invMonthKey)
              .sort((a, b) => (a.payment_date || "").localeCompare(b.payment_date || ""));
            const monthGrossTotal = monthPayments.reduce((s, p) => s + Number(p.amount || 0) * svcGrossMul, 0);
            const fmtMoney = (n: number) => n.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
            const fmtDate = (s: string) => new Date(s).toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit", year: "2-digit" });
            const open = Math.max(0, inv.total_amount - inv.amount_paid);
            const badge = inv.status === "paid"
              ? { c: "bg-[#0BB783]/20 text-[#0BB783]", t: "✓ שולם" }
              : inv.status === "partial"
              ? { c: "bg-[#F6A609]/20 text-[#F6A609]", t: "חלקי" }
              : inv.status === "cancelled"
              ? { c: "bg-white/10 text-white/40", t: "בוטל" }
              : { c: "bg-[#F64E60]/20 text-[#F64E60]", t: "פתוח" };
            return (
              <>
                <div className="flex items-center justify-between mb-[12px]">
                  <h3 className="text-[16px] font-bold text-white">חשבונית הכנסה</h3>
                  <span className={`text-[11px] px-[8px] py-[2px] rounded-full font-bold ${badge.c}`}>{badge.t}</span>
                </div>
                <div className="flex flex-col gap-[4px] bg-white/5 rounded-[7px] p-[10px] mb-[12px]">
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] text-white/60">אסמכתא</span>
                    <span className="text-[13px] text-white font-medium">{inv.invoice_number || "—"}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] text-white/60">תאריך</span>
                    <span dir="ltr" className="text-[13px] text-white">{issueLabel}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] text-white/60">לפני מע&quot;מ</span>
                    <span dir="ltr" className="text-[13px] text-white">₪{inv.subtotal.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] text-white/60">מע&quot;מ</span>
                    <span dir="ltr" className="text-[13px] text-white">₪{inv.vat_amount.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</span>
                  </div>
                  <div className="flex items-center justify-between border-t border-white/10 pt-[6px] mt-[2px]">
                    <span className="text-[13px] text-white">סה&quot;כ כולל מע&quot;מ</span>
                    <span dir="ltr" className="text-[14px] text-white font-bold">₪{inv.total_amount.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] text-white/60">שולם</span>
                    <span dir="ltr" className="text-[13px] text-[#0BB783] font-medium">₪{inv.amount_paid.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] text-white/60">פתוח</span>
                    <span dir="ltr" className={`text-[13px] font-medium ${open > 0 ? "text-[#F64E60]" : "text-white/40"}`}>₪{open.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</span>
                  </div>
                </div>

                {/* Paid-in-full + edit + delete actions */}
                <div className="flex flex-wrap gap-[8px] mb-[12px]">
                  {(inv.status === "open" || inv.status === "partial") && (
                    <Button
                      type="button"
                      onClick={() => { setPaidInFullInvoice(inv); setSelectedInvoiceId(null); }}
                      className="flex-1 bg-[#0BB783] text-white text-[13px] font-semibold py-[8px] rounded-[10px] hover:bg-[#0BB783]/90"
                    >
                      שולם במלואו
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      // Fill the form here, not during render: a leftover form
                      // from a closed dialog must never be saved onto this invoice.
                      setInvForm({
                        invoice_number: inv.invoice_number || "",
                        issue_date: String(inv.issue_date).substring(0, 10),
                        subtotal: String(inv.subtotal),
                        notes: inv.notes || "",
                      });
                      setEditInvoice(inv);
                      setSelectedInvoiceId(null);
                    }}
                    className="flex-1 border-white/30 text-white text-[13px] hover:bg-white/10"
                  >
                    ערוך
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      confirm("האם למחוק את החשבונית?", async () => {
                        const supabase = createClient();
                        const { error } = await supabase.from("customer_invoices").update({ deleted_at: new Date().toISOString() }).eq("id", inv.id);
                        if (error) { showToast("שגיאה במחיקה", "error"); return; }
                        showToast("החשבונית נמחקה", "success");
                        setSelectedInvoiceId(null);
                        if (selectedItem?.customer) {
                          await Promise.all([
                            fetchCustomerInvoices(selectedItem.customer.id),
                            fetchPayments(selectedItem.customer.id),
                            // Card / header debt reads the all-customers list.
                            fetchAllInvoices(displayItems.filter((it) => it.customer).map((it) => it.customer!.id)),
                          ]);
                        }
                      });
                    }}
                    className="border-[#F64E60]/50 text-[#F64E60] text-[13px] hover:bg-[#F64E60]/10"
                  >
                    מחק
                  </Button>
                </div>

                <h4 className="text-[13px] font-semibold text-white/80 text-right mb-[6px]">תשלומים מקושרים ({linkedPayments.length})</h4>
                {linkedPayments.length === 0 ? (
                  <div className="flex items-center justify-center py-[15px]">
                    <span className="text-[12px] text-white/50">אין תשלומים מקושרים</span>
                  </div>
                ) : (
                  <div className="flex flex-col gap-[6px] max-h-[40vh] overflow-y-auto">
                    {linkedPayments.map((p) => {
                      // Gross amount credited to THIS invoice (trigger writes
                      // amount_allocated = net x (1+vat)); fall back to the
                      // gross payment when the link carries no allocation.
                      const allocated = paymentInvoiceLinks.get(p.id)?.amount_allocated || 0;
                      const shown = allocated > 0 ? allocated : Number(p.amount || 0) * svcGrossMul;
                      return (
                        <div key={p.id} className="flex flex-col gap-[3px] bg-white/5 rounded-[7px] p-[8px]">
                          <div className="flex items-center justify-between">
                            <span dir="ltr" className="text-[13px] text-white font-medium">₪{fmtMoney(shown)}</span>
                            <span dir="ltr" className="text-[11px] text-white/60">{fmtDate(p.payment_date)}</span>
                          </div>
                          {p.payment_method && (
                            <span className="text-[11px] text-white/50 text-right">{paymentMethodLabels[p.payment_method] || p.payment_method}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Read-only: every payment whose covered month is this invoice's
                    month, gross. The total must equal the table row's "שולם".
                    Services only - the non-services table is per-invoice, not per-month. */}
                {selectedItem?.business?.business_type === "services" && (<>
                <h4 className="text-[13px] font-semibold text-white/80 text-right mb-[6px] mt-[12px]">תשלומים בחודש זה - {invMonthLabel} ({monthPayments.length})</h4>
                {monthPayments.length === 0 ? (
                  <div className="flex items-center justify-center py-[15px]">
                    <span className="text-[12px] text-white/50">אין תשלומים בחודש זה</span>
                  </div>
                ) : (
                  <div className="flex flex-col gap-[6px] max-h-[40vh] overflow-y-auto">
                    {monthPayments.map((p) => {
                      const link = paymentInvoiceLinks.get(p.id);
                      const onWhat = link ? (link.invoice_number || link.notes || "חשבונית") : "לא משויך";
                      return (
                        <div key={p.id} className="flex flex-col gap-[3px] bg-white/5 rounded-[7px] p-[8px]">
                          <div className="flex items-center justify-between">
                            <span dir="ltr" className="text-[13px] text-white font-medium">₪{fmtMoney(Number(p.amount || 0) * svcGrossMul)}</span>
                            <span dir="ltr" className="text-[11px] text-white/60">{fmtDate(p.payment_date)}</span>
                          </div>
                          {p.payment_method && (
                            <span className="text-[11px] text-white/50 text-right">{paymentMethodLabels[p.payment_method] || p.payment_method}</span>
                          )}
                          {(p.description || p.notes) && (
                            <span className="text-[11px] text-white/40 text-right">{p.description || p.notes}</span>
                          )}
                          <span className={`text-[11px] text-right ${link ? "text-[#3F97FF]" : "text-[#F6A609]"}`} title={link ? "החשבונית שאליה שויך התשלום" : "התשלום לא משויך לאף חשבונית"}>
                            על מה: {onWhat}
                          </span>
                        </div>
                      );
                    })}
                    <div className="flex items-center justify-between border-t border-white/10 pt-[6px] mt-[2px] px-[8px]">
                      <span className="text-[13px] text-white">סה&quot;כ בחודש</span>
                      <span dir="ltr" className="text-[14px] text-[#0BB783] font-bold">₪{fmtMoney(monthGrossTotal)}</span>
                    </div>
                  </div>
                )}
                </>)}
                <Button variant="outline" type="button" onClick={() => setSelectedInvoiceId(null)}
                  className="w-full mt-[12px] border-white/30 text-white hover:bg-white/10">
                  סגור
                </Button>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* Create/edit invoice modal */}
      <Dialog open={createInvoiceOpen || !!editInvoice} onOpenChange={(open) => { if (!open) { setCreateInvoiceOpen(false); setEditInvoice(null); setInvForm({ invoice_number: "", issue_date: "", subtotal: "", notes: "" }); } }}>
        <DialogContent className="bg-[#0F1535] border-[#4C526B] text-white sm:max-w-[440px] rounded-[20px] p-[20px]" dir="rtl">
          {(() => {
            const isEdit = !!editInvoice;
            const vatRate = Number(selectedItem?.business?.vat_percentage) || 0.18;
            const isForeign = selectedItem?.customer?.is_foreign || false;
            // ADHOC-* invoices were made by the DB trigger to record a payment.
            // Their number, date and amount are what the month's math reads
            // (adhocExpected.ts), so only the notes can be edited.
            const lockedAdhoc = isEdit && !!editInvoice && isAdhocInvoice(editInvoice);
            const subtotal = parseFloat(invForm.subtotal) || 0;
            const vat = isForeign ? 0 : subtotal * vatRate;
            const total = subtotal + vat;
            const onSubmit = async () => {
              if (!selectedItem?.customer || !invForm.issue_date || subtotal <= 0) {
                showToast("יש למלא תאריך וסכום", "error");
                return;
              }
              const supabase = createClient();
              const payload = {
                business_id: selectedItem.customer.business_id,
                customer_id: selectedItem.customer.id,
                invoice_number: invForm.invoice_number.trim() || null,
                issue_date: invForm.issue_date,
                subtotal,
                vat_amount: vat,
                total_amount: total,
                notes: invForm.notes.trim() || null,
                source: "manual",
              };
              const { error } = lockedAdhoc
                ? await supabase.from("customer_invoices").update({ notes: payload.notes }).eq("id", editInvoice!.id)
                : isEdit
                ? await supabase.from("customer_invoices").update(payload).eq("id", editInvoice!.id)
                : await supabase.from("customer_invoices").insert(payload);
              if (error) { showToast("שגיאה בשמירה: " + error.message, "error"); return; }
              showToast(isEdit ? "החשבונית עודכנה" : "חשבונית נוצרה", "success");
              setCreateInvoiceOpen(false);
              setEditInvoice(null);
              setInvForm({ invoice_number: "", issue_date: "", subtotal: "", notes: "" });
              await Promise.all([
                fetchCustomerInvoices(selectedItem.customer.id),
                // Card / header debt reads the all-customers list.
                fetchAllInvoices(displayItems.filter((it) => it.customer).map((it) => it.customer!.id)),
              ]);
            };
            return (
              <>
                <h3 className="text-[16px] font-bold mb-[12px]">{isEdit ? "עריכת חשבונית" : "חשבונית חדשה"}</h3>
                <div className="flex flex-col gap-[10px]">
                  <div className="flex flex-col gap-[3px]">
                    <label className="text-[13px] text-white/70 text-right">אסמכתא / מספר חשבונית</label>
                    <Input value={invForm.invoice_number} onChange={(e) => setInvForm({ ...invForm, invoice_number: e.target.value })}
                      placeholder="לדוגמה: 2026-001"
                      disabled={lockedAdhoc}
                      className="bg-[#0F1535] border border-[#727BA0] rounded-[7px] h-[40px] px-[8px] text-[13px] text-white text-center disabled:opacity-60" />
                    {lockedAdhoc && (
                      <span className="text-[11px] text-white/50 text-right">חשבונית שנוצרה אוטומטית מתשלום. אפשר לשנות רק את ההערות.</span>
                    )}
                  </div>
                  <div className="flex flex-col gap-[3px]">
                    <label className="text-[13px] text-white/70 text-right">תאריך החשבונית</label>
                    <DatePickerField value={invForm.issue_date} onChange={(v) => setInvForm({ ...invForm, issue_date: v })} disabled={lockedAdhoc} />
                  </div>
                  <div className="flex flex-col gap-[3px]">
                    <label className="text-[13px] text-white/70 text-right">{isForeign ? 'סכום (₪, ללא מע"מ)' : 'סכום (₪, לפני מע"מ)'}</label>
                    <Input type="tel" value={invForm.subtotal} onChange={(e) => setInvForm({ ...invForm, subtotal: e.target.value })}
                      placeholder="0"
                      disabled={lockedAdhoc}
                      className="bg-[#0F1535] border border-[#727BA0] rounded-[7px] h-[40px] px-[8px] text-[13px] text-white text-center disabled:opacity-60" />
                    {subtotal > 0 && (isForeign ? (
                      <span className="text-[11px] text-white/50 text-center">
                        ₪{total.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} (ללא מע&quot;מ, לפי הגדרת הלקוח)
                      </span>
                    ) : (
                      <span className="text-[11px] text-white/50 text-center">
                        ₪{subtotal.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} + מע&quot;מ ₪{vat.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} = ₪{total.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} כולל
                      </span>
                    ))}
                    {!isForeign && !lockedAdhoc && (
                      <span className="text-[11px] text-white/40 text-right">לקוח חו&quot;ל או עוסק פטור? מסמנים &quot;ללא מע&quot;מ&quot; בעריכת הלקוח.</span>
                    )}
                  </div>
                  <div className="flex flex-col gap-[3px]">
                    <label className="text-[13px] text-white/70 text-right">הערות</label>
                    <Textarea value={invForm.notes} onChange={(e) => setInvForm({ ...invForm, notes: e.target.value })}
                      placeholder="הערות..."
                      className="bg-[#0F1535] border border-[#727BA0] rounded-[7px] min-h-[60px] px-[8px] py-[6px] text-[13px] text-white text-right" />
                  </div>
                  <div className="flex gap-[8px] mt-[5px]">
                    <Button variant="outline" type="button" onClick={() => { setCreateInvoiceOpen(false); setEditInvoice(null); setInvForm({ invoice_number: "", issue_date: "", subtotal: "", notes: "" }); }}
                      className="flex-1 border-white/30 text-white hover:bg-white/10">ביטול</Button>
                    <Button type="button" onClick={onSubmit}
                      className="flex-1 bg-[#3CD856] text-white font-semibold hover:bg-[#2FB847]">שמור</Button>
                  </div>
                </div>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* "שולם במלואו" modal: creates a customer_payment for the invoice subtotal (net), bridge auto-links */}
      <Dialog open={!!paidInFullInvoice} onOpenChange={(open) => { if (!open) { setPaidInFullInvoice(null); setPifForm({ payment_date: "", payment_method: "" }); } }}>
        <DialogContent className="bg-[#0F1535] border-[#4C526B] text-white sm:max-w-[400px] rounded-[20px] p-[20px]" dir="rtl">
          {paidInFullInvoice && (() => {
            const inv = paidInFullInvoice;
            const remaining = Math.max(0, inv.total_amount - inv.amount_paid);
            const remainingNet = remaining / (1 + (Number(selectedItem?.business?.vat_percentage) || 0.18));
            // Initialize defaults on open
            if (!pifForm.payment_date) {
              const today = new Date();
              const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
              setTimeout(() => setPifForm({
                payment_date: ymd,
                payment_method: selectedItem?.customer?.payment_method || "",
              }), 0);
            }
            const onSubmit = async () => {
              if (!selectedItem?.customer || !pifForm.payment_date) {
                showToast("בחר תאריך תשלום", "error");
                return;
              }
              const supabase = createClient();
              // Insert customer_payment with NET amount = remaining/1.18. Bridge will gross it back up.
              const netAmount = Math.round(remainingNet * 100) / 100;
              const { error } = await supabase.from("customer_payments").insert({
                id: generateUUID(),
                customer_id: selectedItem.customer.id,
                payment_date: pifForm.payment_date,
                amount: netAmount,
                description: `תשלום מלא לחשבונית ${inv.invoice_number || ""}`.trim(),
                payment_method: pifForm.payment_method || null,
                notes: null,
              });
              if (error) { showToast("שגיאה בשמירה: " + error.message, "error"); return; }
              showToast("התשלום נרשם והחשבונית סומנה כשולמה", "success");
              setPaidInFullInvoice(null);
              setPifForm({ payment_date: "", payment_method: "" });
              await Promise.all([fetchPayments(selectedItem.customer.id), fetchCustomerInvoices(selectedItem.customer.id)]);
            };
            return (
              <>
                <h3 className="text-[16px] font-bold mb-[10px]">שולם במלואו</h3>
                <p className="text-[12px] text-white/70 mb-[12px]">חשבונית {inv.invoice_number || "—"} · יתרה לתשלום: <span dir="ltr" className="text-[#F64E60] font-bold">₪{remaining.toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</span> (כולל מע&quot;מ)</p>
                <div className="flex flex-col gap-[10px]">
                  <div className="flex flex-col gap-[3px]">
                    <label className="text-[13px] text-white/70 text-right">תאריך תשלום</label>
                    <DatePickerField value={pifForm.payment_date} onChange={(v) => setPifForm({ ...pifForm, payment_date: v })} />
                  </div>
                  <div className="flex flex-col gap-[3px]">
                    <label className="text-[13px] text-white/70 text-right">אמצעי תשלום</label>
                    <Select value={pifForm.payment_method || "__none__"} onValueChange={(v) => setPifForm({ ...pifForm, payment_method: v === "__none__" ? "" : v })}>
                      <SelectTrigger className="bg-[#0F1535] border border-[#727BA0] rounded-[7px] h-[40px] px-[8px] text-[13px] text-white text-center">
                        <SelectValue placeholder="בחר" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">בחר</SelectItem>
                        {Object.entries(paymentMethodLabels).map(([k, l]) => (<SelectItem key={k} value={k}>{l}</SelectItem>))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex gap-[8px] mt-[5px]">
                    <Button variant="outline" type="button" onClick={() => { setPaidInFullInvoice(null); setPifForm({ payment_date: "", payment_method: "" }); }}
                      className="flex-1 border-white/30 text-white hover:bg-white/10">ביטול</Button>
                    <Button type="button" onClick={onSubmit}
                      className="flex-1 bg-[#0BB783] text-white font-semibold hover:bg-[#0BB783]/90">סמן כשולם</Button>
                  </div>
                </div>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>
    </div>
  );
}
