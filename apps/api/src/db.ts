import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.DATABASE_URL });

export async function migrate(): Promise<void> {
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE TABLE IF NOT EXISTS analyses (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      title text NOT NULL,
      source_type text NOT NULL CHECK (source_type IN ('reader-api', 'server-path', 'url', 'upload')),
      source_reference text NOT NULL,
      requested_by text NOT NULL,
      status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
      progress integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
      created_at timestamptz NOT NULL DEFAULT now(),
      completed_at timestamptz
    );
    CREATE TABLE IF NOT EXISTS findings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      analysis_id uuid NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
      check_name text NOT NULL,
      category text NOT NULL,
      severity text NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
      message text NOT NULL,
      file text,
      location text,
      suggested_fix text,
      intentional boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS findings_analysis_id_idx ON findings(analysis_id);
    CREATE INDEX IF NOT EXISTS analyses_created_at_idx ON analyses(created_at DESC);
  `);
}
