import { describe, it, expect } from "vitest";
import { isAdhocInvoice, countsAsPaymentRecord, billingMonthAmounts } from "./adhocExpected";
import { allocateCustomerPayment, netToGross } from "./allocate";

describe("isAdhocInvoice", () => {
  it("recognizes trigger-made manual invoices", () => {
    expect(isAdhocInvoice({ source: "manual", invoice_number: "ADHOC-2026-06-01-abc123" })).toBe(true);
  });
  it("ignores user invoices, null numbers and retainer rows", () => {
    expect(isAdhocInvoice({ source: "manual", invoice_number: "2026-001" })).toBe(false);
    expect(isAdhocInvoice({ source: "manual", invoice_number: null })).toBe(false);
    expect(isAdhocInvoice({ source: "auto_retainer", invoice_number: "ADHOC-x" })).toBe(false);
  });
});

describe("countsAsPaymentRecord", () => {
  it("only a fully paid ADHOC invoice is a payment record", () => {
    const n = "ADHOC-2026-05-01-abc123";
    expect(countsAsPaymentRecord({ source: "manual", invoice_number: n, status: "paid" })).toBe(true);
    // its payment was deleted: the DB reopened it, so it must stay visible
    expect(countsAsPaymentRecord({ source: "manual", invoice_number: n, status: "open" })).toBe(false);
    expect(countsAsPaymentRecord({ source: "manual", invoice_number: n, status: "partial" })).toBe(false);
    expect(countsAsPaymentRecord({ source: "manual", invoice_number: "2026-001", status: "paid" })).toBe(false);
  });
});

describe("billingMonthAmounts", () => {
  it("a gap payment closes the month (retainer 600 + invoice 400, paid 800, pay 200)", () => {
    // Before the fix: expected 1000 + 200 = 1200, paid 1000 -> stuck open.
    expect(billingMonthAmounts(1000, 1000, 200)).toEqual({ expected: 1000, paid: 1000, open: 0, overpaid: 0, status: "paid" });
  });

  it("two gap payments in a row do not grow expected", () => {
    expect(billingMonthAmounts(1000, 1000, 400).expected).toBe(1000);
  });

  it("ad-hoc payment with nothing billed shows as paid, not overpaid", () => {
    expect(billingMonthAmounts(0, 500, 500)).toEqual({ expected: 500, paid: 500, open: 0, overpaid: 0, status: "paid" });
  });

  it("payment beyond the base is covered by its ADHOC invoice only", () => {
    expect(billingMonthAmounts(1000, 1500, 500).expected).toBe(1500);
    // genuine overpayment beyond the ADHOC stays visible
    const r = billingMonthAmounts(1000, 2000, 500);
    expect(r.expected).toBe(1500);
    expect(r.overpaid).toBe(500);
  });

  it("no ADHOC invoices leaves expected unchanged", () => {
    expect(billingMonthAmounts(600, 0, 0)).toEqual({ expected: 600, paid: 0, open: 600, overpaid: 0, status: "open" });
    expect(billingMonthAmounts(600, 5000, 0).overpaid).toBe(4400);
  });

  it("partial payment of a month keeps the rest open", () => {
    expect(billingMonthAmounts(600, 200, 0)).toEqual({ expected: 600, paid: 200, open: 400, overpaid: 0, status: "partial" });
  });

  it("float noise never leaves an open or overpaid crumb", () => {
    // 0.1 + 0.2 style sums from several payments
    const paid = 847.46 + 635.59;
    const r = billingMonthAmounts(847.46 + 635.59, paid - 2.27e-13, 0);
    expect(r.open).toBe(0);
    expect(r.status).toBe("paid");
    const r2 = billingMonthAmounts(1120.64, 1091.31 + 2092.3, 2092.3);
    expect(r2.open).toBe(0);
    expect(r2.overpaid).toBe(0);
    expect(r2.status).toBe("paid");
  });

  it("a refund (negative payment) keeps the month open, it is not dropped", () => {
    expect(billingMonthAmounts(600, -100, 0)).toEqual({ expected: 600, paid: -100, open: 700, overpaid: 0, status: "open" });
  });

  it("a one-agora crumb with nothing expected is paid, not overpaid", () => {
    expect(billingMonthAmounts(0, 0.01, 0).status).toBe("paid");
  });

  it("one agora apart is paid with open 0, so status and open agree", () => {
    const r = billingMonthAmounts(1000, 999.99, 0);
    expect(r.status).toBe("paid");
    expect(r.open).toBe(0);
  });

  it("paying open months by checkbox in many installments always closes them", () => {
    // Simulates the checkbox flow: gross open total split into N equal
    // installments, allocated, then each month recomputed.
    const vat = 0.18;
    let seed = 7;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let t = 0; t < 2000; t++) {
      const monthCount = 1 + Math.floor(rand() * 3);
      const months = Array.from({ length: monthCount }, (_, i) => {
        const base = Math.round(rand() * 500000) / 100;
        const paidBefore = Math.round(rand() * base * 100) / 100;
        return { year: 2026, month: i, base, paidBefore, openNet: Math.round((base - paidBefore) * 100) / 100 };
      }).filter((m) => m.openNet > 0.01);
      if (months.length === 0) continue;
      const grossTotal = months.reduce((s, m) => s + netToGross(m.openNet, vat), 0);
      const n = 1 + Math.floor(rand() * 36);
      const per = Math.floor((grossTotal / n) * 100) / 100;
      const installments = Array.from({ length: n }, (_, i) => ({
        paymentMethod: "x",
        date: "2026-12-15",
        amountGross: i === n - 1 ? Math.round((grossTotal - per * (n - 1)) * 100) / 100 : per,
        installmentsCount: n,
        installmentNumber: i + 1,
      }));
      const rows = allocateCustomerPayment(months, installments, vat);
      for (const m of months) {
        const added = rows.filter((r) => r.month === m.month).reduce((s, r) => s + r.amountNet, 0);
        const r = billingMonthAmounts(m.base, m.paidBefore + added, 0);
        expect(r.open, `trial ${t} month ${m.month}`).toBe(0);
      }
    }
  });
});
