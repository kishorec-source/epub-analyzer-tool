import { describe, expect, it } from 'vitest';
import { analysisLabel } from './App';
import type { Analysis } from './api';

describe('legacy analysis label', () => {
  it('includes title and status', () => {
    const analysis: Analysis = { id: '1', title: 'Sample', sourceType: 'url', sourceReference: 'https://example.test/book.epub', status: 'completed', progress: 100, createdAt: '2026-01-01' };
    expect(analysisLabel(analysis)).toBe('Sample — completed');
  });
});
