"use client";

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { createClient } from "@/lib/supabase/client";
import { X, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { uploadFile } from "@/lib/uploadFile";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useFormDraft } from "@/hooks/useFormDraft";
import { generateUUID } from "@/lib/utils";
import SupplierSearchSelect from "@/components/ui/SupplierSearchSelect";
import { DatePickerField } from "@/components/ui/date-picker-field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { computeMarkezetVat, parseAmountInput } from "@/lib/suppliers/markezetVat";

interface Business {
  id: string;
  name: string;
  vat_percentage?: number;
}

interface Supplier {
  id: string;
  name: string;
  waiting_for_coordinator: boolean;
  notes?: string | null;
  vat_type?: string | null;
  requires_vat?: boolean | null;
}

interface DBDeliveryNote {
  id: string;
  delivery_note_number: string | null;
  delivery_date: string;
  subtotal: number;
  vat_amount: number | null;
  total_amount: number;
  notes: string | null;
}

const HEBREW_MONTHS = [
  "ינואר", "פברואר", "מרץ", "אפריל", "מאי", "יוני",
  "יולי", "אוגוסט", "ספטמבר", "אוקטובר", "נובמבר", "דצמבר",
];

interface ConsolidatedInvoiceModalProps {
  isOpen: boolean;
  onClose: () => void;
  editInvoiceId?: string | null;
}

