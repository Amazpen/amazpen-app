"use client";

import { useState, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import { useDashboard } from "../layout";
import { createClient } from "@/lib/supabase/client";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { CashflowHelpButton } from "@/components/onboarding/CashflowHelpButton";
import { DatePickerField } from "@/components/ui/date-picker-field";
import { useMultiTableRealtime } from "@/hooks/useRealtimeSubscription";
import { usePersistedState } from "@/hooks/usePersistedState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { calculateSettledIncome, type SettledIncome } from "@/lib/cashflow/settlement";
import { applyIncomeOverrides, buildOverrideMap } from "@/lib/cashflow/overrides";
import type { PaymentMethodType, CashflowSettings } from "@/types";

// ============================================================================
// TYPES
// ============================================================================
interface DayData {
  date: string; // YYYY-MM-DD
  incomeItems: SettledIncome[];
  expenseItems: ExpenseItem[];
  totalIncome: number;
  totalExpenses: number;
  dailyDiff: number;
  cumulative: number;
}

interface ExpenseItem {
  id: string;
  supplier_name: string;
  amount: number;
  payment_method: string;
  due_date: string;
}

interface MonthGroup {
  key: string; // YYYY-MM
  label: string;
  days: DayData[];
  totalIncome: number;
  totalExpenses: number;
  totalDiff: number;
  endCumulative: number;
}

// ============================================================================
// CONSTANTS
// ============================================================================
const hebrewMonths = ["ינואר", "פברואר", "מרץ", "אפריל", "מאי", "יוני", "יולי", "אוגוסט", "ספטמבר", "אוקטובר", "נובמבר", "דצמבר"];

const paymentMethodNames: Record<string, string> = {
  bank_transfer: "העברה בנקאית",
  cash: "מזומן",
  check: "צ׳ק",
  bit: "ביט",
  paybox: "פייבוקס",
  credit_card: "כרטיס אשראי",
  other: "אחר",
  credit_companies: "חברות הקפה",
  standing_order: "הוראת קבע",
};

// ============================================================================
// FORMAT FUNCTIONS
// ============================================================================
const formatCurrencyFull = (amount: number) => {
  const isNegative = amount < 0;
  const absAmount = Math.abs(amount);
  const formatted = `₪${Math.round(absAmount).toLocaleString("he-IL")}`;
  return isNegative ? `\u200E-${formatted}` : formatted;
};

const formatLocalDate = (date: Date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const formatDisplayDate = (dateStr: string) => {
  const d = new Date(dateStr + "T00:00:00");
  return d.toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit", year: "numeric" });
};

const formatDayLabel = (dateStr: string) => {
  const d = new Date(dateStr + "T00:00:00");
  const dayNames = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
  return `${dayNames[d.getDay()]} ${d.toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit" })}`;
};

// ============================================================================
// MAIN COMPONENT
// ============================================================================
export default function CashFlowPage() {
  const { selectedBusinesses, isAdmin } = useDashboard();
  const router = useRouter();
  const supabase = createClient();

  // David #13: cashflow is now opened to all customers as a public beta —
  // the admin-only gate was removed in favour of a "גרסת בטא" badge at
  // the top of the page so users know not to fully trust the numbers yet.
  // Keeping isAdmin import live since other branches reference it.
  void isAdmin;
  void router;

  // Persisted state
  const [savedEndDate, setSavedEndDate] = usePersistedState<string | null>("cashflow:endDate", null);

  // Data
  const [settings, setSettings] = useState<CashflowSettings | null>(null);
  const [monthGroups, setMonthGroups] = useState<MonthGroup[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [refreshTrigger, setRefreshTrigger] = useState(0);

  // Opening balance edit
  const [editingBalance, setEditingBalance] = useState(false);
  const [balanceInput, setBalanceInput] = useState("");
  const [balanceDateInput, setBalanceDateInput] = useState("");

  // Override modal
  const [overrideItem, setOverrideItem] = useState<{ date: string; item: SettledIncome } | null>(null);
  const [overrideAmount, setOverrideAmount] = useState("");
  const [overrideNote, setOverrideNote] = useState("");

  // Drill-down state
  const [expandedMonths, setExpandedMonths] = useState<string[]>([]);
  const [expandedDays, setExpandedDays] = useState<string[]>([]);
  // Per-payment-method group expansion within an expanded day. Key:
  // "YYYY-MM-DD|payment_method_id" — needed because a single payment-method
  // collapse can contain dozens of rows (e.g. credit-card settlement of two
  // weeks' worth of daily entries).
  const [expandedGroups, setExpandedGroups] = useState<string[]>([]);
  // Track whether we've auto-expanded the current month yet (do it once per
  // session — re-expanding on every refresh would fight the user's clicks).
  const [didAutoExpandCurrentMonth, setDidAutoExpandCurrentMonth] = useState(false);

  // Date range
  const [endDate, setEndDate] = useState<Date>(() => {
    // Default: 3 months from now
    const d = new Date();
    d.setMonth(d.getMonth() + 3);
    return d;
  });

  // Start of the DISPLAYED range. null = default (opening date / current month
  // forward, per David #13). The date-range picker can move this backwards so
  // the user can review past months (e.g. April). Intentionally NOT persisted:
  // a saved start would silently freeze the view on an old month — the exact
  // "stuck on March" bug the savedEndDate stale-guard already fights.
  const [viewStart, setViewStart] = useState<Date | null>(null);

  // Initialize from persisted — but ignore stale saved end-dates that fall
  // before today + 1 month (David: "the cashflow is stuck on March even
  // though we're at the end of April"). The persisted value silently froze
  // the view to the date the user had saved months earlier.
  useEffect(() => {
    if (savedEndDate) {
      const saved = new Date(savedEndDate);
      const minAcceptable = new Date();
      minAcceptable.setMonth(minAcceptable.getMonth() + 1);
      if (saved.getTime() >= minAcceptable.getTime()) {
        setEndDate(saved);
      } else {
        // Stale → reset to today + 3 months and overwrite the persisted value
        const fresh = new Date();
        fresh.setMonth(fresh.getMonth() + 3);
        setEndDate(fresh);
        setSavedEndDate(fresh.toISOString());
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Realtime
  const handleRealtimeChange = useCallback(() => {
    setRefreshTrigger((prev) => prev + 1);
  }, []);

  useMultiTableRealtime(
    ["daily_entries", "daily_payment_breakdown", "payment_splits", "payments", "cashflow_settings", "cashflow_income_overrides", "payment_method_types"],
    handleRealtimeChange,
    selectedBusinesses.length > 0
  );

  // ============================================================================
  // DATA FETCHING
  // ============================================================================
  useEffect(() => {
    if (selectedBusinesses.length === 0) {
      setIsLoading(false);
      setMonthGroups([]);
      return;
    }

    const fetchData = async () => {
      setIsLoading(true);
      const businessId = selectedBusinesses[0];

      try {
        // 1. Fetch settings
        const { data: settingsData } = await supabase
          .from("cashflow_settings")
          .select("*")
          .eq("business_id", businessId)
          .maybeSingle();

        setSettings(settingsData);

        const openingBalance = settingsData?.opening_balance ? Number(settingsData.opening_balance) : 0;
        // Default opening date: first of the CURRENT month. David #13:
        // "התזרים יציג מהחודש הנוכחי קדימה, לא מפברואר" — the previous
        // 3-month lookback meant the page opened on stale historical data
        // for users who hadn't pinned a balance date themselves. The
        // history-back button still lets them step backwards manually.
        const defaultOpeningDate = (() => {
          const d = new Date();
          d.setDate(1);
          return formatLocalDate(d);
        })();
        const openingDate = settingsData?.opening_date ? String(settingsData.opening_date).substring(0, 10) : defaultOpeningDate;
        const endDateStr = formatLocalDate(endDate);

        // Lower bound of the DISPLAYED range. Defaults to the opening date but
        // the date-range picker can move it backwards (viewStart) so the user
        // can review past months. Clamp so it never falls after the end date —
        // that was the original bug: picking an earlier month set only the end,
        // which landed before the opening date and produced a zero-length day
        // loop, blanking the whole table.
        let displayStartStr = viewStart ? formatLocalDate(viewStart) : openingDate;
        if (displayStartStr > endDateStr) displayStartStr = endDateStr;

        // We need to fetch income entries from BEFORE the display start too,
        // because settlement rules may push their settlement date into our range.
        // custom_periods allows a settlement up to 6 months after the entry month
        // (MONTH_OFFSET_OPTIONS in PaymentMethodSettlementEditor) and net_120 lands
        // ~5 months later, so look back 7 months. A 2-month lookback silently
        // dropped e.g. 10bis entries of Jul 26-31 settling on Oct 15 (offset 3).
        const lookbackDate = new Date(displayStartStr + "T00:00:00");
        lookbackDate.setDate(1);
        lookbackDate.setMonth(lookbackDate.getMonth() - 7);
        const lookbackStr = formatLocalDate(lookbackDate);

        // 2. Parallel queries
        const [pmResult, paymentBreakdownResult, splitsResult, overridesResult, retainersResult, dailyEntriesResult, laborInvoicesResult] = await Promise.all([
          supabase
            .from("payment_method_types")
            .select("*")
            .eq("business_id", businessId)
            .eq("is_active", true)
            .order("display_order"),
          supabase
            .from("daily_payment_breakdown")
            .select("amount, payment_method_id, daily_entries!inner(entry_date, business_id)")
            .eq("daily_entries.business_id", businessId)
            .gte("daily_entries.entry_date", lookbackStr)
            .lte("daily_entries.entry_date", endDateStr),
          supabase
            .from("payment_splits")
            .select("id, amount, payment_method, due_date, payments!inner(business_id, supplier_id, deleted_at, suppliers(name))")
            .eq("payments.business_id", businessId)
            .is("payments.deleted_at", null)
            .gte("due_date", displayStartStr)
            .lte("due_date", endDateStr),
          supabase
            .from("cashflow_income_overrides")
            .select("*")
            .eq("business_id", businessId)
            .gte("settlement_date", displayStartStr)
            .lte("settlement_date", endDateStr),
          // Fetch active retainers for income forecast (#36)
          supabase
            .from("customers")
            .select("id, contact_name, business_name, retainer_amount, retainer_day_of_month, retainer_type, retainer_start_date, retainer_end_date, retainer_status, is_foreign")
            .eq("business_id", businessId)
            .eq("retainer_status", "active")
            .is("deleted_at", null),
          // Fetch daily entries as fallback when no payment breakdown exists
          supabase
            .from("daily_entries")
            .select("entry_date, total_register")
            .eq("business_id", businessId)
            .is("deleted_at", null)
            .gte("entry_date", lookbackStr)
            .lte("entry_date", endDateStr),
          // Pending employee-cost month-close invoices (#labor). The close flow
          // creates pending `invoices` with NO payment_split, so the
          // payment_splits-based forecast below can't see them. Surface them as
          // expenses on their (user-set) due_date. The embedded payment_invoice_links
          // let us skip any already covered by a real payment (avoid double-count)
          // without a second round-trip.
          supabase
            .from("invoices")
            .select("id, total_amount, due_date, supplier:suppliers(name), payment_invoice_links(invoice_id)")
            .eq("business_id", businessId)
            .not("labor_close_id", "is", null)
            .is("deleted_at", null)
            .neq("status", "cancelled")
            .gte("due_date", displayStartStr)
            .lte("due_date", endDateStr),
        ]);

        const paymentMethods = (pmResult.data || []) as PaymentMethodType[];
        const pmNameMap: Record<string, string> = {};
        paymentMethods.forEach((t) => { pmNameMap[t.id] = t.name; });

        // Build retainer forecast map (#36)
        const retainers = retainersResult.data || [];
        // Fetch business VAT rate + type for retainer calculation
        const { data: bizData } = await supabase.from("businesses").select("vat_percentage, business_type").eq("id", businessId).maybeSingle();
        const bizVatRate = Number(bizData?.vat_percentage) || 0.18;
        const isServicesBiz = bizData?.business_type === "services";

        // Customer-payment dedup + per-customer display (#36):
        //  - paidRetainerMonths: suppress the retainer FORECAST for a month
        //    once it's actually paid (the payment is bridged into daily_entries,
        //    so showing the forecast too would double-count).
        //  - customerPaymentsByDate: for services businesses, surface each paid
        //    payment in the cashflow BY CUSTOMER NAME (gross, incl. VAT) instead
        //    of the generic "הכנסה יומית (קופה)" total_register fallback.
        //  - paidGrossByDate: gross paid per date, subtracted from the
        //    total_register fallback so the bridged amount isn't counted twice.
        const paidRetainerMonths = new Set<string>(); // `${customer_id}|YYYY-MM`
        const customerPaymentsByDate = new Map<string, Array<{ name: string; amount: number }>>();
        const paidGrossByDate = new Map<string, number>(); // dateStr → gross sum
        {
          const { data: paidData } = await supabase
            .from("customer_payments")
            .select("customer_id, payment_date, amount, customers!inner(business_id, contact_name, business_name, is_foreign)")
            .eq("customers.business_id", businessId)
            .is("deleted_at", null);
          for (const p of (paidData || []) as Array<Record<string, unknown>>) {
            // payment_date is a timestamptz; daily_entries.entry_date is a DATE
            // derived server-side from payment_date::date. Key off the LOCAL
            // calendar date (not the UTC substring) so day/month keys line up
            // with entry_date and the day loop — otherwise a 21:00Z payment
            // keys one day earlier than its bridged entry and double-counts
            // (the per-date subtraction misses, leaving both the per-customer
            // line and the generic "הכנסה יומית (קופה)" fallback).
            const localDate = formatLocalDate(new Date(String(p.payment_date)));
            const ym = localDate.substring(0, 7);
            paidRetainerMonths.add(`${p.customer_id as string}|${ym}`);
            if (!isServicesBiz) continue;
            const cust = p.customers as Record<string, unknown>;
            const isForeign = cust?.is_foreign as boolean;
            const gross = (Number(p.amount) || 0) * (isForeign ? 1 : 1 + bizVatRate);
            if (gross <= 0) continue;
            const dateStr = localDate;
            const contactName = (cust?.contact_name as string) || "";
            const businessName = (cust?.business_name as string) || "";
            const customerLabel = contactName
              ? (businessName && businessName !== contactName ? `${contactName} / ${businessName}` : contactName)
              : (businessName || "לקוח");
            const vatNote = isForeign ? "" : ' (כולל מע"מ)';
            const existing = customerPaymentsByDate.get(dateStr) || [];
            existing.push({ name: `תקבול - ${customerLabel}${vatNote}`, amount: gross });
            customerPaymentsByDate.set(dateStr, existing);
            paidGrossByDate.set(dateStr, (paidGrossByDate.get(dateStr) || 0) + gross);
          }
        }

        const retainerByDate = new Map<string, Array<{ name: string; amount: number }>>();
        for (const ret of retainers as Array<Record<string, unknown>>) {
          const dayOfMonth = Number(ret.retainer_day_of_month) || 1;
          const amount = Number(ret.retainer_amount) || 0;
          if (amount <= 0) continue;
          const isForeign = ret.is_foreign as boolean;
          const netAmount = isForeign ? amount : amount * (1 + bizVatRate);
          const startDate = ret.retainer_start_date ? String(ret.retainer_start_date).substring(0, 10) : null;
          const endRetDate = ret.retainer_end_date ? String(ret.retainer_end_date).substring(0, 10) : null;
          const contactName = (ret.contact_name as string) || "";
          const businessName = (ret.business_name as string) || "";
          const customerLabel = contactName
            ? (businessName && businessName !== contactName ? `${contactName} / ${businessName}` : contactName)
            : (businessName || "לקוח");
          const vatNote = isForeign ? "" : ' (כולל מע"מ)';
          const name = `ריטיינר - ${customerLabel}${vatNote}`;

          // Generate entries for each month in range
          const rangeStart = new Date(displayStartStr + "T00:00:00");
          const rangeEnd = new Date(endDateStr + "T00:00:00");
          for (let m = new Date(rangeStart.getFullYear(), rangeStart.getMonth(), 1); m <= rangeEnd; m.setMonth(m.getMonth() + 1)) {
            const daysInMonth = new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate();
            const day = Math.min(dayOfMonth, daysInMonth);
            const monthKey = `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, "0")}`;
            const dateStr = `${monthKey}-${String(day).padStart(2, "0")}`;
            // Already paid this month → real bridged income covers it, skip forecast
            if (paidRetainerMonths.has(`${ret.id as string}|${monthKey}`)) continue;
            if (dateStr < displayStartStr || dateStr > endDateStr) continue;
            if (startDate && dateStr < startDate) continue;
            if (endRetDate && dateStr > endRetDate) continue;

            // Last-month proration (David #2): if retainer_end_date is in
            // this month and earlier than the last day of month, only
            // charge the days actually covered. Mirrored the (now disabled)
            // /api/retainers/process cron; income now comes from customer payments.
            let amountForMonth = netAmount;
            if (endRetDate) {
              const endD = new Date(endRetDate + "T00:00:00");
              const sameMonth =
                endD.getFullYear() === m.getFullYear() &&
                endD.getMonth() === m.getMonth();
              if (sameMonth && endD.getDate() < daysInMonth) {
                const daysCovered = Math.max(0, endD.getDate() - day + 1);
                amountForMonth = netAmount * (daysCovered / daysInMonth);
              }
            }

            const existing = retainerByDate.get(dateStr) || [];
            existing.push({ name, amount: amountForMonth });
            retainerByDate.set(dateStr, existing);
          }
        }

        const paymentEntries = (paymentBreakdownResult.data || []).map((row: Record<string, unknown>) => {
          const dailyEntry = row.daily_entries as Record<string, unknown>;
          return {
            entry_date: dailyEntry.entry_date as string,
            payment_method_id: row.payment_method_id as string,
            amount: Number(row.amount) || 0,
          };
        });

        // 3. Calculate settled income
        const settledMap = calculateSettledIncome(paymentEntries, paymentMethods, pmNameMap);

        // 3b. Fallback: if no payment breakdown exists for a date, use total_register directly
        const datesWithBreakdown = new Set(paymentEntries.map((e) => e.entry_date));
        const dailyEntries = (dailyEntriesResult.data || []) as Array<{ entry_date: string; total_register: string | number | null }>;
        for (const de of dailyEntries) {
          const entryDate = String(de.entry_date).substring(0, 10);
          let totalRegister = Number(de.total_register) || 0;
          // Services: customer payments are surfaced per-customer (below), so
          // subtract their bridged gross from total_register to avoid double-
          // counting. Any remainder (manual income) still shows generically.
          if (isServicesBiz) totalRegister -= paidGrossByDate.get(entryDate) || 0;
          if (totalRegister <= 0.01 || datesWithBreakdown.has(entryDate)) continue;
          // No breakdown for this date — add total_register as same-day income
          const fallbackItem: SettledIncome = {
            settlement_date: entryDate,
            payment_method_id: "total_register",
            payment_method_name: "הכנסה יומית (קופה)",
            original_entry_date: entryDate,
            gross_amount: totalRegister,
            fee_amount: 0,
            net_amount: totalRegister,
          };
          const existing = settledMap.get(entryDate) || [];
          existing.push(fallbackItem);
          settledMap.set(entryDate, existing);
        }

        // 4. Apply overrides — keyed per original entry day (several entry days
        // of the same method can settle on the same bank day; an edit to one
        // must not touch its siblings).
        const overrideMap = buildOverrideMap(overridesResult.data || []);

        // 5. Build expense map by due_date
        const expensesByDate = new Map<string, ExpenseItem[]>();
        for (const split of (splitsResult.data || []) as Record<string, unknown>[]) {
          const dueDate = split.due_date as string;
          if (!dueDate) continue;
          // Skip "חברות הקפה" (credit/settlement companies, e.g. Wolt) expenses.
          // Their fee is already netted out of the income side (the settlement
          // pays us net), so counting it again as an outflow double-counts it in
          // the cashflow. Both code variants exist in the data: credit_company
          // (OCR form) and credit_companies (expenses/payments UI).
          const splitPm = (split.payment_method as string) || "";
          if (splitPm === "credit_company" || splitPm === "credit_companies") continue;
          const payment = split.payments as unknown as Record<string, unknown>;
          const supplier = payment?.suppliers as unknown as Record<string, unknown>;
          const item: ExpenseItem = {
            id: split.id as string,
            supplier_name: (supplier?.name as string) || "לא ידוע",
            amount: Number(split.amount) || 0,
            payment_method: (split.payment_method as string) || "other",
            due_date: dueDate,
          };
          const existing = expensesByDate.get(dueDate) || [];
          existing.push(item);
          expensesByDate.set(dueDate, existing);
        }

        // 5b. Merge in pending labor-close invoices (employee-cost month-close).
        // These have no payment_split, so they're invisible to the forecast
        // above — surface each on its (user-set) due_date. Skip any that already
        // have a linked payment (embedded payment_invoice_links): that one is
        // covered by the payment_splits forecast, so showing both would
        // double-count the same expense.
        const laborInvoices = (laborInvoicesResult.data || []) as Record<string, unknown>[];
        for (const inv of laborInvoices) {
          const links = (inv.payment_invoice_links as unknown[] | null) || [];
          if (links.length > 0) continue;
          const dueDate = String(inv.due_date || "").substring(0, 10);
          if (!dueDate) continue;
          const supplier = inv.supplier as Record<string, unknown> | null;
          const item: ExpenseItem = {
            id: inv.id as string,
            supplier_name: (supplier?.name as string) || "עלות עובדים",
            amount: Number(inv.total_amount) || 0,
            payment_method: "עלות עובדים",
            due_date: dueDate,
          };
          const existingLabor = expensesByDate.get(dueDate) || [];
          existingLabor.push(item);
          expensesByDate.set(dueDate, existingLabor);
        }

        // 6. Build daily data for the range
        const startD = new Date(displayStartStr + "T00:00:00");
        const endD = new Date(endDateStr + "T00:00:00");
        const days: DayData[] = [];
        let cumulative = openingBalance;

        for (let d = new Date(startD); d <= endD; d.setDate(d.getDate() + 1)) {
          const dateStr = formatLocalDate(d);

          // Income: get settled items for this date, apply overrides
          let incomeItems = applyIncomeOverrides(settledMap.get(dateStr) || [], overrideMap, dateStr);

          // Add retainer forecast income (#36)
          const retainerItems = retainerByDate.get(dateStr) || [];
          for (const ri of retainerItems) {
            incomeItems = [...incomeItems, {
              settlement_date: dateStr,
              payment_method_id: "retainer",
              payment_method_name: ri.name,
              original_entry_date: dateStr,
              gross_amount: ri.amount,
              fee_amount: 0,
              net_amount: ri.amount,
            }];
          }

          // Add actual customer payments by customer name (services, #36):
          // replaces the generic "הכנסה יומית (קופה)" fallback for paid months.
          const customerPayItems = customerPaymentsByDate.get(dateStr) || [];
          for (const cp of customerPayItems) {
            incomeItems = [...incomeItems, {
              settlement_date: dateStr,
              payment_method_id: "customer_payment",
              payment_method_name: cp.name,
              original_entry_date: dateStr,
              gross_amount: cp.amount,
              fee_amount: 0,
              net_amount: cp.amount,
            }];
          }

          // Expenses
          const expenseItems = expensesByDate.get(dateStr) || [];

          const totalIncome = incomeItems.reduce((sum, i) => sum + i.net_amount, 0);
          const totalExpenses = expenseItems.reduce((sum, e) => sum + e.amount, 0);
          const dailyDiff = totalIncome - totalExpenses;
          cumulative += dailyDiff;

          days.push({
            date: dateStr,
            incomeItems,
            expenseItems,
            totalIncome,
            totalExpenses,
            dailyDiff,
            cumulative,
          });
        }

        // 7. Group by month
        const monthMap = new Map<string, DayData[]>();
        for (const day of days) {
          const monthKey = day.date.substring(0, 7);
          const existing = monthMap.get(monthKey) || [];
          existing.push(day);
          monthMap.set(monthKey, existing);
        }

        const groups: MonthGroup[] = [];
        for (const [key, monthDays] of Array.from(monthMap.entries()).sort(([a], [b]) => a.localeCompare(b))) {
          const [y, m] = key.split("-");
          const totalIncome = monthDays.reduce((sum, d) => sum + d.totalIncome, 0);
          const totalExpenses = monthDays.reduce((sum, d) => sum + d.totalExpenses, 0);
          groups.push({
            key,
            label: `${hebrewMonths[parseInt(m, 10) - 1]} ${y}`,
            days: monthDays,
            totalIncome,
            totalExpenses,
            totalDiff: totalIncome - totalExpenses,
            endCumulative: monthDays[monthDays.length - 1].cumulative,
          });
        }

        setMonthGroups(groups);
      } catch (err) {
        console.error("Error fetching cash flow data:", err);
      } finally {
        setIsLoading(false);
      }
    };

    fetchData();
  }, [selectedBusinesses, endDate, viewStart, refreshTrigger, supabase]);

  // Auto-expand the current month so the cashflow doesn't appear "stuck" on
  // an earlier month. David's bug report: viewing on April 28 still showed
  // March collapsed-first because the list starts 3 months back.
  useEffect(() => {
    if (didAutoExpandCurrentMonth || monthGroups.length === 0) return;
    const now = new Date();
    const currentKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    if (monthGroups.some((g) => g.key === currentKey)) {
      setExpandedMonths((prev) => (prev.includes(currentKey) ? prev : [...prev, currentKey]));
      setDidAutoExpandCurrentMonth(true);
      // Scroll the current month into view after the DOM updates.
      setTimeout(() => {
        const el = document.getElementById(`cashflow-month-${currentKey}`);
        el?.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 100);
    }
  }, [monthGroups, didAutoExpandCurrentMonth]);

  // ============================================================================
  // HANDLERS
  // ============================================================================
  const saveOpeningBalance = async () => {
    if (selectedBusinesses.length === 0) return;
    const balance = parseFloat(balanceInput.replace(/,/g, "")) || 0;
    const date = balanceDateInput || formatLocalDate(new Date());

    const { error } = await supabase.from("cashflow_settings").upsert({
      business_id: selectedBusinesses[0],
      opening_balance: balance,
      opening_date: date,
      updated_at: new Date().toISOString(),
    }, { onConflict: "business_id" });

    if (error) { console.error("saveOpeningBalance error:", error); return; }

    setEditingBalance(false);
    setRefreshTrigger((prev) => prev + 1);
  };

  const saveOverride = async () => {
    if (!overrideItem || selectedBusinesses.length === 0) return;
    const amount = parseFloat(overrideAmount.replace(/,/g, "")) || 0;

    // Overrides are keyed by a real payment-method-type id. Forecast/aggregate
    // rows (retainer, customer_payment, total_register) carry a synthetic key
    // and can't be persisted to this table (uuid column).
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(overrideItem.item.payment_method_id);
    if (!isUuid) {
      alert("לא ניתן לערוך שורת תחזית זו (ריטיינר / תשלום לקוח / סה\"כ קופה).");
      return;
    }

    const { error } = await supabase.from("cashflow_income_overrides").upsert({
      business_id: selectedBusinesses[0],
      settlement_date: overrideItem.date,
      payment_method_id: overrideItem.item.payment_method_id,
      original_entry_date: overrideItem.item.original_entry_date,
      original_amount: overrideItem.item.gross_amount,
      override_amount: amount,
      note: overrideNote || null,
    }, { onConflict: "business_id,settlement_date,payment_method_id,original_entry_date" });

    if (error) {
      console.error("saveOverride error:", error);
      alert("שמירת ההכנסה נכשלה: " + (error.message || "שגיאה לא ידועה"));
      return;
    }

    setOverrideItem(null);
    setOverrideAmount("");
    setOverrideNote("");
    setRefreshTrigger((prev) => prev + 1);
  };

  const toggleMonth = (key: string) => {
    setExpandedMonths((prev) => prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]);
  };

  const toggleDay = (dateStr: string) => {
    setExpandedDays((prev) => prev.includes(dateStr) ? prev.filter((k) => k !== dateStr) : [...prev, dateStr]);
  };

  const toggleGroup = (key: string) => {
    setExpandedGroups((prev) => prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]);
  };

  const handleEndDateChange = (range: { start: Date; end: Date }) => {
    // Honor BOTH ends of the picked range. Previously only the end was kept,
    // so picking an earlier month set an end-date before the (fixed) start and
    // blanked the table. viewStart lets the user step back into past months.
    setViewStart(range.start);
    setEndDate(range.end);
    setSavedEndDate(range.end.toISOString());
  };

  // ============================================================================
  // COMPUTED
  // ============================================================================
  const totalIncome = monthGroups.reduce((sum, g) => sum + g.totalIncome, 0);
  const totalExpenses = monthGroups.reduce((sum, g) => sum + g.totalExpenses, 0);
  const netFlow = totalIncome - totalExpenses;
  const finalBalance = monthGroups.length > 0 ? monthGroups[monthGroups.length - 1].endCumulative : (settings?.opening_balance ? Number(settings.opening_balance) : 0);

  // ============================================================================
  // RENDER
  // ============================================================================
  if (selectedBusinesses.length === 0) {
    return (
      <article className="text-white p-[7px] pb-[80px]">
        <div className="bg-[#0F1535] rounded-[20px] p-[40px] text-center">
          <p className="text-[20px] text-white/70">יש לבחור עסק כדי לצפות בתזרים מזומנים</p>
        </div>
      </article>
    );
  }

  return (
    <article aria-label="תזרים מזומנים" className="text-white p-[7px] pb-[80px] flex flex-col gap-[10px]">

      {/* ============= HEADER ============= */}
      <section className="bg-[#0F1535] rounded-[10px] p-[10px] flex flex-col gap-[10px]">
        {/* Force a single row on mobile (no flex-wrap) so the
            opening-balance block and the date-picker block stay
            side-by-side instead of stacking. */}
        <div className="flex flex-row items-center justify-between gap-[10px]">
          {/* Opening balance + beta badge — David #13: every customer
              can now see the cashflow but the projections are still
              being tuned, so we tag the page as beta. Previously this
              was a full-width banner that wasted a row at the top; the
              badge now sits next to the opening-balance label so it
              stays visible without consuming vertical space. */}
          <div id="onboarding-cashflow-opening" className="flex items-center gap-[10px] min-w-0 flex-shrink">
            <div className="flex flex-col items-center min-w-0">
              <div className="flex items-center gap-[6px]">
                <span className="text-[12px] text-white/50">מצב בבנק תחילת פעילות</span>
                <span
                  title="עמוד בגרסת בטא - התחזיות עדיין בכיוונון"
                  className="bg-[#FFA412] text-[#0F1535] text-[10px] font-bold px-[6px] py-[1px] rounded-full whitespace-nowrap leading-[1.4]"
                >
                  בטא
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setBalanceInput(settings?.opening_balance?.toString() || "0");
                  setBalanceDateInput(settings?.opening_date ? String(settings.opening_date).substring(0, 10) : formatLocalDate(new Date()));
                  setEditingBalance(true);
                }}
                className="text-[20px] font-bold text-white hover:text-[#0095FF] transition-colors"
              >
                {formatCurrencyFull(settings?.opening_balance ? Number(settings.opening_balance) : 0)}
              </button>
              {settings?.opening_date && (
                <span className="text-[11px] text-white/40">{formatDisplayDate(settings.opening_date)}</span>
              )}
            </div>
          </div>

          {/* Date range picker */}
          <div className="flex items-center gap-[8px] flex-shrink-0">
            <span className="text-[13px] text-white/50 font-medium hidden sm:inline">צפי עד:</span>
            <div id="onboarding-cashflow-datepicker">
              <DateRangePicker
                dateRange={{ start: viewStart ?? new Date(settings?.opening_date || formatLocalDate(new Date())), end: endDate }}
                onChange={handleEndDateChange}
                variant="compact"
              />
            </div>
            <CashflowHelpButton />
          </div>
        </div>
      </section>

      {/* ============= SUMMARY CARDS ============= */}
      <section id="onboarding-cashflow-summary" className="grid grid-cols-2 lg:grid-cols-4 gap-[10px]">
        <div className="bg-[#0F1535] rounded-[10px] p-[15px] flex flex-col items-center gap-[5px]">
          <span className="text-[13px] text-white/60">סה&quot;כ הכנסות</span>
          {isLoading ? (
            <div className="h-[28px] w-[80px] bg-white/10 rounded animate-pulse" />
          ) : (
            <span className="text-[22px] font-bold text-[#17DB4E]">{formatCurrencyFull(totalIncome)}</span>
          )}
        </div>
        <div className="bg-[#0F1535] rounded-[10px] p-[15px] flex flex-col items-center gap-[5px]">
          <span className="text-[13px] text-white/60">סה&quot;כ הוצאות</span>
          {isLoading ? (
            <div className="h-[28px] w-[80px] bg-white/10 rounded animate-pulse" />
          ) : (
            <span className="text-[22px] font-bold text-[#F64E60]">{formatCurrencyFull(totalExpenses)}</span>
          )}
        </div>
        <div className="bg-[#0F1535] rounded-[10px] p-[15px] flex flex-col items-center gap-[5px]">
          <span className="text-[13px] text-white/60">הפרש נקי</span>
          {isLoading ? (
            <div className="h-[28px] w-[80px] bg-white/10 rounded animate-pulse" />
          ) : (
            <span className={`text-[22px] font-bold ${netFlow >= 0 ? "text-[#17DB4E]" : "text-[#F64E60]"}`}>
              {formatCurrencyFull(netFlow)}
            </span>
          )}
        </div>
        <div className="bg-[#0F1535] rounded-[10px] p-[15px] flex flex-col items-center gap-[5px]">
          <span className="text-[13px] text-white/60">צפי תזרים סופי</span>
          {isLoading ? (
            <div className="h-[28px] w-[80px] bg-white/10 rounded animate-pulse" />
          ) : (
            <span className={`text-[22px] font-bold ${finalBalance >= 0 ? "text-[#17DB4E]" : "text-[#F64E60]"}`}>
              {formatCurrencyFull(finalBalance)}
            </span>
          )}
        </div>
      </section>

      {/* ============= MAIN TABLE ============= */}
      <section id="onboarding-cashflow-table" className="bg-[#0F1535] rounded-[10px] p-[7px]">
        {/* Table Header */}
        <div id="onboarding-cashflow-columns" className="flex items-center gap-[5px] bg-[#29318A] rounded-t-[7px] p-[5px_3px] pe-[13px] mb-[10px]">
          <div className="w-[70px] sm:w-[90px] flex-shrink-0 text-center">
            <span className="text-[13px] sm:text-[14px]">תאריך</span>
          </div>
          <span className="text-[13px] sm:text-[14px] flex-1 text-center min-w-0">הכנסות</span>
          <span className="text-[13px] sm:text-[14px] flex-1 text-center min-w-0">הוצאות</span>
          <span className="text-[13px] sm:text-[14px] w-[60px] sm:w-[75px] flex-shrink-0 text-center">
            <span className="sm:hidden">הפרש</span>
            <span className="hidden sm:inline">הפרש יומי</span>
          </span>
          <span className="text-[13px] sm:text-[14px] w-[60px] sm:w-[75px] flex-shrink-0 text-center">
            <span className="sm:hidden">תזרים</span>
            <span className="hidden sm:inline">צפי תזרים</span>
          </span>
        </div>

        {/* Loading */}
        {isLoading ? (
          <div className="flex flex-col gap-[5px] p-[10px]">
            {Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="h-[45px] bg-white/5 rounded animate-pulse" />
            ))}
          </div>
        ) : monthGroups.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-[40px] gap-[10px]">
            <span className="text-[16px] text-white/50">אין נתונים להצגה</span>
            {!settings && (
              <Button
                onClick={() => {
                  setBalanceInput("0");
                  setBalanceDateInput(formatLocalDate(new Date()));
                  setEditingBalance(true);
                }}
                className="bg-[#4956D4] text-white text-[14px] px-[20px] py-[10px] rounded-[8px]"
              >
                הגדר יתרת פתיחה
              </Button>
            )}
          </div>
        ) : (
          <div className="flex flex-col">
            {/* Month Groups */}
            {monthGroups.map((month) => (
              <div key={month.key} id={`cashflow-month-${month.key}`}>
                {/* Level 1: Month Header */}
                <Button
                  type="button"
                  onClick={() => toggleMonth(month.key)}
                  className={`flex items-center w-full min-h-[50px] p-[8px] pe-[13px] gap-[5px] border-b-2 border-white/15 hover:bg-[#29318A]/30 transition-all cursor-pointer ${
                    expandedMonths.includes(month.key) ? "rounded-t-[10px]" : ""
                  }`}
                >
                  <div className="flex items-center gap-[5px] w-[70px] sm:w-[90px] flex-shrink-0">
                    <svg
                      width="16" height="16" viewBox="0 0 32 32" fill="none"
                      className={`flex-shrink-0 transition-transform ${expandedMonths.includes(month.key) ? "rotate-180" : ""}`}
                    >
                      <path d="M8 12L16 20L24 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                    </svg>
                    <span className="text-[13px] sm:text-[14px] font-bold text-right">{month.label}</span>
                  </div>
                  <span className="text-[13px] font-bold flex-1 text-center min-w-0 text-[#17DB4E]">
                    {formatCurrencyFull(month.totalIncome)}
                  </span>
                  <span className="text-[13px] font-bold flex-1 text-center min-w-0 text-[#F64E60]">
                    {formatCurrencyFull(month.totalExpenses)}
                  </span>
                  <span className={`text-[13px] font-bold w-[60px] sm:w-[75px] flex-shrink-0 text-center ${month.totalDiff >= 0 ? "text-[#17DB4E]" : "text-[#F64E60]"}`}>
                    {formatCurrencyFull(month.totalDiff)}
                  </span>
                  <span className={`text-[13px] font-bold w-[60px] sm:w-[75px] flex-shrink-0 text-center ${month.endCumulative >= 0 ? "text-[#17DB4E]" : "text-[#F64E60]"}`}>
                    {formatCurrencyFull(month.endCumulative)}
                  </span>
                </Button>

                {/* Level 2: Daily Rows (expanded month) */}
                {expandedMonths.includes(month.key) && (
                  <div className="bg-[#232B6A] rounded-b-[10px] mb-[5px]">
                    {month.days.map((day, dayIndex) => (
                      <div key={day.date}>
                        <Button
                          type="button"
                          onClick={() => toggleDay(day.date)}
                          className={`flex items-center w-full min-h-[42px] p-[8px] pe-[13px] gap-[5px] hover:bg-white/5 transition-all cursor-pointer ${
                            dayIndex < month.days.length - 1 && !expandedDays.includes(day.date) ? "border-b border-white/10" : ""
                          }`}
                        >
                          <div className="flex items-center gap-[5px] w-[70px] sm:w-[90px] flex-shrink-0">
                            <svg
                              width="12" height="12" viewBox="0 0 32 32" fill="none"
                              className={`flex-shrink-0 transition-transform text-white/40 ${expandedDays.includes(day.date) ? "rotate-180" : ""}`}
                            >
                              <path d="M8 12L16 20L24 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                            </svg>
                            <span className="text-[12px] font-medium text-right text-white/80">{formatDayLabel(day.date)}</span>
                          </div>
                          <span className={`text-[12px] font-medium flex-1 text-center min-w-0 ${day.totalIncome > 0 ? "text-[#17DB4E]" : "text-white/30"}`}>
                            {day.totalIncome > 0 ? formatCurrencyFull(day.totalIncome) : "-"}
                          </span>
                          <span className={`text-[12px] font-medium flex-1 text-center min-w-0 ${day.totalExpenses > 0 ? "text-[#F64E60]" : "text-white/30"}`}>
                            {day.totalExpenses > 0 ? formatCurrencyFull(day.totalExpenses) : "-"}
                          </span>
                          <span className={`text-[12px] font-medium w-[60px] sm:w-[75px] flex-shrink-0 text-center ${day.dailyDiff > 0 ? "text-[#17DB4E]" : day.dailyDiff < 0 ? "text-[#F64E60]" : "text-white/30"}`}>
                            {day.dailyDiff !== 0 ? formatCurrencyFull(day.dailyDiff) : "-"}
                          </span>
                          <span className={`text-[12px] font-bold w-[60px] sm:w-[75px] flex-shrink-0 text-center ${day.cumulative >= 0 ? "text-[#17DB4E]" : "text-[#F64E60]"}`}>
                            {formatCurrencyFull(day.cumulative)}
                          </span>
                        </Button>

                        {/* Level 3: Individual Items (expanded day) */}
                        {expandedDays.includes(day.date) && (
                          <div className="bg-[#141A40] border-b border-white/10">
                            {/* Income items — grouped by payment method.
                                Without grouping a single settlement day for a
                                credit-card method shows 15+ identical-looking
                                rows (one per source entry); David asked for
                                one collapsed row per method that opens to
                                show the original entry dates. */}
                            {day.incomeItems.length > 0 && (() => {
                              const groups = new Map<string, {
                                key: string;
                                name: string;
                                items: typeof day.incomeItems;
                                grossTotal: number;
                                feeTotal: number;
                                netTotal: number;
                              }>();
                              for (const item of day.incomeItems) {
                                const k = item.payment_method_id;
                                let g = groups.get(k);
                                if (!g) {
                                  g = { key: k, name: item.payment_method_name, items: [], grossTotal: 0, feeTotal: 0, netTotal: 0 };
                                  groups.set(k, g);
                                }
                                g.items.push(item);
                                g.grossTotal += item.gross_amount;
                                g.feeTotal += item.fee_amount;
                                g.netTotal += item.net_amount;
                              }
                              const groupArr = Array.from(groups.values());
                              return (
                                <div className="p-[8px]">
                                  <span className="text-[11px] text-[#17DB4E]/70 font-semibold">הכנסות</span>
                                  {groupArr.map((g) => {
                                    const groupKey = `${day.date}|${g.key}`;
                                    const isOpen = expandedGroups.includes(groupKey);
                                    const hasMultiple = g.items.length > 1;
                                    return (
                                      <div key={g.key}>
                                        {hasMultiple ? (
                                          <button
                                            type="button"
                                            onClick={() => toggleGroup(groupKey)}
                                            className="flex items-center justify-between w-full py-[4px] hover:bg-white/5 rounded px-[4px] transition-colors"
                                          >
                                            <div className="flex items-center gap-[6px]">
                                              <svg
                                                width="12" height="12" viewBox="0 0 32 32" fill="none"
                                                className={`flex-shrink-0 transition-transform ${isOpen ? "rotate-180" : ""}`}
                                              >
                                                <path d="M8 12L16 20L24 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                                              </svg>
                                              <span className="text-[12px] text-white/80">{g.name}</span>
                                              <span className="text-[10px] text-white/40">×{g.items.length}</span>
                                              {g.feeTotal > 0 && (
                                                <span className="text-[10px] text-white/30">(-{formatCurrencyFull(g.feeTotal)} עמלה)</span>
                                              )}
                                            </div>
                                            <span className="text-[12px] font-bold text-[#17DB4E]">{formatCurrencyFull(g.netTotal)}</span>
                                          </button>
                                        ) : (
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setOverrideItem({ date: day.date, item: g.items[0] });
                                              setOverrideAmount(String(Math.round(g.items[0].net_amount)));
                                              setOverrideNote(g.items[0].override_note || "");
                                            }}
                                            className="flex items-center justify-between w-full py-[4px] hover:bg-white/5 rounded px-[4px] transition-colors"
                                          >
                                            <div className="flex items-center gap-[6px]">
                                              <span className="text-[12px] text-white/80">{g.name}</span>
                                              {g.feeTotal > 0 && (
                                                <span className="text-[10px] text-white/30">(-{formatCurrencyFull(g.feeTotal)} עמלה)</span>
                                              )}
                                            </div>
                                            <span className="text-[12px] font-bold text-[#17DB4E]">{formatCurrencyFull(g.netTotal)}</span>
                                          </button>
                                        )}
                                        {hasMultiple && isOpen && (
                                          <div className="bg-black/20 rounded mt-[2px] mb-[4px]">
                                            {g.items.map((item, idx) => (
                                              <button
                                                key={`grp-${idx}`}
                                                type="button"
                                                onClick={() => {
                                                  setOverrideItem({ date: day.date, item });
                                                  setOverrideAmount(String(Math.round(item.net_amount)));
                                                  setOverrideNote(item.override_note || "");
                                                }}
                                                className="flex items-center justify-between w-full py-[3px] hover:bg-white/5 px-[20px] transition-colors"
                                              >
                                                <div className="flex items-center gap-[6px]">
                                                  <span className="text-[11px] text-white/50">מהכנסה של {formatDisplayDate(item.original_entry_date)}</span>
                                                  {item.fee_amount > 0 && (
                                                    <span className="text-[10px] text-white/30">(-{formatCurrencyFull(item.fee_amount)} עמלה)</span>
                                                  )}
                                                </div>
                                                <span className="text-[11px] text-white/70">{formatCurrencyFull(item.net_amount)}</span>
                                              </button>
                                            ))}
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              );
                            })()}
                            {/* Expense items */}
                            {day.expenseItems.length > 0 && (
                              <div className="p-[8px] border-t border-white/5">
                                <span className="text-[11px] text-[#F64E60]/70 font-semibold">הוצאות</span>
                                {day.expenseItems.map((item) => (
                                  <div
                                    key={item.id}
                                    className="flex items-center justify-between py-[4px] px-[4px]"
                                  >
                                    <div className="flex items-center gap-[6px]">
                                      <span className="text-[12px] text-white/80">{item.supplier_name}</span>
                                      <span className="text-[10px] text-white/30">{paymentMethodNames[item.payment_method] || item.payment_method}</span>
                                    </div>
                                    <span className="text-[12px] font-bold text-[#F64E60]">{formatCurrencyFull(item.amount)}</span>
                                  </div>
                                ))}
                              </div>
                            )}
                            {/* Empty day */}
                            {day.incomeItems.length === 0 && day.expenseItems.length === 0 && (
                              <div className="p-[8px] text-center">
                                <span className="text-[12px] text-white/30">אין תנועות</span>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}

            {/* Totals Row */}
            <div className="flex items-center min-h-[50px] p-[8px] pe-[13px] gap-[5px] border-t-2 border-white/20 bg-white/5 rounded-b-[8px]">
              <span className="text-[14px] font-bold w-[70px] sm:w-[90px] flex-shrink-0 text-center">סה&quot;כ</span>
              <span className="text-[14px] font-bold flex-1 text-center min-w-0 text-[#17DB4E]">
                {formatCurrencyFull(totalIncome)}
              </span>
              <span className="text-[14px] font-bold flex-1 text-center min-w-0 text-[#F64E60]">
                {formatCurrencyFull(totalExpenses)}
              </span>
              <span className={`text-[14px] font-bold w-[60px] sm:w-[75px] flex-shrink-0 text-center ${netFlow >= 0 ? "text-[#17DB4E]" : "text-[#F64E60]"}`}>
                {formatCurrencyFull(netFlow)}
              </span>
              <span className={`text-[14px] font-bold w-[60px] sm:w-[75px] flex-shrink-0 text-center ${finalBalance >= 0 ? "text-[#17DB4E]" : "text-[#F64E60]"}`}>
                {formatCurrencyFull(finalBalance)}
              </span>
            </div>
          </div>
        )}
      </section>

      {/* ============= OPENING BALANCE DIALOG ============= */}
      <Dialog open={editingBalance} onOpenChange={setEditingBalance}>
        <DialogContent className="bg-[#0F1535] border-white/10 text-white sm:max-w-[380px]" dir="rtl">
          <DialogHeader>
            <DialogTitle className="text-right text-[18px]">מצב בבנק תחילת פעילות</DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-[14px] mt-[10px]">
            <div className="flex flex-col gap-[6px]">
              <label className="text-[13px] text-white/60 text-right">יתרה (₪)</label>
              <Input
                type="text"
                value={balanceInput}
                onChange={(e) => setBalanceInput(e.target.value)}
                placeholder="0"
                className="bg-[#232B6A] border-white/10 text-white text-center h-[40px] text-[18px] font-bold"
              />
            </div>
            <div className="flex flex-col gap-[6px]">
              <label className="text-[13px] text-white/60 text-right">תאריך</label>
              <DatePickerField
                value={balanceDateInput}
                onChange={(val) => setBalanceDateInput(val)}
                className="h-[40px] text-[14px]"
              />
            </div>
            <div className="flex gap-[10px] mt-[6px]">
              <Button
                onClick={saveOpeningBalance}
                className="flex-1 bg-[#4956D4] text-white text-[14px] font-semibold py-[10px] rounded-[8px]"
              >
                שמור
              </Button>
              <Button
                variant="ghost"
                onClick={() => setEditingBalance(false)}
                className="flex-1 text-white/60 text-[14px] py-[10px] rounded-[8px]"
              >
                ביטול
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ============= INCOME OVERRIDE DIALOG ============= */}
      <Dialog open={!!overrideItem} onOpenChange={(v) => !v && setOverrideItem(null)}>
        <DialogContent className="bg-[#0F1535] border-white/10 text-white sm:max-w-[380px]" dir="rtl">
          <DialogHeader>
            <DialogTitle className="text-right text-[18px]">עריכת הכנסה</DialogTitle>
          </DialogHeader>
          {overrideItem && (
            <div className="flex flex-col gap-[14px] mt-[10px]">
              <div className="flex flex-col gap-[4px]">
                <span className="text-[13px] text-white/60">אמצעי תשלום: {overrideItem.item.payment_method_name}</span>
                <span className="text-[13px] text-white/60">תאריך מקורי: {formatDisplayDate(overrideItem.item.original_entry_date)}</span>
                <span className="text-[13px] text-white/60">סכום מחושב: {formatCurrencyFull(overrideItem.item.gross_amount)}</span>
              </div>
              <div className="flex flex-col gap-[6px]">
                <label className="text-[13px] text-white/60 text-right">סכום בפועל (₪)</label>
                <Input
                  type="text"
                  value={overrideAmount}
                  onChange={(e) => setOverrideAmount(e.target.value)}
                  className="bg-[#232B6A] border-white/10 text-white text-center h-[40px] text-[18px] font-bold"
                />
              </div>
              <div className="flex flex-col gap-[6px]">
                <label className="text-[13px] text-white/60 text-right">הערה (אופציונלי)</label>
                <Input
                  type="text"
                  value={overrideNote}
                  onChange={(e) => setOverrideNote(e.target.value)}
                  placeholder="למשל: מבצע 5% על חלק מהעסקאות"
                  className="bg-[#232B6A] border-white/10 text-white text-right h-[40px]"
                />
              </div>
              <div className="flex gap-[10px] mt-[6px]">
                <Button
                  onClick={saveOverride}
                  className="flex-1 bg-[#4956D4] text-white text-[14px] font-semibold py-[10px] rounded-[8px]"
                >
                  שמור
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => setOverrideItem(null)}
                  className="flex-1 text-white/60 text-[14px] py-[10px] rounded-[8px]"
                >
                  ביטול
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </article>
  );
}
