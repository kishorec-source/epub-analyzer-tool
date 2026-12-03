import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { pool } from '../src/server/db.js';

const directory = path.dirname(fileURLToPath(import.meta.url));
const sql = await readFile(path.join(directory, '../migrations/001_initial.sql'), 'utf8');

try {
  await pool.query(sql);
  console.log('Database schema is ready.');
} finally {
  await pool.end();
}
