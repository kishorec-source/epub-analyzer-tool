import compression from 'compression';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authenticate } from './auth.js';
import { assertProductionConfiguration, config } from './config.js';
import { migrate, pool } from './db.js';
import { errorHandler } from './errors.js';
import { apiRouter } from './routes/api.js';
import { authRouter } from './routes/auth.js';
import { startWorker } from './worker.js';

assertProductionConfiguration();
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: { directives: { "default-src": ["'self'"], "style-src": ["'self'", "'unsafe-inline'"], "img-src": ["'self'", 'data:'], "connect-src": ["'self'"], "script-src": ["'self'"] } } }));
app.use(cors({ origin: config.APP_BASE_URL, credentials: true }));
app.use(compression());
app.use(express.json({ limit: '256kb' }));
app.get('/health/live', (_request, response) => response.json({ ok: true }));
app.use('/auth', authRouter);
app.use('/api', authenticate, apiRouter);

if (config.NODE_ENV === 'production') {
  const clientDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '../../client');
  app.use(express.static(clientDirectory, { maxAge: '1d', index: false }));
  app.get('/{*path}', (_request, response) => response.sendFile(resolve(clientDirectory, 'index.html')));
}
app.use(errorHandler);

try {
  await migrate();
  const stopWorker = startWorker();
  const server = app.listen(config.PORT, '0.0.0.0', () => console.log(`Titan verifier listening on ${config.PORT}`));
  const shutdown = (signal: string) => { console.log(`${signal} received; shutting down`); stopWorker(); server.close(() => void pool.end().then(() => process.exit(0))); };
  process.once('SIGTERM', () => shutdown('SIGTERM')); process.once('SIGINT', () => shutdown('SIGINT'));
} catch (error) { console.error('startup failed', error instanceof Error ? error.message : 'unknown error'); process.exitCode = 1; }
