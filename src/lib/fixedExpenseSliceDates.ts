// Date rules for linking an OCR document to fixed-expense placeholder invoices
// ("הוצאה חודשית קבועה"), in both the single-month and the split flow.
//
// Reports, the expenses page, the dashboard and the P&L group invoices by
// `reference_date`, and the recurring-expense generator / intake route find a
// month's placeholder by `invoice_date`. So every slice must keep BOTH dates
// inside its own month, never the form's value_date / document_date (that
// collapsed a 4-month split into the paper's month).
//
// The date printed on the paper ("תאריך ערך" the user typed) is kept apart in
// `invoices.document_value_date` for the accountant-facing views.
//
// Pure string logic (YYYY-MM-DD), no Date objects, so it is timezone-safe.

/**
 * Shown when a save tries to fill a fixed-expense placeholder that is not the
 * chosen supplier's (or business's). The update is filtered by supplier_id and
 * business_id, so it matches no row instead of overwriting another supplier's
 * month (prod case 18.10.2026: a Wolt bill landed on another supplier's month).
 */
export const FIXED_LINK_MISMATCH_MESSAGE =
  'החודש הקבוע שנבחר שייך לספק אחר או לעסק אחר, או שכבר נמחק. בחר/י שוב את החודש';

/** First 10 chars of a date/timestamp string, or null when empty. */
export function toDateOnly(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  return trimmed.length > 10 ? trimmed.slice(0, 10) : trimmed;
}

/** YYYY-MM of a date string, or null when empty. */
export function toMonthKey(value: string | null | undefined): string | null {
  const d = toDateOnly(value);
  return d ? d.slice(0, 7) : null;
}

/**
 * The date a fixed-expense slice is written with (both invoice_date and
 * reference_date): the per-month date the user chose, otherwise the
 * placeholder's own existing invoice_date. Returns null when neither is
 * known; callers must then leave the placeholder's dates untouched rather
 * than fall back to the form dates.
 */
export function resolveFixedSliceDate(
  chosenDate: string | null | undefined,
  placeholderDate: string | null | undefined,
): string | null {
  return toDateOnly(chosenDate) ?? toDateOnly(placeholderDate);
}

/** The paper date for `document_value_date`: value_date, else document_date. */
export function resolveDocumentValueDate(
  valueDate: string | null | undefined,
  documentDate: string | null | undefined,
): string | null {
  return toDateOnly(valueDate) ?? toDateOnly(documentDate);
}

/** True when a chosen slice date is in a different month than its placeholder. */
export function isSliceDateOutsidePlaceholderMonth(
  chosenDate: string | null | undefined,
  placeholderDate: string | null | undefined,
): boolean {
  const chosen = toMonthKey(chosenDate);
  const placeholder = toMonthKey(placeholderDate);
  if (!chosen || !placeholder) return false;
  return chosen !== placeholder;
}

/**
 * Date fields to put on a fixed-expense slice update. Empty object when no
 * slice date is known, so the placeholder keeps the dates it already has.
 */
export function fixedSliceDateFields(
  chosenDate: string | null | undefined,
  placeholderDate: string | null | undefined,
): { invoice_date?: string; reference_date?: string } {
  const sliceDate = resolveFixedSliceDate(chosenDate, placeholderDate);
  return sliceDate ? { invoice_date: sliceDate, reference_date: sliceDate } : {};
}

/** "DD.MM.YY" or "DD.MM.YYYY" (list display format) to "YYYY-MM-DD", or null. */
export function displayDateToIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const parts = String(value).trim().split('.');
  if (parts.length !== 3) return null;
  const [dd, mm, yy] = parts;
  const year = yy.length === 2 ? `20${yy}` : yy;
  return `${year}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`;
}

/**
 * The bill's own date for due dates and the supplier ledger. Only
 * fixed-expense slices carry document_value_date (their invoice_date is the
 * slice month); every other row keeps it NULL and uses its invoice_date.
 */
export function paperDateOf(row: {
  document_value_date?: string | null;
  invoice_date: string;
}): string {
  return toDateOnly(row.document_value_date) ?? row.invoice_date;
}

/**
 * Paper date for a bill linked by hand (in /expenses) to a fixed-expense
 * month. Both date fields start as today, so a date still equal to today
 * means the user never set it: store NULL then, and every reader falls back
 * to the placeholder's own month (decision 28.11.2026). Otherwise the value
 * date wins, then the invoice date.
 */
export function manualLinkPaperDate(
  referenceDate: string | null | undefined,
  expenseDate: string | null | undefined,
  today: string,
): string | null {
  const ref = toDateOnly(referenceDate);
  if (ref && ref !== today) return ref;
  const inv = toDateOnly(expenseDate);
  if (inv && inv !== today) return inv;
  return null;
}

/**
 * The date a pending payment's due date is counted from. Normally the bill's
 * paper date. A standing order (הוראת קבע) is debited month by month, so for
 * a slice of a split bill it is the later of the slice month (invoice_date)
 * and the paper date (decision 28.11.2026).
 */
export function dueDateBase(
  row: { document_value_date?: string | null; invoice_date: string },
  isStandingOrder: boolean,
): string {
  const paper = paperDateOf(row);
  if (!isStandingOrder) return paper;
  const slice = toDateOnly(row.invoice_date) ?? row.invoice_date;
  const paperDay = toDateOnly(paper) ?? paper;
  return slice > paperDay ? row.invoice_date : paper;
}
