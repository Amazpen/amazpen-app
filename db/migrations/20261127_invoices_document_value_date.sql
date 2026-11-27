-- תאריך המסמך (document_value_date): the date printed on the paper, the
-- "תאריך ערך" the user typed when approving an OCR document. Fixed-expense
-- slices write their own month into invoice_date and reference_date (reports
-- group by reference_date), so the paper date is kept here for the
-- accountant-facing views (accounting review, Summit export).

ALTER TABLE public.invoices ADD COLUMN IF NOT EXISTS document_value_date date;

NOTIFY pgrst, 'reload schema';
