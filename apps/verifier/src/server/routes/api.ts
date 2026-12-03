import { Router } from 'express';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { roles, type ReportCategory, type ReportSeverity } from '../../shared/contracts.js';
import { requirePermission } from '../auth.js';
import { config } from '../config.js';
import { pool } from '../db.js';
import { asyncHandler, HttpError } from '../errors.js';
import { csvEscape } from '../security.js';
import { removeUploadedBook } from '../services/ingestion.js';

const router = Router();
const paging = z.object({ page: z.coerce.number().int().positive().default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) });
const uuid = z.string().uuid();
const analysisInput = z.object({
  title: z.string().trim().min(1).max(240).optional(),
  sourceType: z.enum(['reader-api', 'url', 'server-path']),
  sourceReference: z.string().trim().min(1).max(2048),
});
const runtimeObservationInput = z.object({
  outcome: z.enum(['passed', 'failed', 'blocked']),
  reader: z.string().trim().max(160).optional(),
  version: z.string().trim().max(80).optional(),
  location: z.string().trim().max(160).optional(),
  steps: z.string().trim().min(1).max(2000),
  expected: z.string().trim().max(1500).optional(),
  actual: z.string().trim().min(1).max(2000),
});

router.get('/health/live', (_request, response) => response.json({ ok: true }));
router.get('/health/ready', asyncHandler(async (_request, response) => { await pool.query('SELECT 1'); response.json({ ok: true }); }));
router.get('/me', (request, response) => response.json({ user: request.user }));

router.post('/analyses/upload', requirePermission('analyses:create'), asyncHandler(async (request, response) => {
  const contentType = request.get('content-type')?.split(';')[0]?.toLowerCase();
  if (contentType !== 'application/epub+zip' && contentType !== 'application/octet-stream') throw new HttpError(415, 'Upload an EPUB file.');
  const contentLength = Number(request.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > config.MAX_EPUB_BYTES) {
    request.resume();
    throw new HttpError(413, 'EPUB exceeds the configured size limit.');
  }

  let fileName: string;
  try {
    fileName = basename(decodeURIComponent(request.get('x-epub-filename') ?? 'uploaded.epub').replaceAll('\\', '/'))
      .replace(/[\x00-\x1f\x7f]/g, '').trim();
  } catch { throw new HttpError(400, 'Invalid upload filename.'); }
  if (!fileName || !/\.epub$/i.test(fileName)) throw new HttpError(400, 'Choose a file with an .epub extension.');

  const directory = await mkdtemp(resolve(tmpdir(), 'titan-epub-upload-'));
  const uploadPath = resolve(directory, 'book.epub');
  let bytes = 0;
  let tooLarge = false;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (tooLarge) { callback(); return; }
      if (bytes + chunk.length > config.MAX_EPUB_BYTES) {
        tooLarge = true;
        callback();
        return;
      }
      bytes += chunk.length;
      callback(null, chunk);
    },
    flush(callback) {
      if (bytes === 0 && !tooLarge) callback(new HttpError(400, 'Uploaded EPUB is empty.'));
      else callback();
    },
  });
  try {
    await pipeline(request, limit, createWriteStream(uploadPath, { flags: 'wx', mode: 0o600 }));
    if (tooLarge) throw new HttpError(413, 'EPUB exceeds the configured size limit.');
    const result = await pool.query(`INSERT INTO analyses(title,source_type,source_reference,upload_path,requested_by)
      VALUES($1,'upload',$1,$2,$3)
      RETURNING id,title,source_type AS "sourceType",source_reference AS "sourceReference",status,progress,error,profile,created_at AS "createdAt",completed_at AS "completedAt"`,
    [fileName, uploadPath, request.user!.id]);
    response.status(202).json(result.rows[0]);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}));

router.get('/analyses', requirePermission('analyses:read'), asyncHandler(async (request, response) => {
  const { page, pageSize } = paging.parse(request.query);
  const [items, count] = await Promise.all([
    pool.query(`SELECT id,title,source_type AS "sourceType",source_reference AS "sourceReference",status,progress,error,profile,created_at AS "createdAt",completed_at AS "completedAt" FROM analyses ORDER BY created_at DESC LIMIT $1 OFFSET $2`, [pageSize, (page - 1) * pageSize]),
    pool.query('SELECT count(*)::int AS count FROM analyses'),
  ]);
  response.json({ items: items.rows, page, pageSize, total: count.rows[0].count });
}));

