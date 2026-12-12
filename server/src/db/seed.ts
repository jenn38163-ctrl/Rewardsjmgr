import { Pool } from 'pg';
import * as dotenv from 'dotenv';

dotenv.config({ path: ['.env', '../.env', '.env.example', '../.env.example'] });

if (process.env.NODE_ENV === 'production' && process.env.ALLOW_PROD_SEED !== 'true') {
  console.error('Refusing to run db:seed when NODE_ENV=production. Only run seed.ts in local or staging.');
  process.exit(1);
}

const databaseUrl =
  process.env.DATABASE_URL ||
  'postgresql://gateway_admin:gateway_secure_pass_2026@localhost:5432/rewards_gateway';

const isLocalHost =
  databaseUrl.includes('localhost') ||
  databaseUrl.includes('127.0.0.1') ||
  databaseUrl.includes('@postgres:');

const isSslRequired =
  !databaseUrl.includes('sslmode=disable') &&
  (databaseUrl.includes('sslmode=require') ||
    databaseUrl.includes('railway') ||
    databaseUrl.includes('supabase'));

async function runSeed() {
  console.log('--- Seeding System Chart of Accounts & Non-Prod Baseline Floats ---');
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: isSslRequired ? { rejectUnauthorized: false } : false,
  });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // Seed standard INR chart of accounts for local/staging testing
    await client.query(`
      INSERT INTO accounts (code, name, type, currency, balance_cents) VALUES
      ('ASSET:CASH_FLOAT_INR', 'Main Operating Cash Float', 'ASSET', 'INR', 100000000),
      ('ASSET:ZENDIT_PREPAID_INR', 'Zendit Gateway Prepaid Float (INR)', 'ASSET', 'INR', 50000000),
      ('ASSET:GIFTBIT_PREPAID_INR', 'Giftbit Brand Float (INR)', 'ASSET', 'INR', 25000000),
      ('LIABILITY:USER_WALLETS', 'Customer Wallet Balances', 'LIABILITY', 'INR', 0),
      ('LIABILITY:PENDING_DISPATCH', 'Orders In-Flight Escrow', 'LIABILITY', 'INR', 0),
      ('REVENUE:GATEWAY_FEES', 'Marketplace Transaction Margin', 'REVENUE', 'INR', 0),
      ('EXPENSE:GATEWAY_FEES', 'Provider Wholesale Cost of Goods', 'EXPENSE', 'INR', 0),
      ('EXPENSE:REFUNDS', 'Settled Customer Refunds', 'EXPENSE', 'INR', 0)
      ON CONFLICT (code) DO NOTHING;
    `);

    await client.query('COMMIT');
    console.log('Baseline non-prod seed data verified and loaded.');
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Seeding failed:', err.message || err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

runSeed();
