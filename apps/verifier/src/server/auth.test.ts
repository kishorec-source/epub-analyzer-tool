import { describe, expect, it } from 'vitest';
import { constantTimeEqual, sha256 } from './auth.js';

describe('auth helpers', () => {
  it('hashes sessions deterministically without preserving the token', () => {
    expect(sha256('secret')).toBe(sha256('secret'));
    expect(sha256('secret')).not.toBe('secret');
    expect(sha256('secret')).toHaveLength(64);
  });
  it('compares equal values', () => {
    expect(constantTimeEqual('same', 'same')).toBe(true);
    expect(constantTimeEqual('same', 'other')).toBe(false);
  });
});
