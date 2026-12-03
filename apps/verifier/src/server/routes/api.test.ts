import express from 'express';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '../../shared/contracts.js';
import { errorHandler } from '../errors.js';

const { query, removeUploadedBook } = vi.hoisted(() => ({
  query: vi.fn(),
  removeUploadedBook: vi.fn(),
}));
vi.mock('../db.js', () => ({ pool: { query } }));
vi.mock('../services/ingestion.js', () => ({ removeUploadedBook }));

import { apiRouter } from './api.js';

const analysisId = 'c4b39736-d205-4dd7-921f-06c8ee8ac89c';
let role: Role;
let server: Server;
let origin: string;

beforeEach(async () => {
  query.mockReset();
  removeUploadedBook.mockReset().mockResolvedValue(undefined);
  role = 'support';
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    request.user = { id: '98b35318-f5a2-42fa-8ccf-9232b2183d27', email: 'tester@example.test', name: 'Tester', role };
    next();
  });
  app.use('/api', apiRouter);
  app.use(errorHandler);
  server = app.listen(0);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server did not bind to a TCP port.');
  origin = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
});

describe('runtime playback observations API', () => {
  it('stores a failed runtime result as a tester-reported karaoke finding', async () => {
    query
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ status: 'completed' }] })
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{
          id: 'fc2ab1a1-d5c1-4e31-9270-e52420aacd84',
          checkId: 'RUNTIME-KARAOKE-001',
          category: 'Audio & Karaoke',
          severity: 'medium',
          finding: 'Tester-reported runtime karaoke test failed: Thorium.',
          location: 'Print pages 30-31',
          remediation: 'Reproduce on the same reader and version.',
          details: ['Source: tester-reported runtime observation', 'Outcome: failed'],
        }],
      });

    const response = await fetch(`${origin}/api/analyses/${analysisId}/runtime-observations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        outcome: 'failed',
        reader: 'Thorium',
        version: '3.0',
        location: 'Print pages 30-31',
        steps: 'Pause and resume playback twice, then continue across the page boundary.',
        expected: 'Playback and highlighted text stay aligned and advance.',
        actual: 'Audio runs ahead of the highlight; playback repeats at the bottom of page 31.',
      }),
    });

    expect(response.status).toBe(201);
    const result = await response.json();
    expect(result.checkId).toBe('RUNTIME-KARAOKE-001');
    expect(result.severity).toBe('Warning');
    expect(result.finding).toContain('Tester-reported');
    const [, parameters] = query.mock.calls[1] as [string, unknown[]];
    expect(parameters[0]).toBe(analysisId);
    expect(parameters[1]).toBe('medium');
    expect(JSON.parse(String(parameters[5]))).toEqual([
      'Source: tester-reported runtime observation',
      'Outcome: failed',
      'Reader: Thorium (3.0)',
      'Steps: Pause and resume playback twice, then continue across the page boundary.',
      'Expected: Playback and highlighted text stay aligned and advance.',
      'Observed: Audio runs ahead of the highlight; playback repeats at the bottom of page 31.',
    ]);
  });

  it('rejects viewers before querying or mutating report data', async () => {
    role = 'viewer';
    const response = await fetch(`${origin}/api/analyses/${analysisId}/runtime-observations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ outcome: 'failed', steps: 'Pause playback.', actual: 'It repeated.' }),
    });

    expect(response.status).toBe(403);
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects invalid observations and reports that are not completed', async () => {
    const invalid = await fetch(`${origin}/api/analyses/${analysisId}/runtime-observations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ outcome: 'failed', steps: '   ', actual: '' }),
    });
    expect(invalid.status).toBe(400);
    expect(query).not.toHaveBeenCalled();

    query.mockResolvedValueOnce({ rowCount: 1, rows: [{ status: 'running' }] });
    const running = await fetch(`${origin}/api/analyses/${analysisId}/runtime-observations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ outcome: 'failed', steps: 'Pause playback.', actual: 'It repeated.' }),
    });
    expect(running.status).toBe(409);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('analysis deletion API', () => {
  it('deletes an analysis and removes its uploaded EPUB', async () => {
    role = 'admin';
    const uploadPath = '/tmp/titan-epub-upload-test/book.epub';
    query.mockResolvedValueOnce({ rowCount: 1, rows: [{ uploadPath }] });

    const response = await fetch(`${origin}/api/analyses/${analysisId}`, {
      method: 'DELETE',
    });

    expect(response.status).toBe(204);
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]?.[0]).toContain("status <> 'running'");
    expect(query.mock.calls[0]?.[1]).toEqual([analysisId]);
    expect(removeUploadedBook).toHaveBeenCalledWith(uploadPath);
  });

  it('rejects non-admin users before deleting', async () => {
    const response = await fetch(`${origin}/api/analyses/${analysisId}`, {
      method: 'DELETE',
    });

    expect(response.status).toBe(403);
    expect(query).not.toHaveBeenCalled();
    expect(removeUploadedBook).not.toHaveBeenCalled();
  });

  it('does not delete a running or missing analysis', async () => {
    role = 'admin';
    query
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ status: 'running' }] });
    const running = await fetch(`${origin}/api/analyses/${analysisId}`, {
      method: 'DELETE',
    });
    expect(running.status).toBe(409);

    query
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] });
    const missing = await fetch(`${origin}/api/analyses/${analysisId}`, {
      method: 'DELETE',
    });
    expect(missing.status).toBe(404);
    expect(removeUploadedBook).not.toHaveBeenCalled();
  });
});
