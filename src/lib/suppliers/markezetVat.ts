// VAT split for a consolidated invoice (markezet). One rule for every screen
// that creates or edits a markezet (the markezet modal and both OCR queues).
//
// - Exempt supplier (vat_type 'none' or requires_vat false, e.g. fresh
//   produce) and 'partial' supplier (VAT typed by hand per document): the
//   markezet VAT is whatever the linked delivery notes carry (usually 0,
//   sometimes a few taxable items), capped at the total.
// - 'two_thirds' supplier (vehicle/fuel): gross-anchored split at 2/3 of the
//   business rate, same as OCRForm / expenses / intake.
// - Any other supplier: gross-anchored split at the business rate.

export interface MarkezetSupplierVat {
  vat_type?: string | null;
  requires_vat?: boolean | null;
}

export function isSupplierVatExempt(supplier: MarkezetSupplierVat | null | undefined): boolean {
  return supplier?.vat_type === "none" || supplier?.requires_vat === false;
}

const roundAgorot = (v: number) => Math.round(v * 100) / 100;

export function computeMarkezetVat(params: {
  total: number;
  businessVatRate: number;
  supplier: MarkezetSupplierVat | null | undefined;
  linkedNotesVat: Array<number | null | undefined>;
}): { subtotal: number; vatAmount: number } {
  const { total, businessVatRate, supplier, linkedNotesVat } = params;
  let vatAmount: number;
  if (isSupplierVatExempt(supplier) || supplier?.vat_type === "partial") {
    const notesVat = roundAgorot(linkedNotesVat.reduce<number>((sum, v) => sum + (Number(v) || 0), 0));
    vatAmount = Math.min(Math.max(notesVat, 0), Math.max(total, 0));
  } else {
    const rate = supplier?.vat_type === "two_thirds" ? businessVatRate * (2 / 3) : businessVatRate;
    vatAmount = roundAgorot(total - total / (1 + rate));
  }
  return { subtotal: roundAgorot(total - vatAmount), vatAmount };
}

// Parse a typed amount: drops thousands separators, spaces and the shekel
// sign ("₪7,250.0" -> 7250). Returns NaN when it is not a number.
export function parseAmountInput(raw: string | null | undefined): number {
  const cleaned = String(raw ?? "").replace(/[,\s₪]/g, "");
  if (cleaned === "") return NaN;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : NaN;
}
