import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from './api.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('verifier API client', () => {
  it('explains when an EPUB upload cannot reach the API', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    const file = new File(['epub'], 'book.epub', { type: 'application/epub+zip' });

    await expect(api.upload(file)).rejects.toMatchObject({
      status: 0,
      message: 'Unable to reach the verifier API. Check that the API service is running, then retry.',
    } satisfies Partial<ApiError>);
  });
});
