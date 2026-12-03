import { pool } from './db.js';
import { config } from './config.js';
import { analyzeEpub } from './services/analyzer.js';
import { ingest, ingestUploaded } from './services/ingestion.js';

let running = false;
export function startWorker(): () => void {
  const timer = setInterval(() => void processOne().catch((error) => console.error('worker failure', error instanceof Error ? error.message : 'unknown error')), config.WORKER_POLL_MS);
  timer.unref();
  void processOne().catch((error) => console.error('worker failure', error instanceof Error ? error.message : 'unknown error'));
  return () => clearInterval(timer);
}

export async function processOne(): Promise<boolean> {
  if (running) return false; running = true;
  const client = await pool.connect();
  let analysisId: string | undefined;
  let cleanup: (() => Promise<void>) | undefined;
  try {
    await client.query('BEGIN');
    const claim = await client.query(`SELECT id,source_type AS "sourceType",source_reference AS "sourceReference",upload_path AS "uploadPath" FROM analyses
      WHERE status='queued' ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1`);
    if (!claim.rowCount) { await client.query('COMMIT'); return false; }
    const job = claim.rows[0]; analysisId = job.id;
    await client.query("UPDATE analyses SET status='running',progress=10,started_at=now(),error=NULL WHERE id=$1", [analysisId]);
    await client.query('COMMIT');
    const source = job.sourceType === 'upload'
      ? await ingestUploaded(job.uploadPath, job.sourceReference)
      : await ingest(job.sourceType, job.sourceReference);
    cleanup = source.cleanup;
    await pool.query("UPDATE analyses SET progress=45 WHERE id=$1 AND status='running'", [analysisId]);
    const analysis = await analyzeEpub(source.path, { maxUncompressedBytes: config.MAX_ZIP_UNCOMPRESSED_BYTES });
    await client.query('BEGIN');
    for (const finding of analysis.findings) await client.query(`INSERT INTO findings(analysis_id,check_name,category,severity,message,file,location,suggested_fix,details)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`, [analysisId, finding.checkId, finding.category,
      finding.severity === 'Info' ? 'info' : finding.severity === 'Error' ? 'critical' : 'medium',
      finding.finding, null, finding.location, finding.remediation, JSON.stringify(finding.details ?? [])]);
    await client.query("UPDATE analyses SET status='completed',progress=100,completed_at=now(),profile=$2::jsonb WHERE id=$1", [analysisId, JSON.stringify(analysis.profile)]);
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (analysisId) await pool.query("UPDATE analyses SET status='failed',progress=100,error=$2,completed_at=now() WHERE id=$1", [analysisId, error instanceof Error ? error.message.slice(0, 2000) : 'Unknown analysis failure']);
    return true;
  } finally { running = false; if (cleanup) await cleanup().catch(() => undefined); client.release(); }
}
