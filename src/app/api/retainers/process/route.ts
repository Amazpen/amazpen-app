import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';

// DISABLED 18.12.2026 (Netanel's decision).
//
// This cron used to write a retainer's income into daily_income_breakdown on
// its billing day. It never ran in production (customer_retainer_entries was
// empty and no n8n workflow called it), and it is now redundant: the DB trigger
// bridge_customer_payment_to_daily_income writes income when the customer
// actually pays. Running both would count the same month's income twice.
// It also had wrong VAT math (vat_percentage is stored as 0.18, the code
// divided it by 100 again) and ignored customers.is_foreign.
//
// To see or restore the old logic: git log -- src/app/api/retainers/process/route.ts

export async function POST(request: NextRequest) {
  const apiKey = request.headers.get('x-api-key');
  const cronSecret = request.headers.get('x-cron-secret');
  const validKey = process.env.INTAKE_API_KEY;
  const validCron = process.env.CRON_SECRET;

  let authorized = false;
  try {
    if (validKey && apiKey) {
      authorized = timingSafeEqual(Buffer.from(apiKey), Buffer.from(validKey));
    }
    if (!authorized && validCron && cronSecret) {
      authorized = timingSafeEqual(Buffer.from(cronSecret), Buffer.from(validCron));
    }
  } catch { /* length mismatch = unauthorized */ }
  if (!authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  return NextResponse.json(
    {
      processed: 0,
      disabled: true,
      message: 'Retainer cron is disabled: income is recorded from customer payments.',
    },
    { status: 410 }
  );
}
