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
 * What to write into `document_value_date` when the value date ("תאריך ערך",
 * reference_date) of an invoice is edited. `undefined` = leave the column as
 * it is.
 *
 * A fixed-expense slice keeps its month in reference_date and the paper date
 * apart in document_value_date, so editing the slice must not overwrite the
 * paper date. Copy the new value date only when the row has no separate paper
 * date: document_value_date is empty or equal to the old reference_date.
 */
export function documentValueDateOnValueDateEdit(
  newReferenceDate: string | null | undefined,
  oldReferenceDate: string | null | undefined,
  oldDocumentValueDate: string | null | undefined,
): string | null | undefined {
  const next = toDateOnly(newReferenceDate);
  const prev = toDateOnly(oldReferenceDate);
  if (next === prev) return undefined;
  const paper = toDateOnly(oldDocumentValueDate);
  if (paper === null || paper === prev) return next;
  return undefined;
}

/** The date printed on the bill: document_value_date, else invoice_date. */
export function paperDateOf(row: {
  document_value_date?: string | null;
  invoice_date: string;
}): string {
  return toDateOnly(row.document_value_date) ?? row.invoice_date;
}
