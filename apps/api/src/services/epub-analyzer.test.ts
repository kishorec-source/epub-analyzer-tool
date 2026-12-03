import { describe, expect, it } from 'vitest';
import { XMLParser } from 'fast-xml-parser';

describe('EPUB analyzer dependencies', () => {
  it('parses basic OPF XML', () => {
    const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
    const result = parser.parse('<package version="3.0"><metadata><dc:title>Sample</dc:title></metadata></package>');
    expect(result.package['@_version']).toBe('3.0');
    expect(result.package.metadata['dc:title']).toBe('Sample');
  });
});