export function ConsolidatedInvoiceModal({
  isOpen,
  onClose,
  editInvoiceId = null,
}: ConsolidatedInvoiceModalProps) {
  const isEditMode = !!editInvoiceId;
  const { showToast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Draft persistence
  const { saveDraft, restoreDraft, clearDraft } = useFormDraft("consolidatedInvoice:draft");
  const draftRestored = useRef(false);
  // True once edit-mode has done its one-shot preselect of linked delivery notes,
  // so subsequent re-fetches (e.g. switching businesses inside the same open) don't
  // overwrite the user's manual selection.
  const initialDNLoadedRef = useRef(false);
  // Edit mode: the status the markezet had when it was opened. A paid /
  // partial / clarification status must survive an edit.
  const loadedStatusRef = useRef<string | null>(null);
  // Paid / partial / clarification markezet: "האם נסגר?" is locked, because
  // reopening a paid markezet is not something an edit should do.
  const [statusLocked, setStatusLocked] = useState(false);

  // Form state
  const [businesses, setBusinesses] = useState<Business[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [selectedBusinessId, setSelectedBusinessId] = useState<string>("");
  const [selectedSupplierId, setSelectedSupplierId] = useState<string>("");
  const [invoiceDate, setInvoiceDate] = useState<string>("");
  const [invoiceNumber, setInvoiceNumber] = useState<string>("");
  const [totalAmount, setTotalAmount] = useState<string>("");
  const [isClosed, setIsClosed] = useState<string>("");
  const [notes, setNotes] = useState<string>("");
  const [uploadedFiles, setUploadedFiles] = useState<{ name: string; url: string }[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isLoadingBusinesses, setIsLoadingBusinesses] = useState(true);
  const [isLoadingSuppliers, setIsLoadingSuppliers] = useState(false);

  // Delivery notes state - accordion by month/year
  const [allDeliveryNotes, setAllDeliveryNotes] = useState<DBDeliveryNote[]>([]);
  const [isLoadingNotes, setIsLoadingNotes] = useState(false);
  // "supplierId|businessId" whose delivery notes loaded successfully. The
  // markezet VAT is computed from those notes, so saving waits for them.
  const [notesLoadedFor, setNotesLoadedFor] = useState("");
  const [selectedNoteIds, setSelectedNoteIds] = useState<Set<string>>(new Set());
  const [expandedMonths, setExpandedMonths] = useState<Set<string>>(new Set());

  // Group delivery notes by year-month, sorted descending
  const groupedNotes = useMemo(() => {
    const groups = new Map<string, DBDeliveryNote[]>();
    allDeliveryNotes.forEach(note => {
      const d = new Date(note.delivery_date);
      const key = `${d.getFullYear()}-${d.getMonth() + 1}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(note);
    });
    // Sort keys descending (newest first)
    const sorted = Array.from(groups.entries()).sort((a, b) => {
      const [aY, aM] = a[0].split('-').map(Number);
      const [bY, bM] = b[0].split('-').map(Number);
      return bY !== aY ? bY - aY : bM - aM;
    });
    return sorted;
  }, [allDeliveryNotes]);

  // All selected notes (across all months)
  const allSelectedNotes = useMemo(() => {
    return allDeliveryNotes.filter(n => selectedNoteIds.has(n.id));
  }, [allDeliveryNotes, selectedNoteIds]);

  // Toggle month accordion
  const toggleMonth = (monthKey: string) => {
    setExpandedMonths(prev => {
      const next = new Set(prev);
      if (next.has(monthKey)) next.delete(monthKey);
      else next.add(monthKey);
      return next;
    });
  };

  // Toggle select all notes in a specific month group
  const toggleSelectAllInGroup = (notes: DBDeliveryNote[]) => {
    const allSelected = notes.every(n => selectedNoteIds.has(n.id));
    setSelectedNoteIds(prev => {
      const next = new Set(prev);
      if (allSelected) {
        notes.forEach(n => next.delete(n.id));
      } else {
        notes.forEach(n => next.add(n.id));
      }
      return next;
    });
  };

  // Save draft on form changes
  const saveDraftData = useCallback(() => {
    saveDraft({
      selectedBusinessId, selectedSupplierId, invoiceDate, invoiceNumber,
      totalAmount, isClosed, notes, selectedNoteIds: Array.from(selectedNoteIds),
    });
  }, [saveDraft, selectedBusinessId, selectedSupplierId, invoiceDate, invoiceNumber,
    totalAmount, isClosed, notes, selectedNoteIds]);

  useEffect(() => {
    if (draftRestored.current && isOpen && !isEditMode) {
      saveDraftData();
    }
  }, [saveDraftData, isOpen, isEditMode]);

  // Restore draft when modal opens (only in create mode — edit mode loads
  // from the existing invoice and would clobber its values with a stale draft)
  useEffect(() => {
    if (isOpen && !isEditMode) {
      draftRestored.current = false;
      setTimeout(() => {
        const draft = restoreDraft();
        if (draft) {
          if (draft.selectedBusinessId) setSelectedBusinessId(draft.selectedBusinessId as string);
          if (draft.selectedSupplierId) setSelectedSupplierId(draft.selectedSupplierId as string);
          if (draft.invoiceDate) setInvoiceDate(draft.invoiceDate as string);
          if (draft.invoiceNumber) setInvoiceNumber(draft.invoiceNumber as string);
          if (draft.totalAmount) setTotalAmount(draft.totalAmount as string);
          if (draft.isClosed) setIsClosed(draft.isClosed as string);
          if (draft.notes !== undefined) setNotes(draft.notes as string);
          if (draft.selectedNoteIds) setSelectedNoteIds(new Set(draft.selectedNoteIds as string[]));
        }
        draftRestored.current = true;
      }, 0);
    } else if (isOpen && isEditMode) {
      // In edit mode the loader effect populates state; never save draft.
      draftRestored.current = false;
    }
  }, [isOpen, isEditMode, restoreDraft]);

  // Set default date to today (create mode only — edit mode keeps the invoice's date)
  useEffect(() => {
    if (isOpen && !invoiceDate && !isEditMode) {
      const today = new Date();
      const formattedDate = today.toISOString().split("T")[0];
      setInvoiceDate(formattedDate);
    }
  }, [isOpen, invoiceDate, isEditMode]);

  // Fetch businesses on open
  useEffect(() => {
    if (!isOpen) return;

    const fetchBusinesses = async () => {
      setIsLoadingBusinesses(true);
      const supabase = createClient();
      const { data: { user } } = await supabase.auth.getUser();

      if (!user) {
        setIsLoadingBusinesses(false);
        return;
      }

      const { data: profile } = await supabase
        .from("profiles")
        .select("is_admin")
        .eq("id", user.id)
        .single();

      if (profile?.is_admin) {
        const { data: allBusinesses } = await supabase
          .from("businesses")
          .select("id, name, vat_percentage")
          .is("deleted_at", null)
          .eq("status", "active")
          .order("name");

        if (allBusinesses) {
          setBusinesses(allBusinesses);
        }
      } else {
        const { data: memberships } = await supabase
          .from("business_members")
          .select("business_id")
          .eq("user_id", user.id)
          .is("deleted_at", null);

        const businessIds = memberships?.map(m => m.business_id) || [];

        if (businessIds.length > 0) {
          const { data: userBusinesses } = await supabase
            .from("businesses")
            .select("id, name, vat_percentage")
            .in("id", businessIds)
            .is("deleted_at", null)
            .eq("status", "active")
            .order("name");

          if (userBusinesses) {
            setBusinesses(userBusinesses);
          }
        }
      }

      setIsLoadingBusinesses(false);
    };

    fetchBusinesses();
  }, [isOpen]);

  // Edit mode: load the existing markezet invoice once businesses are available.
  // Populates business/supplier/date/number/total/closed/notes/attachments so the
  // user lands on a fully pre-filled form. Linked delivery notes are preselected
  // by the delivery-notes effect above (it queries for invoice_id = editInvoiceId).
  useEffect(() => {
    if (!isOpen || !isEditMode || !editInvoiceId) return;
    if (businesses.length === 0) return; // wait for businesses list
    let cancelled = false;

    const loadInvoice = async () => {
      const supabase = createClient();
      const { data: inv } = await supabase
        .from("invoices")
        .select("id, business_id, supplier_id, invoice_date, reference_date, invoice_number, subtotal, vat_amount, total_amount, status, notes, attachment_url")
        .eq("id", editInvoiceId)
        .maybeSingle();
      if (cancelled || !inv) return;

      setSelectedBusinessId(inv.business_id || "");
      setSelectedSupplierId(inv.supplier_id || "");
      // Prefer reference_date (the date the expenses list shows). Falls back to
      // invoice_date for rows created before the two columns were kept in sync.
      const displayDate = inv.reference_date || inv.invoice_date;
      setInvoiceDate(displayDate ? String(displayDate).slice(0, 10) : "");
      setInvoiceNumber(inv.invoice_number || "");
      setTotalAmount(inv.total_amount != null ? String(inv.total_amount) : "");
      // status === 'pending' was saved when isClosed === 'yes', 'needs_review' when 'no'.
      setIsClosed(inv.status === "needs_review" ? "no" : "yes");
      setNotes(inv.notes || "");
      loadedStatusRef.current = inv.status ?? null;
      setStatusLocked(!!inv.status && inv.status !== "pending" && inv.status !== "needs_review");

      // Parse attachments — can be a plain URL or a JSON-array string (matches expenses page).
      const raw = inv.attachment_url || "";
      let urls: string[] = [];
      if (raw) {
        const trimmed = raw.trim();
        if (trimmed.startsWith("[")) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) urls = parsed.filter((u): u is string => typeof u === "string");
          } catch {
            urls = [raw];
          }
        } else {
          urls = [raw];
        }
      }
      setUploadedFiles(urls.map((url, i) => ({ name: `קובץ ${i + 1}`, url })));
    };

    loadInvoice();
    return () => { cancelled = true; };
  }, [isOpen, isEditMode, editInvoiceId, businesses.length]);

  // Fetch suppliers when business changes
  useEffect(() => {
    if (!selectedBusinessId) {
      setSuppliers([]);
      setSelectedSupplierId("");
      return;
    }

    const fetchSuppliers = async () => {
      setIsLoadingSuppliers(true);
      const supabase = createClient();

      const { data: supplierData } = await supabase
        .from("suppliers")
        .select("id, name, waiting_for_coordinator, notes, vat_type, requires_vat")
        .eq("business_id", selectedBusinessId)
        .eq("waiting_for_coordinator", true)
        .is("deleted_at", null)
        .order("name");

      let list = supplierData || [];
      // In edit mode also include the current supplier even if its
      // waiting_for_coordinator flag was turned off after the markezet was created,
      // otherwise the select would render empty / lose its selection.
      if (isEditMode && selectedSupplierId && !list.some(s => s.id === selectedSupplierId)) {
        const { data: extra } = await supabase
          .from("suppliers")
          .select("id, name, waiting_for_coordinator, notes, vat_type, requires_vat")
          .eq("id", selectedSupplierId)
          .maybeSingle();
        if (extra) list = [extra, ...list];
      }
      setSuppliers(list);
      setIsLoadingSuppliers(false);
    };

    fetchSuppliers();
  }, [selectedBusinessId, isEditMode, selectedSupplierId]);

  // Fetch ALL unlinked delivery notes when supplier is selected
  useEffect(() => {
    if (!selectedSupplierId || !selectedBusinessId) {
      setAllDeliveryNotes([]);
      setSelectedNoteIds(new Set());
      setIsLoadingNotes(false);
      setNotesLoadedFor("");
      return;
    }

    let cancelled = false;
    const fetchUnlinkedDeliveryNotes = async () => {
      setIsLoadingNotes(true);
      setNotesLoadedFor("");
      const supabase = createClient();
      // In edit mode also pull delivery notes already linked to this markezet
      // (invoice_id = editInvoiceId) so they stay visible and preselected.
      let query = supabase
        .from("delivery_notes")
        .select("id, delivery_note_number, delivery_date, subtotal, vat_amount, total_amount, notes, invoice_id")
        .eq("supplier_id", selectedSupplierId)
        .eq("business_id", selectedBusinessId)
        .order("delivery_date", { ascending: true });
      query = isEditMode && editInvoiceId
        ? query.or(`invoice_id.is.null,invoice_id.eq.${editInvoiceId}`)
        : query.is("invoice_id", null);
      const { data } = await query;
      // A newer supplier/business selection started its own fetch: drop this
      // stale answer so it cannot replace the current supplier's notes.
      if (cancelled) return;

      if (data) {
        setAllDeliveryNotes(data);
        // Drop selected ids that are not in the freshly loaded list. A restored
        // draft (or a business/supplier switch) can leave ids from another
        // business behind; they are invisible in the list but would still be
        // linked on save.
        const loadedIds = new Set(data.map(n => n.id));
        setSelectedNoteIds(prev => new Set(Array.from(prev).filter(id => loadedIds.has(id))));
        // In edit mode preselect notes already linked to this invoice. Only do
        // this on the initial load — once the user toggles, leave selection alone.
        if (isEditMode && editInvoiceId && !initialDNLoadedRef.current) {
          const preselected = data
            .filter(n => (n as { invoice_id?: string | null }).invoice_id === editInvoiceId)
            .map(n => n.id);
          setSelectedNoteIds(new Set(preselected));
          initialDNLoadedRef.current = true;
        }
        setExpandedMonths(new Set());
        setNotesLoadedFor(`${selectedSupplierId}|${selectedBusinessId}`);
      } else {
        setAllDeliveryNotes([]);
      }
      setIsLoadingNotes(false);
    };

    fetchUnlinkedDeliveryNotes();
    return () => { cancelled = true; };
  }, [selectedSupplierId, selectedBusinessId, isEditMode, editInvoiceId]);

  // Toggle single note selection
  const toggleNoteSelection = (noteId: string) => {
    setSelectedNoteIds(prev => {
      const next = new Set(prev);
      if (next.has(noteId)) {
        next.delete(noteId);
      } else {
        next.add(noteId);
      }
      return next;
    });
  };

  // Toggle select all notes (all months)
  const _toggleSelectAll = () => {
    const allSelected = allDeliveryNotes.length > 0 && allDeliveryNotes.every(n => selectedNoteIds.has(n.id));
    if (allSelected) {
      setSelectedNoteIds(new Set());
    } else {
      setSelectedNoteIds(new Set(allDeliveryNotes.map(n => n.id)));
    }
  };

  // Calculate total of selected notes (all months)
  const selectedTotal = useMemo(() => {
    return allSelectedNotes.reduce((sum, n) => sum + Number(n.total_amount), 0);
  }, [allSelectedNotes]);

  // Handle file upload
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    setIsUploading(true);

    try {
      for (const file of Array.from(files)) {
        const allowedTypes = ["image/png", "image/jpeg", "image/jpg", "application/pdf"];
        if (!allowedTypes.includes(file.type)) {
          showToast("קובץ לא נתמך. יש להעלות PNG, JPG או PDF", "warning");
          continue;
        }

        if (file.size > 5 * 1024 * 1024) {
          showToast("גודל הקובץ המקסימלי הוא 5MB", "warning");
          continue;
        }

        const fileExt = file.name.split(".").pop();
        const fileName = `consolidated-invoices/${generateUUID()}-${Date.now()}.${fileExt}`;

        const result = await uploadFile(file, fileName, "assets");

        if (result.success && result.publicUrl) {
          setUploadedFiles(prev => [...prev, { name: file.name, url: result.publicUrl! }]);
        } else {
          showToast(`שגיאה בהעלאת ${file.name}`, "error");
        }
      }
    } catch (err) {
      console.error("Error uploading files:", err);
      showToast("שגיאה בהעלאת הקבצים", "error");
    } finally {
      setIsUploading(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    }
  };

  // Remove uploaded file
  const handleRemoveFile = (index: number) => {
    setUploadedFiles(prev => prev.filter((_, i) => i !== index));
  };

  // Reset form
  const handleReset = () => {
    setSelectedBusinessId("");
    setSelectedSupplierId("");
    setInvoiceDate(new Date().toISOString().split("T")[0]);
    setInvoiceNumber("");
    setTotalAmount("");
    setIsClosed("");
    setNotes("");
    setUploadedFiles([]);
    setAllDeliveryNotes([]);
    setSelectedNoteIds(new Set());
    setExpandedMonths(new Set());
    initialDNLoadedRef.current = false;
    loadedStatusRef.current = null;
    setStatusLocked(false);
  };

  // Close popup
  const handleClose = () => {
    handleReset();
    onClose();
  };

  // Submit form
  const handleSubmit = async () => {
    if (!selectedBusinessId) {
      showToast("יש לבחור עסק", "warning");
      return;
    }
    if (!selectedSupplierId) {
      showToast("יש לבחור ספק", "warning");
      return;
    }
    if (!invoiceDate) {
      showToast("יש לבחור תאריך", "warning");
      return;
    }
    if (!invoiceNumber.trim()) {
      showToast("יש להזין מספר חשבונית", "warning");
      return;
    }
    const parsedTotal = parseAmountInput(totalAmount);
    if (!Number.isFinite(parsedTotal) || parsedTotal <= 0) {
      showToast("יש להזין סכום חשבונית", "warning");
      return;
    }
    if (!isClosed) {
      showToast("יש לבחור האם החשבונית נסגרה", "warning");
      return;
    }
    if (!isEditMode && selectedNoteIds.size === 0) {
      showToast("יש לבחור לפחות תעודת משלוח אחת", "warning");
      return;
    }
    // VAT depends on the supplier's VAT setting and on the selected notes'
    // VAT: never save before both loaded (edit mode fills the fields first).
    if (
      isLoadingSuppliers ||
      isLoadingNotes ||
      notesLoadedFor !== `${selectedSupplierId}|${selectedBusinessId}` ||
      !suppliers.some(s => s.id === selectedSupplierId)
    ) {
      const stillLoading = isLoadingSuppliers || isLoadingNotes;
      showToast(
        stillLoading
          ? "טוען נתונים, נסה שוב בעוד רגע"
          : "לא הצלחנו לטעון את פרטי הספק או תעודות המשלוח. סגור ופתח שוב",
        "warning",
      );
      return;
    }

    setIsSubmitting(true);

    try {
      const supabase = createClient();
      const { data: { user } } = await supabase.auth.getUser();

      const total = parsedTotal;
      const selectedBiz = businesses.find(b => b.id === selectedBusinessId);
      const bizVatRate = selectedBiz?.vat_percentage != null ? Number(selectedBiz.vat_percentage) : 0.18;
      const supplierRow = suppliers.find(s => s.id === selectedSupplierId);
      const { subtotal, vatAmount } = computeMarkezetVat({
        total,
        businessVatRate: bizVatRate,
        supplier: supplierRow,
        linkedNotesVat: allDeliveryNotes
          .filter(n => selectedNoteIds.has(n.id))
          .map(n => n.vat_amount),
      });
      // Edit never downgrades a paid / partial / clarification markezet to
      // pending: only the two statuses this form itself writes are toggled.
      const formStatus = isClosed === "yes" ? "pending" : "needs_review";
      const loadedStatus = loadedStatusRef.current;
      const status =
        isEditMode && loadedStatus && loadedStatus !== "pending" && loadedStatus !== "needs_review"
          ? loadedStatus
          : formStatus;
      // Match how expenses page reads attachment_url: single URL stays as-is,
      // multiple URLs are stored as a JSON-array string (parseAttachmentUrls handles both).
      const attachmentUrlField = uploadedFiles.length === 0
        ? null
        : uploadedFiles.length === 1
          ? uploadedFiles[0].url
          : JSON.stringify(uploadedFiles.map(f => f.url));

      let invoiceId: string;

      if (isEditMode && editInvoiceId) {
        // UPDATE existing markezet
        const { error: updateError } = await supabase
          .from("invoices")
          .update({
            business_id: selectedBusinessId,
            supplier_id: selectedSupplierId,
            invoice_date: invoiceDate,
            // reference_date is the accounting date the expenses list actually
            // displays (reference_date || invoice_date). Keep it in sync with
            // invoice_date, otherwise editing the date silently reverts in the UI.
            reference_date: invoiceDate,
            invoice_number: invoiceNumber.trim(),
            subtotal,
            vat_amount: vatAmount,
            total_amount: total,
            status,
            notes: notes.trim() || null,
            attachment_url: attachmentUrlField,
          })
          .eq("id", editInvoiceId);

        if (updateError) throw updateError;
        invoiceId = editInvoiceId;

        // Reconcile linked delivery notes:
        //   - notes previously linked but now unselected → set invoice_id=null
        //   - notes newly selected → set invoice_id=editInvoiceId
        // Read the linked notes straight from the DB by invoice_id: the list on
        // screen only holds the CURRENT supplier's notes, so after a supplier or
        // business switch the old supplier's notes would stay linked unseen.
        const { data: linkedRows, error: linkedErr } = await supabase
          .from("delivery_notes")
          .select("id")
          .eq("invoice_id", editInvoiceId);
        if (linkedErr) throw linkedErr;
        const previouslyLinked = (linkedRows || []).map(r => r.id as string);
        const previouslyLinkedSet = new Set(previouslyLinked);
        const toUnlink = previouslyLinked.filter(id => !selectedNoteIds.has(id));
        const toLink = Array.from(selectedNoteIds).filter(id => !previouslyLinkedSet.has(id));
        let linkProblem = false;

        if (toUnlink.length > 0) {
          const { error: unlinkError } = await supabase
            .from("delivery_notes")
            .update({ invoice_id: null, is_verified: false })
            .in("id", toUnlink);
          if (unlinkError) {
            console.error("Error unlinking delivery notes:", unlinkError);
            linkProblem = true;
          }
        }
        if (toLink.length > 0) {
          const { error: linkError } = await supabase
            .from("delivery_notes")
            .update({ invoice_id: invoiceId, is_verified: isClosed === "yes" })
            .in("id", toLink)
            .eq("business_id", selectedBusinessId)
            .eq("supplier_id", selectedSupplierId);
          if (linkError) {
            console.error("Error linking delivery notes:", linkError);
            linkProblem = true;
          }
        }
        // Sync is_verified on still-linked notes when the closed-state changed
        const stillLinked = Array.from(selectedNoteIds).filter(id => previouslyLinkedSet.has(id));
        if (stillLinked.length > 0 && !statusLocked) {
          const { error: verifyError } = await supabase
            .from("delivery_notes")
            .update({ is_verified: isClosed === "yes" })
            .in("id", stillLinked);
          if (verifyError) {
            console.error("Error updating delivery notes:", verifyError);
            linkProblem = true;
          }
        }
        if (linkProblem) {
          showToast("המרכזת עודכנה אך היתה שגיאה בעדכון תעודות המשלוח", "warning");
          handleClose();
          return;
        }
      } else {
        // CREATE new markezet
        const { data: invoice, error: invoiceError } = await supabase
          .from("invoices")
          .insert({
            business_id: selectedBusinessId,
            supplier_id: selectedSupplierId,
            invoice_date: invoiceDate,
            reference_date: invoiceDate,
            invoice_number: invoiceNumber.trim(),
            subtotal,
            vat_amount: vatAmount,
            total_amount: total,
            status,
            invoice_type: "current",
            is_consolidated: true,
            notes: notes.trim() || null,
            attachment_url: attachmentUrlField,
            created_by: user?.id,
          })
          .select()
          .single();

        if (invoiceError) throw invoiceError;
        invoiceId = invoice.id;

        if (selectedNoteIds.size > 0) {
          const { error: linkError } = await supabase
            .from("delivery_notes")
            .update({
              invoice_id: invoiceId,
              is_verified: isClosed === "yes",
            })
            .in("id", Array.from(selectedNoteIds))
            .eq("business_id", selectedBusinessId)
            .eq("supplier_id", selectedSupplierId);
          if (linkError) {
            console.error("Error linking delivery notes:", linkError);
            showToast("החשבונית נשמרה אך היתה שגיאה בקישור תעודות המשלוח", "warning");
          }
        }
        clearDraft();
      }

      showToast(
        isEditMode
          ? "המרכזת עודכנה בהצלחה"
          : isClosed === "yes" ? "המרכזת נסגרה ונשמרה בהצלחה" : "המרכזת נשמרה בהצלחה",
        "success",
      );
      handleClose();
    } catch (err) {
      console.error("Error saving consolidated invoice:", err);
      showToast(isEditMode ? "שגיאה בעדכון המרכזת" : "שגיאה בשמירת המרכזת", "error");
    } finally {
      setIsSubmitting(false);
    }
  };

  // Format date for display (DD/MM/YY)
  const formatDateShort = (dateStr: string) => {
    if (!dateStr) return "";
    const d = new Date(dateStr);
    const day = String(d.getDate()).padStart(2, "0");
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const year = String(d.getFullYear()).slice(-2);
    return `${day}/${month}/${year}`;
  };

  // Format number for display
  const formatNumber = (num: number) => {
    return num.toLocaleString("he-IL", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  };

  // Get selected business name
  const selectedBusinessName = businesses.find(b => b.id === selectedBusinessId)?.name || "";

  return (
    <Sheet open={isOpen} onOpenChange={(open) => !open && handleClose()}>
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
              onClick={handleClose}
              className="text-[#7B91B0] hover:text-white transition-colors"
              title="סגור"
              aria-label="סגור"
            >
              <X className="w-6 h-6" />
            </Button>
            <div className="flex flex-col items-center gap-[2px]">
              {selectedBusinessName && (
                <span className="text-white text-[20px] font-bold">{selectedBusinessName}</span>
              )}
              <SheetTitle className="text-white text-[18px] font-normal">
                {isEditMode ? "עריכת מרכזת" : selectedBusinessName ? "מרכזת | תעודות משלוח" : "הוספת מרכזת"}
              </SheetTitle>
            </div>
            <div className="w-[24px]" />
          </div>
        </SheetHeader>

        {/* Form */}
        <div className="flex flex-col gap-[15px] px-[5px]">
          {/* Business Select */}
          <div className="flex flex-col gap-[3px]">
            <label className="text-[15px] font-medium text-white text-right">בחירת עסק</label>
            <Select
              value={selectedBusinessId || "__none__"}
              onValueChange={(val) => setSelectedBusinessId(val === "__none__" ? "" : val)}
              disabled={isLoadingBusinesses}
            >
              <SelectTrigger className="w-full h-[48px] bg-[#0F1535] text-[16px] text-center rounded-[10px] border-[#727BA0]">
                <SelectValue placeholder={isLoadingBusinesses ? "טוען..." : "בחר/י עסק..."} />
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

          {/* Supplier Select */}
          <SupplierSearchSelect
            suppliers={suppliers}
            value={selectedSupplierId}
            onChange={setSelectedSupplierId}
            label="בחירת ספק:"
            disabled={!selectedBusinessId || isLoadingSuppliers}
            placeholder={isLoadingSuppliers ? "טוען..." : "בחר/י ספק"}
            emptyMessage={selectedBusinessId ? "אין ספקי מרכזת" : undefined}
          />
          {selectedBusinessId && suppliers.length === 0 && !isLoadingSuppliers && (
            <p className="text-[12px] text-[#F64E60] text-right">
              אין ספקים מוגדרים כמרכזת. יש לסמן ספק כ&quot;מרכזת&quot; בהגדרות הספק.
            </p>
          )}

          {/* Supplier Notes - show if selected supplier has notes */}
          {(() => {
            const sup = suppliers.find(s => s.id === selectedSupplierId);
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

          {/* Delivery Notes - Accordion by Month */}
          {selectedSupplierId && (
            <div className="flex flex-col gap-[10px]">
              <label className="text-[15px] font-medium text-white text-right">
                בחירת תעודות משלוח לסגירה:
              </label>

              {isLoadingNotes && (
                <div className="text-center text-white/50 text-[14px] py-[20px]">
                  טוען תעודות משלוח...
                </div>
              )}

              {!isLoadingNotes && allDeliveryNotes.length === 0 && (
                <div className="text-center text-white/35 text-[20px] font-bold py-[20px]">
                  אין תעודות משלוח
                </div>
              )}

              {groupedNotes.map(([monthKey, notes]) => {
                const [year, month] = monthKey.split('-').map(Number);
                const isExpanded = expandedMonths.has(monthKey);
                const selectedInGroup = notes.filter(n => selectedNoteIds.has(n.id)).length;
                const allGroupSelected = notes.length > 0 && notes.every(n => selectedNoteIds.has(n.id));
                const groupTotal = notes.reduce((sum, n) => sum + Number(n.total_amount), 0);

                return (
                  <div key={monthKey} className="flex flex-col border border-[#727BA0] rounded-[10px] overflow-hidden">
                    {/* Month Header - clickable to expand/collapse */}
                    <button
                      type="button"
                      onClick={() => toggleMonth(monthKey)}
                      className={`flex items-center justify-between w-full px-[12px] py-[10px] transition-all flex-row-reverse ${
                        isExpanded ? "bg-[#29318A]/30" : "hover:bg-white/5"
                      }`}
                    >
                      <div className="flex items-center gap-[8px]">
                        <span className="text-[13px] text-white/50">
                          סה&quot;כ ₪{formatNumber(groupTotal)}
                        </span>
                        {selectedInGroup > 0 && (
                          <span className="text-[12px] text-[#3CD856] bg-[#3CD856]/15 px-[8px] py-[2px] rounded-full">
                            {selectedInGroup} נבחרו
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-[8px] flex-row-reverse">
                        <svg
                          width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2"
                          className={`transition-transform ${isExpanded ? "rotate-180" : ""}`}
                        >
                          <polyline points="6 9 12 15 18 9" />
                        </svg>
                        <span className="text-[16px] text-white font-medium">
                          {HEBREW_MONTHS[month - 1]} {year}
                        </span>
                        <span className="text-[13px] text-white/50">
                          {notes.length} תעודות
                        </span>
                      </div>
                    </button>

                    {/* Expanded Content */}
                    {isExpanded && (
                      <div dir="rtl">
                        {/* Table Header */}
                        <div className="flex items-center gap-[10px] border-t border-b border-[#4C526B] px-[7px] py-[7px] min-h-[40px] bg-[#0a0e2a]">
                          <div className="flex items-center gap-[3px] w-[80px] justify-start">
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); toggleSelectAllInGroup(notes); }}
                              className="w-[18px] h-[18px] flex items-center justify-center border border-white/60 rounded-[3px] transition-colors"
                              style={{
                                backgroundColor: allGroupSelected ? "#3CD856" : "transparent",
                                borderColor: allGroupSelected ? "#3CD856" : "rgba(255,255,255,0.6)",
                              }}
                            >
                              {allGroupSelected && <Check className="w-[14px] h-[14px] text-white" />}
                            </button>
                            <span className="text-[13px] text-white/70">הכל</span>
                          </div>
                          <div className="flex-1 text-center text-[13px] text-white/70">אסמכתא</div>
                          <div className="flex-1 text-center text-[13px] text-white/70">לפני מע&quot;מ</div>
                          <div className="flex-1 text-center text-[13px] text-white/70">אחרי מע&quot;מ</div>
                        </div>

                        {/* Table Rows */}
                        <div className="max-h-[250px] overflow-y-auto">
                          {notes.map(note => {
                            const isSelected = selectedNoteIds.has(note.id);
                            return (
                              <button
                                type="button"
                                key={note.id}
                                onClick={() => toggleNoteSelection(note.id)}
                                className={`flex items-center gap-[10px] w-full px-[7px] py-[7px] min-h-[45px] transition-all cursor-pointer ${
                                  isSelected ? "bg-white/10" : "hover:bg-white/5"
                                }`}
                              >
                                <div className="flex items-center gap-[3px] w-[80px] justify-start">
                                  <div
                                    className="w-[20px] h-[20px] flex items-center justify-center border rounded-[3px] shrink-0 transition-colors"
                                    style={{
                                      backgroundColor: isSelected ? "#3CD856" : "transparent",
                                      borderColor: isSelected ? "#3CD856" : "rgba(255,255,255,0.6)",
                                    }}
                                  >
                                    {isSelected && <Check className="w-[14px] h-[14px] text-white" />}
                                  </div>
                                  <span className="text-[14px] text-white font-bold">
                                    {formatDateShort(note.delivery_date)}
                                  </span>
                                </div>
                                <div className="flex-1 text-center text-[16px] text-white font-bold">
                                  {note.delivery_note_number || "-"}
                                </div>
                                <div className="flex-1 text-center text-[16px] text-white font-bold">
                                  ₪{formatNumber(Number(note.subtotal))}
                                </div>
                                <div className="flex-1 text-center text-[16px] text-white font-bold">
                                  ₪{formatNumber(Number(note.total_amount))}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}

              {/* Summary Stats */}
              {selectedNoteIds.size > 0 && (
                <div className="flex flex-col gap-[5px] border border-white/35 rounded-[10px] p-[5px]">
                  <div className="flex items-center justify-between">
                    <span className="text-[16px] text-white">
                      מספר שורות שנבחרו: {selectedNoteIds.size}
                    </span>
                    <span className="text-[16px] text-white">
                      סה&quot;כ תעודות: {allDeliveryNotes.length}
                    </span>
                  </div>
                  <div className="text-right text-[16px] text-white">
                    סה&quot;כ תעודות משלוח שנבחרו: ₪{formatNumber(selectedTotal)}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Close Fields Section */}
          {selectedSupplierId && (
            <div className="flex flex-col gap-[15px]">
              {/* Date Field */}
              <div className="flex flex-col gap-[5px]">
                <label className="text-[15px] font-medium text-white text-right">בחירת תאריך מרכזת:</label>
                <DatePickerField
                  value={invoiceDate}
                  onChange={(val) => setInvoiceDate(val)}
                />
              </div>

              {/* Invoice Number */}
              <div className="flex flex-col gap-[5px]">
                <label className="text-[15px] font-medium text-white text-right">מספר חשבונית מרכזת:</label>
                <div className="border border-[#727BA0] rounded-[10px] h-[50px]">
                  <Input
                    type="text"
                    value={invoiceNumber}
                    onChange={(e) => setInvoiceNumber(e.target.value)}
                    placeholder="..."
                    className="w-full h-full bg-transparent text-white text-[16px] text-right rounded-[10px] border-none outline-none px-[10px] placeholder:text-white/30"
                  />
                </div>
              </div>

              {/* Total Amount */}
              <div className="flex flex-col gap-[5px]">
                <label className="text-[15px] font-medium text-white text-right">סכום מרכזת כולל מע&quot;מ:</label>
                <div className="border border-[#727BA0] rounded-[10px] h-[50px]">
                  <Input
                    type="text"
                    inputMode="decimal"
                    value={totalAmount}
                    onChange={(e) => setTotalAmount(e.target.value)}
                    placeholder="..."
                    className="w-full h-full bg-transparent text-white text-[16px] text-right rounded-[10px] border-none outline-none px-[10px] placeholder:text-white/30"
                  />
                </div>
              </div>

              {/* Is Closed - with red border like Bubble */}
              <div className="flex flex-col gap-[3px] border border-[#F64E60] rounded-[10px] p-[3px]" dir="rtl">
                <label className="text-[15px] font-medium text-white text-right">האם נסגר?</label>
                {statusLocked && (
                  <span className="text-[13px] text-white/70 text-right">המרכזת כבר שולמה או בבירור, לכן אי אפשר לשנות כאן</span>
                )}
                <Select
                  value={isClosed || "__none__"}
                  onValueChange={(val) => setIsClosed(val === "__none__" ? "" : val)}
                  disabled={statusLocked}
                >
                  <SelectTrigger className="w-full h-[48px] bg-[#0F1535] text-[16px] text-center rounded-[5px] border-[#727BA0]">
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
                <label className="text-[15px] font-medium text-white text-right">הערות:</label>
                <div className="border border-[#727BA0] rounded-[10px]">
                  <Textarea
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="..."
                    rows={3}
                    className="w-full min-h-[100px] bg-transparent text-white text-[16px] text-right rounded-[10px] border-none outline-none p-[10px] placeholder:text-white/30 resize-none"
                  />
                </div>
              </div>

              {/* File Upload - with red border like Bubble */}
              <div className="flex flex-col gap-[5px] border border-[#F64E60] rounded-[10px] p-[3px]">
                <div className="flex items-center justify-between flex-row-reverse">
                  <label className="text-[15px] font-medium text-white">הוספת תמונות</label>
                  <div className="flex items-center gap-[5px] flex-wrap">
                    {uploadedFiles.map((file, index) => (
                      <div
                        key={`file-${file.name}-${file.url}`}
                        className="flex items-center gap-[3px] bg-white/10 rounded-[5px] px-[8px] py-[3px] flex-row-reverse"
                      >
                        <span className="text-white text-[12px] truncate max-w-[80px]">{file.name}</span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          onClick={() => handleRemoveFile(index)}
                          className="text-[#F64E60] hover:text-[#ff6b7a] text-[14px] font-bold"
                        >
                          ×
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="relative border border-[#727BA0] rounded-[10px] h-[50px] flex items-center justify-center cursor-pointer hover:border-white/30 transition-colors">
                  <span className="text-[14px] text-white/40">
                    {isUploading ? "מעלה..." : "הוסף תמונה/מסמך"}
                  </span>
                  <input
                    ref={fileInputRef}
                    type="file"
                    title="העלאת קבצים"
                    accept=".png,.jpg,.jpeg,.pdf"
                    multiple
                    onChange={handleFileUpload}
                    disabled={isUploading}
                    className="absolute inset-0 w-full h-full opacity-0 cursor-pointer disabled:cursor-not-allowed"
                  />
                </div>
              </div>

              {/* Action Buttons */}
              <div className="flex items-center justify-around gap-0 mt-[30px] mb-[10px] flex-row-reverse">
                <Button
                  type="button"
                  onClick={handleSubmit}
                  disabled={isSubmitting || isLoadingSuppliers || isLoadingNotes || !selectedBusinessId || !selectedSupplierId || !invoiceNumber || !totalAmount || !isClosed || (!isEditMode && selectedNoteIds.size === 0)}
                  className="min-w-[40%] max-w-[40%] h-[40px] bg-[#0F1535] border border-[#0F1535] rounded-[5px] text-white text-[17px] font-semibold transition-all disabled:opacity-50 disabled:cursor-default hover:bg-[#1a2050]"
                >
                  {isSubmitting ? (isEditMode ? "מעדכן..." : "שומר...") : (isEditMode ? "עדכון" : "שמירה")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={isEditMode ? handleClose : handleReset}
                  className="min-w-[40%] max-w-[40%] h-[40px] border border-white rounded-[5px] text-white text-[17px] font-semibold transition-all hover:bg-white/10"
                >
                  {isEditMode ? "ביטול" : "איפוס"}
                </Button>
              </div>
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
