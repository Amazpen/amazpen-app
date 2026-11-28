# STATUS — Amazpen

Last updated: 2026-11-05

## ⚠️ NEXT, FIRST THING (top priority, set by Netanel 22.10)

Maintenance items found by the 22.10 code review. The list is in the private vault note `1 - projects/המצפן.md` (section "22.10.2026, ממצאי בדיקת קוד"), not here: this repo is public. Do these before any other task.

## Session 2026-11-05



Client figures and names for this session and the one below are in the private vault note `1 - projects/המצפן.md`, section "תיעוד פרטי 5.11.2026". This repo is public: keep them out.



- **`/admin/goals` total row did not match the table.** The table lists active suppliers; the totals summed every budget row of the year, also of inactive and deleted suppliers. Fixed: totals use only suppliers in the table.

- **Supplier delete guard had a hole.** Opening a supplier empties its lists until they load, so the delete button showed and the check passed. Fixed: `canDeleteSupplier` in `suppliers/page.tsx` asks the DB, both delete buttons use it, the button hides while loading. Probable cause of the deletion David reported, not proven. Side effect found in review: a fixed supplier with an auto-created invoice now can be neither deleted nor deactivated (L1056 refuses on pending invoices).

- **P&L part held back on purpose (Netanel, 5.11).** Not in this push. A draft for `reports/page.tsx`, `lib/metrics/pnl.ts`, `DailyEntriesModal.tsx` is saved at `C:\Users\netn1\Downloads\amazpen-data\pnl-budget-guard-2026-11-05.patch`; do not apply it as is. Review found: it judges past months by the supplier's status today, so closed months change; auto-created invoices count as a real expense; the annual view tests the wrong period; only 4 of 15 places that read `supplier_budgets` follow the rule (goals email, summary breakdown, AI P&L tool and budget alerts do not); the modal target and actual stop matching. Needs one date-aware rule for the whole system. Until then the `/admin/goals` total and the P&L budget sum can differ, and fixed suppliers that are inactive or deleted can still add an invented expense to P&L. The "copy previous month" flow and the CSV budget import recreate rows of dead suppliers.

- **Closed with David 5.11:** the deleted supplier is not relevant. On his written ok its auto-created invoices were soft-deleted and its budgets set to 0. Details and undo: vault note.

- `public/sw.js` changes on every local production build: keep it out of commits.



## Session 2026-11-01 (check only, no code changed)



- **David 1.11: OCR "בדיקת כרטסת" shows rows from before the chosen range.** Built on purpose on 6.10 (`3eab08ea`, `094f3f71`): those rows are open invoices or invoices settled inside the range. Waiting on Netanel's decision, do not change anything yet. Code: `src/components/ocr/KartesetCheckPanel.tsx`, `fetchRows`. Options and details: vault note.



## Session 2026-10-22

