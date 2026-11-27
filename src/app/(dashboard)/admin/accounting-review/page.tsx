"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import dynamic from "next/dynamic";
import { createClient } from "@/lib/supabase/client";
import { useToast } from "@/components/ui/toast";
import { usePersistedState } from "@/hooks/usePersistedState";
import { useDashboard } from "@/app/(dashboard)/layout";
import { useMultiTableRealtime } from "@/hooks/useRealtimeSubscription";
import { downloadXlsx, type XlsxCell } from "@/lib/xlsx";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from "@/components/ui/table";
import { Checkbox } from "@/components/ui/checkbox";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Download,
  FileSpreadsheet,
  ArrowUpDown,
  Eye,
  Loader2,
  Search,
  CheckCheck,
  X,
} from "lucide-react";

// Lazy-load DocumentViewer (avoids loading pdfjs unless needed)
const DocumentViewer = dynamic(
  () => import("@/components/ocr/DocumentViewer"),
  {
    ssr: false,
    loading: () => (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="animate-spin w-6 h-6 text-white/40" />
      </div>
    ),
  }
);

// ===== Types =====

interface Business {
  id: string;
  name: string;
  logo_url: string | null;
}

// The date printed on the document. Fixed-expense slices carry their own
// month in reference_date / invoice_date, so the paper date is read from
// document_value_date first. Display only: month filters and sorts stay on
// reference_date.
function paperDate(inv: { document_value_date?: string | null; reference_date: string | null; invoice_date: string }): string {
  return inv.document_value_date ?? inv.reference_date ?? inv.invoice_date;
}

interface InvoiceRow {
  id: string;
  business_id: string;
  supplier_id: string;
  invoice_number: string | null;
  invoice_date: string;
  reference_date: string | null;
  // Date printed on the paper (תאריך ערך typed at OCR approve). For fixed-
  // expense slices reference_date is the slice's month, so the paper date
  // lives here. NULL for invoices created before the column existed.
  document_value_date: string | null;
  subtotal: number;
  vat_amount: number | null;
  total_amount: number;
  attachment_url: string | null;
  notes: string | null;
  approval_status: string | null;
  clarification_reason: string | null;
  bookkeeping_registered: boolean;
  bookkeeping_registered_by: string | null;
  bookkeeping_registered_at: string | null;
  supplier_name: string;
  // Tax-authority allocation number ("מספר הקצאה") — Summit export column.
  allocation_number: string | null;
  // Aggregated from payments + payment_invoice_links + payment_splits.
  // Multiple methods/refs/dates/proofs are joined with " + " for the CSV
  // export and detail panel.
  paid_amount: number;
  payment_methods: string;
  payment_references: string;
  payment_dates: string;
  payment_proofs: string[];
}

// Per-supplier fields the Summit export needs but the invoice row doesn't
// carry. Loaded once per business and joined by supplier_id at export time.
interface SupplierSummitMeta {
  // "סוג תנועה" — Summit's numeric journal-template code. It fixes both the
  // debit account and the VAT rule on Summit's side (6 = קניות 18%,
  // 5 = אחזקת רכב 2/3, 14 = חשמל/מים 1/4 ...), so it is per-category.
  transactionCode: number | null;
  // "חשבון זכות ראשי" — the supplier's account number in the bookkeeper's chart
  // of accounts. Summit matches suppliers on this, not on name or ח.פ.
  accountNumber: string;
  // "מספר עוסק" — the supplier's ח.פ / ע.מ.
  taxId: string;
  // Second half of "פרטים", which Summit's own file writes as
  // "שם ספק / קטגוריה". Falls back to the parent category.
  categoryName: string;
}

// Hebrew labels for payment methods — kept in sync with payments page.
const paymentMethodNames: Record<string, string> = {
  bank_transfer: "העברה בנקאית",
  cash: "מזומן",
  check: "צ'ק",
  bit: "ביט",
  paybox: "פייבוקס",
  credit_card: "כרטיס אשראי",
  other: "אחר",
  credit_company: "אחר",
  credit_companies: "אחר",
  standing_order: "הוראת קבע",
};

// ===== Helpers =====

function formatCurrency(amount: number): string {
  return new Intl.NumberFormat("he-IL", {
    style: "currency",
    currency: "ILS",
  }).format(amount);
}

function formatDate(dateStr: string): string {
  if (!dateStr) return "-";
  const d = new Date(dateStr);
  return d.toLocaleDateString("he-IL", {
    day: "2-digit",
    month: "2-digit",
    year: "2-digit",
  });
}

