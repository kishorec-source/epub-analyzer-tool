import { createWriteStream } from 'node:fs';
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from '../config.js';
import { validatePublicUrl } from '../security.js';
import { getReaderApiToken } from './secrets.js';

export interface IngestedBook { path: string; cleanup?: () => Promise<void>; label: string }

export async function ingest(sourceType: string, sourceReference: string): Promise<IngestedBook> {
  if (sourceType === 'url') return ingestUrl(sourceReference);
  if (sourceType === 'server-path') return ingestServerPath(sourceReference);
  if (sourceType === 'reader-api') return ingestReaderApi(sourceReference);
  throw new Error(`Unsupported source type ${sourceType}`);
}

export async function ingestUploaded(path: string | null, label: string): Promise<IngestedBook> {
  if (!path) throw new Error('Uploaded EPUB file is missing');
  const root = await realpath(tmpdir());
  const candidate = await realpath(path);
  const rel = relative(root, candidate);
  const directory = resolve(candidate, '..');
  const info = await stat(candidate);
  if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`) || !basename(directory).startsWith('titan-epub-upload-') || basename(candidate) !== 'book.epub') {
    throw new Error('Uploaded EPUB path is invalid');
  }
  if (!info.isFile() || info.size > config.MAX_EPUB_BYTES) throw new Error('Uploaded EPUB exceeds the configured size limit');
  return { path: candidate, label, cleanup: () => rm(directory, { recursive: true, force: true }) };
}

export async function removeUploadedBook(path: string | null): Promise<void> {
  if (!path) return;
  const directory = dirname(resolve(path));
  const relativeDirectory = relative(resolve(tmpdir()), directory);
  if (basename(resolve(path)) !== 'book.epub' || !relativeDirectory.startsWith('titan-epub-upload-') || relativeDirectory.includes(sep)) {
    throw new Error('Uploaded EPUB cleanup path is invalid');
  }
  await rm(directory, { recursive: true, force: true });
}

async function ingestServerPath(reference: string): Promise<IngestedBook> {
  const root = await realpath(config.BOOK_SOURCE_ROOT);
  const candidate = await realpath(resolve(reference));
  const rel = relative(root, candidate);
  if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`) || candidate === root) throw new Error('Server path is outside the configured book root');
  const info = await stat(candidate);
  if (!info.isFile() || info.size > config.MAX_EPUB_BYTES) throw new Error('Server-path source must be a file within the configured size limit');
  return { path: candidate, label: basename(candidate) };
}

async function ingestUrl(reference: string): Promise<IngestedBook> {
  let url = await validatePublicUrl(reference);
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(60_000), headers: { Accept: 'application/epub+zip,application/octet-stream' } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new Error('Download redirect has no location');
      url = await validatePublicUrl(new URL(location, url).href);
      continue;
    }
    if (!response.ok) throw new Error(`Source download returned HTTP ${response.status}`);
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > config.MAX_EPUB_BYTES) throw new Error('EPUB exceeds the configured size limit');
    if (!response.body) throw new Error('Download has no body');
    const directory = await mkdtemp(resolve(tmpdir(), 'titan-epub-'));
    const file = resolve(directory, 'book.epub');
    try {
      let length = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          length += chunk.length;
          if (length > config.MAX_EPUB_BYTES) callback(new Error('EPUB exceeds the configured size limit'));
          else callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), limit, createWriteStream(file, { flags: 'wx', mode: 0o600 }));
      return { path: file, label: url.pathname.split('/').pop() || 'download.epub', cleanup: () => rm(directory, { recursive: true, force: true }) };
    } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  }
  throw new Error('Too many download redirects');
}

async function ingestReaderApi(bookId: string): Promise<IngestedBook> {
  if (!config.READER_API_BASE_URL) throw new Error('Reader API is not configured');
  if (!/^[A-Za-z0-9._:-]{1,200}$/.test(bookId)) throw new Error('Invalid Reader API book identifier');
  const token = await getReaderApiToken();
  const endpoint = new URL(`v1/books/${encodeURIComponent(bookId)}`, config.READER_API_BASE_URL.endsWith('/') ? config.READER_API_BASE_URL : `${config.READER_API_BASE_URL}/`);
  const response = await fetch(endpoint, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Reader API returned HTTP ${response.status}`);
  const body = await response.json() as { downloadUrl?: unknown };
  if (typeof body.downloadUrl !== 'string') throw new Error('Reader API response has no downloadUrl');
  return ingestUrl(body.downloadUrl);
}