router.delete('/analyses/:id', requirePermission('analyses:delete'), asyncHandler(async (request, response) => {
  const id = uuid.parse(request.params.id);
  const result = await pool.query(`DELETE FROM analyses WHERE id=$1 AND status <> 'running'
    RETURNING upload_path AS "uploadPath"`, [id]);
  if (!result.rowCount) {
    const existing = await pool.query('SELECT status FROM analyses WHERE id=$1', [id]);
    if (!existing.rowCount) throw new HttpError(404, 'Analysis not found');
    throw new HttpError(409, 'A running analysis cannot be deleted.');
  }
  await removeUploadedBook(result.rows[0].uploadPath).catch(() => {
    console.error('Unable to clean up uploaded EPUB temporary file');
  });
  response.status(204).end();
}));

router.post('/analyses', requirePermission('analyses:create'), asyncHandler(async (request, response) => {
  const body = analysisInput.parse(request.body);
  const result = await pool.query(`INSERT INTO analyses(title,source_type,source_reference,requested_by) VALUES($1,$2,$3,$4)
    RETURNING id,title,source_type AS "sourceType",source_reference AS "sourceReference",status,progress,error,profile,created_at AS "createdAt",completed_at AS "completedAt"`, [body.title ?? inferTitle(body.sourceReference), body.sourceType, body.sourceReference, request.user!.id]);
  response.status(202).json(result.rows[0]);
}));
router.post('/analyses/batch', requirePermission('analyses:create'), asyncHandler(async (request, response) => {
  const inputs = z.object({ items: z.array(analysisInput).min(1).max(250) }).parse(request.body).items;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const created = [];
    for (const body of inputs) {
      const result = await client.query(`INSERT INTO analyses(title,source_type,source_reference,requested_by) VALUES($1,$2,$3,$4)
        RETURNING id,title,source_type AS "sourceType",source_reference AS "sourceReference",status,progress,created_at AS "createdAt"`, [body.title ?? inferTitle(body.sourceReference), body.sourceType, body.sourceReference, request.user!.id]);
      created.push(result.rows[0]);
    }
    await client.query('COMMIT'); response.status(202).json({ items: created });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
}));