- **David 22.10: "סתיו בכל הצבעים" (new services business, created 22.10) dancer invoice ₪600 (14.10) not on dashboard / P&L. Not a bug:** supplier "נועם נבו" (`7a7c397f-e879-49c7-8487-d28483e143ec`) has `expense_category_id = null`, and open-month labor extras count only employee_costs suppliers in a labor SUBcategory (rule from 21.10, kept on purpose: many real businesses have uncategorized pension-type employee suppliers that the markup already covers). Told David to set the category "קבלן משנה" (the business's only labor subcategory). Her ₪2,700 invoice has reference_date 31.8, so it belongs to August. To check next session: after David sets the category, the ₪600 shows in October (the business has no daily entries; not verified that the dashboard path adds extras when the estimate is 0). Recurring trap: worth a supplier-form warning when an employee_costs supplier has no labor subcategory (behaviour change, ask first).

- **Per-user page access + automated-email opt-out built** (David's request of 21.10). Commits `5b325554` + `286bf466`, pushed 22.10, **LIVE** (`sw.js` BUILD_TIME 22.10 12:03). Message to David sent 22.10 with a 33s how-to video (frames built on a demo user in "הדגמה", user deleted after). Asked him again to answer the 18.10 agreement email.
  - Table `user_access_settings` (`blocked_pages text[]`, `receives_auto_emails bool`; no row = full access). **Already applied live 22.10** (via `execute_sql`; `apply_migration` fails on this instance: no `supabase_migrations` schema). After creating a table, run `NOTIFY pgrst, 'reload schema'` or PostgREST answers PGRST205 until restart.
  - UI: `admin/users` edit dialog, "גישה לדפים" checkboxes + "מקבל מיילים אוטומטיים". Keys in `src/lib/access/pages.ts`; server checks in `src/lib/access/server.ts` (fail open, admins never blocked).
  - Blocked page: greyed in sidebar, direct URL redirects to `/` (client-side guard in `(dashboard)/layout.tsx`). AI key also covers `/agent`; `/api/ai/*` chat routes and `/api/agent/chat` return 403.
  - Emails: opted-out users are filtered in weekly-summary, open-expenses, missing-invoices, upcoming-payments, business-summary-report, budget-alert (+check-all), send-goals-email, bonus-push (employee dropped from To only, David/owners keep the copy).
  - **n8n:** workflow `8uA4LH4CS3qAqlQN` (karteset requests) read owners straight from `business_members`; its "Enrich With Business Info" node now skips opted-out owners (changed 22.10 via REST API, backup in the session scratchpad). The David-only reminder workflows (U2TJZO5PwGveQYWS, rscS38HLgDc78Oe4, sKFFS3W62OAy12A8) need the same filter if they ever email owners.
  - **Known limits (tell David):** blocking hides the page only; its numbers still show on the dashboard and supplier cards, and an AI that is on sees all data. The OCR "מרכזת" tab is not hidden by the מרכזת V. If every owner of a business opts out, n8n workflows that skip a business with no recipient also skip David's copy (not checked in n8n).
  - Other items found in review: see "NEXT, FIRST THING" above.

## Session 2026-10-21

- **Supplier CSV import reads "מספר חשבון בהנהלת חשבונות"** (David's request, 20.10). Shared `src/lib/suppliers/csvImport.ts`, so both "ייבוא ספקים" and the new-business wizard. Aliases include `מספר חשבון בהנה"ח`, `מס' חשבון...` and `חשבון לקוח/ספק` (curly-quote forms listed as aliases; the shared header normalizer was NOT widened, that would start reading a curly `מע’מ` VAT header). The bare "מספר חשבון" (bank account) and "חשבון בהנה"ח" (may be the name) are deliberately NOT mapped. Digits only: "8,134"/"8134.0"/direction marks are cleaned; "#N/A", "0", "8134.50" are dropped with a warning; a number shared by two suppliers in the file gives a warning. Live 21.10 (`sw.js` BUILD_TIME changed ~4 min after push); not yet tried with a real file through the UI. Message to David sent 21.10 (column name, invalid numbers are flagged, existing suppliers are not updated from the file). Tests: `csvImport.test.ts`. ⚠️ Existing suppliers are still skipped by the import, so it cannot backfill the 958 missing numbers.

- **David: in "הדגמה" a manual ₪100,000 staffing-company invoice (supplier "עובדים כ\"א", invoice `754ec7e1-afeb-486b-b1d4-e43b8c7d4478`, Oct 2026) showed in ניהול הוצאות but not on the dashboard or the P&L.** First answer ("by design, close the month") was WRONG and is withdrawn: daily entries never include an outside staffing company, so it must add on top of the estimate while the month is open.
- **Fix (commit below, pushed = live):** new `src/lib/labor/openMonthExtras.ts`. Open month: labor = daily estimate + invoices of `employee_costs` suppliers whose category is a SUBCATEGORY of "עלות עובדים"/"עלויות עובדים", excluding close invoices (`labor_close_id`). Applied in dashboard (`(dashboard)/page.tsx`), agent `lib/metrics/expenses.ts`, and P&L totals (`reports/page.tsx`, `lib/metrics/pnl.ts`; the P&L labor ROW already added these, the profit did not). Employee suppliers without a labor subcategory (e.g. פתרונות לחיות pensions) are NOT added: the markup estimate covers them.
- **"סגור חודש" no longer double-counts:** `/api/labor-close` POST now subtracts what manual (non-close) invoices already recorded per supplier that month and invoices only the remainder.
- **Data:** supplier "עובדים כ\"א" (הדגמה) set to category "עלויות כ\"א נוספות". It had no category at all; the supplier form is fine.
- **Live impact:** הדגמה Oct labor ₪66,198 → ₪166,198. סושי קונה: "ויזה עובדים זרים" now counts in dashboard + profit (May ₪8,695, Sep ₪9,755). No other real business affected.
- **Known gaps, not fixed:** weekly email / business-summary-report, metrics/refresh (business_monthly_metrics), multi-business cards (`page.tsx` ~1214), goals page and DailyEntriesModal still show estimate only; "שינוי מחודש קודם" compares against estimate-only months. Message to David sent 21.10 (fix explained, supplier must sit in a labor subcategory). Live build 21.10 20:34 verified via `sw.js` BUILD_TIME.

## Session 2026-10-20

- **The 51 unlinked-payments list is closed.** David returned `תשלומים-לא-משויכים.xlsx` with a note per row. Checked every row against the DB: his "נמחק" / "טופל" rows are really gone or linked, with the exceptions below. We hard-deleted 16 payments (same way as `handleDeletePayment`: splits, links, payment; none had invoice links): 14 of inactive clients (מאמא רסקו 1, שמה שמה אילת 2, תמר שילון 11), פרגו דיב אנד רד ₪1,180 of 30.7 (David: not in the bank; the other five ₪1,180 payments that day each sit on a different month's invoice), and פרגו זאפ גרופ ₪88.09 of 5.6.2025. David asked to link the ₪88.09 to invoice 4017999 and fix it to ₪103.95, but that invoice is already paid by a separate ₪103.95 payment of the same day, so ₪88.09 was a net-of-VAT duplicate; deleting it gives the result he wanted. Backup of every deleted row and David's file: `C:\Users\netn1\Downloads\amazpen-data\unlinked-payments-2026-10-20\` (outside the repo, client data). Message sent to David the same day.
- **Left open on purpose (David):** ש.ד.ר תמיר ₪198 (supplier owes the business), VAT payments סושי קונה ₪33,314 and פתרונות לחיות ₪8,765.
- **Asked David, waiting:** (1) פתרונות לחיות, הובלה יבשתית ₪1,652 of 26.3 (`8830ae4f-ebb1-4962-b463-fbb3165ad147`): he marked it deleted, it is still there, unlinked. (2) אושי אושי, מע"מ ₪62,541 of 24.9 (`a9ae1d6d-dd40-47bf-b6c3-99be8d526be3`): marked "טופל" but still unlinked.
- **יובל סמואל (פתרונות לחיות, supplier `c23d1c57-612c-4db3-8805-3b4c1c194779`): David's own reconciliation, no task for us.** Supplier ledger ₪99,684 vs Amazpen ₪91,510.33. Two invoices are missing in Amazpen (354-1883 ₪1,789, 354-1712 ₪3,834.70; searched invoices and delivery notes, not there, never entered). ₪2,549.97 is left; David asked the supplier for an aging report. Oldest open invoice in Amazpen is 10.8.2026, so if the gap is older it is likely a legacy Bubble invoice marked `paid` with no payment (hypothesis). Matching the ledger line by line for him would be accounting work, outside maintenance (billable); fixing a wrong invoice he points to is maintenance.

## Session 2026-10-12

- Deleting user עידו לוי failed with "cannot update view daily_summary": the delete-user route listed `daily_summary` (a view over `daily_entries`) in its cleanup list. Removed it, commit 8c416774, LIVE (Dokploy deploy done 21:50). Message sent to David to delete him again.
- OPEN (next session, first thing): verify עידו לוי is fully gone. At session end his auth account was already deleted, but `profiles` and 1 `business_members` row for id `d07b791d-a319-4f2e-b335-536029269bcd` were still there (David had not retried yet). Check: `select count(*) from profiles where id='d07b791d-a319-4f2e-b335-536029269bcd'` and the same on `business_members.user_id` should both be 0. If David's retry fails, read the error text: the route continues past "user not found" by design.

## Session 2026-10-11 (David's reports via Netanel)

- **Cashflow lost 10bis income (סושי קונה). Fixed and deployed.** The cashflow fetched income entries only 2 months before the display start, so 10bis entries of Jul 26-31 (settling Oct 15, `settlement_month_offset` 3) never loaded. Lookback is now 7 months (editor allows offsets up to 6). Commit `f440aad1`, `src/app/(dashboard)/cashflow/page.tsx`. David also fixed his 10bis periods: they overlapped on day 26, now 1-25 and 26-31.
- **פרגו, חצי חצי, invoice 786: data, not a bug.** The same ₪1,970 transfer was entered twice (אסנת 6.7 unlinked, David 24.9 linked). David deleted אסנת's row on 11.10. Invoice stays `paid`, correct.
- **סושי קונה, אביב קופות shows "מקדמה לספק" -₪407.01.** No May invoice exists any more, but three ₪407.01 card payments do, and two of them (20.7 and 21.7) sit on the July invoice. The 21.7 one (`5fbf37bd-ca00-46d5-bd29-0fc4aa9b8f4f`) was probably for May. Not touched: delete only if David confirms May was never paid.
- **HAISEN (פתרונות לחיות) shows -₪19,612.** That is payments minus invoices. Many payments are unlinked and some look double-counted (March advance ₪3,906 plus full payment; May ₪8,547.12 "השלמה" on an invoice already fully paid; Nov 2025 paid ₪3,039 over the invoice). Asked David for the supplier ledger. The ₪5,790 gap between the card header and its monthly table is explained below.
- **Deleting one of several payments left the invoice `paid`.** David hit it (his point 3 on 11.10). Fixed and deployed the same evening, see below.
- **Second unlinked-payments list sent to David (closed 20.10, see above):** 51 payments across all real businesses (excluding "הדגמה"), file `תשלומים-לא-משויכים.xlsx` on Netanel's desktop. David says he will clean them all. He expects 1 at הנקודה הקסומה; there are 3 (טלזר 019 ₪14,539; ראנד מסחר ₪42,128; ש.ד.ר תמיר ₪198, which is really the supplier owing the business). A permanent "unlinked payments" screen does not exist; it would be a new feature (billable).

### Repo moved, and what comes next

- **Working copy moved on 2026-10-11** to `C:\Code\BrainboxAI\1 - projects\amazpen` (fresh clone). Carried over: local-only branches, `.env.local`, `.mcp.json`, `.claude/` hooks/skills/settings, `content-marketing/`, Claude memory. The old stash is now branch `stash/pending-payments-report-wip` (WIP of the "דו"ח ממתינים לתשלום" report). `npm ci` and `tsc --noEmit` pass here; `npm run dev` not tried yet. Old folder `C:\Users\netn1\Downloads\amazpen-new` is a backup only: delete it after Netanel confirms (remove junctions inside first).
- **Open decision (Netanel): issue tracking.** Proposal: every David report becomes an issue, labels `באג` (maintenance, included) / `פיצ'ר` (billable, needs approval) / `נתונים` (data fix) / `מחכה לדוד`, commits close issues with `Fixes #n`, bigger changes go through a branch + PR. Repo `Amazpen/amazpen-app` belongs to the client account (we have WRITE, 0 issues today), so issues there are visible to David. Alternative: keep tickets as files inside the project. Once chosen, open tickets for the open items in this file.
- **Next in order:** (1) David's answers on אביב קופות ₪407 and the HAISEN ledger, (2) his two answers from 20.10 (הובלה יבשתית ₪1,652, אושי אושי VAT ₪62,541). The 51-payment cleanup is done (20.10). Note: David deleted the HAISEN ₪9,136.90 payment of 21.3 himself, so the "link it to HSLJJ260114-08" question is moot. Message sent to David on 11.10 late evening: payment-delete fix + 3 HAISEN questions (link the 21.3 ₪9,136.90 payment to HSLJJ260114-08? is 10.11.2026 a typo for 10.10? delete the three ₪0 payments?). Waiting for his answers.

### Later on 2026-10-11 (deployed: commit `8d90fdcf`, live build 11.10 22:29 verified via `sw.js` BUILD_TIME)

- **Deleting one of several payments now recomputes the invoice.** `handleDeletePayment` in `src/app/(dashboard)/payments/page.tsx`: no payment left -> `pending` (as before); payments left -> `paid` if they still cover the invoice (gap < ₪0.01), else `partial` with the real `amount_paid`. Uses `fetchPaidByInvoice` + `openBalanceOf`.
- **Ghost links fixed in `src/lib/payments/paidByInvoice.ts`.** 2,668 `payment_invoice_links` rows have `amount_allocated = 0` (1,610 on the payment's own FK invoice). `fetchPaidByInvoice` treated any link as "counted via links" and dropped the FK, so those invoices looked unpaid (also in the /payments open-invoice picker). Now only links with money suppress the FK, same rule as the /suppliers monthly breakdown. tsc clean, vitest 94/94. No unit test covers `paidByInvoice.ts` yet.
- **HAISEN ₪5,790 gap explained, no code bug.** Card header = sum of all payments; monthly table = full total of each `paid` invoice + `partial` amount_paid + unlinked payments. Gap = HSLJJ260114-08 (₪12,800, only ₪3,970.70 linked; the ₪9,136.90 payment of 21.3 "סוגר את HSLJJ260114-08" is unlinked, so the table counts ₪8,829.30 twice) minus HSLJJ251110-01 (₪14,414 invoice, ₪17,453.56 paid, table shows ₪3,039.56 less). 8,829.30 - 3,039.56 = 5,789.74. Fix is data: link the 21.3 payment to the January invoice, with David's OK. Data has changed since: header now ₪236,927, table ₪242,717, gap unchanged.
- **HAISEN data oddities to ask David about:** a payment dated **10.11.2026** (₪8,273.53, in the future, probably a typo for 10.10), and three ₪0 payments (31.12.2025, 27.1.2026, 16.2.2026).

## Where we are

Production (`master`, deployed via Dokploy app `gwRa6aVPZ7M34yLydoNFx`) is at `59ea82c6` (code fix `8d90fdcf`, deployed and verified 2026-10-11 22:29). Later STATUS.md-only edits are local until the next code change. All of David's bug reports from 6.10.2026 are fixed and live:

- **Supplier monthly summary** (Bezeq at פרגו נס ציונה, ייעוץ DBC at פתרונות לחיות). The monthly total now groups invoices by value date (`reference_date ?? invoice_date`), the same way as the expenses page. Commit `75226f76`, in `suppliers/page.tsx` and `lib/metrics/suppliers.ts`.
- **OCR dispute reason** "חסר מספר הקצאה" added. Commit `4bb1c5f7`.
- **Karteset check in OCR.** Earlier invoices that are still open, or that were paid by a payment inside the checked range, now show as "יתרה מתקופה קודמת". Commits `3eab08ea` and `094f3f71`.
- **שכירות חולון (פתרונות לחיות): data fix only.** One ₪191,160 payment was linked to 12 invoices of ₪15,930 each.

## Waiting on David

- **21.10: per-user page access + email opt-out (David's request for a partner's leads, not built yet).** Agreed shape: in `admin/users`, a V per page per user; unchecked = greyed in the sidebar, not clickable, direct URL redirects to `/`. Defaults all checked (existing users unchanged); admins always see everything; the top buttons (AI, OCR, מרכזת) are in the list too. Plus a V "מקבל מיילים אוטומטיים": today every automated email goes to the member's `profiles.email` (= login), via `business_members` role owner/admin in ~8 routes (weekly-summary, open-expenses, missing-invoices, upcoming-payments, business-summary-report, budget-alert + check-all, send-goals-email), so "put a different email" would break login and password reset. Message sent 21.10. **David answered 22.10:** the AI is simply one more V; for these users it is turned off (no per-topic AI restriction needed). He also said the agent "דדי" (`/agent`) is not in use for now: good but not accurate enough. Nothing left open with David on this. Built 22.10, see "Session 2026-10-22".

- **The 78 unlinked payments list (sent 6.10) is done.** David returned it on 8.10 and it was processed (confirmed by Netanel on 11.10). Source files stay in `C:\Users\netn1\Downloads\amazpen-data\unlinked-payments-2026-10-06\` (outside the repo: client data).
- **Still open with David, all from 11.10:** אביב קופות ₪407 (above), the HAISEN questions (above), and (from 20.10) the two leftover rows of the 51-payment list.
- **Rule:** paying a supplier before the invoice exists is David's intended workflow, especially for imports (e.g. HAISEN). An unlinked payment is not an error on its own.
- **Business "הדגמה" is our test business.** It is not part of David's review.
- **18.10: David reported "נתונים במקום" in הדגמה shows 0.00 change. Not a bug.** The row compares average per order, and the demo data has exactly ₪98.07 per order in Sep and Oct; demo data starts Nov 2025, so no prev-year value either. Answer sent; asked him whether to vary the demo data (data only, no code). Showing "אין נתונים" instead of 0 when there is nothing to compare would be a billable feature, not raised yet.

## Open, not deployed

- **Supplier card "נותר לתשלום".** The card counts invoice status and ignores unlinked prepayments, so a supplier with a deposit looks fully owed.
  - A fix exists on branch `worktree-agent-ab900dea6217382f7` (commit `87cf8950`, new `src/lib/suppliers/openBalance.ts`). It was deliberately **not deployed**: a data check showed 64 suppliers changing and 42 going negative, because unlinked payments were subtracted twice.
  - Revisit only after David's linking is done. It is a behaviour change, not a bug fix, so it needs David's approval and may be billable.
  - `src/lib/metrics/suppliers.ts` still uses the old card balance logic on purpose.
- **Legacy data trap.** About 2,800 old invoices are marked `paid` with no payment record (Bubble import). Never compute an open balance from payments alone.

## Parked

- **CI/CD (11.10.2026): Netanel chose to wait.** No GitHub Actions exist. State that day: `tsc` clean, `eslint` 0 errors / 3 warnings, vitest 94/94. Key fact: Dokploy auto-deploys on every push to `master`, so CI alone would not stop a broken deploy; that needs autoDeploy off and the deploy triggered from GitHub after checks pass. Proposed plan: step 1 checks only (tsc, lint, vitest, build), step 2 deploy gated on them. Build needs `NEXT_PUBLIC_*` as GitHub secrets; repo is the client's, so David sees it.

## Do not start

- Do not delete any payment without David's explicit OK.
- Do not deploy `87cf8950` as-is.

## Session 2026-11-27: OCR fixed-expense split lands in one month

- Bug: an OCR document split across several fixed-expense months (David, 27.11: Aug-Nov) landed all slices in the month of the form's value date. Reports group by `reference_date`.
- Decided (Netanel, option B): new column `invoices.document_value_date` keeps the date printed on the paper for the accountant views; each slice writes its own month into `invoice_date` and `reference_date`.
- Code: branch `worktree-agent-a528635b8c243e3a1` (worktree `.claude/worktrees/agent-a528635b8c243e3a1`), commits `380fbe53` + `e9967ebd`. Helper `src/lib/fixedExpenseSliceDates.ts` + tests. tsc 0, `Tests 124 passed`. Not pushed, not deployed.
- Migration `db/migrations/20261127_invoices_document_value_date.sql` NOT applied. Order: apply it on prod (execute_sql, then `NOTIFY pgrst`) BEFORE deploying the code, or every OCR approve fails.
- Gate: /code-review max running on `3c11bb6b..HEAD`; then /security-review, gate record (tier high), Netanel's ok on SQL + push.
- Next after this ships, as a separate change: old bugs 2-5 from the 27.11 review (paid split puts the whole payment on the first slice; single-month link can double-count; switching supplier writes onto the previous supplier's placeholder; "חלוקה שווה" rounding blocks save). Reproduce each first.
- Also open: `intake/expense/route.ts:142,172` same date bug; old mis-dated split rows and two live payments wait for David.
- 27.11 round-2 review (/code-review max on 3c11bb6b..e9967ebd): 14 findings, full JSON `C:\Users\netn1\AppData\Local\Temp\claude\e3aad48091b192bc\f9475e92-b995-4b33-a403-256f8cd04299\scratchpad\final-findings.json` (temp, may be cleared). Netanel decided: (a) due dates and karteset check follow the PAPER date (`document_value_date ?? invoice_date`, KartesetCheckPanel.tsx ~257/283/343, payments/page.tsx ~2285-2294); (b) fix the same collapse in /expenses manual link to a fixed month (expenses/page.tsx ~2627-2643, use fixedSliceDateFields, referenceDate only into document_value_date) in THIS change.
- Also fix before shipping: expenses edit popup (~3489) must not overwrite document_value_date for fixed slices (load document_value_date into the edit row; copy only if it was null or equal to old reference_date); ConsolidatedInvoiceModal.tsx ~553 edit update also writes document_value_date; stale comments accounting-review ~362/375. Round 3 of 3 max after these fixes.
- 28.11 round 3 done. Commits d5518b81 (edit popup, markezet, karteset + due date by paper date, /expenses manual link keeps placeholder month) and 3f634974 (after round 3: document_value_date is written ONLY on fixed-expense slices; ordinary rows stay NULL so their due date, karteset and accounting review behave exactly as before). tsc 0, eslint 0 errors, `Tests 125 passed`. /security-review: no findings. Not pushed. Round-3 JSON: `C:\Users\netn1\AppData\Local\Temp\claude\e3aad48091b192bc\28d65866-e8bf-43fa-9b70-860fb3c26f7e\scratchpad\round3-findings.json` (temp). Review cap (3 rounds) reached: 3f634974 was not reviewed by a 4th round; Netanel decides on the page.
- Open decisions for the approval page: (D1) /expenses manual link with untouched dates stores TODAY as the paper date (both date fields default to today), so due date counts from today. Default: write document_value_date only if the user changed a date, else NULL. (D2) split bill: every slice now gets the same due date from the paper date (standing order shows January for the May slice). Default: for standing-order use the later of slice month and paper date. Neither is fixed yet.
- If pushed before the SQL: OCR approve, manual add, link-to-fixed, accounting review, pending payments and karteset all break (they read/write the new column). SQL first, `NOTIFY pgrst`, check the column exists.
- Next, in order: (1) approval page (answer-me-with-html): D1, D2, SQL, push; (2) SQL on prod + check; (3) gate record tier high, push, deploy, check live; (4) separate change: old bugs (pre_existing list in round-2 and round-3 JSON), reproduce each first.
- 28.11 SHIPPED: Netanel approved on the page (D1: untouched dates store NULL; D2: standing-order slices due from the later of slice month and paper date; SQL then push). Commit 9563a6f2 adds both (132 tests). SQL applied on prod 28.11; checked: PostgREST `select=document_value_date` HTTP 200, a fake column 400. Gate record high, Netanel clicked approve, pushed `3c11bb6b..9563a6f2` to master. Dokploy deployment `dwTwlSyUPNx3fVLSop8iY` started 09:45:52 UTC. Deploy LIVE: sw.js build timestamp 2026-11-28 09:48:52 UTC, /api/health 200. NOT yet checked in the browser: OCR approve of a split, /payments and karteset load.
- 28.11 David message drafted (not sent by me) in WhatsApp group "הקמת המצפן - קבוצת עבודה": fix is live + list of 12 old split bills (27 slices, 5 businesses, test business excluded) whose slices all count in one month, with the month each should be in (= each slice's invoice_date month). Query: fixed-expense supplier, same invoice_number, >1 row, fewer distinct reference_date months than invoice_date months. Waiting for David's answer before any data fix. Odd one: חשמל הסולל 300070853342 slices 12/25+01/26 counted 08/26.
- Data fix when David approves: for each slice FIRST set document_value_date = old reference_date, THEN reference_date = invoice_date. Only the rows David approves.
- 28.11 checked live in the QA browser (profile amazpen-verify): /payments pending report request with document_value_date HTTP 200; /expenses invoice list requests 200, no 4xx, no console errors; karteset `.or()` filters return 200 on the live API (anon, empty rows). Karteset screen itself not opened.
- 28.11 message SENT to David (by Netanel) in the WhatsApp group.
- Next: (1) wait for David on the 12 old bills; (2) David's answer on the 12 old bills, then the data fix; (3) separate change: old bugs from round-2/round-3 JSON, reproduce each first; intake/expense/route.ts:142,172 same collapse; old mis-dated slices need David's ok (copy reference_date into document_value_date BEFORE moving dates).
- 28.11 David approved ALL 12 (via Netanel: "שיפצל לפי החודש שנבחר"). Data fix APPLIED on prod: 27 slices (5 businesses, test business "בדיקות" left alone), one UPDATE `document_value_date = reference_date, reference_date = invoice_date`, guarded by id list + `document_value_date is null`. RETURNING showed 27 rows, paper dates match the backup. Re-ran the detection query: only "בדיקות" remains. Monthly summary trigger refreshes both old and new month on UPDATE (checked its code). Backup of the old values: `C:/tmp/amazpen-backups/2026-11-28-split-dates-before.csv` (outside the repo). Not checked in the UI: the reports page per month.
- Next: separate change, old bugs from round-2/round-3 JSON (still in temp, paths above), reproduce each first; plus intake/expense/route.ts:142,172 same collapse.
- 28.11 reply to David SENT (by Netanel): 12 bills fixed, paper date kept, months' totals changed (re-run reports/bonus), חשמל הסולל 2 moved to 12/25+01/26.
- Open bugs (pre_existing, from round-2/3 JSON; none reproduced yet). Order agreed: 1+2 first, then 3+5.
  1. OCRForm.tsx ~443 / ocr/page.tsx ~803: switch fixed supplier A->B keeps A's ticked placeholder; approve writes B's bill onto A's placeholder (no supplier_id in update), B gets no invoice, payment for B links to A.
  2. expenses/page.tsx ~2643/2653/2464: same overwrite in /expenses (scan re-matches supplier after a month was picked; or edit-popup pick leaks into the next add). Before fixing: query prod for placeholders already carrying another supplier's bill.
  3. ocr/page.tsx ~838: split approve, one slice fails, still "המסמך נקלט בהצלחה" and doc leaves queue.
  4. expenses/page.tsx ~7250: edit popup fixed-month pick does nothing on save.
  5. api/intake/expense/route.ts:142,172: same month collapse as today's fix.
  6. payments/page.tsx ~2298: שוטף 30 January invoice due 31.03 instead of end of Feb (verified by running a copy). Ask David the rule first.
  7. ocr-business/page.tsx ~609: does not set payment_verified_at like /ocr.
  8. accounting-review ~66: old single-month /expenses links (before 28.11) show paper date vs placeholder date inconsistently; today's data fix did not cover them (it only matched multi-row bills).
  9. expenses/page.tsx ~3716: reopen right after save can write the old invoice_date back. Rare.
  Found by the 28.11 /code-review max of the bugs 1+2 fix (pre-existing, not fixed, same "pick outlives supplier change" class):
  10. expenses/page.tsx ~2803: on-account payment pick (`linkToUnlinkedPaymentId`) is never reset by popup close, edit close or a scan that changes supplier; save re-points that payment to the new invoice with no supplier filter and marks it paid. Most serious of the new ones.
  11. expenses/page.tsx ~3171/2931: "חשבוניות פתוחות נוספות" picks (`paidSelectedInvoiceIds`) survive a supplier change (dropdown or scan); save marks the old supplier's invoices paid.
  12. expenses/page.tsx processOcr ~2461: a scan that changes supplier skips handleSupplierChange: `linkToCoordinator` kept (bill saved as a delivery note), no-VAT mode kept (VAT 0), the new supplier's fixed months never fetched (new invoice beside the open placeholder).
  13. expenses/page.tsx handleSupplierChange ~2220: no stale-response guard; a slow reply for the previous supplier refills its months/payments under the new one.
  14. api/ai/actions/route.ts ~207: payment action trusts invoice_ids from the body, no check they belong to supplier/business.
  (Parked: browser time zone west of UTC shifts dates by a day; not relevant in Israel.)
- David's own 27.11 manual fix (the Aug-Nov bill) lost its paper date; due date now counts from the slice month. Ask him only if it matters.
- 28.11 bugs 1+2 (fixed-month link writes onto another supplier's placeholder): branch `fix/fixed-link-supplier-guard`. Gate (high) done 28.11: /code-review max (4 finders) found 7 issues caused by the fix (extras written after a 0-row primary, mismatch message never shown on OCR pages, 0-row extra silent, failed refetch wiped picks, prune left extras without a primary, old supplier's months clickable during refetch, no deleted_at filter); all fixed in the same commit. Pre-existing ones listed as bugs 10-14 below. /security-review: no findings. tsc 0, eslint 0, 132 tests. Netanel approved. The follow-up fixes were NOT re-checked in the browser.
  - Prod damage (read-only check): ONE real case. פרגו נס ציונה, placeholder `1902b02c-058c-4121-bb57-0ccf7d1af63a` of "דיב אנד רד משלוחה לב המושבה" (created 31.8, ₪1,180) overwritten 18.10 by OCR doc `7f29fc44` with Wolt bill 5074543 ₪1,168.19; the Wolt payment (supplier "וולט- פרגו") points at it. Wolt has no own invoice; דיב אנד רד lost its month. Cleanup waits for David.
  - Reproduced bug 2 in local dev (writes blocked by a fetch wrapper, nothing reached prod): fixed A=חשמל, month Aug 2026 (`66f5a43e`), scan matched B=חברת שיווק - ריטיינר, save sent PATCH id=eq.66f5a43e with B's bill. After the fix, same steps: POST insert for B, no PATCH to A. Bug 1 (OCR screen) NOT reproduced in the browser: no pending OCR doc in "בדיקות"; evidence is the prod case + code.
  - Fix: OCRForm clears picked months when supplier/business changes and prunes picks not in the fetched list; /expenses clears on scan supplier change and on edit-popup close; all three fixed-link updates filter by supplier_id + business_id and fail with FIXED_LINK_MISMATCH_MESSAGE on 0 rows (installed postgrest-js 2.93.3 turns PostgREST's 406 "0 rows" into data null; server answer checked).
  - NEW bug found (not fixed, add to the list): editing an invoice's supplier leaves its payment on the old supplier. 5 prod cases 07-11.2026 (invoices 0264e3fc, 5d4690dd, d3ee4338, 7502bdc8, ad5ba2d5). Most older mismatches are from the Bubble import (13-14.4.2026), not app bugs.
- RULE (Netanel 28.11): no edit of client data without David's explicit ok, even an obvious fix. Read-only checks, list for David, then only what he approved.
- Next, in order: (1) finish the gate on `fix/fixed-link-supplier-guard`: /code-review max result (running in background at the time of writing; if lost, run it again), fix or close each finding, /security-review, re-run tsc/eslint/vitest, gate record tier high, Netanel's ok, commit, push, deploy check; (2) message to David (only after Netanel's ok): the 18.10 Wolt case (placeholder 1902b02c) and the 5 payments left on an old supplier, ask what to do; nothing changes in data before his answer; (3) bugs 3+5 from the list above.
