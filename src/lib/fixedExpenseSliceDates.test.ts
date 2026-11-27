import { describe, it, expect } from 'vitest';
import {
  fixedSliceDateFields,
  resolveDocumentValueDate,
  isSliceDateOutsidePlaceholderMonth,
  displayDateToIso,
  toMonthKey,
  documentValueDateOnValueDateEdit,
  paperDateOf,
} from './fixedExpenseSliceDates';

describe('fixed-expense slice dates', () => {
  it('real case 27.11.2026: paper date July, slices Aug-Nov land in four different months', () => {
    const placeholders = ['2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01'];
    const fields = placeholders.map((p) => fixedSliceDateFields(null, p));
    const months = fields.map((f) => toMonthKey(f.reference_date));
    expect(months).toEqual(['2026-08', '2026-09', '2026-10', '2026-11']);
    expect(fields.map((f) => toMonthKey(f.invoice_date))).toEqual(months);
    expect(months).not.toContain('2026-07');
    expect(resolveDocumentValueDate('2026-07-01', '2026-07-24')).toBe('2026-07-01');
  });

  it('a chosen per-month date wins over the placeholder date', () => {
    expect(fixedSliceDateFields('2026-08-15', '2026-08-01')).toEqual({
      invoice_date: '2026-08-15',
      reference_date: '2026-08-15',
    });
  });

  it('single-month link keeps the placeholder month, timestamp trimmed', () => {
    expect(fixedSliceDateFields(null, '2026-08-01T00:00:00')).toEqual({
      invoice_date: '2026-08-01',
      reference_date: '2026-08-01',
    });
  });

  it('no known date leaves the dates untouched', () => {
    expect(fixedSliceDateFields(null, null)).toEqual({});
    expect(fixedSliceDateFields('', undefined)).toEqual({});
  });

  it('flags a chosen date outside the placeholder month', () => {
    expect(isSliceDateOutsidePlaceholderMonth('2026-07-15', '2026-08-01')).toBe(true);
    expect(isSliceDateOutsidePlaceholderMonth('2026-08-20', '2026-08-01')).toBe(false);
    expect(isSliceDateOutsidePlaceholderMonth(null, '2026-08-01')).toBe(false);
  });

  it('paper date falls back to the document date', () => {
    expect(resolveDocumentValueDate('', '2026-07-24')).toBe('2026-07-24');
    expect(resolveDocumentValueDate(null, null)).toBeNull();
  });

  it('converts the list display date to ISO', () => {
    expect(displayDateToIso('01.07.26')).toBe('2026-07-01');
    expect(displayDateToIso('1.7.2026')).toBe('2026-07-01');
    expect(displayDateToIso('')).toBeNull();
    expect(displayDateToIso('bad')).toBeNull();
  });
});

describe('documentValueDateOnValueDateEdit', () => {
  it('leaves the column alone when the value date did not change', () => {
    expect(documentValueDateOnValueDateEdit('2026-08-01', '2026-08-01', '2026-07-15')).toBeUndefined();
  });
  it('keeps the paper date of a fixed-expense slice when its value date is edited', () => {
    // Slice of a July paper booked in August: reference_date is August, paper date July.
    expect(documentValueDateOnValueDateEdit('2026-08-20', '2026-08-01', '2026-07-15')).toBeUndefined();
  });
  it('copies the new value date when there was no separate paper date', () => {
    expect(documentValueDateOnValueDateEdit('2026-08-20', '2026-08-01', null)).toBe('2026-08-20');
    expect(documentValueDateOnValueDateEdit('2026-08-20', '2026-08-01', '2026-08-01')).toBe('2026-08-20');
  });
  it('clears it when the value date is cleared on a row without a separate paper date', () => {
    expect(documentValueDateOnValueDateEdit(null, '2026-08-01', '2026-08-01')).toBeNull();
  });
});

describe('paperDateOf', () => {
  it('prefers the paper date, else invoice_date', () => {
    expect(paperDateOf({ document_value_date: '2026-07-15', invoice_date: '2026-08-01' })).toBe('2026-07-15');
    expect(paperDateOf({ document_value_date: null, invoice_date: '2026-08-01' })).toBe('2026-08-01');
    expect(paperDateOf({ invoice_date: '2026-08-01' })).toBe('2026-08-01');
  });
});
