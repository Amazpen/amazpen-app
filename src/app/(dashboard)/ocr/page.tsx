'use client';

/**
 * OCR Page — Mistral pipeline (production)
 *
 * Reads Mistral-extracted columns first, falls back to legacy Google Vision
 * values only if Mistral hasn't processed the doc yet. Re-OCR (triggered by
 * image crop) hits /api/ai/ocr-extract-mistral.
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import { computeMarkezetVat, type MarkezetSupplierVat } from '@/lib/suppliers/markezetVat';
import { useRouter } from 'next/navigation';
import { useDashboard } from '../layout';
import { createClient } from '@/lib/supabase/client';
import { entryDateToYearMonth, getPriceResolver } from '@/lib/managedProductPrices';
import DocumentViewer from '@/components/ocr/DocumentViewer';
import OCRForm from '@/components/ocr/OCRForm';
import DocumentQueue from '@/components/ocr/DocumentQueue';
import OCRFormResizer from '@/components/ocr/OCRFormResizer';
import OCRQueueResizer from '@/components/ocr/OCRQueueResizer';
import { OCRQueueSkeleton, OCRViewerSkeleton, OCRFormSkeleton } from '@/components/ocr/OCRSkeletons';
import { useMultiTableRealtime } from '@/hooks/useRealtimeSubscription';
import { usePersistedState } from '@/hooks/usePersistedState';
import type { OCRDocument, OCRFormData, DocumentStatus, OCRExtractedData, DocumentType } from '@/types/ocr';
import { Button } from "@/components/ui/button";
import { savePriceTrackingForLineItems } from '@/lib/priceTracking';
import { fireBudgetAlert } from '@/lib/budget-alert';
import { uploadFile } from '@/lib/uploadFile';
import { useToast } from "@/components/ui/toast";
import ScannedDocumentsButton from '@/components/ocr/ScannedDocumentsButton';
import { applyPartialPaymentAllocation } from '@/lib/payments/applyPartialPaymentAllocation';
import { fixedSliceDateFields, resolveDocumentValueDate, FIXED_LINK_MISMATCH_MESSAGE } from '@/lib/fixedExpenseSliceDates';

interface Business {
  id: string;
  name: string;
  vat_percentage?: number;
}

interface Supplier {
  id: string;
  name: string;
  waiting_for_coordinator?: boolean;
  is_fixed_expense?: boolean;
  vat_type?: string | null;
  requires_vat?: boolean | null;
  expense_type?: string | null;
  // false = opt out of line-item price tracking; null/undefined treated as true
  track_prices?: boolean;
}

// Map a raw `ocr_documents` row (joined with ocr_extracted_data) into the
// app's OCRDocument shape. Reads Mistral columns first, falls back to legacy
// Google Vision values. Shared by the live pending fetch and the history fetch.
function mapOcrRow(doc: Record<string, unknown>): OCRDocument {
  const extracted = Array.isArray(doc.ocr_extracted_data) && doc.ocr_extracted_data.length > 0
    ? doc.ocr_extracted_data[0] as Record<string, unknown>
    : null;

  const hasMistral = extracted?.mistral_processed_at != null
    && extracted?.mistral_supplier_name != null;

  const mistralItemsRaw = Array.isArray(extracted?.mistral_line_items)
    ? (extracted.mistral_line_items as Record<string, unknown>[])
    : [];
  const legacyItemsRaw = Array.isArray(extracted?.ocr_extracted_line_items)
    ? (extracted.ocr_extracted_line_items as Record<string, unknown>[])
    : [];
  const rawLineItems = hasMistral && mistralItemsRaw.length > 0
    ? mistralItemsRaw
    : legacyItemsRaw;
  const lineItems = rawLineItems.map((li) => ({
    id: (li.id as string) || undefined,
    description: (li.description as string) || undefined,
    quantity: li.quantity != null ? Number(li.quantity) : undefined,
    unit_price: li.unit_price != null ? Number(li.unit_price) : undefined,
    total: li.total != null ? Number(li.total) : undefined,
  }));

  const pick = <T,>(mistralVal: T, googleVal: T): T => (hasMistral && mistralVal != null ? mistralVal : googleVal);

  const ocrData: OCRExtractedData | undefined = extracted ? {
    supplier_name: pick(extracted.mistral_supplier_name as string, extracted.supplier_name as string) || undefined,
    supplier_tax_id: pick(extracted.mistral_supplier_tax_id as string, extracted.supplier_tax_id as string) || undefined,
    document_number: pick(extracted.mistral_document_number as string, extracted.document_number as string) || undefined,
    document_date: pick(extracted.mistral_document_date, extracted.document_date)
      ? String(pick(extracted.mistral_document_date, extracted.document_date)) : undefined,
    subtotal: pick(extracted.mistral_subtotal, extracted.subtotal) != null
      ? Number(pick(extracted.mistral_subtotal, extracted.subtotal)) : undefined,
    vat_amount: pick(extracted.mistral_vat_amount, extracted.vat_amount) != null
      ? Number(pick(extracted.mistral_vat_amount, extracted.vat_amount)) : undefined,
    total_amount: pick(extracted.mistral_total_amount, extracted.total_amount) != null
      ? Number(pick(extracted.mistral_total_amount, extracted.total_amount)) : undefined,
    confidence_score: extracted.overall_confidence != null ? Number(extracted.overall_confidence) : undefined,
    raw_text: (hasMistral ? (extracted.mistral_markdown as string) : (extracted.raw_text as string)) || undefined,
    matched_supplier_id: pick(extracted.mistral_matched_supplier_id as string, extracted.matched_supplier_id as string) || undefined,
    line_items: lineItems.length > 0 ? lineItems : undefined,
  } : undefined;

  return {
    id: doc.id as string,
    business_id: doc.business_id as string,
    source: (doc.source as string || 'upload') as OCRDocument['source'],
    source_sender_name: (doc.source_sender_name as string) || undefined,
    source_sender_phone: (doc.source_sender_phone as string) || undefined,
    image_url: doc.image_url as string,
    original_filename: (doc.original_filename as string) || undefined,
    file_type: (doc.file_type as string) || undefined,
    status: (doc.status as string || 'pending') as DocumentStatus,
    document_type: (pick(extracted?.mistral_document_type as DocumentType, doc.document_type as DocumentType)) || undefined,
    ocr_data: ocrData,
    created_at: doc.created_at as string,
    processed_at: (doc.ocr_processed_at as string) || undefined,
    reviewed_by: (doc.reviewed_by as string) || undefined,
    reviewed_at: (doc.reviewed_at as string) || undefined,
    rejection_reason: (doc.rejection_reason as string) || undefined,
    created_invoice_id: (doc.created_invoice_id as string) || undefined,
    created_payment_id: (doc.created_payment_id as string) || undefined,
    created_delivery_note_id: (doc.created_delivery_note_id as string) || undefined,
  };
}

export default function OCRPage() {
  const router = useRouter();
  const { isAdmin, isProfileLoading } = useDashboard();
  const { showToast } = useToast();

  // State - ALL hooks must be declared before any conditional returns
  const [documents, setDocuments] = useState<OCRDocument[]>([]);
  // Mirror of `documents` for reading the latest list inside async handlers
  // without capturing a stale closure (handlers run many awaits before they
  // touch the list, during which realtime may have changed it).
  const documentsRef = useRef<OCRDocument[]>([]);
  useEffect(() => { documentsRef.current = documents; }, [documents]);
  const [currentDocument, setCurrentDocument] = useState<OCRDocument | null>(null);
  // Filter tab is intentionally NOT persisted — the admin always lands on the
  // live 'pending' queue. approved/archived are history views that must be
  // re-fetched fresh on click, never restored from a previous session.
  const [filterStatus, setFilterStatus] = useState<DocumentStatus | 'all'>('pending');
  // History docs (approved/archived) — loaded ONLY when the admin clicks that
  // tab, in batches of 10 via Supabase range(). Kept separate from `documents`
  // (the live, realtime pending queue): not persisted, not realtime-subscribed,
  // and reset whenever the admin switches to a different history tab.
  const HISTORY_PAGE_SIZE = 10;
  const [historyDocs, setHistoryDocs] = useState<OCRDocument[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [isHistoryLoading, setIsHistoryLoading] = useState(false);
  // Real per-status totals from the DB (count only, no rows) so the tab badges
  // show 90/1378/164 even though we only load the pending docs + a history page.
  const [statusTotals, setStatusTotals] = useState<{ pending: number; approved: number; archived: number }>({ pending: 0, approved: 0, archived: 0 });
  const [businessFilter, setBusinessFilter] = usePersistedState<string>('ocr:businessFilter', 'all');

  // Reviewers used to get stuck on filterStatus='reviewing' because the old
  // code flipped docs to that bucket on click and persisted the filter in
  // localStorage. We no longer use 'reviewing' at all — normalize any stale
  // stored value back to 'pending' on mount.
  useEffect(() => {
    if (filterStatus === 'reviewing') setFilterStatus('pending');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Once-per-session: if the admin lands on the OCR queue and there are docs
  // the AI couldn't match to a business, jump straight to the "unassigned"
  // bucket so they handle those first. Won't override an explicit user pick
  // (this only fires once per page load).
  const didAutoSelectUnassignedRef = useRef(false);
  useEffect(() => {
    if (didAutoSelectUnassignedRef.current) return;
    if (documents.length === 0) return;
    // Only auto-switch when the user is on the default 'all' view; respect
    // any explicit business they had previously pinned.
    if (businessFilter !== 'all') {
      didAutoSelectUnassignedRef.current = true;
      return;
    }
    const hasUnassignedPending = documents.some(d => !d.business_id && d.status === 'pending');
    if (hasUnassignedPending) {
      setBusinessFilter('unassigned');
    }
    didAutoSelectUnassignedRef.current = true;
  }, [documents, businessFilter, setBusinessFilter]);
  const [isLoading, setIsLoading] = useState(false);
  // Distinct from isLoading (which tracks per-action work like approve/reject):
  // tracks the very first fetch of documents+businesses. Used by the render
  // path to swap the queue/viewer/form for skeletons until we have data.
  const [isInitialLoad, setIsInitialLoad] = useState(true);
  const [showMobileViewer, setShowMobileViewer] = useState(true);
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  const [showCalculator, setShowCalculator] = useState(false);
  const [mergedDocuments, setMergedDocuments] = useState<OCRDocument[]>([]);
  // Resizable form panel — width persists across sessions per page so reviewers
  // can match the panel to their typical document shape (wide invoices benefit
  // from a narrower form, dense ones want it wider). Only applies on lg+; on
  // mobile the form panel takes full width via the tab layout.
  const [formWidth, setFormWidth] = usePersistedState<number>('ocr:formWidth', 420);
  // Queue panel width (desktop) — same persistence pattern as the form
  // panel so reviewers can match the queue width to their workflow.
  const [queueWidth, setQueueWidth] = usePersistedState<number>('ocr:queueWidth', 240);
  const [isLgScreen, setIsLgScreen] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const update = () => setIsLgScreen(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);

  // Fetch OCR documents from Supabase
  const fetchDocuments = useCallback(async (): Promise<OCRDocument[]> => {
    const supabase = createClient();
    // The queue only ever renders status='pending' docs. Approved/archived
    // docs (1,300+) are never shown, so fetching them on every action made
    // each delete/save/approve re-pull the entire table. Scope the query to
    // pending only — the UI is unchanged, but the payload drops from the
    // full table to just the live queue.
    const { data, error } = await supabase
      .from('ocr_documents')
      .select('*, ocr_extracted_data(*, ocr_extracted_line_items(*))')
      .eq('status', 'pending')
      .order('created_at', { ascending: false });

    if (error) {
      console.error('Error fetching OCR documents:', error);
      setIsInitialLoad(false);
      return [];
    }

    if (data) {
      const mapped: OCRDocument[] = data.map((doc: Record<string, unknown>) => mapOcrRow(doc));
      setDocuments(mapped);
      setIsInitialLoad(false);
      return mapped;
    }
    setIsInitialLoad(false);
    return [];
  }, []);

  // Fetch a batch of history docs (approved/archived) by status, in pages of
  // HISTORY_PAGE_SIZE. `reset=true` replaces the list (tab switch / first open);
  // otherwise appends ("load more"). Always reads fresh from the DB — history
  // is never cached or realtime-subscribed.
  const fetchHistory = useCallback(async (
    status: Extract<DocumentStatus, 'approved' | 'archived'>,
    reset: boolean,
  ) => {
    const supabase = createClient();
    const from = reset ? 0 : historyDocs.length;
    const to = from + HISTORY_PAGE_SIZE - 1;
    setIsHistoryLoading(true);
    const { data, error, count } = await supabase
      .from('ocr_documents')
      .select('*, ocr_extracted_data(*, ocr_extracted_line_items(*))', { count: 'exact' })
      .eq('status', status)
      .order('created_at', { ascending: false })
      .range(from, to);
    setIsHistoryLoading(false);

    if (error) {
      console.error('Error fetching OCR history:', error);
      return;
    }
    const mapped: OCRDocument[] = (data || []).map((doc: Record<string, unknown>) => mapOcrRow(doc));
    setHistoryTotal(count ?? 0);
    setHistoryDocs(prev => reset ? mapped : [...prev, ...mapped]);
  }, [historyDocs.length]);

  // Fetch real per-status totals (count-only, head request — no rows pulled)
  // so the tab badges show accurate numbers without loading the history docs.
  const fetchStatusCounts = useCallback(async () => {
    const supabase = createClient();
    const countFor = async (status: DocumentStatus) => {
      const { count } = await supabase
        .from('ocr_documents')
        .select('id', { count: 'exact', head: true })
        .eq('status', status);
      return count ?? 0;
    };
    const [pending, approved, archived] = await Promise.all([
      countFor('pending'),
      countFor('approved'),
      countFor('archived'),
    ]);
    setStatusTotals({ pending, approved, archived });
  }, []);

  // Business and supplier state
  const [businesses, setBusinesses] = useState<Business[]>([]);
  const [selectedBusinessId, setSelectedBusinessId] = usePersistedState('ocr:businessId', '');
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [coordinatorSuppliers, setCoordinatorSuppliers] = useState<Supplier[]>([]);

  // Quick "+ ספק חדש" sheet — opens from inside OCRForm. We hold the state
  // here (not inside the form) so a successful insert can refresh the
  // suppliers list and bump pendingSupplierToSelect, which the form keys
  // off of to auto-select the new row without us having to remount.
  const [pendingSupplierToSelect, setPendingSupplierToSelect] = useState<string | null>(null);

  // When admin picks a business in the form, persist business_id on the
  // current document immediately. This way the doc routes to the correct
  // /ocr-business view without waiting for "אישור וקליטה" — fixes the
  // case where pending docs assigned to a business stay invisible to
  // that business's users until approved.
  const handleBusinessChange = useCallback(async (newBusinessId: string) => {
    setSelectedBusinessId(newBusinessId);
    if (!currentDocument) return;
    const targetId = newBusinessId || null;
    if (currentDocument.business_id === targetId) return;
    const supabase = createClient();
    const { error } = await supabase
      .from('ocr_documents')
      .update({ business_id: targetId, updated_at: new Date().toISOString() })
      .eq('id', currentDocument.id);
    if (error) {
      console.error('Failed to persist business_id on current OCR doc:', error);
      return;
    }
    setCurrentDocument(prev => prev && prev.id === currentDocument.id ? { ...prev, business_id: targetId || '' } : prev);
    setDocuments(prev => prev.map(d => d.id === currentDocument.id ? { ...d, business_id: targetId || '' } : d));
  }, [currentDocument, setSelectedBusinessId]);

  // Check admin access: wait for the profile fetch in the dashboard layout
  // to finish before we look at `isAdmin`. Previously this used a fixed 500ms
  // timeout, which raced the profile fetch — on slower networks the admin
  // value was still the default `false` when we checked, so even admins were
  // bounced back to "/" with no error visible.
  useEffect(() => {
    if (!isProfileLoading) {
      setIsCheckingAuth(false);
    }
  }, [isProfileLoading]);

  // Redirect non-admin users
  useEffect(() => {
    if (!isCheckingAuth && !isAdmin) {
      router.replace('/');
    }
  }, [isAdmin, isCheckingAuth, router]);

  // Fetch OCR documents when admin is confirmed
  useEffect(() => {
    if (!isCheckingAuth && isAdmin) {
      fetchDocuments();
      fetchStatusCounts();
    }
  }, [isCheckingAuth, isAdmin, fetchDocuments, fetchStatusCounts]);

  // Realtime subscription - auto-refresh when new documents arrive or data changes.
  // Debounced: a single save touches both ocr_documents and ocr_extracted_data,
  // firing two events back-to-back. Without debounce each one triggers its own
  // full refetch, and they also race the optimistic local-state updates the
  // action handlers just made. Coalescing to one refetch ~400ms after the last
  // event keeps the queue fresh (new docs from WhatsApp/Telegram still appear)
  // without re-pulling on every keystroke of a mutation.
  const realtimeDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const debouncedFetchDocuments = useCallback(() => {
    if (realtimeDebounceRef.current) clearTimeout(realtimeDebounceRef.current);
    realtimeDebounceRef.current = setTimeout(() => {
      fetchDocuments();
      fetchStatusCounts();
    }, 400);
  }, [fetchDocuments, fetchStatusCounts]);
  useEffect(() => () => {
    if (realtimeDebounceRef.current) clearTimeout(realtimeDebounceRef.current);
  }, []);
  useMultiTableRealtime(
    ['ocr_documents', 'ocr_extracted_data'],
    debouncedFetchDocuments,
    !isCheckingAuth && isAdmin
  );

  // Fetch businesses (admin sees all active businesses)
  const fetchBusinesses = useCallback(async () => {
    if (isCheckingAuth || !isAdmin) return;
    const supabase = createClient();
    const { data } = await supabase
      .from('businesses')
      .select('id, name, vat_percentage')
      .is('deleted_at', null)
      .eq('status', 'active')
      .order('name');
    if (data && data.length > 0) {
      setBusinesses(data);
      if (!selectedBusinessId) {
        setSelectedBusinessId(data[0].id);
      }
    }
  }, [isCheckingAuth, isAdmin, selectedBusinessId, setSelectedBusinessId]);
  useEffect(() => { fetchBusinesses(); }, [fetchBusinesses]);
  // Realtime — new business added / business name changed / vat_percentage
  // edited should show up in the picker immediately.
  useMultiTableRealtime(
    ['businesses'],
    fetchBusinesses,
    !isCheckingAuth && isAdmin,
  );

  // Fetch suppliers for the selected business. Memoized so the realtime
  // subscription and window-focus handler can call it too.
  const fetchSuppliers = useCallback(async () => {
    if (!selectedBusinessId) {
      setSuppliers([]);
      setCoordinatorSuppliers([]);
      return;
    }
    const supabase = createClient();
    const { data } = await supabase
      .from('suppliers')
      .select('id, name, waiting_for_coordinator, notes, default_payment_method, default_credit_card_id, default_discount_percentage, is_fixed_expense, vat_type, requires_vat, expense_type, track_prices, payment_terms_days')
      .eq('business_id', selectedBusinessId)
      .is('deleted_at', null)
      .eq('is_active', true)
      .order('name');
    if (data) {
      setSuppliers(data);
      setCoordinatorSuppliers(data.filter(s => s.waiting_for_coordinator === true));
    }
  }, [selectedBusinessId]);

  useEffect(() => {
    fetchSuppliers();
  }, [fetchSuppliers]);

  // Catch the return-trip from /suppliers (?supplierAdded=<id>). After
  // routing here we strip the param, refresh the supplier list, and stash
  // the new id in pendingSupplierToSelect so OCRForm auto-selects it the
  // moment it appears in the suppliers prop. We wait for selectedBusinessId
  // to hydrate from usePersistedState before fetching, otherwise the first
  // call queries an empty business and returns nothing.
  const consumedSupplierAddedRef = useRef(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (consumedSupplierAddedRef.current) return;
    if (!selectedBusinessId) return; // wait for persisted state to hydrate
    const params = new URLSearchParams(window.location.search);
    const addedId = params.get("supplierAdded");
    if (!addedId) return;
    consumedSupplierAddedRef.current = true;
    window.history.replaceState({}, "", "/ocr");
    fetchSuppliers().then(() => setPendingSupplierToSelect(addedId));
  }, [selectedBusinessId, fetchSuppliers]);

  // Realtime: when someone creates/edits/deletes a supplier in the selected
  // business, refresh the list so the OCR form dropdown stays in sync without
  // requiring a manual page refresh.
  useMultiTableRealtime(
    ['suppliers'],
    fetchSuppliers,
    !!selectedBusinessId,
  );

  // Belt-and-suspenders: refetch when the user returns to the tab. Realtime
  // covers most cases, but if the websocket dropped while the tab was in the
  // background, this catches any suppliers created while we were away.
  useEffect(() => {
    const onFocus = () => { fetchSuppliers(); };
    const onVisibility = () => { if (document.visibilityState === 'visible') fetchSuppliers(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [fetchSuppliers]);

  // Select first pending document on load
  useEffect(() => {
    if (!isCheckingAuth && isAdmin) {
      const pendingDocs = documents.filter((doc) => doc.status === 'pending');
      if (pendingDocs.length > 0 && !currentDocument) {
        handleSelectDocument(pendingDocs[0]);
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documents, currentDocument, isCheckingAuth, isAdmin]);

  // Handle document selection.
  //
  // We used to flip the document from 'pending' → 'reviewing' the moment a
  // reviewer clicked on it, and also switched the sidebar filter to
  // 'reviewing' so they'd still see their working doc. That broke the
  // approve-flow: after approving the doc moved to 'approved', the filter
  // was left pointing at the now-empty 'reviewing' bucket, the selected
  // business filter appeared to reset, and the reviewer had to manually
  // switch back to 'ממתינים' every single time.
  //
  // The selection itself is already visually distinct (the card shows as
  // active), so there's no need for a separate status bucket. We now keep
  // the document on 'pending' until it's approved/rejected — the filter
  // stays on 'ממתינים' and the business filter stays intact through the
  // whole approve loop.
  const handleSelectDocument = useCallback((document: OCRDocument) => {
    setCurrentDocument(document);
    setMergedDocuments([]);
    // Auto-select the business identified by AI from the document
    if (document.business_id) {
      setSelectedBusinessId(document.business_id);
    }
  }, [setSelectedBusinessId]);

  // Tab switch handler. 'pending' shows the live realtime queue (already in
  // memory). 'approved'/'archived' are history views: clear any previous
  // history list and lazily fetch the first batch of 10 fresh from the DB.
  const handleFilterChange = useCallback((status: DocumentStatus | 'all') => {
    setFilterStatus(status);
    if (status === 'approved' || status === 'archived') {
      setHistoryDocs([]);
      setHistoryTotal(0);
      fetchHistory(status, true);
    } else {
      // Leaving a history tab — drop the loaded history so it can't linger.
      setHistoryDocs([]);
      setHistoryTotal(0);
    }
  }, [fetchHistory]);

  // "Load more" — fetch the next batch of the current history tab.
  const handleLoadMoreHistory = useCallback(() => {
    if (filterStatus === 'approved' || filterStatus === 'archived') {
      fetchHistory(filterStatus, false);
    }
  }, [filterStatus, fetchHistory]);

  // Per-card "✓ שייך לעסק הנבחר" handler. Reassigns the clicked document
  // (not necessarily the currently-open one) to whatever business is
  // selected in the form's top picker, so admins can claim a misrouted
  // doc without opening it first. David's request from the meeting.
  // Direct business reassignment from the card's business-name dropdown.
  // Lets the admin move a document to ANY business in one click without
  // first having to set the picker at the top of the form — David found the
  // existing "✓ שייך לעסק הנבחר" affordance confusing because clicking a
  // card also retargets the picker to the card's current business, which
  // hides the confirm button (David: "I press the doc and the confirm
  // disappears"). Replacing that flow with a per-card dropdown side-steps
  // the issue: source-of-truth for assignment lives on the card itself.
  const handleReassignBusinessForDoc = useCallback(async (document: OCRDocument, newBusinessId: string) => {
    if (!newBusinessId) return;
    if (document.business_id === newBusinessId) return;
    const supabase = createClient();
    const { error } = await supabase
      .from('ocr_documents')
      .update({ business_id: newBusinessId, updated_at: new Date().toISOString() })
      .eq('id', document.id);
    if (error) {
      console.error('Failed to reassign business for OCR doc:', error);
      return;
    }
    setDocuments(prev => prev.map(d => d.id === document.id ? { ...d, business_id: newBusinessId } : d));
    if (currentDocument?.id === document.id) {
      setCurrentDocument(prev => prev ? { ...prev, business_id: newBusinessId } : prev);
      // Keep the form picker in sync with the open doc — clicking through
      // the dropdown on the active card otherwise leaves the picker stale.
      setSelectedBusinessId(newBusinessId);
    }
  }, [currentDocument, setSelectedBusinessId]);

  // Handle form approval - saves to Supabase based on document type
  const handleApprove = useCallback(
    async (formData: OCRFormData) => {
      if (!currentDocument) return;

      setIsLoading(true);
      const supabase = createClient();

      try {
        const { data: { user } } = await supabase.auth.getUser();

        const bizVatPct = businesses.find(b => b.id === formData.business_id)?.vat_percentage;
        const bizVatRate = bizVatPct != null ? Number(bizVatPct) : 0.18;
        let supplierVatRow: MarkezetSupplierVat | null = null;
        if (formData.supplier_id) {
          const { data: supRow } = await supabase
            .from('suppliers')
            .select('vat_type, requires_vat')
            .eq('id', formData.supplier_id)
            .maybeSingle();
          supplierVatRow = supRow ?? null;
        }
        // The date printed on the paper (תאריך ערך the user typed), kept on
        // every OCR-approved invoice for the accountant-facing views. Fixed-
        // expense slices write their own month into invoice_date and
        // reference_date, so this is the only place the paper date survives.
        const documentValueDate = resolveDocumentValueDate(formData.value_date, formData.document_date);

        let createdInvoiceId: string | null = null;
        let createdPaymentId: string | null = null;
        let createdDeliveryNoteId: string | null = null;

        const mergedIdsForAttach = (formData.merged_document_ids || []).filter(Boolean);
        let mergedImageUrls: string[] = mergedDocuments
          .filter(d => d && d.image_url)
          .map(d => d.image_url as string);
        if (mergedIdsForAttach.length > 0 && mergedImageUrls.length !== mergedIdsForAttach.length) {
          const { data: mergedDocsFromDb } = await supabase
            .from('ocr_documents')
            .select('id, image_url')
            .in('id', mergedIdsForAttach);
          if (mergedDocsFromDb && mergedDocsFromDb.length > 0) {
            mergedImageUrls = mergedDocsFromDb
              .map(d => (d.image_url as string) || '')
              .filter(Boolean);
          }
        }
        const allImageUrls = [currentDocument.image_url, ...mergedImageUrls].filter(Boolean) as string[];
        const ocrImageUrl = allImageUrls.length === 0 ? null
          : allImageUrls.length === 1 ? allImageUrls[0]
          : JSON.stringify(allImageUrls);

        // ── ATTACH-TO-EXISTING ─────────────────────────────────────────────
        // When the user chose "צרף דף לחשבונית הקיימת" from the duplicate
        // banner, we don't create a new invoice/delivery_note — we just append
        // the current image to the existing row's attachment_url and link the
        // OCR doc to it. Amounts/dates/lines on the existing row stay intact.
        if (formData.attach_to_existing_id && formData.attach_to_existing_kind) {
          const targetTable = formData.attach_to_existing_kind === 'delivery_note' ? 'delivery_notes' : 'invoices';
          const { data: existingRow } = await supabase
            .from(targetTable)
            .select('id, attachment_url')
            .eq('id', formData.attach_to_existing_id)
            .maybeSingle();
          if (!existingRow) throw new Error('המסמך הקיים לצירוף לא נמצא');

          // Merge existing attachment_url with the new scan(s). attachment_url
          // historically holds either a single URL or a JSON-stringified array
          // when multiple pages were merged at approval time.
          const existingUrls: string[] = (() => {
            const raw = (existingRow as { attachment_url: string | null }).attachment_url;
            if (!raw) return [];
            const trimmed = raw.trim();
            if (trimmed.startsWith('[')) {
              try {
                const parsed = JSON.parse(trimmed);
                return Array.isArray(parsed) ? parsed.filter((u): u is string => typeof u === 'string') : [raw];
              } catch { return [raw]; }
            }
            return [raw];
          })();
          const combined = Array.from(new Set([...existingUrls, ...allImageUrls]));
          const combinedAttachmentUrl = combined.length === 0 ? null
            : combined.length === 1 ? combined[0]
            : JSON.stringify(combined);

          const { error: attachUpdateError } = await supabase
            .from(targetTable)
            .update({ attachment_url: combinedAttachmentUrl })
            .eq('id', formData.attach_to_existing_id);
          if (attachUpdateError) throw attachUpdateError;

          if (formData.attach_to_existing_kind === 'delivery_note') {
            createdDeliveryNoteId = formData.attach_to_existing_id;
          } else {
            createdInvoiceId = formData.attach_to_existing_id;

            // If the user marked the OCR doc as paid while attaching, we also
            // need to record the payment AND flip the existing invoice's
            // status — otherwise the receipt image lands on the row but the
            // payment never exists in /payments and the invoice stays
            // "pending", which is exactly what users hit before this fix.
            if (formData.is_paid && formData.payment_methods && formData.payment_methods.length > 0) {
              const paymentTotal = formData.payment_methods.reduce((sum, pm) => {
                return sum + (parseFloat(pm.amount.replace(/[^\d.-]/g, '')) || 0);
              }, 0);

              const { data: newPayment, error: paymentError } = await supabase
                .from('payments')
                .insert({
                  business_id: formData.business_id,
                  supplier_id: formData.supplier_id,
                  payment_date: formData.payment_date || formData.document_date,
                  total_amount: paymentTotal || parseFloat(formData.total_amount),
                  invoice_id: formData.attach_to_existing_id,
                  notes: formData.payment_notes || null,
                  created_by: user?.id || null,
                  receipt_url: ocrImageUrl,
                })
                .select()
                .single();

              if (paymentError) {
                console.error('[OCR Approve] attach+pay: payment insert failed:', paymentError);
                throw paymentError;
              }
              createdPaymentId = newPayment?.id || null;

              if (newPayment) {
                // Same payment_splits build-out as the "create new invoice"
                // branch, kept in sync intentionally so attach-to-existing
                // produces identical /payments rows for the same input.
                for (const pm of formData.payment_methods) {
                  const amount = parseFloat(pm.amount.replace(/[^\d.-]/g, '')) || 0;
                  if (amount > 0 && pm.method) {
                    const installmentsCount = parseInt(pm.installments) || 1;
                    const creditCardId = pm.method === 'credit_card' && pm.creditCardId ? pm.creditCardId : null;
                    if (pm.customInstallments.length > 0) {
                      for (const inst of pm.customInstallments) {
                        await supabase.from('payment_splits').insert({
                          payment_id: newPayment.id,
                          payment_method: pm.method,
                          amount: inst.amount,
                          installments_count: installmentsCount,
                          installment_number: inst.number,
                          reference_number: formData.payment_reference || null,
                          check_number: inst.checkNumber || pm.checkNumber || null,
                          credit_card_id: creditCardId,
                          due_date: inst.dateForInput || formData.payment_date || formData.document_date || null,
                        });
                      }
                    } else {
                      const dueDate = formData.payment_date || formData.document_date || null;
                      await supabase.from('payment_splits').insert({
                        payment_id: newPayment.id,
                        payment_method: pm.method,
                        amount: amount,
                        installments_count: 1,
                        installment_number: 1,
                        reference_number: formData.payment_reference || null,
                        check_number: pm.checkNumber || null,
                        credit_card_id: creditCardId,
                        due_date: dueDate,
                      });
                    }
                  }
                }
              }

              // Flip the existing invoice to paid.
              const { error: statusError } = await supabase
                .from('invoices')
                .update({ status: 'paid' })
                .eq('id', formData.attach_to_existing_id);
              if (statusError) {
                console.error('[OCR Approve] attach+pay: invoice status update failed:', statusError);
              }
            }
          }
        } else if (formData.document_type === 'invoice' || formData.document_type === 'credit_note' || formData.document_type === 'disputed_invoice') {
          let newInvoice: { id: string } | null = null;
          let invoiceError: unknown = null;
          if (formData.link_to_fixed_invoice_id) {
            // Multi-month link mode — the document covers more than one
            // billing period (e.g. electric bill spanning Feb + Mar). The
            // primary invoice gets the slice the user typed for it; each
            // extra invoice gets its own slice, the SAME attachment_url +
            // invoice_number.
            //
            // The slices the user types are GROSS (incl VAT) — a payment always
            // arrives with VAT. So each month's vat_amount is scaled off its
            // gross slice and the subtotal is total − vat, which keeps every
            // row self-consistent (subtotal + vat === total, to the agora).
            const extras = formData.link_to_fixed_invoice_extras || [];
            const docTotalAmount = parseFloat(formData.total_amount);
            const docSubtotal = parseFloat(formData.amount_before_vat);
            const docVat = parseFloat(formData.vat_amount);
            const round2 = (n: number) => Math.round(n * 100) / 100;
            // VAT per unit-of-gross — handles exempt (0), partial and full VAT
            // alike because it comes from the document's own numbers.
            const vatRatio = docTotalAmount > 0 ? docVat / docTotalAmount : 0;
            // Derive the extra months first so the primary can absorb the
            // rounding remainder. That keeps all three sums exact against the
            // document: Σtotal, Σvat and Σsubtotal.
            const extraSlices = extras.map(extra => {
              const total = round2(Number(extra.total) || 0);
              const vat = round2(total * vatRatio);
              return { ...extra, total, vat, subtotal: round2(total - vat) };
            });
            const extrasVatSum = extraSlices.reduce((sum, e) => sum + e.vat, 0);
            const primaryTotal = extras.length > 0 && typeof formData.fixed_invoice_primary_total === 'number'
              ? round2(formData.fixed_invoice_primary_total)
              : docTotalAmount;
            const primaryVat = extras.length > 0 ? round2(docVat - extrasVatSum) : docVat;
            const primarySubtotal = extras.length > 0 ? round2(primaryTotal - primaryVat) : docSubtotal;
            // Month rule for fixed-expense slices (single month AND split):
            // reports, the expenses page, the dashboard and the P&L group by
            // reference_date, and the recurring generator finds a month's
            // placeholder by invoice_date. So each slice writes BOTH dates as
            // its own month date: the per-month date picked in the allocation
            // row, otherwise the placeholder's existing invoice_date. Never the
            // form's value_date / document_date, which would pull every slice
            // into the paper's month. The paper date (תאריך ערך the user typed)
            // is kept in document_value_date for the accountant.
            const primaryDateFields = fixedSliceDateFields(
              extras.length > 0 ? formData.fixed_invoice_primary_date : null,
              formData.fixed_invoice_primary_placeholder_date,
            );
            const { data, error } = await supabase
              .from('invoices')
              .update({
                invoice_number: formData.document_number || null,
                allocation_number: formData.allocation_number || null,
                ...primaryDateFields,
                document_value_date: documentValueDate,
                discount_amount: parseFloat(formData.discount_amount || '0') || 0,
                discount_percentage: parseFloat(formData.discount_percentage || '0') || 0,
                subtotal: primarySubtotal,
                vat_amount: primaryVat,
                total_amount: primaryTotal,
                status: formData.is_paid ? 'paid' : 'pending',
                notes: formData.notes || null,
                attachment_url: ocrImageUrl,
                // Approving via OCR counts as the statement check ("כרטסת
                // נבדקה") — surfaces as נבדקה=כן in the pending-payments report.
                payment_verified_at: new Date().toISOString(),
              })
              .eq('id', formData.link_to_fixed_invoice_id)
              // Only the chosen supplier's own placeholder: a month left
              // ticked from a previous supplier matches nothing here.
              .eq('supplier_id', formData.supplier_id)
              .eq('business_id', formData.business_id)
              .is('deleted_at', null)
              .select()
              .maybeSingle();
            newInvoice = data;
            invoiceError = error ?? (data ? null : new Error(FIXED_LINK_MISMATCH_MESSAGE));

            // Mirror the update onto each extra placeholder. We don't fail
            // the whole save if one extra fails — we surface the error and
            // continue. Same month rule as the primary: invoice_date and
            // reference_date both get this slice's own month date (the
            // per-month pick, else the placeholder's invoice_date), so each
            // slice is counted in its own month in every report. The paper
            // date goes to document_value_date.
            // Extras only once the primary month really landed: a 0-row primary
            // is not an error from maybeSingle(), only invoiceError carries it.
            if (!invoiceError && extras.length > 0) {
              for (const extra of extraSlices) {
                const exTotal = extra.total;
                const exVat = extra.vat;
                const exSubtotal = extra.subtotal;
                const update: Record<string, unknown> = {
                  invoice_number: formData.document_number || null,
                  allocation_number: formData.allocation_number || null,
                  ...fixedSliceDateFields(extra.reference_date, extra.placeholder_date),
                  document_value_date: documentValueDate,
                  subtotal: exSubtotal,
                  vat_amount: exVat,
                  total_amount: exTotal,
                  status: formData.is_paid ? 'paid' : 'pending',
                  notes: formData.notes || null,
                  attachment_url: ocrImageUrl,
                  payment_verified_at: new Date().toISOString(),
                };
                const { data: exRows, error: exError } = await supabase
                  .from('invoices')
                  .update(update)
                  .eq('id', extra.invoice_id)
                  .eq('supplier_id', formData.supplier_id)
                  .eq('business_id', formData.business_id)
                  .is('deleted_at', null)
                  .select('id');
                if (!exError && (!exRows || exRows.length === 0)) {
                  console.error('[OCR Approve] extra fixed-invoice matched no row (other supplier, business or deleted):', extra.invoice_id);
                }
                if (exError) {
                  console.error('[OCR Approve] extra fixed-invoice update failed:', extra.invoice_id, exError);
                }
              }
            }
          } else {
            const isDisputed = formData.document_type === 'disputed_invoice';
            const { data, error } = await supabase
              .from('invoices')
              .insert({
                business_id: formData.business_id,
                supplier_id: formData.supplier_id,
                invoice_number: formData.document_number || null,
                allocation_number: formData.allocation_number || null,
                invoice_date: formData.document_date,
                reference_date: formData.value_date || formData.document_date,
                discount_amount: parseFloat(formData.discount_amount || '0') || 0,
                discount_percentage: parseFloat(formData.discount_percentage || '0') || 0,
                subtotal: parseFloat(formData.amount_before_vat),
                vat_amount: parseFloat(formData.vat_amount),
                total_amount: parseFloat(formData.total_amount),
                status: isDisputed ? 'clarification' : (formData.is_paid ? 'paid' : 'pending'),
                clarification_reason: isDisputed ? (formData.dispute_reason || null) : null,
                notes: formData.notes || null,
                created_by: user?.id || null,
                invoice_type: formData.expense_type === 'goods' ? 'goods' : 'current',
                attachment_url: ocrImageUrl,
                // Approving via OCR counts as the statement check ("כרטסת
                // נבדקה") — surfaces as נבדקה=כן in the pending-payments report.
                payment_verified_at: new Date().toISOString(),
              })
              .select()
              .single();
            newInvoice = data;
            invoiceError = error;
          }

          if (invoiceError) throw invoiceError;
          createdInvoiceId = newInvoice?.id || null;

          // Budget-overage alert (fire-and-forget). Runs for both goods and
          // current-expense suppliers — the API checks if a supplier_budget
          // row exists and is exceeded, then dedups by (business, supplier,
          // month). Skipped for `link_to_fixed_invoice_id` because no new
          // monthly spend is being booked there.
          if (newInvoice && !formData.link_to_fixed_invoice_id) {
            fireBudgetAlert({
              businessId: formData.business_id,
              supplierId: formData.supplier_id,
              invoiceSubtotal: formData.amount_before_vat,
            });
          }

          // Attach previously-unlinked payments to this fresh invoice if the
          // reviewer picked any. Mirrors the /expenses save flow: link row(s) +
          // payments.invoice_id FK + flip invoice to paid. A single payment
          // keeps the legacy allocation (full invoice total); multiple payments
          // mirror /payments — each covers up to its own amount, capped by
          // what's left of the invoice.
          const linkedPayments = formData.link_to_unlinked_payments || [];
          if (linkedPayments.length > 0 && newInvoice) {
            const linkedInvoiceId = newInvoice.id;
            const invoiceTotal = parseFloat(formData.total_amount) || 0;
            let remaining = invoiceTotal;
            const linkRows = linkedPayments.map(p => {
              const allocated = linkedPayments.length === 1
                ? invoiceTotal
                : Math.min(Number(p.total_amount) || 0, Math.max(remaining, 0));
              remaining -= allocated;
              return { payment_id: p.payment_id, invoice_id: linkedInvoiceId, amount_allocated: allocated };
            });
            const [linkRes, payFkRes, invStatusRes] = await Promise.all([
              supabase.from('payment_invoice_links').insert(linkRows),
              supabase
                .from('payments')
                .update({ invoice_id: linkedInvoiceId })
                .in('id', linkedPayments.map(p => p.payment_id)),
              supabase.from('invoices').update({ status: 'paid' }).eq('id', linkedInvoiceId),
            ]);
            if (linkRes.error) console.error('[OCR Approve] payment_invoice_links insert failed:', linkRes.error);
            if (payFkRes.error) console.error('[OCR Approve] payments.invoice_id update failed:', payFkRes.error);
            if (invStatusRes.error) console.error('[OCR Approve] invoice paid status update failed:', invStatusRes.error);
          }

          if (formData.is_paid && newInvoice && formData.payment_methods) {
            const paymentTotal = formData.payment_methods.reduce((sum, pm) => {
              return sum + (parseFloat(pm.amount.replace(/[^\d.-]/g, '')) || 0);
            }, 0);

            const { data: newPayment, error: paymentError } = await supabase
              .from('payments')
              .insert({
                business_id: formData.business_id,
                supplier_id: formData.supplier_id,
                payment_date: formData.payment_date || formData.document_date,
                total_amount: paymentTotal || parseFloat(formData.total_amount),
                invoice_id: newInvoice.id,
                notes: formData.payment_notes || null,
                created_by: user?.id || null,
                receipt_url: ocrImageUrl,
              })
              .select()
              .single();

            if (paymentError) throw paymentError;
            createdPaymentId = newPayment?.id || null;

            if (newPayment) {
              for (const pm of formData.payment_methods) {
                const amount = parseFloat(pm.amount.replace(/[^\d.-]/g, '')) || 0;
                if (amount > 0 && pm.method) {
                  const installmentsCount = parseInt(pm.installments) || 1;
                  const creditCardId = pm.method === 'credit_card' && pm.creditCardId ? pm.creditCardId : null;

                  if (pm.customInstallments.length > 0) {
                    for (const inst of pm.customInstallments) {
                      await supabase.from('payment_splits').insert({
                        payment_id: newPayment.id,
                        payment_method: pm.method,
                        amount: inst.amount,
                        installments_count: installmentsCount,
                        installment_number: inst.number,
                        reference_number: formData.payment_reference || null,
                        // Per-installment cheque number — each cheque has its
                        // own sequential number. Fall back to the method-level
                        // value for legacy payloads.
                        check_number: inst.checkNumber || pm.checkNumber || null,
                        credit_card_id: creditCardId,
                        due_date: inst.dateForInput || formData.payment_date || formData.document_date || null,
                      });
                    }
                  } else {
                    const dueDate = formData.payment_date || formData.document_date || null;

                    await supabase.from('payment_splits').insert({
                      payment_id: newPayment.id,
                      payment_method: pm.method,
                      amount: amount,
                      installments_count: 1,
                      installment_number: 1,
                      reference_number: formData.payment_reference || null,
                      check_number: pm.checkNumber || null,
                      credit_card_id: creditCardId,
                      due_date: dueDate,
                    });
                  }
                }
              }
            }
          }

        } else if (formData.document_type === 'delivery_note') {
          const { data: newDeliveryNote, error: deliveryNoteError } = await supabase
            .from('delivery_notes')
            .insert({
              business_id: formData.business_id,
              supplier_id: formData.supplier_id,
              delivery_note_number: formData.document_number || null,
              delivery_date: formData.document_date,
              discount_amount: parseFloat(formData.discount_amount || '0') || 0,
              discount_percentage: parseFloat(formData.discount_percentage || '0') || 0,
              subtotal: parseFloat(formData.amount_before_vat),
              vat_amount: parseFloat(formData.vat_amount),
              total_amount: parseFloat(formData.total_amount),
              notes: formData.notes || null,
              is_verified: false,
              attachment_url: ocrImageUrl,
              // Audit: same as the invoice insert above — stamp the
              // approver so /expenses doesn't render "מערכת".
              created_by: user?.id || null,
            })
            .select()
            .single();

          if (deliveryNoteError) throw deliveryNoteError;
          createdDeliveryNoteId = newDeliveryNote?.id || null;

        } else if (formData.document_type === 'payment') {
          const totalAmount = formData.payment_methods
            ? formData.payment_methods.reduce((sum, pm) => sum + (parseFloat(pm.amount.replace(/[^\d.-]/g, '')) || 0), 0)
            : parseFloat(formData.total_amount);

          const selectedInvoicesArr = formData.payment_linked_invoice_ids || [];

          const { data: newPayment, error: paymentError } = await supabase
            .from('payments')
            .insert({
              business_id: formData.business_id,
              supplier_id: formData.supplier_id,
              payment_date: formData.document_date,
              total_amount: totalAmount,
              invoice_id: formData.is_partial_payment ? null : (selectedInvoicesArr.length === 1 ? selectedInvoicesArr[0] : null),
              notes: formData.payment_notes || formData.notes || null,
              created_by: user?.id || null,
              receipt_url: ocrImageUrl,
            })
            .select()
            .single();

          if (paymentError) throw paymentError;
          if (!newPayment) throw new Error('Failed to create payment');
          if (!createdPaymentId && newPayment?.id) createdPaymentId = newPayment.id;

          if (formData.payment_methods) {
            for (const pm of formData.payment_methods) {
              const amount = parseFloat(pm.amount.replace(/[^\d.-]/g, '')) || 0;
              if (amount > 0 && pm.method) {
                const installmentsCount = parseInt(pm.installments) || 1;
                const creditCardId = pm.method === 'credit_card' && pm.creditCardId ? pm.creditCardId : null;

                if (pm.customInstallments.length > 0) {
                  for (const inst of pm.customInstallments) {
                    await supabase.from('payment_splits').insert({
                      payment_id: newPayment.id,
                      payment_method: pm.method,
                      amount: inst.amount,
                      installments_count: installmentsCount,
                      installment_number: inst.number,
                      reference_number: formData.payment_reference || null,
                      // Per-installment cheque number — each cheque has its
                      // own sequential number. Fall back to the method-level
                      // value for legacy payloads.
                      check_number: inst.checkNumber || pm.checkNumber || null,
                      credit_card_id: creditCardId,
                      due_date: inst.dateForInput || formData.document_date || null,
                    });
                  }
                } else {
                  const dueDate = formData.payment_date || formData.document_date || null;

                  await supabase.from('payment_splits').insert({
                    payment_id: newPayment.id,
                    payment_method: pm.method,
                    amount: amount,
                    installments_count: 1,
                    installment_number: 1,
                    reference_number: formData.payment_reference || null,
                    check_number: pm.checkNumber || null,
                    credit_card_id: creditCardId,
                    due_date: dueDate,
                  });
                }
              }
            }
          }

          if (selectedInvoicesArr.length > 0) {
            // One path for both a regular and an explicitly partial payment:
            // exact FIFO allocation against each invoice's OPEN balance, close
            // the oldest in full, leave at most one 'partial'. The old
            // heuristic compared the payment to the invoices' full
            // total_amount, so a payment settling the remainder of an
            // already-partially-paid invoice never matched and the same
            // remainder kept coming back into the open-invoice list.
            // ₪5 is the pre-existing business tolerance carried over from the
            // amount-vs-total heuristic this replaced: an OCR-read payment is
            // regularly a few shekels off the invoice total, and closing that
            // gap beats leaving a stream of junk ₪1-4 open balances. The
            // explicit "תשלום חלקי" flow stays exact.
            const closeTolerance = formData.is_partial_payment ? 0 : 5;
            const alloc = await applyPartialPaymentAllocation(supabase, {
              paymentId: newPayment.id,
              invoiceIds: selectedInvoicesArr,
              paymentAmount: totalAmount,
              closeTolerance,
            });

            // Money the selected invoices could not absorb stays unallocated on
            // the payment - say so instead of silently swallowing it. Same
            // tolerance, so rounding noise does not raise a false alarm.
            const overpayThreshold = formData.is_partial_payment ? 0.01 : closeTolerance;
            if (alloc.overpay > overpayThreshold) {
              alert(`שים לב: ₪${alloc.overpay.toFixed(2)} מתוך התשלום לא שויכו לאף חשבונית, כי הסכום גבוה מהיתרה הפתוחה של החשבוניות שנבחרו.`);
            }
          }

        } else if (formData.document_type === 'summary') {
          const total = parseFloat(formData.total_amount);
          // Same markezet VAT rule as ConsolidatedInvoiceModal (markezetVat.ts):
          // a new note's VAT by the supplier's VAT type; the markezet's VAT is
          // the business-rate split for a regular supplier, or the sum of its
          // notes' VAT (existing linked + new) for an exempt/partial one.
          const summaryNoteVat = (noteTotal: number) =>
            computeMarkezetVat({
              total: noteTotal,
              businessVatRate: bizVatRate,
              // a new OCR note has no hand-typed VAT: 'partial' falls back to the full rate (as before)
              supplier: supplierVatRow?.vat_type === 'partial' ? { ...supplierVatRow, vat_type: 'full' } : supplierVatRow,
              linkedNotesVat: [],
            }).vatAmount;
          const existingNoteIds = formData.summary_existing_delivery_note_ids || [];
          let existingNotesVat: number[] = [];
          if (existingNoteIds.length > 0) {
            const { data: exRows, error: exErr } = await supabase
              .from('delivery_notes')
              .select('vat_amount')
              .in('id', existingNoteIds)
              .eq('business_id', formData.business_id)
              .eq('supplier_id', formData.supplier_id);
            if (exErr) throw exErr;
            existingNotesVat = (exRows || []).map(r => Number(r.vat_amount) || 0);
          }
          const newNotesVat = (formData.summary_delivery_notes || []).map(n => summaryNoteVat(parseFloat(n.total_amount)));
          const { subtotal, vatAmount } = computeMarkezetVat({
            total,
            businessVatRate: bizVatRate,
            supplier: supplierVatRow,
            linkedNotesVat: [...existingNotesVat, ...newNotesVat],
          });
          const isClosed = formData.summary_is_closed === 'yes';

          const { data: invoice, error: invoiceError } = await supabase
            .from('invoices')
            .insert({
              business_id: formData.business_id,
              supplier_id: formData.supplier_id,
              invoice_date: formData.document_date,
              reference_date: formData.value_date || formData.document_date,
              invoice_number: formData.document_number,
              allocation_number: formData.allocation_number || null,
              subtotal: subtotal,
              vat_amount: vatAmount,
              total_amount: total,
              status: isClosed ? 'pending' : 'needs_review',
              invoice_type: 'current',
              is_consolidated: true,
              notes: formData.notes || null,
              created_by: user?.id || null,
              attachment_url: ocrImageUrl,
              // Mark a CLOSED markezet as statement-checked ("כרטסת נבדקה")
              // on intake. A needs_review markezet stays unverified.
              payment_verified_at: isClosed ? new Date().toISOString() : null,
            })
            .select()
            .single();

          if (invoiceError) throw invoiceError;
          createdInvoiceId = invoice?.id || null;

          // Budget-overage alert for markezet/summary invoices too.
          if (invoice) {
            fireBudgetAlert({
              businessId: formData.business_id,
              supplierId: formData.supplier_id,
              invoiceSubtotal: subtotal,
            });
          }

          if (formData.summary_existing_delivery_note_ids && formData.summary_existing_delivery_note_ids.length > 0 && invoice) {
            const { error: linkError } = await supabase
              .from('delivery_notes')
              .update({ invoice_id: invoice.id, is_verified: isClosed })
              .in('id', formData.summary_existing_delivery_note_ids)
              .eq('business_id', formData.business_id)
              .eq('supplier_id', formData.supplier_id);
            if (linkError) console.error('Error linking delivery notes:', linkError);
          }

          if (formData.summary_delivery_notes && formData.summary_delivery_notes.length > 0 && invoice) {
            const deliveryNotesData = formData.summary_delivery_notes.map(note => {
              const noteTotal = parseFloat(note.total_amount);
              const noteVat = summaryNoteVat(noteTotal);
              const noteSubtotal = noteTotal - noteVat;
              return {
                invoice_id: invoice.id,
                business_id: formData.business_id,
                supplier_id: formData.supplier_id,
                delivery_note_number: note.delivery_note_number.trim(),
                delivery_date: note.delivery_date,
                subtotal: noteSubtotal,
                vat_amount: noteVat,
                total_amount: noteTotal,
                notes: note.notes?.trim() || null,
                is_verified: isClosed,
                created_by: user?.id || null,
              };
            });

            const { error: notesError } = await supabase
              .from('delivery_notes')
              .insert(deliveryNotesData);

            if (notesError) {
              console.error('Error inserting delivery notes:', notesError);
            }
          }
        } else if (formData.document_type === 'daily_entry') {
          const { data: dailyEntry, error: dailyError } = await supabase
            .from('daily_entries')
            .insert({
              business_id: formData.business_id,
              entry_date: formData.daily_entry_date,
              total_register: parseFloat(formData.daily_total_register || '0') || 0,
              labor_cost: parseFloat(formData.daily_labor_cost || '0') || 0,
              labor_hours: parseFloat(formData.daily_labor_hours || '0') || 0,
              discounts: parseFloat(formData.daily_discounts || '0') || 0,
              day_factor: Math.min(1, Math.max(0, parseFloat(formData.daily_day_factor || '1') || 1)),
              manager_daily_cost: 0,
              created_by: user?.id || null,
            })
            .select()
            .single();

          if (dailyError) {
            if (dailyError.code === '23505') {
              alert('כבר קיים רישום לתאריך זה');
              setIsLoading(false);
              return;
            }
            throw dailyError;
          }

          const dailyEntryId = dailyEntry.id;

          if (formData.daily_income_data) {
            for (const [sourceId, data] of Object.entries(formData.daily_income_data)) {
              const amount = parseFloat(data.amount) || 0;
              const ordersCount = parseInt(data.orders_count) || 0;
              if (amount > 0 || ordersCount > 0) {
                await supabase.from('daily_income_breakdown').insert({
                  daily_entry_id: dailyEntryId,
                  income_source_id: sourceId,
                  amount,
                  orders_count: ordersCount,
                });
              }
            }
          }

          if (formData.daily_receipt_data) {
            for (const [receiptId, val] of Object.entries(formData.daily_receipt_data)) {
              const amount = parseFloat(val) || 0;
              if (amount > 0) {
                await supabase.from('daily_receipts').insert({
                  daily_entry_id: dailyEntryId,
                  receipt_type_id: receiptId,
                  amount,
                });
              }
            }
          }

          if (formData.daily_parameter_data) {
            for (const [paramId, val] of Object.entries(formData.daily_parameter_data)) {
              const value = parseFloat(val) || 0;
              if (value > 0) {
                await supabase.from('daily_parameters').insert({
                  daily_entry_id: dailyEntryId,
                  parameter_id: paramId,
                  value,
                });
              }
            }
          }

          if (formData.daily_product_usage && formData.daily_managed_products) {
            // Stamp the price of the ENTRY's month (monthly table → walk back → current unit_cost)
            const priceResolver = await getPriceResolver(supabase, [formData.business_id]);
            const entryYm = entryDateToYearMonth(formData.daily_entry_date || '');
            for (const product of formData.daily_managed_products) {
              const usage = formData.daily_product_usage[product.id];
              if (usage) {
                const openingStock = parseFloat(usage.opening_stock) || 0;
                const receivedQty = parseFloat(usage.received_quantity) || 0;
                const closingStock = parseFloat(usage.closing_stock) || 0;
                if (openingStock > 0 || receivedQty > 0 || closingStock > 0) {
                  const quantityUsed = openingStock + receivedQty - closingStock;
                  await supabase.from('daily_product_usage').insert({
                    daily_entry_id: dailyEntryId,
                    product_id: product.id,
                    opening_stock: openingStock,
                    received_quantity: receivedQty,
                    closing_stock: closingStock,
                    quantity: quantityUsed,
                    unit_cost_at_time: priceResolver(product.id, entryYm.year, entryYm.month, Number(product.unit_cost) || 0),
                  });
                  await supabase.from('managed_products').update({ current_stock: closingStock }).eq('id', product.id);
                }
              }
            }
          }
        }

        if (formData.line_items && formData.line_items.length > 0 && formData.supplier_id) {
          // Skip price-history tracking for suppliers explicitly opted out
          // (track_prices=false). This is also how /ocr-business avoids
          // generating noise for fixed-expense / non-itemised invoices.
          const trackPricesSupplier = suppliers.find(s => s.id === formData.supplier_id);
          const shouldTrackPrices = trackPricesSupplier?.track_prices !== false;
          if (shouldTrackPrices) {
            await savePriceTrackingForLineItems(supabase, {
              businessId: formData.business_id,
              supplierId: formData.supplier_id,
              invoiceId: createdInvoiceId || null,
              ocrDocumentId: currentDocument.id,
              documentDate: formData.document_date,
              lineItems: formData.line_items,
            });
          }
        }

        const mergedIds = formData.merged_document_ids || [];
        const { error: ocrUpdateError } = await supabase.from('ocr_documents').update({
          status: 'approved',
          reviewed_by: user?.id || null,
          reviewed_at: new Date().toISOString(),
          document_type: formData.document_type === 'summary' ? 'invoice' : formData.document_type,
          // Sync the OCR doc's business_id to whatever the reviewer picked.
          // Without this, a doc whose AI-detected business was wrong stays
          // visible under the wrong business in the per-tenant /ocr-business
          // queue even after approval. Fall back to the existing id when
          // the form didn't carry one through.
          business_id: formData.business_id || currentDocument.business_id || null,
          created_invoice_id: createdInvoiceId,
          created_payment_id: createdPaymentId,
          created_delivery_note_id: createdDeliveryNoteId,
          merged_document_ids: mergedIds.length > 0 ? mergedIds : null,
        }).eq('id', currentDocument.id);
        if (ocrUpdateError) throw ocrUpdateError;

        if (mergedIds.length > 0) {
          const { error: mergeUpdateError } = await supabase.from('ocr_documents').update({
            status: 'approved',
            reviewed_by: user?.id || null,
            reviewed_at: new Date().toISOString(),
          }).in('id', mergedIds);
          if (mergeUpdateError) throw mergeUpdateError;
        }

        // Fire-and-forget: hand the doc to the immediate-send endpoint.
        // It only emails when the business is configured for `daily`
        // frequency; weekly/monthly skip server-side and stay batched
        // through the regular cron. We don't await — the user shouldn't
        // wait for n8n on their save flow, and the cron is the safety net
        // if anything goes wrong here.
        const docIdsToSend = [currentDocument.id, ...mergedIds];
        for (const id of docIdsToSend) {
          fetch('/api/ocr/send-document-now', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ocrDocumentId: id }),
          }).catch(() => { /* swallow - cron will retry */ });
        }

        alert('המסמך נקלט בהצלחה ✓');

        setMergedDocuments([]);

        // The approved doc (and any merged-in docs) just left the pending
        // queue. Drop them from local state instead of re-pulling the whole
        // table. Read the latest list from documentsRef (kept in sync via an
        // effect) rather than the captured `documents` — this handler has many
        // awaits before this point, and a realtime event could have added a new
        // doc meanwhile; a stale closure would silently drop it.
        const excludeIds = new Set([currentDocument.id, ...mergedIds]);
        const fresh = documentsRef.current.filter((d) => !excludeIds.has(d.id));
        setDocuments(fresh);
        // Respect the active business filter in the queue: if the reviewer
        // is scoped to one customer (e.g. "הנקודה הקסומה"), jumping to the
        // next pending doc from any other business yanks them out of their
        // workflow. Stay inside the filter — null out the selection when the
        // filter has no more pending docs, so the UI can render an empty
        // state instead of secretly switching context.
        const matchesBusinessFilter = (d: OCRDocument): boolean => {
          if (businessFilter === 'all') return true;
          if (businessFilter === 'unassigned') return !d.business_id;
          return d.business_id === businessFilter;
        };
        const nextPending = fresh.find(
          (d) => d.status === 'pending' && !excludeIds.has(d.id) && matchesBusinessFilter(d)
        );
        if (nextPending) {
          handleSelectDocument(nextPending);
        } else {
          setCurrentDocument(null);
        }

      } catch (error) {
        console.error('Error saving document:', error);
        alert(
          error instanceof Error && error.message === FIXED_LINK_MISMATCH_MESSAGE
            ? FIXED_LINK_MISMATCH_MESSAGE
            : 'שגיאה בשמירת המסמך - הנתונים לא נשמרו. נסה שוב.'
        );
      } finally {
        setIsLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [currentDocument, handleSelectDocument, businessFilter]
  );

  // Same guard as in handleApprove — keeps the "next doc" pick scoped to
  // whatever business the reviewer is filtered to.
  const pickNextPendingInFilter = useCallback(
    (fresh: OCRDocument[], excludeIds: Set<string>): OCRDocument | undefined => {
      return fresh.find((d) => {
        if (d.status !== 'pending') return false;
        if (excludeIds.has(d.id)) return false;
        if (businessFilter === 'all') return true;
        if (businessFilter === 'unassigned') return !d.business_id;
        return d.business_id === businessFilter;
      });
    },
    [businessFilter]
  );

  const handleReject = useCallback(
    async (documentId: string, reason?: string) => {
      setIsLoading(true);

      try {
        const supabase = createClient();
        const { data: { user } } = await supabase.auth.getUser();

        const { error } = await supabase.from('ocr_documents').update({
          status: 'archived',
          reviewed_by: user?.id || null,
          reviewed_at: new Date().toISOString(),
          rejection_reason: reason || null,
        }).eq('id', documentId);

        if (error) throw error;

        // Archived doc left the pending queue — remove it locally instead
        // of re-pulling the whole table. Read the latest list from the ref
        // to avoid a stale closure after the awaits above.
        const fresh = documentsRef.current.filter((d) => d.id !== documentId);
        setDocuments(fresh);
        const nextPending = pickNextPendingInFilter(fresh, new Set([documentId]));
        if (nextPending) {
          handleSelectDocument(nextPending);
        } else {
          setCurrentDocument(null);
        }
      } catch (error) {
        console.error('Error rejecting document:', error);
        alert('שגיאה בדחיית המסמך');
      } finally {
        setIsLoading(false);
      }
    },
    [handleSelectDocument, pickNextPendingInFilter]
  );

  const handleDelete = useCallback(
    async (documentId: string) => {
      setIsLoading(true);
      try {
        const supabase = createClient();
        const { error } = await supabase.from('ocr_documents').delete().eq('id', documentId);
        if (error) throw error;

        // Drop the row from local state instead of re-pulling the whole
        // queue — the deleted doc is simply removed, and we pick the next
        // pending doc from the updated list. Read from the ref to avoid a
        // stale closure after the await above.
        const fresh = documentsRef.current.filter((d) => d.id !== documentId);
        setDocuments(fresh);
        const nextPending = pickNextPendingInFilter(fresh, new Set([documentId]));
        if (nextPending) {
          handleSelectDocument(nextPending);
        } else {
          setCurrentDocument(null);
        }
      } catch (error) {
        console.error('Error deleting document:', error);
        alert('שגיאה במחיקת המסמך');
      } finally {
        setIsLoading(false);
      }
    },
    [handleSelectDocument, pickNextPendingInFilter]
  );

  // Attach the current scan's image to an EXISTING payment and finish the doc
  // (mark approved, leave the pending queue) — no new payment is created. The
  // image is appended to payments.receipt_url without dropping an existing
  // receipt (single URL or JSON array, same convention as invoices).
  const handleAttachToExistingPayment = useCallback(
    async (paymentId: string) => {
      if (!currentDocument) return;
      setIsLoading(true);
      try {
        const supabase = createClient();
        const { data: { user } } = await supabase.auth.getUser();
        const imageUrl = currentDocument.image_url;

        const { data: payRow, error: payFetchErr } = await supabase
          .from('payments')
          .select('receipt_url')
          .eq('id', paymentId)
          .maybeSingle();
        if (payFetchErr) throw payFetchErr;

        const existingRaw = (payRow as { receipt_url: string | null } | null)?.receipt_url ?? null;
        let existingUrls: string[] = [];
        if (existingRaw) {
          try {
            const parsed = JSON.parse(existingRaw);
            existingUrls = Array.isArray(parsed) ? parsed : [existingRaw];
          } catch {
            existingUrls = [existingRaw];
          }
        }
        const combined = Array.from(new Set([...existingUrls, imageUrl].filter(Boolean))) as string[];
        const combinedReceipt = combined.length === 0 ? null : combined.length === 1 ? combined[0] : JSON.stringify(combined);

        const { error: payUpdateErr } = await supabase
          .from('payments')
          .update({ receipt_url: combinedReceipt })
          .eq('id', paymentId);
        if (payUpdateErr) throw payUpdateErr;

        const { error: ocrErr } = await supabase
          .from('ocr_documents')
          .update({
            status: 'approved',
            reviewed_by: user?.id || null,
            reviewed_at: new Date().toISOString(),
            created_payment_id: paymentId,
          })
          .eq('id', currentDocument.id);
        if (ocrErr) throw ocrErr;

        alert('המסמך צורף לתשלום ✓');

        const fresh = documentsRef.current.filter((d) => d.id !== currentDocument.id);
        setDocuments(fresh);
        const nextPending = pickNextPendingInFilter(fresh, new Set([currentDocument.id]));
        if (nextPending) {
          handleSelectDocument(nextPending);
        } else {
          setCurrentDocument(null);
        }
      } catch (error) {
        console.error('Error attaching document to payment:', error);
        alert('שגיאה בצירוף המסמך לתשלום');
      } finally {
        setIsLoading(false);
      }
    },
    [currentDocument, handleSelectDocument, pickNextPendingInFilter]
  );

  // Same as handleAttachToExistingPayment but for invoices — appends the scan
  // to invoices.attachment_url and finishes the doc. No new invoice created.
  const handleAttachToExistingInvoice = useCallback(
    async (invoiceId: string) => {
      if (!currentDocument) return;
      setIsLoading(true);
      try {
        const supabase = createClient();
        const { data: { user } } = await supabase.auth.getUser();
        const imageUrl = currentDocument.image_url;

        const { data: invRow, error: invFetchErr } = await supabase
          .from('invoices')
          .select('attachment_url')
          .eq('id', invoiceId)
          .maybeSingle();
        if (invFetchErr) throw invFetchErr;

        const existingRaw = (invRow as { attachment_url: string | null } | null)?.attachment_url ?? null;
        let existingUrls: string[] = [];
        if (existingRaw) {
          try {
            const parsed = JSON.parse(existingRaw);
            existingUrls = Array.isArray(parsed) ? parsed : [existingRaw];
          } catch {
            existingUrls = [existingRaw];
          }
        }
        const combined = Array.from(new Set([...existingUrls, imageUrl].filter(Boolean))) as string[];
        const combinedAttachment = combined.length === 0 ? null : combined.length === 1 ? combined[0] : JSON.stringify(combined);

        const { error: invUpdateErr } = await supabase
          .from('invoices')
          .update({ attachment_url: combinedAttachment })
          .eq('id', invoiceId);
        if (invUpdateErr) throw invUpdateErr;

        const { error: ocrErr } = await supabase
          .from('ocr_documents')
          .update({
            status: 'approved',
            reviewed_by: user?.id || null,
            reviewed_at: new Date().toISOString(),
            created_invoice_id: invoiceId,
          })
          .eq('id', currentDocument.id);
        if (ocrErr) throw ocrErr;

        alert('המסמך צורף לחשבונית ✓');

        const fresh = documentsRef.current.filter((d) => d.id !== currentDocument.id);
        setDocuments(fresh);
        const nextPending = pickNextPendingInFilter(fresh, new Set([currentDocument.id]));
        if (nextPending) {
          handleSelectDocument(nextPending);
        } else {
          setCurrentDocument(null);
        }
      } catch (error) {
        console.error('Error attaching document to invoice:', error);
        alert('שגיאה בצירוף המסמך לחשבונית');
      } finally {
        setIsLoading(false);
      }
    },
    [currentDocument, handleSelectDocument, pickNextPendingInFilter]
  );

  const handleSkip = useCallback(() => {
    if (!currentDocument) return;

    setDocuments((prev) =>
      prev.map((doc) =>
        doc.id === currentDocument.id ? { ...doc, status: 'pending' as DocumentStatus } : doc
      )
    );

    const supabase = createClient();
    supabase.from('ocr_documents').update({ status: 'pending' }).eq('id', currentDocument.id);

    // Skip should also respect the business filter — same reasoning as
    // approve/reject/delete: don't yank the reviewer out of their scope.
    const matchesBusinessFilter = (d: OCRDocument): boolean => {
      if (businessFilter === 'all') return true;
      if (businessFilter === 'unassigned') return !d.business_id;
      return d.business_id === businessFilter;
    };
    const pendingDocs = documents.filter(
      (doc) => doc.status === 'pending' && doc.id !== currentDocument.id && matchesBusinessFilter(doc)
    );
    if (pendingDocs.length > 0) {
      setCurrentDocument(pendingDocs[0]);
    }
  }, [currentDocument, documents, businessFilter]);

  // Crop → re-OCR via Mistral pipeline. Same response contract as the legacy
  // Google route, so all downstream behavior (form refresh, supplier match,
  // line items) works unchanged.
  // Persist a rotation: same flow as handleCrop but no re-OCR (rotating the
  // image doesn't change its content, just the orientation, so the existing
  // extracted_data stays valid). We just upload the rotated canvas as the
  // new image_url so every later view + the saved invoice attachment shows
  // the document the way the user oriented it.
  const handleRotateSave = useCallback(async (rotatedImageDataUrl: string) => {
    if (!currentDocument) return;
    showToast("שומר סיבוב...", "info");
    try {
      const blobRes = await fetch(rotatedImageDataUrl);
      const blob = await blobRes.blob();
      const fileName = `rotated-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
      const storagePath = `rotated/${fileName}`;
      const file = new File([blob], fileName, { type: "image/jpeg" });
      const uploadRes = await uploadFile(file, storagePath, "ocr-documents");
      if (!uploadRes.success || !uploadRes.publicUrl) {
        throw new Error(uploadRes.error || "שגיאה בהעלאת התמונה");
      }
      const newImageUrl = uploadRes.publicUrl;
      const supabase = createClient();
      const { error: updateErr } = await supabase
        .from("ocr_documents")
        .update({ image_url: newImageUrl, image_storage_path: storagePath, file_type: "image", updated_at: new Date().toISOString() })
        .eq("id", currentDocument.id);
      if (updateErr) throw updateErr;
      setDocuments((prev) => prev.map((doc) => doc.id === currentDocument.id ? { ...doc, image_url: newImageUrl } : doc));
      setCurrentDocument((prev) => prev ? { ...prev, image_url: newImageUrl } : null);
      showToast("הסיבוב נשמר", "success");
    } catch (err) {
      console.error("[Rotate] Save failed:", err);
      showToast(err instanceof Error ? err.message : "שגיאה בשמירת הסיבוב", "error");
    }
  }, [currentDocument, showToast]);

  const handleCrop = useCallback(async (croppedImageDataUrl: string) => {
    if (!currentDocument) return;
    showToast("שומר חיתוך ומריץ OCR מחדש...", "info");

    try {
      const blobRes = await fetch(croppedImageDataUrl);
      const blob = await blobRes.blob();
      const fileName = `cropped-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
      const storagePath = `cropped/${fileName}`;
      const file = new File([blob], fileName, { type: "image/jpeg" });

      const uploadRes = await uploadFile(file, storagePath, "ocr-documents");
      if (!uploadRes.success || !uploadRes.publicUrl) {
        throw new Error(uploadRes.error || "שגיאה בהעלאת הקובץ החתוך");
      }
      const newImageUrl = uploadRes.publicUrl;

      let extracted: Record<string, unknown> | null = null;
      try {
        const ocrFormData = new FormData();
        ocrFormData.append("file", file);
        const ocrRes = await fetch("/api/ai/ocr-extract-mistral", { method: "POST", body: ocrFormData });
        if (ocrRes.ok) {
          extracted = await ocrRes.json();
        }
      } catch (ocrErr) {
        console.error("[Crop] Mistral re-OCR failed (non-fatal):", ocrErr);
      }
      const newRawText = typeof extracted?.raw_text === "string" ? (extracted.raw_text as string) : null;

      const supabase = createClient();
      const { error: updateErr } = await supabase
        .from("ocr_documents")
        .update({ image_url: newImageUrl, image_storage_path: storagePath, file_type: "image", updated_at: new Date().toISOString() })
        .eq("id", currentDocument.id);
      if (updateErr) throw updateErr;

      if (extracted) {
        const { data: existing } = await supabase
          .from("ocr_extracted_data")
          .select("id")
          .eq("document_id", currentDocument.id)
          .maybeSingle();
        const extractedRow: Record<string, unknown> = {
          raw_text: newRawText,
          supplier_name: extracted.supplier_name ?? null,
          document_number: extracted.document_number ?? null,
          document_date: extracted.document_date ?? null,
          subtotal: extracted.subtotal ?? null,
          vat_amount: extracted.vat_amount ?? null,
          total_amount: extracted.total_amount ?? null,
          discount_amount: extracted.discount_amount ?? null,
          discount_percentage: extracted.discount_percentage ?? null,
          // NOTE: no scalar line_items / is_credit_note column exists on
          // ocr_extracted_data — writing them returned 400 and rejected the
          // whole row. Line items live in mistral_line_items (jsonb).
        };
        if (existing?.id) {
          await supabase.from("ocr_extracted_data").update(extractedRow).eq("id", existing.id);
        } else {
          await supabase.from("ocr_extracted_data").insert({ document_id: currentDocument.id, ...extractedRow });
        }
      }

      const newOcrData = extracted ? { ...(currentDocument.ocr_data || {}), ...extracted } : (currentDocument.ocr_data || {});
      setDocuments((prev) => prev.map((doc) => doc.id === currentDocument.id ? {
        ...doc,
        image_url: newImageUrl,
        ocr_data: newOcrData,
      } : doc));
      setCurrentDocument((prev) => prev ? {
        ...prev,
        image_url: newImageUrl,
        ocr_data: newOcrData,
      } : null);

      showToast(extracted ? "חיתוך נשמר ו-OCR חודש בהצלחה" : "חיתוך נשמר (OCR נכשל - נסה ידנית)", extracted ? "success" : "warning");
    } catch (err) {
      console.error("[Crop] Save failed:", err);
      showToast(err instanceof Error ? err.message : "שגיאה בשמירת החיתוך", "error");
    }
  }, [currentDocument, showToast]);

  // Re-run OCR extraction on the existing image. Same Mistral pipeline as
  // crop, but we feed it the *current* image_url instead of a fresh crop —
  // useful when first pass missed line items or got numbers wrong, and the
  // user wants to retry without modifying the image. The model is partially
  // non-deterministic (temperature, ordering of OCR text) so a re-run can
  // produce different (often better) results, especially after we've tuned
  // the prompt.
  const [isReExtracting, setIsReExtracting] = useState(false);
  const handleReExtract = useCallback(async () => {
    if (!currentDocument || isReExtracting) return;
    if (!currentDocument.image_url) {
      showToast("אין תמונה למסמך זה - לא ניתן להריץ OCR מחדש", "error");
      return;
    }
    setIsReExtracting(true);
    showToast("מריץ OCR מחדש...", "info");
    try {
      // Fetch the existing image as a Blob so we can POST it like a fresh upload.
      // The Mistral endpoint expects multipart/form-data with a `file` field.
      const imgRes = await fetch(currentDocument.image_url);
      if (!imgRes.ok) throw new Error("לא ניתן לטעון את תמונת המסמך");
      const blob = await imgRes.blob();
      // Pick a sensible filename + content-type. PDFs need to keep their MIME
      // so Mistral picks the document_url path (PDFs go through Mistral file
      // upload), images go through the inline base64 path.
      const isPdf = (currentDocument.file_type || "").toLowerCase().includes("pdf")
        || currentDocument.image_url.toLowerCase().includes(".pdf");
      const ext = isPdf ? "pdf" : "jpg";
      const mime = isPdf ? "application/pdf" : (blob.type || "image/jpeg");
      const file = new File([blob], `re-extract-${Date.now()}.${ext}`, { type: mime });

      const ocrFormData = new FormData();
      ocrFormData.append("file", file);
      const ocrRes = await fetch("/api/ai/ocr-extract-mistral", { method: "POST", body: ocrFormData });
      if (!ocrRes.ok) {
        const errBody = await ocrRes.json().catch(() => ({}));
        throw new Error(errBody.error || `OCR נכשל (${ocrRes.status})`);
      }
      const extracted = await ocrRes.json();
      const newRawText = typeof extracted?.raw_text === "string" ? extracted.raw_text : null;

      const supabase = createClient();
      const { data: existing } = await supabase
        .from("ocr_extracted_data")
        .select("id")
        .eq("document_id", currentDocument.id)
        .maybeSingle();
      // Write the fresh extraction to BOTH the legacy fields and the mistral_*
      // fields. fetchDocuments prefers mistral_* when mistral_processed_at is
      // set, so we update those too — otherwise a re-run on a doc that was
      // originally Mistral-processed wouldn't show the new values in the UI.
      const nowIso = new Date().toISOString();
      const extractedRow: Record<string, unknown> = {
        raw_text: newRawText,
        supplier_name: extracted.supplier_name ?? null,
        document_number: extracted.document_number ?? null,
        document_date: extracted.document_date ?? null,
        subtotal: extracted.subtotal ?? null,
        vat_amount: extracted.vat_amount ?? null,
        total_amount: extracted.total_amount ?? null,
        discount_amount: extracted.discount_amount ?? null,
        discount_percentage: extracted.discount_percentage ?? null,
        // Mirror to mistral_* so the UI's "prefer mistral" read path picks it up.
        mistral_supplier_name: extracted.supplier_name ?? null,
        mistral_document_number: extracted.document_number ?? null,
        mistral_document_date: extracted.document_date ?? null,
        mistral_subtotal: extracted.subtotal ?? null,
        mistral_vat_amount: extracted.vat_amount ?? null,
        mistral_total_amount: extracted.total_amount ?? null,
        mistral_line_items: extracted.line_items ?? null,
        mistral_markdown: newRawText,
        mistral_matched_supplier_id: extracted.matched_supplier_id ?? null,
        mistral_processed_at: nowIso,
      };
      if (existing?.id) {
        await supabase.from("ocr_extracted_data").update(extractedRow).eq("id", existing.id);
      } else {
        await supabase.from("ocr_extracted_data").insert({ document_id: currentDocument.id, ...extractedRow });
      }

      // Re-fetch from DB so the UI reads the same shape fetchDocuments builds
      // (mistral_* columns + line items relation) — a manual state merge would
      // miss supplier_tax_id, line item IDs, and the mistral-vs-legacy pick logic.
      const fresh = await fetchDocuments();
      const refreshed = fresh.find((d) => d.id === currentDocument.id);
      if (refreshed) {
        setCurrentDocument(refreshed);
      }

      showToast("OCR הסתיים - בדוק שהנתונים נכונים", "success");
    } catch (err) {
      console.error("[Re-extract] Failed:", err);
      showToast(err instanceof Error ? err.message : "שגיאה בהרצת OCR מחדש", "error");
    } finally {
      setIsReExtracting(false);
    }
  }, [currentDocument, isReExtracting, showToast, fetchDocuments]);

  const pendingCount = documents.filter((doc) => doc.status === 'pending').length;

  // Which docs the queue shows: the live pending list on the 'pending'/'all'
  // tabs, or the lazily-loaded history list on 'approved'/'archived'.
  const isHistoryTab = filterStatus === 'approved' || filterStatus === 'archived';
  const queueDocuments = isHistoryTab ? historyDocs : documents;
  // True while a history tab has more rows than we've loaded — drives the
  // "load more" button. Never shown on the live pending tab.
  const canLoadMoreHistory = isHistoryTab && historyDocs.length < historyTotal;

  if (isCheckingAuth) {
    return (
      <div className="flex items-center justify-center h-[calc(100vh-60px)] bg-[#0a0d1f]">
        <div className="flex flex-col items-center gap-4">
          <div className="w-10 h-10 border-4 border-white/20 border-t-white/60 rounded-full animate-spin" />
          <span className="text-white/60">טוען...</span>
        </div>
      </div>
    );
  }

  if (!isAdmin) {
    return (
      <div className="flex items-center justify-center h-[calc(100vh-60px)] bg-[#0a0d1f]">
        <div className="flex flex-col items-center gap-4 text-white/60">
          <svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
          <p className="text-lg">אין לך הרשאה לצפות בדף זה</p>
          <p className="text-sm">מפנה לדף הבית...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-[calc(100vh-60px)] bg-[#0a0d1f]">
      {/* Page header - mobile only */}
      <div className="lg:hidden flex items-center justify-between px-4 py-3 bg-[#0F1535] border-b border-[#4C526B]">
        <h1 className="text-[18px] font-bold text-white">קליטת מסמכים OCR</h1>
        <div className="flex items-center gap-2">
          <ScannedDocumentsButton suppliers={suppliers} />
          <span className="text-[14px] text-white/60">
            {pendingCount} ממתינים
          </span>
        </div>
      </div>

      {/* Mobile tabs */}
      <div className="lg:hidden flex border-b border-[#4C526B]">
        <Button
          onClick={() => setShowMobileViewer(true)}
          className={`flex-1 py-3 text-[14px] font-medium transition-colors ${
            showMobileViewer
              ? 'text-white border-b-2 border-[#29318A]'
              : 'text-white/50 border-b-2 border-transparent'
          }`}
        >
          תמונת מסמך
        </Button>
        <Button
          onClick={() => setShowMobileViewer(false)}
          className={`flex-1 py-3 text-[14px] font-medium transition-colors ${
            !showMobileViewer
              ? 'text-white border-b-2 border-[#29318A]'
              : 'text-white/50 border-b-2 border-transparent'
          }`}
        >
          פרטי מסמך
        </Button>
      </div>

      {/* Main content area - 3 columns on desktop (RTL: DOM order = visual right-to-left) */}
      <div className="flex-1 flex flex-col lg:flex-row overflow-hidden min-h-0">
        {/* Document Queue - Right side (desktop) */}
        <div
          id="onboarding-ocr-queue"
          className="hidden lg:flex lg:flex-col min-h-0 lg:border-l border-[#4C526B] lg:relative lg:flex-shrink-0"
          style={isLgScreen ? { width: `${queueWidth}px` } : undefined}
        >
          <OCRQueueResizer width={queueWidth} onWidthChange={setQueueWidth} />
          {isInitialLoad ? (
            <OCRQueueSkeleton vertical />
          ) : (
            <DocumentQueue
              documents={queueDocuments}
              currentDocumentId={currentDocument?.id || null}
              onSelectDocument={handleSelectDocument}
              filterStatus={filterStatus}
              onFilterChange={handleFilterChange}
              vertical={true}
              businesses={businesses}
              businessFilter={businessFilter}
              onBusinessFilterChange={setBusinessFilter}
              onReassignBusiness={handleReassignBusinessForDoc}
              pendingCount={pendingCount}
              statusTotals={statusTotals}
              canLoadMore={canLoadMoreHistory}
              onLoadMore={handleLoadMoreHistory}
              isLoadingMore={isHistoryLoading}
            />
          )}
        </div>

        {/* Document Viewer - Center (desktop) / Tab 1 (mobile) */}
        <div
          id="onboarding-ocr-upload"
          className={`lg:flex-1 lg:block ${
            showMobileViewer ? 'flex-1' : 'hidden'
          }`}
          style={{ minHeight: 0, overflow: 'hidden', height: '100%' }}
        >
          {isInitialLoad ? (
            <OCRViewerSkeleton />
          ) : currentDocument ? (
            <DocumentViewer
              key={currentDocument.image_url + mergedDocuments.map(d => d.id).join(',')}
              imageUrl={currentDocument.image_url}
              imageUrls={[currentDocument.image_url, ...mergedDocuments.map(d => d.image_url)]}
              fileType={currentDocument.file_type}
              onCrop={handleCrop}
              onRotate={handleRotateSave}
              onReExtract={handleReExtract}
              isReExtracting={isReExtracting}
              showCalculator={showCalculator}
              onCalculatorToggle={() => setShowCalculator(v => !v)}
              toolbarExtra={<ScannedDocumentsButton suppliers={suppliers} />}
            />
          ) : (
            <div className="flex flex-col items-center justify-center h-full text-white/60 px-6">
              <svg width="80" height="80" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1">
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <polyline points="21 15 16 10 5 21" />
              </svg>
              <p className="mt-4 text-lg">אין מסמך להצגה</p>
              <p className="mt-1 text-sm">בחר מסמך מהתור</p>
            </div>
          )}
        </div>

        {/* OCR Form - Left side (desktop) / Tab 2 (mobile) */}
        <div
          id="onboarding-ocr-form"
          className={`lg:block ${
            !showMobileViewer ? 'flex-1' : 'hidden'
          } lg:border-r border-[#4C526B] overflow-hidden lg:relative lg:flex-shrink-0`}
          style={isLgScreen ? { width: `${formWidth}px` } : undefined}
        >
          <OCRFormResizer width={formWidth} onWidthChange={setFormWidth} />
          {isInitialLoad ? (
            <OCRFormSkeleton />
          ) : (
            <OCRForm
              key={currentDocument?.id || 'no-doc'}
              document={currentDocument}
              suppliers={suppliers}
              coordinatorSuppliers={coordinatorSuppliers}
              businesses={businesses}
              selectedBusinessId={selectedBusinessId}
              onBusinessChange={handleBusinessChange}
              onApprove={handleApprove}
              onReject={handleReject}
              onDelete={handleDelete}
              onSkip={handleSkip}
              isLoading={isLoading}
              showCalculator={showCalculator}
              onCalculatorToggle={() => setShowCalculator(v => !v)}
              mergedDocuments={mergedDocuments}
              pendingDocuments={documents.filter(d => {
                if (d.status !== 'pending') return false;
                const targetBiz = currentDocument?.business_id || selectedBusinessId;
                return !d.business_id || !targetBiz || d.business_id === targetBiz;
              })}
              onMergeDocuments={setMergedDocuments}
              onAttachToExistingPayment={handleAttachToExistingPayment}
              onAttachToExistingInvoice={handleAttachToExistingInvoice}
              onRequestAddSupplier={
                selectedBusinessId
                  ? () => {
                      // Send the user to the full /suppliers add-form so they
                      // get the same category dropdowns and full feature set
                      // as the dedicated page (the prior QuickAdd modal was a
                      // slimmed-down copy that lacked categories). /suppliers
                      // honors ?addSupplier=1 with the prefill and routes
                      // back with ?supplierAdded=<id> on save.
                      const name = currentDocument?.ocr_data?.supplier_name || "";
                      const taxId = currentDocument?.ocr_data?.supplier_tax_id || "";
                      const params = new URLSearchParams({
                        addSupplier: "1",
                        businessId: selectedBusinessId,
                        returnTo: "/ocr",
                      });
                      if (name) params.set("name", name);
                      if (taxId) params.set("taxId", taxId);
                      router.push(`/suppliers?${params.toString()}`);
                    }
                  : undefined
              }
              pendingSupplierToSelect={pendingSupplierToSelect}
              onSupplierAutoSelected={() => setPendingSupplierToSelect(null)}
            />
          )}
        </div>
      </div>

      {/* The "+ הוספת ספק חדש" link now redirects to /suppliers with a
          prefill instead of opening an inline modal - see onRequestAddSupplier
          above. /suppliers routes back here with ?supplierAdded=<id> on save,
          and the effect at the top of the file refreshes + auto-selects. */}

      {/* Document Queue - Bottom (mobile only) */}
      <div className="lg:hidden">
        {isInitialLoad ? (
          <OCRQueueSkeleton vertical={false} />
        ) : (
          <DocumentQueue
            documents={queueDocuments}
            currentDocumentId={currentDocument?.id || null}
            onSelectDocument={handleSelectDocument}
            filterStatus={filterStatus}
            onFilterChange={handleFilterChange}
            vertical={false}
            businesses={businesses}
            businessFilter={businessFilter}
            onBusinessFilterChange={setBusinessFilter}
            onReassignBusiness={handleReassignBusinessForDoc}
            pendingCount={pendingCount}
            statusTotals={statusTotals}
            canLoadMore={canLoadMoreHistory}
            onLoadMore={handleLoadMoreHistory}
            isLoadingMore={isHistoryLoading}
          />
        )}
      </div>
    </div>
  );
}