// toISOString() converts to UTC, which shifts a local-midnight Date by the
// timezone offset and produces the wrong YYYY-MM-DD for IDT/IST users
// (e.g. Date(2026, 4, 31) → "2026-05-30"). Format from the local components
// so the month boundaries in the picker match the dates Postgres stores.
function toLocalDateStr(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// ===== Component =====

export default function AccountingReviewPage() {
  const supabase = createClient();
  const { showToast } = useToast();

  // Auth & admin
  const [isAdmin, setIsAdmin] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [userId, setUserId] = useState<string | null>(null);

  // Business selection
  const [businesses, setBusinesses] = useState<Business[]>([]);
  const [selectedBusinessId, setSelectedBusinessId] =
    usePersistedState<string>("admin-accounting-review:businessId", "");

  // Date range — from global context (shared across pages)
  const { globalDateRange: dateRange, setGlobalDateRange: setDateRange } = useDashboard();

  // Invoices
  const [invoices, setInvoices] = useState<InvoiceRow[]>([]);
  const [isLoadingInvoices, setIsLoadingInvoices] = useState(false);
  const [sortAsc, setSortAsc] = useState(false);

  // Supplier-level fields for the Summit export, keyed by supplier id.
  const [supplierMeta, setSupplierMeta] = useState<Record<string, SupplierSummitMeta>>({});

  // Selection
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Detail panel
  const [detailInvoice, setDetailInvoice] = useState<InvoiceRow | null>(null);

  // Filters
  const [filterSupplier, setFilterSupplier] = useState<string>("");
  const [filterReference, setFilterReference] = useState<string>("");
  const [filterAccounting, setFilterAccounting] = useState<string>("all"); // "all" | "yes" | "no"

  // "הצג הכל" — fetch all invoices regardless of month filter. A reference
  // search also implicitly disables the date filter so users can find an
  // invoice from any month by typing its number.
  const [showAllDates, setShowAllDates] = usePersistedState<boolean>(
    "admin-accounting-review:showAllDates",
    false,
  );
  // Debounce the reference input so typing doesn't hammer Supabase when it
  // forces a full-history fetch.
  const [debouncedReference, setDebouncedReference] = useState("");
  useEffect(() => {
    const id = setTimeout(() => setDebouncedReference(filterReference.trim()), 300);
    return () => clearTimeout(id);
  }, [filterReference]);
  const dateFilterDisabled = showAllDates || debouncedReference !== "";

  // ===== Auth check =====
  useEffect(() => {
    async function checkAdmin() {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) {
        setIsLoading(false);
        return;
      }
      setUserId(user.id);

      const { data: profile } = await supabase
        .from("profiles")
        .select("is_admin")
        .eq("id", user.id)
        .maybeSingle();

      const admin = profile?.is_admin === true;
      setIsAdmin(admin);
      setIsLoading(false);
    }
    checkAdmin();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ===== Fetch businesses =====
  useEffect(() => {
    if (!isAdmin) return;
    async function fetchBusinesses() {
      const { data } = await supabase
        .from("businesses")
        .select("id, name, logo_url")
        .order("name");
      if (data) setBusinesses(data);
    }
    fetchBusinesses();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin]);

  // Reset filters only when the user switches businesses — NOT on every
  // refetch, otherwise typing in the reference box would wipe itself.
  useEffect(() => {
    setSelectedIds(new Set());
    setDetailInvoice(null);
    setFilterSupplier("");
    setFilterReference("");
    setFilterAccounting("all");
  }, [selectedBusinessId]);

  // ===== Fetch supplier-level Summit fields for the selected business =====
  // Kept out of the invoice query on purpose: suppliers has two FKs into
  // expense_categories (category + parent), which PostgREST can't disambiguate
  // without constraint names. Three small lookups joined in memory are simpler
  // and cheaper than embedding them on every one of thousands of invoice rows.
  useEffect(() => {
    if (!isAdmin || !selectedBusinessId) {
      setSupplierMeta({});
      return;
    }
    let cancelled = false;
    async function fetchSupplierMeta() {
      const [suppliersRes, categoriesRes, typesRes] = await Promise.all([
        supabase
          .from("suppliers")
          .select(
            "id, accounting_account_number, tax_id, expense_category_id, parent_category_id, transaction_type_id",
          )
          .eq("business_id", selectedBusinessId)
          .is("deleted_at", null),
        supabase
          .from("expense_categories")
          .select("id, name")
          .eq("business_id", selectedBusinessId)
          .is("deleted_at", null),
        supabase
          .from("supplier_transaction_types")
          .select("id, code")
          .eq("business_id", selectedBusinessId)
          .is("deleted_at", null),
      ]);

      if (cancelled) return;

      const categoryNames = new Map<string, string>(
        (categoriesRes.data || []).map((c) => [c.id as string, (c.name as string) || ""]),
      );
      const typeCodes = new Map<string, number | null>(
        (typesRes.data || []).map((t) => [t.id as string, (t.code as number | null) ?? null]),
      );

      const meta: Record<string, SupplierSummitMeta> = {};
      for (const s of suppliersRes.data || []) {
        meta[s.id as string] = {
          accountNumber: ((s.accounting_account_number as string) || "").trim(),
          taxId: ((s.tax_id as string) || "").trim(),
          transactionCode: typeCodes.get(s.transaction_type_id as string) ?? null,
          // Prefer the specific category; fall back to the parent so the
          // column is only ever blank for a supplier with neither.
          categoryName:
            categoryNames.get(s.expense_category_id as string) ||
            categoryNames.get(s.parent_category_id as string) ||
            "",
        };
      }
      setSupplierMeta(meta);
    }
    fetchSupplierMeta();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin, selectedBusinessId]);

  // ===== Fetch invoices when business / date range / scope changes =====
  const fetchInvoices = useCallback(async () => {
    if (!selectedBusinessId) {
      setInvoices([]);
      return;
    }
    setIsLoadingInvoices(true);

    // PostgREST caps a single response at 1000 rows, so "הצג הכל" on a large
    // business silently truncated. Paginate through the result with .range()
    // until we've pulled everything matching the current filters.
    const PAGE_SIZE = 1000;
    const buildQuery = () => {
      let q = supabase
        .from("invoices")
        .select(
          `id, business_id, supplier_id, invoice_number, allocation_number, invoice_date, reference_date, document_value_date, subtotal, vat_amount, total_amount, attachment_url, notes, approval_status, clarification_reason, bookkeeping_registered, bookkeeping_registered_by, bookkeeping_registered_at,
           supplier:suppliers!inner(name),
           payments!payments_invoice_id_fkey(id, total_amount, payment_date, receipt_url, payment_splits(payment_method, check_number, reference_number, due_date)),
           payment_invoice_links(payment:payments(id, total_amount, payment_date, receipt_url, payment_splits(payment_method, check_number, reference_number, due_date)))`
        )
        .eq("business_id", selectedBusinessId)
        .is("deleted_at", null);

      // Skip the date window when the user opts into "הצג הכל" or is actively
      // searching by reference — a reference search must hit all history so
      // invoices from other months are reachable.
      if (!dateFilterDisabled) {
        const startStr = toLocalDateStr(dateRange.start);
        const endStr = toLocalDateStr(dateRange.end);
        // Filter by the accounting month (reference_date). Fall back to
        // invoice_date only when reference_date is NULL. Note: the date column
        // shows the paper date (document_value_date), so a fixed-expense slice
        // appears in its slice month's window with its paper date.
        q = q.or(
          `and(reference_date.gte.${startStr},reference_date.lte.${endStr}),and(reference_date.is.null,invoice_date.gte.${startStr},invoice_date.lte.${endStr})`,
        );
      }

      // Push the reference filter to the server so we don't pull every invoice
      // ever when the user has no date bound — ilike is indexable via trigram.
      if (debouncedReference) {
        q = q.ilike("invoice_number", `%${debouncedReference}%`);
      }
      // Sort by the accounting month (reference_date); for fixed-expense
      // slices this is not the paper date the table shows. Fall back to
      // invoice_date when reference_date is NULL so
      // legacy rows still land somewhere sensible. Tie-break by id so paging
      // stays stable when multiple invoices share a date.
      return q
        .order("reference_date", { ascending: sortAsc, nullsFirst: false })
        .order("invoice_date", { ascending: sortAsc })
        .order("id", { ascending: true });
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const all: any[] = [];
    for (let from = 0; ; from += PAGE_SIZE) {
      const to = from + PAGE_SIZE - 1;
      const { data, error } = await buildQuery().range(from, to);
      if (error) {
        showToast("שגיאה בטעינת חשבוניות", "error");
        setIsLoadingInvoices(false);
        return;
      }
      const batch = data || [];
      all.push(...batch);
      if (batch.length < PAGE_SIZE) break;
      // Hard cap so a pathological query can never hang the UI.
      if (all.length >= 20000) break;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mapped: InvoiceRow[] = all.map((row: any) => {
      // Each invoice can have payments via two paths: legacy payments.invoice_id
      // and the newer payment_invoice_links join table. Dedupe by payment id so
      // a payment that's both a direct match AND linked doesn't double-count.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const paymentMap = new Map<string, any>();
      for (const p of row.payments || []) if (p?.id) paymentMap.set(p.id, p);
      for (const link of row.payment_invoice_links || []) {
        const p = link?.payment;
        if (p?.id) paymentMap.set(p.id, p);
      }
      const payments = Array.from(paymentMap.values());

      const paid_amount = payments.reduce(
        (sum, p) => sum + (Number(p.total_amount) || 0),
        0,
      );

      const methodSet = new Set<string>();
      const refSet = new Set<string>();
      const dateSet = new Set<string>();
      const proofSet = new Set<string>();
      for (const p of payments) {
        // Cheques can be deferred (split.due_date differs from the payment
        // header), so we collect both the header payment_date and any
        // split-level due_date below — bookkeeping needs the actual
        // cash-out date for cheques and standing orders.
        if (p.payment_date) dateSet.add(String(p.payment_date));
        if (p.receipt_url) proofSet.add(String(p.receipt_url));
        for (const s of p.payment_splits || []) {
          const label = paymentMethodNames[s.payment_method] || s.payment_method || "";
          if (label) methodSet.add(label);
          // Cheques carry their number in check_number; everything else uses
          // reference_number. Skip empty/dash values that pollute the CSV.
          const ref =
            s.payment_method === "check" && s.check_number
              ? String(s.check_number)
              : s.reference_number
                ? String(s.reference_number)
                : "";
          if (ref && ref.trim() !== "-") refSet.add(ref.trim());
          // For deferred cheques / standing orders the actual cash-out date
          // lives on the split as due_date — not on the payment header.
          if (s.due_date) dateSet.add(String(s.due_date));
        }
      }

      return {
        ...row,
        supplier_name: row.supplier?.name || "—",
        paid_amount,
        payment_methods: Array.from(methodSet).join(" + "),
        payment_references: Array.from(refSet).join(" + "),
        payment_dates: Array.from(dateSet)
          .sort()
          .map((d) => formatDate(d))
          .join(" + "),
        payment_proofs: Array.from(proofSet),
      };
    });

    setInvoices(mapped);
    setIsLoadingInvoices(false);
  }, [selectedBusinessId, dateRange, sortAsc, supabase, showToast, dateFilterDisabled, debouncedReference]);

  useEffect(() => {
    if (isAdmin && selectedBusinessId) fetchInvoices();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedBusinessId, dateRange, sortAsc, isAdmin, dateFilterDisabled, debouncedReference]);

  // Realtime — invoices and linked payments can be updated by others (or by
  // OCR approval flow) while this admin review screen is open. Auto-refresh
  // so approvals/status changes reflect without a manual reload.
  useMultiTableRealtime(
    ["invoices", "payments", "payment_splits"],
    fetchInvoices,
    !!(isAdmin && selectedBusinessId),
  );

  // ===== Toggle approval status =====
  const toggleApproval = useCallback(
    async (invoice: InvoiceRow) => {
      // Bookkeeping registration lives in its own column so it no longer
      // overwrites the manager-approval signal stored in approval_status.
      const nextRegistered = !invoice.bookkeeping_registered;

      const updatePayload = nextRegistered
        ? {
            bookkeeping_registered: true,
            bookkeeping_registered_by: userId,
            bookkeeping_registered_at: new Date().toISOString(),
          }
        : {
            bookkeeping_registered: false,
            bookkeeping_registered_by: null as string | null,
            bookkeeping_registered_at: null as string | null,
          };

      const { error } = await supabase
        .from("invoices")
        .update(updatePayload)
        .eq("id", invoice.id);

      if (error) {
        showToast("שגיאה בעדכון סטטוס", "error");
        return;
      }

      setInvoices((prev) =>
        prev.map((inv) =>
          inv.id === invoice.id
            ? {
                ...inv,
                bookkeeping_registered: nextRegistered,
                bookkeeping_registered_by: updatePayload.bookkeeping_registered_by,
                bookkeeping_registered_at: updatePayload.bookkeeping_registered_at,
              }
            : inv
        )
      );

      // Update detail panel if open
      setDetailInvoice((prev) =>
        prev?.id === invoice.id
          ? {
              ...prev,
              bookkeeping_registered: nextRegistered,
              bookkeeping_registered_by: updatePayload.bookkeeping_registered_by,
              bookkeeping_registered_at: updatePayload.bookkeeping_registered_at,
            }
          : prev
      );

      showToast(
        nextRegistered
          ? `חשבונית ${invoice.invoice_number || ""} סומנה כנרשמה בהנה"ח`
          : `חשבונית ${invoice.invoice_number || ""} סומנה כלא נרשמה`,
        nextRegistered ? "success" : "info"
      );
    },
    [supabase, userId, showToast]
  );

  // ===== Selection helpers =====
  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === filteredInvoices.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filteredInvoices.map((i) => i.id)));
    }
  };

  // Unique suppliers for filter dropdown
  const uniqueSuppliers = useMemo(() => {
    const names = [...new Set(invoices.map((i) => i.supplier_name))];
    return names.sort((a, b) => a.localeCompare(b, "he"));
  }, [invoices]);

  // Filtered invoices — reference filter here is case-insensitive and gives
  // instant feedback during the debounce window before the server query fires.
  const filteredInvoices = useMemo(() => {
    const refLower = filterReference.trim().toLowerCase();
    return invoices.filter((inv) => {
      if (filterSupplier && inv.supplier_name !== filterSupplier) return false;
      if (refLower && !(inv.invoice_number || "").toLowerCase().includes(refLower)) return false;
      if (filterAccounting === "yes" && !inv.bookkeeping_registered) return false;
      if (filterAccounting === "no" && inv.bookkeeping_registered) return false;
      return true;
    });
  }, [invoices, filterSupplier, filterReference, filterAccounting]);

  const selectedInvoices = useMemo(
    () => filteredInvoices.filter((i) => selectedIds.has(i.id)),
    [filteredInvoices, selectedIds]
  );

  // ===== Bulk approve selected invoices =====
  const bulkApprove = useCallback(async () => {
    const toApprove = selectedInvoices.filter((inv) => !inv.bookkeeping_registered);
    if (toApprove.length === 0) {
      showToast("כל החשבוניות שנבחרו כבר נרשמו", "info");
      return;
    }

    const ids = toApprove.map((inv) => inv.id);
    const nowIso = new Date().toISOString();
    const { error } = await supabase
      .from("invoices")
      .update({
        bookkeeping_registered: true,
        bookkeeping_registered_by: userId,
        bookkeeping_registered_at: nowIso,
      })
      .in("id", ids);

    if (error) {
      showToast("שגיאה בעדכון סטטוס", "error");
      return;
    }

    setInvoices((prev) =>
      prev.map((inv) =>
        ids.includes(inv.id)
          ? {
              ...inv,
              bookkeeping_registered: true,
              bookkeeping_registered_by: userId,
              bookkeeping_registered_at: nowIso,
            }
          : inv
      )
    );
    // Clear the selection so the checkboxes reset and the user can keep working
    // on other rows without the previous batch staying ticked.
    setSelectedIds(new Set());
    showToast(`${toApprove.length} חשבוניות סומנו כנרשמו בהנה"ח`, "success");
  }, [selectedInvoices, supabase, userId, showToast]);

  // ===== CSV Export =====
  const exportCsv = useCallback(() => {
    if (selectedInvoices.length === 0) return;
    const headers = [
      "תאריך",
      "ספק",
      "אסמכתא",
      'סכום לפני מע"מ',
      'סכום אחרי מע"מ',
      "סכום ששולם",
      "תאריך תשלום",
      "אמצעי תשלום",
      "אסמכתא לאמצעי תשלום",
      "הוכחת תשלום",
      'נרשם בהנה"ח',
      "הערות",
      "קישור למסמך",
    ];

    // Excel / Sheets only render a clickable hyperlink when the cell is a
    // formula, not a plain URL. Wrap the attachment URL in =HYPERLINK so the
    // exported file is actually clickable as the user expects.
    const hyperlinkFormula = (url: string): string => {
      if (!url) return "";
      const safeUrl = url.replace(/"/g, '""');
      return `=HYPERLINK("${safeUrl}","פתח")`;
    };

    // For "הוכחת תשלום" with a single proof we emit a HYPERLINK formula so
    // it's clickable in Excel; with multiple proofs we list URLs separated by
    // " + " (Excel can't put two hyperlinks in one cell).
    const proofCell = (urls: string[]): string => {
      if (urls.length === 0) return "";
      if (urls.length === 1) return hyperlinkFormula(urls[0]);
      return urls.join(" + ");
    };

    const rows = selectedInvoices.map((inv) => [
      formatDate(paperDate(inv)),
      inv.supplier_name,
      inv.invoice_number || "-",
      inv.subtotal.toString(),
      inv.total_amount.toString(),
      inv.paid_amount > 0 ? inv.paid_amount.toString() : "",
      inv.payment_dates,
      inv.payment_methods,
      inv.payment_references,
      proofCell(inv.payment_proofs),
      inv.bookkeeping_registered ? "כן" : "לא",
      inv.notes || "",
      hyperlinkFormula(inv.attachment_url || ""),
    ]);

    const BOM = "﻿";
    // HYPERLINK formulas must NOT sit inside surrounding quotes — Excel would
    // then treat them as plain text. Emit formulas verbatim and quote only the
    // regular data cells.
    const csv =
      BOM +
      [
        headers.join(","),
        ...rows.map((r) =>
          r
            .map((c) => {
              if (c.startsWith("=HYPERLINK(")) return c;
              return `"${c.replace(/"/g, '""')}"`;
            })
            .join(",")
        ),
      ].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `accounting-review-${new Date().toISOString().split("T")[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`יוצאו ${selectedInvoices.length} חשבוניות ל-CSV`, "success");
  }, [selectedInvoices, showToast]);

  // ===== Summit (סאמיט) Export =====
  // Matches Summit's own Template.xlsx exactly: sheet "Sheet1", the 17 columns
  // below in this order with these labels, the template's column widths, a
  // plain (untinted) header and a frozen header row. Columns Amazpen has no
  // data for are emitted empty rather than dropped, so the file still lines up
  // with the template. Cells are typed — a real date cell and numeric amounts,
  // not text that merely looks like them.
  const exportSummit = useCallback(async () => {
    if (selectedInvoices.length === 0) return;

    const headers = [
      "סוג תנועה",
      "אסמכתא 1",
      "אסמכתא 2",
      "מספר הקצאה",
      "ת. אסמכתא",
      "סכום",
      "חשבון חובה ראשי",
      "חשבון זכות ראשי",
      "פרטים",
      "הערות",
      "תאריך ערך",
      'סכום מע"מ',
      "ניכוי במקור",
      "מטבע",
      'סכום מט"ח',
      "כמות",
      "מספר עוסק",
    ];

    // Summit writes references and account numbers as numbers, not text.
    // Anything non-numeric (a letter in an invoice number) stays a string so it
    // survives the round trip instead of turning into NaN.
    const refCell = (value: string | null | undefined): XlsxCell => {
      const raw = (value || "").trim();
      if (!raw) return { t: "blank" };
      return /^\d+$/.test(raw) ? { t: "n", v: Number(raw) } : { t: "s", v: raw };
    };

    const textCell = (value: string | null | undefined): XlsxCell => {
      const raw = (value || "").trim();
      return raw ? { t: "s", v: raw } : { t: "blank" };
    };

    const rows: XlsxCell[][] = selectedInvoices.map((inv) => {
      const meta = supplierMeta[inv.supplier_id];
      // "ת. אסמכתא" is the date printed on the document (document_value_date,
      // falling back for older rows); "תאריך ערך" is the accounting date,
      // which for fixed expenses is deliberately the month the expense
      // belongs to rather than the date printed on the document.
      const documentDate = paperDate(inv);
      const supplierName = inv.supplier_name === "—" ? "" : inv.supplier_name;

      return [
        meta?.transactionCode != null ? { t: "n", v: meta.transactionCode } : { t: "blank" },
        refCell(inv.invoice_number),
        { t: "blank" }, // אסמכתא 2 — not tracked in Amazpen
        refCell(inv.allocation_number),
        documentDate ? { t: "d", v: documentDate } : { t: "blank" },
        { t: "money", v: Number(inv.total_amount) || 0 },
        textCell(meta?.categoryName), // חשבון חובה ראשי — the expense category
        // חשבון זכות ראשי — the supplier's account number in the bookkeeper's
        // chart of accounts. This is what Summit matches the supplier on; the
        // readable name goes to פרטים.
        refCell(meta?.accountNumber),
        textCell([supplierName, meta?.categoryName].filter(Boolean).join(" / ")),
        textCell(inv.notes),
        inv.invoice_date ? { t: "d", v: inv.invoice_date } : { t: "blank" },
        { t: "money", v: Number(inv.vat_amount) || 0 },
        { t: "blank" }, // ניכוי במקור
        { t: "blank" }, // מטבע
        { t: "blank" }, // סכום מט"ח
        { t: "blank" }, // כמות
        refCell(meta?.taxId),
      ];
    });

    await downloadXlsx(
      {
        // Summit's Template.xlsx names the sheet "Sheet1".
        name: "Sheet1",
        header: headers,
        rows,
        columnWidths: [
          16, 13.109375, 13, 17.88671875, 14.5546875, 7.6640625, 26, 13, 9.5546875, 13, 16, 15,
          19.88671875, 7.6640625, 15, 7.6640625, 16,
        ],
      },
      `summit-${new Date().toISOString().split("T")[0]}.xlsx`,
    );

    // Surface rows that would land in Summit with an empty required column, so
    // the user fixes the supplier record instead of discovering it on import.
    const missingCode = selectedInvoices.filter(
      (inv) => supplierMeta[inv.supplier_id]?.transactionCode == null,
    ).length;
    const missingAccount = selectedInvoices.filter(
      (inv) => !supplierMeta[inv.supplier_id]?.accountNumber,
    ).length;

    showToast(`יוצאו ${selectedInvoices.length} חשבוניות לסאמיט`, "success");
    if (missingCode > 0 || missingAccount > 0) {
      const parts: string[] = [];
      if (missingCode > 0) parts.push(`${missingCode} ללא סוג תנועה`);
      if (missingAccount > 0) parts.push(`${missingAccount} ללא מספר חשבון`);
      showToast(`שים לב - ${parts.join(", ")}. יש להשלים בדף הספק.`, "warning");
    }
  }, [selectedInvoices, supplierMeta, showToast]);

  // ===== Download documents =====
  const downloadDocuments = useCallback(async () => {
    const withAttachments = selectedInvoices.filter((i) => i.attachment_url);
    if (withAttachments.length === 0) {
      showToast("אין מסמכים מצורפים לחשבוניות שנבחרו", "error");
      return;
    }

    // Download as ZIP (even single file — consistent behavior)
    try {
      const JSZip = (await import("jszip")).default;
      const zip = new JSZip();

      showToast(`מכין ${withAttachments.length} מסמכים להורדה...`, "info");

      // Sanitize names so Windows / macOS / Linux can all extract the zip.
      // Windows blocks: \ / : * ? " < > | and trailing dots/spaces.
      // Hebrew gershayim (״ U+05F4 and " U+0022) are common in supplier names
      // and break Windows extraction silently with "parameter is incorrect".
      const sanitizeFileName = (name: string): string =>
        name
          .replace(/["׳״'`]/g, "") // strip all quote variants
          .replace(/[\\/:*?<>|\x00-\x1f]/g, "_") // illegal chars → underscore
          .replace(/\s+/g, " ")
          .replace(/\.+$/, "") // no trailing dot
          .trim()
          .slice(0, 120); // keep total path < 240, leave room for ext + dir

      // Pull the real extension from the URL path, ignoring query strings AND
      // intermediate dots (e.g. "15.02.26" date in the path → '26' was being
      // treated as the extension and Windows refused the file).
      const extractExt = (url: string): string => {
        try {
          const path = new URL(url).pathname;
          const m = path.match(/\.(pdf|jpe?g|png|gif|webp|tiff?|heic|bmp)$/i);
          return m ? m[1].toLowerCase() : "pdf";
        } catch {
          const m = url.split("?")[0].match(/\.(pdf|jpe?g|png|gif|webp|tiff?|heic|bmp)$/i);
          return m ? m[1].toLowerCase() : "pdf";
        }
      };

      // Track filenames inside the zip and append a counter on collision so we
      // never silently overwrite (two invoices with the same number from the
      // same supplier on the same day used to produce one entry).
      const usedNames = new Set<string>();
      const uniqueName = (base: string, ext: string): string => {
        let candidate = `${base}.${ext}`;
        let n = 2;
        while (usedNames.has(candidate)) {
          candidate = `${base}_(${n}).${ext}`;
          n++;
        }
        usedNames.add(candidate);
        return candidate;
      };

      // Track entries so we can also write a UTF-8 BOM index CSV for Excel.
      const indexRows: { filename: string; supplier: string; invoiceNumber: string; date: string }[] = [];

      let successCount = 0;
      await Promise.all(
        withAttachments.map(async (inv, idx) => {
          try {
            const res = await fetch(inv.attachment_url!);
            if (!res.ok) return;
            const blob = await res.blob();
            const ext = extractExt(inv.attachment_url!);
            const supplier = sanitizeFileName(inv.supplier_name || "ספק");
            const docNum = sanitizeFileName(String(inv.invoice_number || idx));
            const date = sanitizeFileName(formatDate(paperDate(inv)));
            const base = `${supplier}_${docNum}_${date}`;
            const filename = uniqueName(base, ext);
            // unicodePath option writes a UTF-8 path entry alongside the
            // legacy CP-437 name, which is the official ZIP solution for
            // non-ASCII filenames (Hebrew, Arabic, etc.) and is what makes
            // Windows Explorer / 7-Zip / macOS Archive Utility extract
            // correctly without "parameter is incorrect".
            zip.file(filename, blob);
            indexRows.push({
              filename,
              supplier: inv.supplier_name || "",
              invoiceNumber: String(inv.invoice_number || ""),
              date: formatDate(paperDate(inv)) || "",
            });
            successCount++;
          } catch {
            // Skip failed downloads
          }
        })
      );

      if (successCount === 0) {
        showToast("לא הצלחנו להוריד את המסמכים", "error");
        return;
      }

      // Add a UTF-8 BOM CSV index so Excel opens it with Hebrew intact.
      const csvEscape = (v: string): string => {
        if (/[",\n\r]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
        return v;
      };
      const csvLines = [
        ["שם קובץ", "ספק", "מספר חשבונית", "תאריך"].map(csvEscape).join(","),
        ...indexRows.map((r) =>
          [r.filename, r.supplier, r.invoiceNumber, r.date].map(csvEscape).join(","),
        ),
      ];
      const BOM = "﻿";
      zip.file("_index.csv", BOM + csvLines.join("\r\n"));

      // JSZip writes filenames as UTF-8 with bit 11 set in the general-purpose
      // flag, which is the official Unicode-in-zip mechanism. Modern Windows
      // (10+), 7-Zip, WinRAR and macOS Archive Utility honor it. Combined with
      // the sanitization above (which already strips Hebrew gershayim and
      // Windows-illegal chars), Hebrew supplier names extract correctly on all
      // platforms.
      const content = await zip.generateAsync({
        type: "blob",
        platform: "UNIX", // UNIX platform marker keeps Windows extractors from falling back to CP-437
      });
      const url = URL.createObjectURL(content);
      const a = document.createElement("a");
      a.href = url;
      a.download = `invoices-${new Date().toISOString().split("T")[0]}.zip`;
      a.click();
      URL.revokeObjectURL(url);
      showToast(`הורדו ${successCount} מסמכים בקובץ ZIP`, "success");
    } catch {
      // Fallback: open each in a new tab
      withAttachments.forEach((inv) => window.open(inv.attachment_url!, "_blank"));
      showToast("לא הצלחנו ליצור ZIP, נפתחו בכרטיסיות חדשות", "info");
    }
  }, [selectedInvoices, showToast]);

  // ===== Render =====

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="animate-spin w-8 h-8 text-white/40" />
      </div>
    );
  }

  if (!isAdmin) {
    return (
      <div className="flex items-center justify-center h-full text-white/60">
        אין לך הרשאה לצפות בדף זה
      </div>
    );
  }

  return (
    <div className="flex flex-row-reverse overflow-hidden" style={{ height: "calc(100vh - 70px)" }}>
      {/* ===== Main Content ===== */}
      <div className="flex-1 flex flex-col overflow-hidden p-4 gap-4">
        {/* Actions + Date Range */}
        <div className="flex items-center justify-between gap-4 flex-shrink-0">
          {selectedIds.size > 0 ? (
            <div className="flex items-center gap-3 flex-wrap">
              <span className="text-sm font-medium text-white/70 bg-white/5 px-3 py-1.5 rounded-md border border-white/10 inline-flex items-center gap-2">
                <span>{selectedIds.size} נבחרו</span>
                <span className="text-white/30">·</span>
                <span className="text-white/60">לפני מע&quot;מ:</span>
                <span className="font-bold text-white ltr-num">
                  {formatCurrency(selectedInvoices.reduce((sum, i) => sum + (Number(i.subtotal) || 0), 0))}
                </span>
                <span className="text-white/30">·</span>
                <span className="text-white/60">כולל מע&quot;מ:</span>
                <span className="font-bold text-white ltr-num">
                  {formatCurrency(selectedInvoices.reduce((sum, i) => sum + (Number(i.total_amount) || 0), 0))}
                </span>
              </span>
              <Button
                className="inline-flex items-center gap-2 h-9 px-4 rounded-md border border-green-500/30 bg-green-500/10 text-sm font-medium text-green-400 hover:bg-green-500/20 hover:border-green-500/40 transition-colors"
                onClick={bulkApprove}
              >
                <CheckCheck className="w-4 h-4" />
                סמן כנרשמו
              </Button>
              <Button
                className="inline-flex items-center gap-2 h-9 px-4 rounded-md border border-white/20 bg-white/5 text-sm font-medium text-white/90 hover:bg-white/10 hover:border-white/30 transition-colors"
                onClick={exportCsv}
              >
                <FileSpreadsheet className="w-4 h-4" />
                ייצא CSV
              </Button>
              <Button
                className="inline-flex items-center gap-2 h-9 px-4 rounded-md border border-[#4C9AFF]/40 bg-[#4C9AFF]/10 text-sm font-medium text-[#4C9AFF] hover:bg-[#4C9AFF]/20 hover:border-[#4C9AFF]/60 transition-colors"
                onClick={exportSummit}
                title="ייצוא קובץ אקסל בפורמט הייבוא של סאמיט"
              >
                <FileSpreadsheet className="w-4 h-4" />
                ייצוא לסאמיט
              </Button>
              <Button
                className="inline-flex items-center gap-2 h-9 px-4 rounded-md border border-white/20 bg-white/5 text-sm font-medium text-white/90 hover:bg-white/10 hover:border-white/30 transition-colors"
                onClick={downloadDocuments}
              >
                <Download className="w-4 h-4" />
                הורד מסמכים
              </Button>
            </div>
          ) : (
            <div />
          )}
          <div className="flex items-center gap-2">
            <Button
              type="button"
              onClick={() => setShowAllDates((v) => !v)}
              className={`inline-flex items-center h-9 px-3 rounded-md border text-sm font-medium transition-colors ${
                showAllDates
                  ? "border-[#4C9AFF]/60 bg-[#4C9AFF]/15 text-[#4C9AFF] hover:bg-[#4C9AFF]/25"
                  : "border-white/20 bg-white/5 text-white/90 hover:bg-white/10 hover:border-white/30"
              }`}
              title={showAllDates ? "מציג את כל התאריכים - לחץ כדי לחזור לסינון חודש" : "הצג את כל החשבוניות ללא סינון חודש"}
            >
              {showAllDates ? "כל התאריכים ✓" : "הצג הכל"}
            </Button>
            <div className={dateFilterDisabled ? "opacity-50 pointer-events-none" : ""}>
              <DateRangePicker dateRange={dateRange} onChange={setDateRange} />
            </div>
          </div>
        </div>
        {dateFilterDisabled && (
          <div className="flex-shrink-0 text-xs text-white/60 bg-[#4C9AFF]/10 border border-[#4C9AFF]/30 rounded-md px-3 py-1.5">
            {showAllDates
              ? "מציג את כל החשבוניות - ללא סינון חודשים"
              : "חיפוש לפי אסמכתא פעיל - סינון החודש הושבת באופן זמני"}
          </div>
        )}

        {/* Filters */}
        {selectedBusinessId && (invoices.length > 0 || filterReference || showAllDates) && (
          <div className="flex items-center gap-3 flex-shrink-0 flex-wrap">
            {/* Supplier filter */}
            <Select value={filterSupplier || "__all__"} onValueChange={(v) => setFilterSupplier(v === "__all__" ? "" : v)}>
              <SelectTrigger className="h-9 min-w-[160px] border-white/20 bg-white/5 text-sm text-white/90">
                <SelectValue placeholder="כל הספקים" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">כל הספקים</SelectItem>
                {uniqueSuppliers.map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {filterSupplier && filterSupplier !== "__all__" && (
              <button
                className="text-white/40 hover:text-white/70 transition-colors -ms-2"
                onClick={() => setFilterSupplier("")}
              >
                <X className="w-4 h-4" />
              </button>
            )}

            {/* Reference number filter */}
            <div className="relative">
              <Search className="absolute start-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-white/40 pointer-events-none" />
              <input
                type="text"
                placeholder="חיפוש אסמכתא..."
                value={filterReference}
                onChange={(e) => setFilterReference(e.target.value)}
                className="h-9 ps-8 pe-3 w-[160px] rounded-md border border-white/20 bg-white/5 text-sm text-white/90 placeholder:text-white/40 outline-none focus:border-white/40 transition-colors"
              />
              {filterReference && (
                <button
                  className="absolute end-2 top-1/2 -translate-y-1/2 text-white/40 hover:text-white/70 transition-colors"
                  onClick={() => setFilterReference("")}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {/* Accounting status filter */}
            <Select value={filterAccounting} onValueChange={setFilterAccounting}>
              <SelectTrigger className="h-9 min-w-[140px] border-white/20 bg-white/5 text-sm text-white/90">
                <SelectValue placeholder='נרשם בהנה"ח' />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">הכל</SelectItem>
                <SelectItem value="yes">נרשם - כן</SelectItem>
                <SelectItem value="no">נרשם - לא</SelectItem>
              </SelectContent>
            </Select>

            {/* Active filters count */}
            {(filterSupplier || filterReference || filterAccounting !== "all") && (
              <button
                className="text-xs text-white/50 hover:text-white/80 underline transition-colors"
                onClick={() => {
                  setFilterSupplier("");
                  setFilterReference("");
                  setFilterAccounting("all");
                }}
              >
                נקה סינון
              </button>
            )}

            {filteredInvoices.length !== invoices.length && (
              <span className="text-xs text-white/40">
                מציג {filteredInvoices.length} מתוך {invoices.length}
              </span>
            )}
          </div>
        )}

        {/* Invoice Table */}
        <div className="flex-1 min-h-0 overflow-auto border border-white/10 rounded-lg">
          {!selectedBusinessId ? (
            <div className="flex items-center justify-center h-full text-white/40">
              בחר עסק מהרשימה
            </div>
          ) : isLoadingInvoices ? (
            <div className="flex items-center justify-center h-full">
              <Loader2 className="animate-spin w-6 h-6 text-white/40" />
            </div>
          ) : filteredInvoices.length === 0 ? (
            <div className="flex items-center justify-center h-full text-white/40">
              {invoices.length === 0 ? "אין חשבוניות בטווח התאריכים שנבחר" : "אין תוצאות לסינון שנבחר"}
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow className="border-b border-white/20 sticky top-0 bg-[#0F1535] z-10">
                  <TableHead className="w-10 text-center">
                    <Checkbox
                      checked={
                        selectedIds.size === filteredInvoices.length &&
                        filteredInvoices.length > 0
                      }
                      onCheckedChange={toggleSelectAll}
                    />
                  </TableHead>
                  <TableHead
                    className="text-center cursor-pointer select-none"
                    onClick={() => setSortAsc((prev) => !prev)}
                  >
                    <span className="inline-flex items-center gap-1">
                      תאריך
                      <ArrowUpDown className="w-4 h-4" />
                    </span>
                  </TableHead>
                  <TableHead className="text-center">ספק</TableHead>
                  <TableHead className="text-center">אסמכתא</TableHead>
                  <TableHead className="text-center">
                    סכום לפני מע&quot;מ
                  </TableHead>
                  <TableHead className="text-center">
                    סכום אחרי מע&quot;מ
                  </TableHead>
                  <TableHead className="text-center">
                    נרשם בהנה&quot;ח
                  </TableHead>
                  <TableHead className="w-10"></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredInvoices.map((inv) => (
                  <TableRow
                    key={inv.id}
                    className="border-b border-white/5 hover:bg-white/5 transition-colors cursor-pointer"
                    onClick={() => setDetailInvoice(inv)}
                  >
                    <TableCell
                      className="text-center"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Checkbox
                        checked={selectedIds.has(inv.id)}
                        onCheckedChange={() => toggleSelect(inv.id)}
                      />
                    </TableCell>
                    <TableCell className="text-center font-medium">
                      {formatDate(paperDate(inv))}
                    </TableCell>
                    <TableCell className="text-center">
                      {inv.supplier_name}
                    </TableCell>
                    <TableCell className="text-center">
                      {inv.invoice_number || "-"}
                    </TableCell>
                    <TableCell className="text-center">
                      {formatCurrency(inv.subtotal)}
                    </TableCell>
                    <TableCell className="text-center">
                      {formatCurrency(inv.total_amount)}
                    </TableCell>
                    <TableCell
                      className="text-center"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        className={`px-3 py-1 rounded text-sm font-medium transition-colors ${
                          inv.bookkeeping_registered
                            ? "bg-green-500/20 text-green-400 hover:bg-green-500/30"
                            : "bg-white/10 text-white/60 hover:bg-white/20"
                        }`}
                        onClick={() => toggleApproval(inv)}
                      >
                        {inv.bookkeeping_registered ? "כן" : "לא"}
                      </button>
                    </TableCell>
                    <TableCell className="text-center">
                      {inv.attachment_url && (
                        <Eye className="w-4 h-4 text-white/40 mx-auto" />
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </div>

        {/* Summary row */}
        {filteredInvoices.length > 0 && (
          <div className="flex items-center justify-between px-4 py-2.5 border border-white/10 rounded-lg text-sm text-white/80 flex-shrink-0">
            <span>כמות תנועות: <span className="font-bold text-white ltr-num">{filteredInvoices.length}</span></span>
            <span>סכום כולל מע&quot;מ: <span className="font-bold text-white ltr-num">{formatCurrency(filteredInvoices.reduce((sum, i) => sum + i.total_amount, 0))}</span></span>
          </div>
        )}
      </div>

      {/* ===== Business Sidebar (right in RTL) ===== */}
      <div className="w-[250px] flex-shrink-0 border-e border-white/10 flex flex-col overflow-hidden">
        <div className="text-center font-bold text-lg p-4 border-b border-white/10">
          בחירת עסק
        </div>
        <div className="flex-1 overflow-auto">
          {businesses.map((biz) => (
            <button
              key={biz.id}
              className={`w-full flex items-center gap-2.5 py-3 px-4 transition-colors text-sm ${
                selectedBusinessId === biz.id
                  ? "bg-primary text-white"
                  : "hover:bg-white/5 text-white/80"
              }`}
              onClick={() => setSelectedBusinessId(biz.id)}
            >
              {biz.logo_url ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={biz.logo_url}
                  alt=""
                  className="w-7 h-7 rounded-full object-cover flex-shrink-0"
                />
              ) : (
                <div className="w-7 h-7 rounded-full bg-white/10 flex items-center justify-center flex-shrink-0 text-xs font-bold">
                  {biz.name.charAt(0)}
                </div>
              )}
              <span className="truncate">{biz.name}</span>
            </button>
          ))}
        </div>
      </div>

      {/* ===== Detail Panel (slide-over from right in RTL) ===== */}
      {detailInvoice && (
        <div className="fixed inset-0 z-[2000] flex">
          {/* Backdrop */}
          <div
            className="absolute inset-0 bg-black/60"
            onClick={() => setDetailInvoice(null)}
          />
          {/* Panel */}
          <div className="relative me-auto w-full max-w-xl bg-[#0F1535] border-e border-white/10 h-full overflow-auto p-6 flex flex-col gap-4">
            <div className="flex items-center justify-between">
              <h2 className="text-xl font-bold">פרטי חשבונית</h2>
              <Button
                className="h-8 w-8 rounded-md text-white/60 hover:text-white hover:bg-white/10 transition-colors flex items-center justify-center"
                onClick={() => setDetailInvoice(null)}
              >
                ✕
              </Button>
            </div>

            <div className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <span className="text-white/50">ספק</span>
                <p className="font-medium">{detailInvoice.supplier_name}</p>
              </div>
              <div>
                <span className="text-white/50">תאריך</span>
                <p className="font-medium">
                  {formatDate(paperDate(detailInvoice))}
                </p>
              </div>
              <div>
                <span className="text-white/50">אסמכתא</span>
                <p className="font-medium">
                  {detailInvoice.invoice_number || "-"}
                </p>
              </div>
              <div>
                <span className="text-white/50">סכום לפני מע&quot;מ</span>
                <p className="font-medium">
                  {formatCurrency(detailInvoice.subtotal)}
                </p>
              </div>
              <div>
                <span className="text-white/50">מע&quot;מ</span>
                <p className="font-medium">
                  {detailInvoice.vat_amount != null
                    ? formatCurrency(detailInvoice.vat_amount)
                    : "-"}
                </p>
              </div>
              <div>
                <span className="text-white/50">סכום אחרי מע&quot;מ</span>
                <p className="font-medium">
                  {formatCurrency(detailInvoice.total_amount)}
                </p>
              </div>
              <div>
                <span className="text-white/50">סטטוס הנה&quot;ח</span>
                <p
                  className={`font-medium ${detailInvoice.bookkeeping_registered ? "text-green-400" : "text-white/60"}`}
                >
                  {detailInvoice.bookkeeping_registered ? "נרשם" : "לא נרשם"}
                </p>
              </div>
              <div>
                <span className="text-white/50">סכום ששולם</span>
                <p className="font-medium">
                  {detailInvoice.paid_amount > 0
                    ? formatCurrency(detailInvoice.paid_amount)
                    : "—"}
                </p>
              </div>
              <div>
                <span className="text-white/50">תאריך תשלום</span>
                <p className="font-medium">
                  {detailInvoice.payment_dates || "—"}
                </p>
              </div>
              <div>
                <span className="text-white/50">אמצעי תשלום</span>
                <p className="font-medium">
                  {detailInvoice.payment_methods || "—"}
                </p>
              </div>
              <div>
                <span className="text-white/50">אסמכתא תשלום</span>
                <p className="font-medium">
                  {detailInvoice.payment_references || "—"}
                </p>
              </div>
              <div className="col-span-2">
                <span className="text-white/50">הוכחת תשלום</span>
                <div className="font-medium flex flex-wrap gap-2 mt-1">
                  {detailInvoice.payment_proofs.length > 0 ? (
                    detailInvoice.payment_proofs.map((url, i) => (
                      <a
                        key={url}
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[#4C9AFF] hover:underline text-xs px-2 py-1 rounded bg-[#4C9AFF]/10 border border-[#4C9AFF]/30"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        {detailInvoice.payment_proofs.length > 1 ? `הוכחה ${i + 1}` : "פתח הוכחה"}
                      </a>
                    ))
                  ) : (
                    <span className="text-white/40">—</span>
                  )}
                </div>
              </div>
            </div>

            {detailInvoice.notes && (
              <div>
                <span className="text-sm text-white/50">הערות</span>
                <p className="text-sm mt-1 p-3 bg-white/5 rounded-lg">
                  {detailInvoice.notes}
                </p>
              </div>
            )}

            {detailInvoice.clarification_reason && (
              <div>
                <span className="text-sm text-white/50">סיבת בירור</span>
                <p className="text-sm mt-1 p-3 bg-yellow-500/10 rounded-lg text-yellow-300">
                  {detailInvoice.clarification_reason}
                </p>
              </div>
            )}

            {/* Document Viewer */}
            {detailInvoice.attachment_url ? (
              <div className="flex-1 min-h-[400px] border border-white/10 rounded-lg overflow-hidden">
                <DocumentViewer imageUrl={detailInvoice.attachment_url} />
              </div>
            ) : (
              <div className="flex items-center justify-center h-48 border border-white/10 rounded-lg text-white/30">
                אין מסמך מצורף
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
