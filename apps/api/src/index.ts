import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { z } from 'zod';
import { config } from './config.js';
import { migrate, pool } from './db.js';
import { authorize } from './auth.js';

const app = Fastify({ logger: true, bodyLimit: 1_048_576 });
await app.register(cors, { origin: config.APP_BASE_URL, credentials: true });
await app.register(helmet);

const sourceSchema = z.object({
  sourceType: z.enum(['reader-api', 'server-path', 'url', 'upload']),
  title: z.string().trim().min(1).max(300),
  sourceReference: z.string().trim().min(1).max(2048),
});

app.get('/health', async () => ({ ok: true, service: 'titan-epub-verifier-api' }));

app.get('/api/me', async (request) => {
  const user = authorize(request, 'analyze:read');
  return { user };
});

app.get('/api/analyses', async (request) => {
  authorize(request, 'analyze:read');
  const query = z.object({ page: z.coerce.number().int().positive().default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) }).parse(request.query);
  const offset = (query.page - 1) * query.pageSize;
  const [items, count] = await Promise.all([
    pool.query('SELECT id, title, source_type AS "sourceType", source_reference AS "sourceReference", status, progress, created_at AS "createdAt" FROM analyses ORDER BY created_at DESC LIMIT $1 OFFSET $2', [query.pageSize, offset]),
    pool.query('SELECT count(*)::int AS count FROM analyses'),
  ]);
  return { items: items.rows, page: query.page, pageSize: query.pageSize, total: count.rows[0]?.count ?? 0 };
});

app.post('/api/analyses/batch', async (request, reply) => {
  const user = authorize(request, 'analyze:create');
  const body = z.object({ items: z.array(sourceSchema).min(1).max(250) }).parse(request.body);
  const created = [];
  for (const item of body.items) {
    const result = await pool.query('INSERT INTO analyses (title, source_type, source_reference, requested_by) VALUES ($1,$2,$3,$4) RETURNING id, title, source_type AS "sourceType", source_reference AS "sourceReference", status, progress, created_at AS "createdAt"', [item.title, item.sourceType, item.sourceReference, user.id]);
    created.push(result.rows[0]);
  }
  return reply.code(202).send({ items: created });
});

app.get('/api/analyses/:id', async (request) => {
  authorize(request, 'analyze:read');
  const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
  const result = await pool.query('SELECT id, title, source_type AS "sourceType", source_reference AS "sourceReference", status, progress, created_at AS "createdAt", completed_at AS "completedAt" FROM analyses WHERE id = $1', [id]);
  if (!result.rowCount) throw Object.assign(new Error('Analysis not found'), { statusCode: 404 });
  return result.rows[0];
});

app.get('/api/analyses/:id/findings', async (request) => {
  authorize(request, 'analyze:read');
  const params = z.object({ id: z.string().uuid() }).parse(request.params);
  const result = await pool.query('SELECT id, check_name AS check, category, severity, message, file, location, suggested_fix AS "suggestedFix", intentional FROM findings WHERE analysis_id = $1 ORDER BY CASE severity WHEN \'critical\' THEN 1 WHEN \'high\' THEN 2 WHEN \'medium\' THEN 3 WHEN \'low\' THEN 4 ELSE 5 END, check_name, file', [params.id]);
  return { items: result.rows };
});

app.patch('/api/findings/:id/intentional', async (request) => {
  authorize(request, 'finding:update');
  const params = z.object({ id: z.string().uuid() }).parse(request.params);
  const body = z.object({ intentional: z.boolean() }).parse(request.body);
  await pool.query('UPDATE findings SET intentional = $1 WHERE id = $2', [body.intentional, params.id]);
  return { ok: true };
});

app.get('/api/analyses/:id/export.csv', async (request, reply) => {
  authorize(request, 'analyze:read');
  const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
  const result = await pool.query('SELECT check_name, category, severity, message, file, location, suggested_fix, intentional FROM findings WHERE analysis_id = $1 ORDER BY created_at', [id]);
  const columns = ['check_name', 'category', 'severity', 'message', 'file', 'location', 'suggested_fix', 'intentional'];
  const escape = (value: unknown) => `"${String(value ?? '').replaceAll('"', '""')}"`;
  const csv = [columns.join(','), ...result.rows.map((row) => columns.map((column) => escape(row[column])).join(','))].join('\n');
  reply.header('Content-Type', 'text/csv; charset=utf-8');
  reply.header('Content-Disposition', `attachment; filename="analysis-${id}.csv"`);
  return csv;
});

try {
  await migrate();
  await app.listen({ host: '0.0.0.0', port: config.API_PORT });
} catch (error) {
  app.log.error(error);
  process.exitCode = 1;
}
