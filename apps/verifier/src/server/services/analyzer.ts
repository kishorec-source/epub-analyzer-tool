import type { Finding } from '../../shared/contracts.js';
import { stat } from 'node:fs/promises';
import { readEpubArchive, safeEpubPath } from './epub-archive.js';
import { analyzeEpubArchive, type EpubAnalysisResult } from './epub-profile.js';

export interface AnalyzerLimits { maxUncompressedBytes: number }

export async function analyzeEpub(filePath: string, limits: AnalyzerLimits): Promise<EpubAnalysisResult> {
  const archive = await readEpubArchive(filePath, limits.maxUncompressedBytes);
  const result = analyzeEpubArchive(archive);
  result.profile.epubSizeBytes = (await stat(filePath)).size;
  return result;
}

export function safeArchivePath(path: string): boolean {
  return safeEpubPath(path);
}
