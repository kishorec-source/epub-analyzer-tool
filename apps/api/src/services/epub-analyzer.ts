import { XMLParser } from 'fast-xml-parser';
import { Open } from 'unzipper';
import type { Finding } from '../types.js';

type Input = { analysisId: string; title: string; sourceType: string; sourceReference: string };

export async function analyzeArchive(filePath: string, input: Input): Promise<Finding[]> {
  const directory = await Open.file(filePath);
  const entries = new Map(directory.files.map((entry) => [entry.path, entry]));
  const findings: Finding[] = [];
  const container = entries.get('META-INF/container.xml');
  if (!container) {
    return [makeFinding(input.analysisId, 'EPUB.container', 'critical', 'Structure', 'META-INF/container.xml is missing.')];
  }

  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
  const containerXml = parser.parse(await container.buffer());
  const opfPath = containerXml?.container?.rootfiles?.rootfile?.['@_full-path'] as string | undefined;
  if (!opfPath) {
    findings.push(makeFinding(input.analysisId, 'EPUB.container', 'critical', 'Structure', 'The package document path is missing from container.xml.'));
    return findings;
  }
  const opfEntry = entries.get(opfPath);
  if (!opfEntry) {
    findings.push(makeFinding(input.analysisId, 'EPUB.package', 'critical', 'Structure', `Package document ${opfPath} cannot be found.`, opfPath, '1', 'Add the declared OPF file or correct the rootfile path.'));
    return findings;
  }

  const opf = parser.parse(await opfEntry.buffer()).package;
  const version = String(opf?.['@_version'] ?? 'unknown');
  findings.push(makeFinding(input.analysisId, 'AC2.1.epub-version', 'info', 'Conformance', `Detected EPUB package version ${version}.`, opfPath));
  const manifest = normalize(opf?.manifest?.item);
  const spine = normalize(opf?.spine?.itemref);
  const ids = new Set(manifest.map((item) => String(item?.['@_id'] ?? '')));
  for (const ref of spine) {
    const idref = String(ref?.['@_idref'] ?? '');
    if (!ids.has(idref)) findings.push(makeFinding(input.analysisId, 'AC2.2.spine-reference', 'high', 'Structure', `Spine itemref '${idref}' is absent from the manifest.`, opfPath));
  }

  const metadata = opf?.metadata ?? {};
  for (const required of ['dc:title', 'dc:creator', 'dc:identifier', 'dc:language']) {
    if (metadata[required] === undefined) findings.push(makeFinding(input.analysisId, 'AC1.5.required-metadata', 'medium', 'Metadata', `Required metadata '${required}' is missing.`, opfPath));
  }
  for (const accessibility of ['accessMode', 'accessibilityFeature', 'accessibilitySummary']) {
    const values = normalize(metadata?.meta).map((meta) => meta?.['@_property']);
    if (!values.includes(`schema:${accessibility}`)) findings.push(makeFinding(input.analysisId, 'AC1.5.accessibility-metadata', 'low', 'Accessibility', `Accessibility metadata '${accessibility}' is missing.`, opfPath));
  }

  const xhtml = directory.files.filter((entry) => /\.(xhtml|html|htm)$/i.test(entry.path));
  let wordHighlight = false;
  let sentenceHighlight = false;
  let audioItems = 0;
  for (const entry of xhtml) {
    const text = (await entry.buffer()).toString('utf8');
    if (/class=["'][^"']*\bw\b/.test(text)) wordHighlight = true;
    if (/class=["'][^"']*\bsent\b/.test(text)) sentenceHighlight = true;
    if (!/\blang=|xml:lang=/i.test(text)) findings.push(makeFinding(input.analysisId, 'AC1.1.language', 'medium', 'Accessibility', 'XHTML content has no language attribute.', entry.path));
    for (const match of text.matchAll(/<img\b[^>]*>/gi)) {
      if (!/\balt=/.test(match[0])) findings.push(makeFinding(input.analysisId, 'AC1.7.alt-text', 'medium', 'Accessibility', 'Image is missing alt text.', entry.path, `offset ${match.index ?? 0}`, 'Add descriptive alt text, or use alt="" for decorative images.'));
    }
    for (const match of text.matchAll(/(?:href|src)=["']#?([^"'#]+)(?:#[^"']*)?["']/gi)) {
      if (!entries.has(match[1] ?? '') && /\.(xhtml|html|htm)$/i.test(match[1] ?? '')) findings.push(makeFinding(input.analysisId, 'AC1.6.internal-link', 'high', 'Navigation', `Referenced content '${match[1]}' is missing.`, entry.path));
    }
  }
  audioItems = manifest.filter((item) => /^(audio\/|application\/smil)/.test(String(item?.['@_media-type'] ?? ''))).length;
  findings.push(makeFinding(input.analysisId, 'karaoke.word', wordHighlight ? 'info' : 'low', 'Karaoke', wordHighlight ? 'Word-by-word highlighting is supported (<span class="w"> found).' : 'Word-by-word highlighting support was not detected.'));
  findings.push(makeFinding(input.analysisId, 'karaoke.sentence', sentenceHighlight ? 'info' : 'low', 'Karaoke', sentenceHighlight ? 'Sentence highlighting is supported (<span class="sent"> found).' : 'Sentence highlighting support was not detected.'));
  findings.push(makeFinding(input.analysisId, 'AC1.3.audio-presence', audioItems > 0 ? 'info' : 'low', 'Audio', audioItems > 0 ? `${audioItems} audio or SMIL manifest items detected.` : 'No audio or SMIL media was declared.'));

  return findings;
}

function normalize<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function makeFinding(bookId: string, check: string, severity: Finding['severity'], category: string, message: string, file?: string, location?: string, suggestedFix?: string): Finding {
  return { id: crypto.randomUUID(), bookId, check, severity, category, message, file, location, suggestedFix };
}
