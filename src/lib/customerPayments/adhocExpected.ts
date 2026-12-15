// ADHOC customer invoices and the monthly billing row.
//
// The DB trigger auto_link_customer_payment_to_invoice() creates an
// "ADHOC-<date>-<id>" manual invoice, for exactly the payment's amount, when
// a payment arrives for a month that has no open/partial invoice. That
// invoice records the payment; it is not new work billed to the customer.
//
// The month can still look open in the billing table even when every invoice
// of that month is "paid" in the DB (for example, a payment of that month was
// bucketed into another month). Paying that gap through the checkbox then
// spawns an ADHOC invoice, and counting it as extra expected meant the month
// could never close: expected and paid grew by the same amount.
//
// Rule: a fully paid ADHOC invoice adds to the expected amount only the part
// of the month's payments that goes beyond what was already expected. A
// payment that fills a gap closes the month; a payment with nothing billed
// behind it (no retainer, no manual invoice) still shows as paid, not
// overpaid. An ADHOC invoice that is NOT fully paid (its payment was deleted
// or changed) is counted like a real invoice, so it stays visible and the
// user can open and delete it.

export const ADHOC_INVOICE_PREFIX = "ADHOC-";

/** Amounts within one agora count as equal everywhere in the billing row. */
export const BILLING_TOLERANCE = 0.01;

export function isAdhocInvoice(inv: { invoice_number?: string | null; source?: string | null }): boolean {
  return inv.source === "manual" && typeof inv.invoice_number === "string" && inv.invoice_number.startsWith(ADHOC_INVOICE_PREFIX);
}

/** ADHOC invoices that only record their own payment (see rule above). */
export function countsAsPaymentRecord(inv: { invoice_number?: string | null; source?: string | null; status?: string | null }): boolean {
  return isAdhocInvoice(inv) && inv.status === "paid";
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function nonNegative(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export type BillingMonthStatus = "paid" | "partial" | "open" | "overpaid";

export interface BillingMonthAmounts {
  expected: number;
  paid: number;
  open: number;
  overpaid: number;
  status: BillingMonthStatus;
}

/**
 * One month of the services billing table, all amounts NET and rounded to
 * agorot. open and status always agree: a month within one agora of its
 * expected amount is "paid" with open 0.
 * @param baseExpected retainer forecast + real manual invoices (incl. ADHOC not fully paid)
 * @param paidAmount   NET payments bucketed into this month
 * @param adhocTotal   NET subtotal of this month's fully paid ADHOC invoices
 */
export function billingMonthAmounts(baseExpected: number, paidAmount: number, adhocTotal: number): BillingMonthAmounts {
  const base = round2(nonNegative(baseExpected));
  // paid is not clamped: a refund stored as a negative payment must keep
  // showing as a larger open amount, as before.
  const paid = round2(Number.isFinite(paidAmount) ? paidAmount : 0);
  const adhoc = round2(nonNegative(adhocTotal));
  const beyondBase = Math.max(0, paid - base);
  const expected = round2(base + Math.min(adhoc, beyondBase));

  const diff = round2(expected - paid);
  const open = diff > BILLING_TOLERANCE ? diff : 0;
  const overpaid = -diff > BILLING_TOLERANCE ? -diff : 0;

  let status: BillingMonthStatus;
  if (expected === 0 && paid > BILLING_TOLERANCE) status = "overpaid";
  else if (open === 0) status = "paid";
  else if (paid > 0) status = "partial";
  else status = "open";

  return { expected, paid, open, overpaid, status };
}
