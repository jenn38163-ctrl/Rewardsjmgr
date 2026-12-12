import { readFileSync, existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { Pool } from 'pg';
import * as dotenv from 'dotenv';

dotenv.config({ path: ['.env', '../.env', '.env.example', '../.env.example'] });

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
    databaseUrl.includes('supabase') ||
    (process.env.NODE_ENV === 'production' && !isLocalHost));

async function runMigrations() {
  console.log('--- Starting PostgreSQL Database Migrations ---');
  console.log(`Connecting to: ${databaseUrl.replace(/:[^:@]+@/, ':*****@')}`);

  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: isSslRequired ? { rejectUnauthorized: false } : false,
  });

  const client = await pool.connect();
  try {
    const primaryDir = join(__dirname, '../../db/migrations');
    const fallbackDir = join(process.cwd(), 'server/db/migrations');
    const migrationsDir = existsSync(primaryDir)
      ? primaryDir
      : existsSync(fallbackDir)
        ? fallbackDir
        : null;

    if (!migrationsDir) {
      throw new Error(`Migrations directory not found at ${primaryDir} or ${fallbackDir}`);
    }

    const migrationFiles = readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    for (const file of migrationFiles) {
      const fullPath = join(migrationsDir, file);
      const sql = readFileSync(fullPath, 'utf8');
      console.log(`Executing migration: ${file}...`);
      await client.query(sql);
      console.log(`Migration ${file} applied successfully.`);
    }

    const res = await client.query(`
      SELECT table_name 
      FROM information_schema.tables 
      WHERE table_schema = 'public' 
      ORDER BY table_name;
    `);
    console.log('Verified database tables in public schema:', res.rows.map((r) => r.table_name).join(', '));
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Migration failed:', err.message || err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

runMigrations();