router.get('/analyses/:id', requirePermission('analyses:read'), asyncHandler(async (request, response) => {
  const id = uuid.parse(request.params.id);
  const result = await pool.query(`SELECT id,title,source_type AS "sourceType",source_reference AS "sourceReference",status,progress,error,profile,created_at AS "createdAt",completed_at AS "completedAt" FROM analyses WHERE id=$1`, [id]);
  if (!result.rowCount) throw new HttpError(404, 'Analysis not found');
  response.json(result.rows[0]);
}));
router.get('/analyses/:id/findings', requirePermission('analyses:read'), asyncHandler(async (request, response) => {
  const id = uuid.parse(request.params.id); const { page, pageSize } = paging.parse(request.query);
  const [items, count, summary] = await Promise.all([
    pool.query(`SELECT id,check_name AS "checkId",category,severity,message AS finding,file,location,suggested_fix AS remediation,details FROM findings WHERE analysis_id=$1
      ORDER BY CASE WHEN check_name LIKE 'RUNTIME-%' THEN 0 ELSE 1 END,
      CASE severity WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 WHEN 'low' THEN 4 ELSE 5 END, created_at DESC LIMIT $2 OFFSET $3`, [id, pageSize, (page - 1) * pageSize]),
    pool.query('SELECT count(*)::int AS count FROM findings WHERE analysis_id=$1', [id]),
    pool.query(`SELECT category,
      count(*) FILTER (WHERE severity='info')::int AS info,
      count(*) FILTER (WHERE severity IN ('medium','low'))::int AS warning,
      count(*) FILTER (WHERE severity IN ('critical','high'))::int AS error
      FROM findings WHERE analysis_id=$1 GROUP BY category`, [id]),
  ]);
  response.json({
    items: items.rows.map((row) => ({
      id: row.id,
      checkId: row.checkId,
      category: reportCategory(row.category),
      severity: reportSeverity(row.severity),
      finding: row.finding,
      location: row.location ?? row.file,
      remediation: row.remediation ?? 'Review the affected EPUB content and correct it before publishing.',
      details: Array.isArray(row.details) ? row.details.filter((detail: unknown): detail is string => typeof detail === 'string') : [],
    })),
    page,
    pageSize,
    total: count.rows[0].count,
    summaries: summary.rows.map((row) => ({ category: reportCategory(row.category), info: row.info, warning: row.warning, error: row.error })),
  });
}));
router.post('/analyses/:id/runtime-observations', requirePermission('reports:annotate'), asyncHandler(async (request, response) => {
  const id = uuid.parse(request.params.id);
  const body = runtimeObservationInput.parse(request.body);
  const analysis = await pool.query<{ status: string }>('SELECT status FROM analyses WHERE id=$1', [id]);
  if (!analysis.rowCount) throw new HttpError(404, 'Analysis not found');
  if (analysis.rows[0]?.status !== 'completed') throw new HttpError(409, 'Runtime observations can only be added to completed analyses.');

  const reader = body.reader || 'Reader not specified';
  const details = [
    'Source: tester-reported runtime observation',
    `Outcome: ${body.outcome}`,
    `Reader: ${reader}${body.version ? ` (${body.version})` : ''}`,
    `Steps: ${body.steps}`,
    ...(body.expected ? [`Expected: ${body.expected}`] : []),
    `Observed: ${body.actual}`,
  ];
  const remediation = body.outcome === 'failed'
    ? 'Reproduce on the same reader and version. Inspect reader playback state, media-overlay target order, and active highlight styling before changing EPUB content.'
    : body.outcome === 'blocked'
      ? 'Complete this playback test in the target reader and record the result.'
      : 'No playback issue was observed in this recorded scenario.';
  const result = await pool.query(`INSERT INTO findings(analysis_id,check_name,category,severity,message,location,suggested_fix,details)
    VALUES($1,'RUNTIME-KARAOKE-001','Audio & Karaoke',$2,$3,$4,$5,$6::jsonb)
    RETURNING id,check_name AS "checkId",category,severity,message AS finding,location,suggested_fix AS remediation,details`,
  [
    id,
    body.outcome === 'failed' ? 'medium' : 'info',
    `Tester-reported runtime karaoke test ${body.outcome}: ${reader}.`,
    body.location || null,
    remediation,
    JSON.stringify(details),
  ]);
  const row = result.rows[0];
  response.status(201).json({
    id: row.id,
    checkId: row.checkId,
    category: reportCategory(row.category),
    severity: reportSeverity(row.severity),
    finding: row.finding,
    location: row.location,
    remediation: row.remediation,
    details: Array.isArray(row.details) ? row.details.filter((detail: unknown): detail is string => typeof detail === 'string') : [],
  });
}));
router.get('/analyses/:id/export.csv', requirePermission('reports:export'), asyncHandler(async (request, response) => {
  const id = uuid.parse(request.params.id);
  const [analysis, result] = await Promise.all([
    pool.query('SELECT title,profile FROM analyses WHERE id=$1', [id]),
    pool.query(`SELECT check_name,category,severity,message,file,location,suggested_fix,details FROM findings WHERE analysis_id=$1 ORDER BY created_at`, [id]),
  ]);
  if (!analysis.rowCount) throw new HttpError(404, 'Analysis not found');
  const profile = analysis.rows[0].profile ?? {};
  const daisy = profile.daisyProfile ?? {};
  const columns = ['check_id', 'category', 'severity', 'finding', 'location', 'remediation', 'finding_details_json', 'book_id', 'epub_version', 'pipeline', 'layout', 'metadata_title', 'metadata_identifier', 'metadata_language', 'metadata_author', 'metadata_genre', 'metadata_subjects', 'metadata_formats', 'metadata_isbn', 'metadata_copyright_year', 'metadata_page_count', 'metadata_reading_level', 'metadata_publisher', 'epub_size_bytes', 'frontmatter_copyright_placement', 'frontmatter_skipped_spine_indices', 'body_start_href', 'body_start_fragment', 'karaoke_has_media_overlays', 'karaoke_granularity', 'karaoke_coverage_percent', 'karaoke_total_duration_sec', 'karaoke_broken_smil_refs', 'total_images', 'max_images_per_spine', 'missing_img_dimensions', 'requires_streamed_resources', 'drm', 'daisy_generation', 'daisy_producer', 'daisy_front_matter', 'daisy_highlight_granularity', 'daisy_page_breaks_json', 'daisy_image_load_risk_json', 'daisy_provenance_json', 'spine_items_json', 'accessibility_json', 'daisy_profile_json', 'profile_json'];
  const summaryValues = [profile.bookId, profile.epubVersion, profile.pipeline, profile.layout, profile.metadata?.title, profile.metadata?.identifier, profile.metadata?.language, profile.metadata?.creator?.join('|'), profile.metadata?.genre?.join('|'), profile.metadata?.subjects?.join('|'), profile.metadata?.formats?.join('|'), profile.metadata?.isbn, profile.metadata?.copyrightYear, profile.metadata?.pageCount, profile.metadata?.readingLevel, profile.metadata?.publisher, profile.epubSizeBytes, profile.frontMatter?.copyrightPlacement, profile.frontMatter?.skippedSpineIndices?.join('|'), profile.frontMatter?.bodyStartHref, profile.frontMatter?.bodyStartFragment, profile.karaoke?.hasMediaOverlays, profile.karaoke?.granularity, profile.karaoke?.coveragePercent, profile.karaoke?.totalDurationSec, profile.karaoke?.brokenSmilRefs, profile.mediaLoadRisk?.totalImages, profile.mediaLoadRisk?.maxImagesPerSpine, profile.mediaLoadRisk?.missingImgDimensions, profile.mediaLoadRisk?.requiresStreamedResources, profile.drm, daisy.generation, daisy.producer, daisy.frontMatter?.frontMatterType, daisy.karaoke?.granularity, JSON.stringify(daisy.pageBreaks ?? {}), JSON.stringify(daisy.imageLoadRisk ?? {}), JSON.stringify(daisy.provenanceMeta ?? {}), JSON.stringify(profile.spineItems ?? []), JSON.stringify(profile.accessibility ?? {}), JSON.stringify(daisy), JSON.stringify(profile)];
  const rows = result.rows.length
    ? result.rows.map((row) => [row.check_name, reportCategory(row.category), reportSeverity(row.severity), row.message, row.location ?? row.file, row.suggested_fix, JSON.stringify(row.details ?? []), ...summaryValues].map(csvEscape).join(','))
    : [[analysis.rows[0].title, '', '', 'No findings reported', '', '', '[]', ...summaryValues].map(csvEscape).join(',')];
  response.setHeader('content-type', 'text/csv; charset=utf-8');
  response.setHeader('content-disposition', `attachment; filename="analysis-${id}.csv"`);
  response.send([columns.join(','), ...rows].join('\n'));
}));

