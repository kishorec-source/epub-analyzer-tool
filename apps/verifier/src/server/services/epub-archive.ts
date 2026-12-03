import yauzl from 'yauzl';
import type { Entry, ZipFile } from 'yauzl';
import { open } from 'node:fs/promises';

const MAX_RETAINED_TEXT_BYTES = 32 * 1024 * 1024;
const MAX_TEXT_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_HEADER_BYTES = 64 * 1024;
const MAX_RETAINED_IMAGE_BYTES = 8 * 1024 * 1024;

export interface EpubArchiveEntry {
  name: string;
  uncompressedSize: number;
  compressedSize: number;
  compressionMethod: number;
  localHeaderOffset: number;
  localDataOffset?: number | null;
  data?: Buffer;
  contentSkipped: boolean;
}

export interface EpubArchive {
  entries: EpubArchiveEntry[];
  totalUncompressedBytes: number;
}

export async function readEpubArchive(filePath: string, maxUncompressedBytes: number): Promise<EpubArchive> {
  const file = await open(filePath, 'r');
  let zip: ZipFile;
  try {
    zip = await yauzl.openPromise(filePath, {
      autoClose: false,
      decodeStrings: true,
      lazyEntries: true,
      strictFileNames: true,
      validateEntrySizes: true,
    });
  } catch (error) {
    await file.close();
    throw error;
  }
  const entries: EpubArchiveEntry[] = [];
  let declaredTotal = 0;
  let textRetained = 0;
  let imageRetained = 0;
  let streamedTotal = 0;

  try {
    for await (const entry of zip.eachEntry()) {
      validateEntry(entry);
      declaredTotal += entry.uncompressedSize;
      if (!Number.isSafeInteger(declaredTotal) || declaredTotal > maxUncompressedBytes) {
        throw new Error('EPUB exceeds the configured uncompressed-size limit');
      }

      const directory = entry.fileName.endsWith('/');
      const isImage = !directory && isImagePath(entry.fileName);
      const retainText = !directory && isTextPath(entry.fileName) &&
        entry.uncompressedSize <= MAX_TEXT_ENTRY_BYTES &&
        textRetained + entry.uncompressedSize <= MAX_RETAINED_TEXT_BYTES;
      const imagePrefixLimit = isImage && imageRetained < MAX_RETAINED_IMAGE_BYTES
        ? Math.min(MAX_IMAGE_HEADER_BYTES, MAX_RETAINED_IMAGE_BYTES - imageRetained)
        : 0;
      const captureLimit = retainText ? entry.uncompressedSize : imagePrefixLimit;
      const localDataOffset = entry.fileName === 'mimetype'
        ? await readLocalDataOffset(file, entry.relativeOffsetOfLocalHeader)
        : undefined;
      const data = await streamEntry(zip, entry, captureLimit, (bytes) => {
        streamedTotal += bytes;
        if (!Number.isSafeInteger(streamedTotal) || streamedTotal > maxUncompressedBytes) {
          throw new Error('EPUB exceeds the configured uncompressed-size limit');
        }
      });
      if (retainText) textRetained += data.length;
      if (imagePrefixLimit) imageRetained += data.length;

      entries.push({
        name: entry.fileName,
        uncompressedSize: entry.uncompressedSize,
        compressedSize: entry.compressedSize,
        compressionMethod: entry.compressionMethod,
        localHeaderOffset: entry.relativeOffsetOfLocalHeader,
        ...(localDataOffset === undefined ? {} : { localDataOffset }),
        data: captureLimit ? data : undefined,
        contentSkipped: (isTextPath(entry.fileName) && !retainText) || (isImage && !imagePrefixLimit),
      });
    }
  } finally {
    zip.close();
    await file.close();
  }

  return { entries, totalUncompressedBytes: declaredTotal };
}

async function readLocalDataOffset(file: Awaited<ReturnType<typeof open>>, offset: number): Promise<number | null> {
  const header = Buffer.alloc(30);
  const { bytesRead } = await file.read(header, 0, header.length, offset);
  if (bytesRead !== header.length || header.readUInt32LE(0) !== 0x04034b50) return null;
  return offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
}

async function streamEntry(
  zip: ZipFile,
  entry: Entry,
  captureLimit: number,
  onChunk: (size: number) => void,
): Promise<Buffer> {
  const stream = await zip.openReadStreamPromise(entry);
  const chunks: Buffer[] = [];
  let captured = 0;
  let observed = 0;
  for await (const value of stream) {
    const chunk = Buffer.from(value);
    observed += chunk.length;
    if (!Number.isSafeInteger(observed) || observed > entry.uncompressedSize) {
      throw new Error('EPUB entry exceeded its declared uncompressed size');
    }
    onChunk(chunk.length);
    const length = Math.min(chunk.length, captureLimit - captured);
    if (length > 0) {
      chunks.push(chunk.subarray(0, length));
      captured += length;
    }
  }
  if (observed !== entry.uncompressedSize) throw new Error('EPUB entry size does not match its directory record');
  return Buffer.concat(chunks, captured);
}

function validateEntry(entry: Entry): void {
  const name = entry.fileName;
  if (!safeEpubPath(name)) throw new Error('EPUB contains an unsafe archive path');
  if (entry.isEncrypted()) throw new Error('EPUB contains an encrypted ZIP entry');
  if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0 ||
      !Number.isSafeInteger(entry.compressedSize) || entry.compressedSize < 0) {
    throw new Error('EPUB contains an invalid ZIP entry size');
  }
}

function isTextPath(path: string): boolean {
  return /\.(?:opf|xml|xhtml|html|ncx|smil|css)$/i.test(path) || path === 'mimetype';
}

function isImagePath(path: string): boolean {
  return /\.(?:png|jpe?g)$/i.test(path);
}

export function safeEpubPath(path: string): boolean {
  return Boolean(path) && !path.startsWith('/') && !path.includes('\\') &&
    !path.split('/').some((part) => part === '..');
}