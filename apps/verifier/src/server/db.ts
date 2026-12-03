import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000 });

export async function migrate(): Promise<void> {
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE TABLE IF NOT EXISTS users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), subject text NOT NULL, issuer text NOT NULL,
      email text NOT NULL, name text NOT NULL, role text NOT NULL DEFAULT 'viewer'
        CHECK (role IN ('admin','editor','support','viewer')), created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE (issuer, subject)
    );
    CREATE TABLE IF NOT EXISTS analyses (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text NOT NULL,
      source_type text NOT NULL CHECK (source_type IN ('reader-api','url','server-path','upload')),
      source_reference text NOT NULL, upload_path text, requested_by uuid NOT NULL REFERENCES users(id),
      status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed')),
      progress integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100), error text, profile jsonb,
      created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
      started_at timestamptz
    );
    CREATE TABLE IF NOT EXISTS findings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), analysis_id uuid NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
      check_name text NOT NULL, category text NOT NULL,
      severity text NOT NULL CHECK (severity IN ('critical','high','medium','low','info')),
      message text NOT NULL, file text, location text, suggested_fix text,
      details jsonb NOT NULL DEFAULT '[]'::jsonb, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS oidc_transactions (
      state text PRIMARY KEY, code_verifier text NOT NULL, nonce text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS analyses_status_created_idx ON analyses(status, created_at);
    CREATE INDEX IF NOT EXISTS analyses_created_idx ON analyses(created_at DESC);
    CREATE INDEX IF NOT EXISTS findings_analysis_idx ON findings(analysis_id, severity, created_at);
    CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
  `);
  await pool.query('ALTER TABLE analyses ADD COLUMN IF NOT EXISTS profile jsonb');
  await pool.query('ALTER TABLE analyses ADD COLUMN IF NOT EXISTS upload_path text');
  await pool.query(`ALTER TABLE findings ADD COLUMN IF NOT EXISTS details jsonb NOT NULL DEFAULT '[]'::jsonb`);
  await pool.query('ALTER TABLE analyses DROP CONSTRAINT IF EXISTS analyses_source_type_check');
  await pool.query(`ALTER TABLE analyses ADD CONSTRAINT analyses_source_type_check
    CHECK (source_type IN ('reader-api','url','server-path','upload'))`);
}