router.get('/users', requirePermission('users:manage'), asyncHandler(async (_request, response) => {
  const result = await pool.query('SELECT id,email,name,role,updated_at AS "updatedAt" FROM users ORDER BY email'); response.json({ items: result.rows });
}));
router.patch('/users/:id/role', requirePermission('users:manage'), asyncHandler(async (request, response) => {
  const id = uuid.parse(request.params.id); const role = z.object({ role: z.enum(roles) }).parse(request.body).role;
  const result = await pool.query('UPDATE users SET role=$1,updated_at=now() WHERE id=$2 RETURNING id,email,name,role', [role, id]);
  if (!result.rowCount) throw new HttpError(404, 'User not found'); response.json(result.rows[0]);
}));

function inferTitle(reference: string): string { try { return new URL(reference).pathname.split('/').pop() || 'EPUB analysis'; } catch { return reference.split('/').pop() || 'EPUB analysis'; } }
function reportSeverity(value: string): ReportSeverity { return value === 'info' || value === 'Info' ? 'Info' : ['critical', 'high', 'Error'].includes(value) ? 'Error' : 'Warning'; }
function reportCategory(value: string): ReportCategory {
  if (value === 'Navigation' || value === 'Navigation & Front Matter') return 'Navigation & Front Matter';
  if (value === 'Audio & Karaoke') return 'Audio & Karaoke';
  if (value === 'DAISY Architecture & Pipeline') return 'DAISY Architecture & Pipeline';
  if (value === 'Images & Performance') return 'Images & Performance';
  if (value === 'Accessibility' || value === 'Metadata') return 'Accessibility';
  if (value === 'Security' || value === 'Manifest') return 'Security';
  return 'Structure';
}
export const apiRouter = router;
