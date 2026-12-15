import { describe, expect, it } from "vitest";
import { computeMarkezetVat, isSupplierVatExempt, parseAmountInput } from "./markezetVat";

describe("parseAmountInput", () => {
  it("drops commas, spaces and the shekel sign", () => {
    expect(parseAmountInput("7,250.0")).toBe(7250);
    expect(parseAmountInput("₪5120.40")).toBe(5120.4);
    expect(parseAmountInput(" 1 180 ")).toBe(1180);
  });
  it("returns NaN for empty or non-numeric text", () => {
    expect(parseAmountInput("")).toBeNaN();
    expect(parseAmountInput("abc")).toBeNaN();
    expect(parseAmountInput("12abc")).toBeNaN();
  });
});

// Cases modelled on markezets that got 18% VAT on a VAT-exempt supplier.
describe("computeMarkezetVat", () => {
  it("exempt supplier, notes with no VAT -> no VAT", () => {
    const r = computeMarkezetVat({
      total: 7000,
      businessVatRate: 0.18,
      supplier: { vat_type: "none", requires_vat: false },
      linkedNotesVat: Array(14).fill(0),
    });
    expect(r.vatAmount).toBe(0);
    expect(r.subtotal).toBe(7000);
  });

  it("exempt supplier keeps the VAT its notes carry", () => {
    const r = computeMarkezetVat({
      total: 5000,
      businessVatRate: 0.18,
      supplier: { vat_type: "none" },
      linkedNotesVat: [57.36, 0, null],
    });
    expect(r.vatAmount).toBe(57.36);
    expect(r.subtotal).toBe(4942.64);
  });

  it("requires_vat=false alone counts as exempt", () => {
    expect(isSupplierVatExempt({ vat_type: "full", requires_vat: false })).toBe(true);
  });

  it("regular supplier keeps the business-rate split", () => {
    const r = computeMarkezetVat({
      total: 1180,
      businessVatRate: 0.18,
      supplier: { vat_type: "full", requires_vat: true },
      linkedNotesVat: [0],
    });
    expect(r.vatAmount).toBeCloseTo(180, 6);
    expect(r.subtotal).toBeCloseTo(1000, 6);
  });

  it("unknown supplier (not loaded) is treated as regular, like before", () => {
    const r = computeMarkezetVat({ total: 1180, businessVatRate: 0.18, supplier: undefined, linkedNotesVat: [] });
    expect(r.vatAmount).toBeCloseTo(180, 6);
  });

  it("two_thirds supplier uses 2/3 of the business rate (same as OCRForm)", () => {
    const r = computeMarkezetVat({ total: 1180, businessVatRate: 0.18, supplier: { vat_type: "two_thirds", requires_vat: true }, linkedNotesVat: [] });
    expect(r.vatAmount).toBeCloseTo(126.43, 2);
    expect(r.subtotal).toBeCloseTo(1053.57, 2);
  });

  it("partial supplier takes the VAT its notes carry", () => {
    const r = computeMarkezetVat({ total: 1000, businessVatRate: 0.18, supplier: { vat_type: "partial", requires_vat: true }, linkedNotesVat: [20, 0] });
    expect(r.vatAmount).toBe(20);
    expect(r.subtotal).toBe(980);
  });

  it("notes VAT is rounded to agorot", () => {
    const r = computeMarkezetVat({ total: 500, businessVatRate: 0.18, supplier: { vat_type: "none" }, linkedNotesVat: [10.1, 20.2] });
    expect(r.vatAmount).toBe(30.3);
    const r2 = computeMarkezetVat({ total: 5000, businessVatRate: 0.18, supplier: { vat_type: "none" }, linkedNotesVat: [57.36, 0.1, 0.2] });
    expect(r2.vatAmount).toBe(57.66);
  });

  it("notes VAT never exceeds the invoice total", () => {
    const r = computeMarkezetVat({ total: 100, businessVatRate: 0.18, supplier: { vat_type: "none" }, linkedNotesVat: [500] });
    expect(r.vatAmount).toBe(100);
    expect(r.subtotal).toBe(0);
  });
});
