import AdmZip from 'adm-zip';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeEpub, safeArchivePath } from './analyzer.js';

const tempDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function writeEpub(data: Buffer): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'titan-analyzer-test-'));
  tempDirectories.push(directory);
  const filePath = join(directory, 'book.epub');
  await writeFile(filePath, data);
  return filePath;
}

function epub(extra = ''): Buffer {
  const zip = new AdmZip(undefined, { method: 0, noSort: true });
  zip.addFile('mimetype', Buffer.from('application/epub+zip'));
  zip.getEntry('mimetype')!.header.method = 0;
  zip.addFile('META-INF/container.xml', Buffer.from('<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'));
  zip.addFile('OEBPS/content.opf', Buffer.from(`<?xml version="1.0"?><package version="3.0"><metadata><dc:title>Safe book</dc:title><dc:creator>Kwame Alexander</dc:creator><dc:language>en</dc:language><dc:identifier>id</dc:identifier><dc:identifier id="isbn">9780316441964</dc:identifier><meta refines="#isbn" property="identifier-type">ISBN</meta><dc:publisher>Little, Brown Books for Young Readers</dc:publisher><dc:date>2024-01-01</dc:date><dc:rights>Copyright 2024</dc:rights><dc:subject>Good Reads</dc:subject><dc:format>application/epub+zip</dc:format><meta property="schema:genre">Juvenile Fiction</meta><meta property="schema:genre">Action &amp; Adventure</meta><meta property="schema:typicalAgeRange">Grade 5-9</meta><meta property="schema:numberOfPages">432</meta></metadata><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine>${extra}</package>`));
  zip.addFile('OEBPS/chapter.xhtml', Buffer.from('<html lang="en"><body>hello<span id="page1">1</span><span id="page2">2</span></body></html>'));
  zip.addFile('OEBPS/nav.xhtml', Buffer.from('<html lang="en"><body><nav epub:type="page-list"><ol><li><a href="chapter.xhtml#page1">1</a></li><li><a href="chapter.xhtml#page2">2</a></li></ol></nav></body></html>'));
  return zip.toBuffer();
}

function epubWithOverlay(chapter: string, smil: string, bindOverlayToSpine = true, bindOverlayToManifestItem = false): Buffer {
  const zip = new AdmZip(epub());
  let packageXml = zip.getEntry('OEBPS/content.opf')!.getData().toString('utf8')
    .replace('</manifest>', '<item id="overlay" href="overlay.smil" media-type="application/smil+xml"/></manifest>');
  if (bindOverlayToSpine) packageXml = packageXml.replace('<itemref idref="chapter"/>', '<itemref idref="chapter" media-overlay="overlay"/>');
  if (bindOverlayToManifestItem) packageXml = packageXml.replace('<item id="chapter" href="chapter.xhtml"', '<item id="chapter" media-overlay="overlay" href="chapter.xhtml"');
  zip.updateFile('OEBPS/content.opf', Buffer.from(packageXml));
  zip.updateFile('OEBPS/chapter.xhtml', Buffer.from(chapter));
  zip.addFile('OEBPS/overlay.smil', Buffer.from(smil));
  zip.addFile('OEBPS/audio.mp3', Buffer.from('audio fixture'));
  return zip.toBuffer();
}

describe('EPUB structural analyzer', () => {
  it('recognizes a structurally valid minimal EPUB', async () => {
    const filePath = await writeEpub(epub());
    const result = await analyzeEpub(filePath, { maxUncompressedBytes: 10_000_000 });
    const findings = result.findings;
    expect(findings.filter((finding) => finding.severity === 'Error')).toHaveLength(0);
    expect(findings.some((finding) => finding.checkId === 'EPUB-001' && finding.severity === 'Info')).toBe(true);
    expect(findings.some((finding) => finding.checkId === 'SEC-001')).toBe(false);
    expect(findings.some((finding) => finding.checkId === 'XML-001')).toBe(false);
    expect(result.profile.epubVersion).toBe('3.0');
    expect(result.profile.metadata.title).toBe('Safe book');
    expect(result.profile.metadata.creator).toEqual(['Kwame Alexander']);
    expect(result.profile.metadata.genre).toEqual(['Juvenile Fiction', 'Action & Adventure']);
    expect(result.profile.metadata.subjects).toEqual(['Good Reads']);
    expect(result.profile.metadata.formats).toEqual(['EPUB']);
    expect(result.profile.metadata.isbn).toBe('9780316441964');
    expect(result.profile.metadata.copyrightYear).toBe('2024');
    expect(result.profile.metadata.pageCount).toBe(432);
    expect(result.profile.metadata.readingLevel).toBe('Grade 5-9');
    expect(result.profile.epubSizeBytes).toBe((await stat(filePath)).size);
    expect(findings.find((finding) => finding.checkId === 'A11Y-001')?.finding).toContain('schema:accessibilitySummary');
  });
  it('reports missing manifest resources', async () => {
    const zip = new AdmZip(epub());
    zip.deleteFile('OEBPS/chapter.xhtml');
    const findings = (await analyzeEpub(await writeEpub(zip.toBuffer()), { maxUncompressedBytes: 10_000_000 })).findings;
    expect(findings.some((finding) => finding.checkId === 'EPUB-014')).toBe(true);
  });
  it('rejects an OCF archive whose mimetype entry is not first', async () => {
    const source = new AdmZip(epub());
    const reordered = new AdmZip(undefined, { method: 0, noSort: true });
    reordered.addFile('META-INF/extra.txt', Buffer.from('not first'));
    for (const entry of source.getEntries()) reordered.addFile(entry.entryName, entry.getData());
    const result = await analyzeEpub(await writeEpub(reordered.toBuffer()), { maxUncompressedBytes: 10_000_000 });
    expect(result.findings.some((finding) => finding.checkId === 'SEC-001' && finding.severity === 'Error')).toBe(true);
  });
  it('requires an EPUB 3 navigation document and flags duplicate XHTML ids', async () => {
    const zip = new AdmZip(epub());
    const packageXml = zip.getEntry('OEBPS/content.opf')!.getData().toString('utf8').replace(' properties="nav"', '');
    zip.updateFile('OEBPS/content.opf', Buffer.from(packageXml));
    zip.updateFile('OEBPS/chapter.xhtml', Buffer.from('<html lang="en"><body><p id="reused">First</p><p id="reused">Second</p></body></html>'));
    const result = await analyzeEpub(await writeEpub(zip.toBuffer()), { maxUncompressedBytes: 10_000_000 });
    expect(result.findings.some((finding) => finding.checkId === 'NAV-001')).toBe(true);
    expect(result.findings.some((finding) => finding.checkId === 'HTM-002')).toBe(true);
  });
  it('warns about fixed and oversized CSS dimensions only for reflowable layout', async () => {
    const zip = new AdmZip(epub());
    zip.addFile('OEBPS/book.css', Buffer.from('body { position: fixed; width: 1200px; }'));
    const result = await analyzeEpub(await writeEpub(zip.toBuffer()), { maxUncompressedBytes: 10_000_000 });
    expect(result.findings.some((finding) => finding.checkId === 'PERF-003')).toBe(true);
    expect(result.findings.some((finding) => finding.checkId === 'PERF-004')).toBe(true);
  });
  it('treats an explicit empty alt attribute as decorative image text', async () => {
    const zip = new AdmZip(epub());
    zip.updateFile('OEBPS/chapter.xhtml', Buffer.from('<html lang="en"><body><img src="decoration.png" alt=""/></body></html>'));
    const result = await analyzeEpub(await writeEpub(zip.toBuffer()), { maxUncompressedBytes: 10_000_000 });
    expect(result.findings.some((finding) => finding.checkId === 'A11Y-002')).toBe(false);
  });
  it('audits OPF metadata, duplicate ids, spine media types, and navigation fragments', async () => {
    const zip = new AdmZip(epub());
    let packageXml = zip.getEntry('OEBPS/content.opf')!.getData().toString('utf8')
      .replace('<dc:date>2024-01-01</dc:date>', '<dc:date>08/03/2022</dc:date>')
      .replace('</metadata>', '<dc:identifier id="chapter">duplicate package id</dc:identifier><meta property="dcterms:modified">08/03/2022</meta></metadata>')
      .replace('id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"', 'id="chapter" href="chapter.xhtml" media-type="text/css"');
    zip.updateFile('OEBPS/content.opf', Buffer.from(packageXml));
    zip.updateFile('OEBPS/nav.xhtml', Buffer.from('<html lang="en"><body><nav epub:type="page-list"><a href="chapter.xhtml#missing">1</a></nav></body></html>'));
    const result = await analyzeEpub(await writeEpub(zip.toBuffer()), { maxUncompressedBytes: 10_000_000 });
    const checkIds = result.findings.map((finding) => finding.checkId);
    expect(checkIds).toContain('OPF-001');
    expect(checkIds).toContain('OPF-002');
    expect(checkIds).toContain('OPF-003');
    expect(checkIds).toContain('OPF-005');
    expect(checkIds).toContain('NAV-008');
  });
  it('detects malformed XHTML, uppercase data attributes, empty CSS URLs, and missing fixed-layout viewport', async () => {
    const zip = new AdmZip(epub());
    const packageXml = zip.getEntry('OEBPS/content.opf')!.getData().toString('utf8')
      .replace('</metadata>', '<meta property="rendition:layout">pre-paginated</meta></metadata>');
    zip.updateFile('OEBPS/content.opf', Buffer.from(packageXml));
    zip.updateFile('OEBPS/chapter.xhtml', Buffer.from('<html lang="en"><body data-idGenObjectState="bad">&nbsp;</body></html>'));
    zip.addFile('OEBPS/book.css', Buffer.from('body { background-image: url(); position: fixed; }'));
    const result = await analyzeEpub(await writeEpub(zip.toBuffer()), { maxUncompressedBytes: 10_000_000 });
    const checkIds = result.findings.map((finding) => finding.checkId);
    expect(checkIds).toContain('XML-001');
    expect(checkIds).toContain('HTM-003');
    expect(checkIds).toContain('CSS-001');
    expect(checkIds).toContain('LAYOUT-003');
    expect(checkIds).not.toContain('PERF-003');
  });
  it('requires page-list navigation when XHTML contains print pagebreaks', async () => {
    const zip = new AdmZip(epub());
    zip.updateFile('OEBPS/chapter.xhtml', Buffer.from('<html lang="en" xmlns:epub="http://www.idpf.org/2007/ops"><body><span class="page-normal" epub:type="pagebreak" id="page-3">3</span></body></html>'));
    zip.updateFile('OEBPS/nav.xhtml', Buffer.from('<html lang="en" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><a href="chapter.xhtml">Chapter</a></nav></body></html>'));
    const result = await analyzeEpub(await writeEpub(zip.toBuffer()), { maxUncompressedBytes: 10_000_000 });
    expect(result.findings.some((finding) => finding.checkId === 'NAV-007')).toBe(true);
    expect(result.findings.some((finding) => finding.checkId === 'NAV-006')).toBe(false);
    expect(result.findings.some((finding) => finding.checkId === 'A11Y-006')).toBe(true);
  });
  it('flags skippable DAISY classes without matching epub:type annotations', async () => {
    const zip = new AdmZip(epub());
    zip.updateFile('OEBPS/chapter.xhtml', Buffer.from('<html lang="en"><body><span class="page-normal" id="page-3">3</span></body></html>'));
    const result = await analyzeEpub(await writeEpub(zip.toBuffer()), { maxUncompressedBytes: 10_000_000 });
    expect(result.findings.some((finding) => finding.checkId === 'NAV-006')).toBe(true);
  });
  it('flags font-obfuscation algorithms applied to non-font resources', async () => {
    const zip = new AdmZip(epub());
    zip.addFile('META-INF/encryption.xml', Buffer.from('<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/><CipherData><CipherReference URI="OEBPS/chapter.xhtml"/></CipherData></EncryptedData></encryption>'));
    const result = await analyzeEpub(await writeEpub(zip.toBuffer()), { maxUncompressedBytes: 10_000_000 });
    expect(result.findings.some((finding) => finding.checkId === 'SEC-006' && finding.severity === 'Error')).toBe(true);
  });
  it('rejects unsafe archive paths and archive bombs', async () => {
    expect(safeArchivePath('../secret')).toBe(false);
    await expect(analyzeEpub(await writeEpub(epub()), { maxUncompressedBytes: 100 })).rejects.toThrow(/size limit/);
  });
  it('identifies sentence-only highlight targets', async () => {
    const data = epubWithOverlay(
      '<html><body><p><span id="sentence-1" class="sentence">A complete sentence.</span></p></body></html>',
      '<smil><body><seq><par><text src="chapter.xhtml#sentence-1"/><audio src="audio.mp3" clipBegin="0s" clipEnd="1.5s"/></par></seq></body></smil>',
    );
    const result = await analyzeEpub(await writeEpub(data), { maxUncompressedBytes: 10_000_000 });
    expect(result.profile.karaoke.granularity).toBe('sentence');
    expect(result.profile.karaoke.granularityCounts).toEqual({ word: 0, sentence: 1, phrase: 0, paragraph: 0 });
    expect(result.findings.some((finding) => finding.checkId === 'KARAOKE-004' && finding.finding.includes('sentence (1 sentence)'))).toBe(true);
    expect(result.findings.some((finding) => finding.checkId === 'KARAOKE-003')).toBe(true);
    expect(result.profile.karaoke.timingIssues).toBe(0);
  });
  it('recommends skipping copyright karaoke with extremely fast highlighted text', async () => {
    const data = epubWithOverlay(
      '<html><body><div class="copyright"><p><span id="copyright-line" class="sentence">Copyright © 2024. All rights reserved.</span></p></div><h1 id="chapter-start">Chapter</h1><span id="chapter-line" class="sentence">Narrated chapter text.</span></body></html>',
      '<smil><body><seq><par><text src="chapter.xhtml#copyright-line"/><audio src="audio.mp3" clipBegin="0s" clipEnd="0.026s"/></par><par><text src="chapter.xhtml#chapter-line"/><audio src="audio.mp3" clipBegin="0.026s" clipEnd="1.5s"/></par></seq></body></smil>',
    );
    const result = await analyzeEpub(await writeEpub(data), { maxUncompressedBytes: 10_000_000 });
    const assessment = result.profile.frontMatter.copyrightKaraoke;
    const finding = result.findings.find((item) => item.checkId === 'KARAOKE-005');

    expect(assessment?.status).toBe('abnormal');
    expect(assessment?.skipRecommended).toBe(true);
    expect(assessment?.spineIndices).toEqual([0]);
    expect(assessment?.targetCount).toBe(1);
    expect(assessment?.rapidTargetCount).toBe(1);
    expect(assessment?.maxEstimatedWordsPerMinute).toBeGreaterThan(300);
    expect(finding?.severity).toBe('Warning');
    expect(finding?.details?.[0]).toContain('0.026 sec');
  });
  it('recommends skipping copyright text that has no mapped karaoke targets when the book is narrated', async () => {
    const data = epubWithOverlay(
      '<html><body><div class="copyright"><p>Copyright © 2024. All rights reserved.</p></div><h1 id="chapter-start">Chapter</h1><span id="chapter-line" class="sentence">Narrated chapter text.</span></body></html>',
      '<smil><body><seq><par><text src="chapter.xhtml#chapter-line"/><audio src="audio.mp3" clipBegin="0s" clipEnd="1.5s"/></par></seq></body></smil>',
    );
    const result = await analyzeEpub(await writeEpub(data), { maxUncompressedBytes: 10_000_000 });

    expect(result.profile.frontMatter.copyrightKaraoke?.status).toBe('insufficient');
    expect(result.profile.frontMatter.copyrightKaraoke?.skipRecommended).toBe(true);
    expect(result.profile.frontMatter.copyrightKaraoke?.targetCount).toBe(0);
    const finding = result.findings.find((item) => item.checkId === 'KARAOKE-005');
    expect(finding).toBeDefined();
    expect(finding?.details?.some((detail) => detail.includes('no usable text-bearing'))).toBe(true);
  });
  it('does not count a pagebreak-only overlay as usable copyright karaoke', async () => {
    const data = epubWithOverlay(
      '<html><body><div class="copyright"><p>Copyright 2024. All rights reserved.</p><span id="page-iii" epub:type="pagebreak" class="page-front">iii</span></div><h1 id="chapter-start">Chapter</h1><span id="chapter-line" class="sentence">Narrated chapter text.</span></body></html>',
      '<smil><body><seq><par><text src="chapter.xhtml#page-iii"/><audio src="audio.mp3" clipBegin="0s" clipEnd="0.005s"/></par><par><text src="chapter.xhtml#chapter-line"/><audio src="audio.mp3" clipBegin="0.005s" clipEnd="1.5s"/></par></seq></body></smil>',
    );
    const result = await analyzeEpub(await writeEpub(data), { maxUncompressedBytes: 10_000_000 });

    expect(result.profile.frontMatter.copyrightKaraoke?.status).toBe('insufficient');
    expect(result.profile.frontMatter.copyrightKaraoke?.skipRecommended).toBe(true);
    expect(result.profile.frontMatter.copyrightKaraoke?.targetCount).toBe(0);
    const finding = result.findings.find((item) => item.checkId === 'KARAOKE-005');
    expect(finding).toBeDefined();
    expect(finding?.details?.some((detail) => detail.includes('Ignored pagebreak target page-iii'))).toBe(true);
  });
  it('does not recommend skipping an un-narrated copyright area', async () => {
    const zip = new AdmZip(epub());
    zip.updateFile('OEBPS/chapter.xhtml', Buffer.from('<html lang="en"><body><div class="copyright">Copyright © 2024. All rights reserved.</div><h1 id="chapter-start">Chapter</h1></body></html>'));
    const result = await analyzeEpub(await writeEpub(zip.toBuffer()), { maxUncompressedBytes: 10_000_000 });

    expect(result.profile.frontMatter.copyrightKaraoke?.status).toBe('not-narrated');
    expect(result.profile.frontMatter.copyrightKaraoke?.skipRecommended).toBe(false);
    expect(result.findings.some((item) => item.checkId === 'KARAOKE-005')).toBe(false);
  });
  it('does not classify ordinary discussion of copyright as a copyright page', async () => {
    const zip = new AdmZip(epub());
    zip.updateFile('OEBPS/chapter.xhtml', Buffer.from('<html lang="en"><body><p>Creative Commons gives creators tools to make a choice about copyright.</p><h1 id="chapter-start">Chapter</h1></body></html>'));
    const result = await analyzeEpub(await writeEpub(zip.toBuffer()), { maxUncompressedBytes: 10_000_000 });

    expect(result.profile.frontMatter.copyrightKaraoke?.status).toBe('not-detected');
    expect(result.findings.some((item) => item.checkId === 'KARAOKE-005')).toBe(false);
  });
  it('identifies word-level highlights and warns on overlapping audio clips', async () => {
    const data = epubWithOverlay(
      '<html><body><p><span id="word-1" class="word">First</span><span id="word-2" class="word">word</span></p></body></html>',
      '<smil><body><seq><par><text src="chapter.xhtml#word-1"/><audio src="audio.mp3" clipBegin="0s" clipEnd="1.2s"/></par><par><text src="chapter.xhtml#word-2"/><audio src="audio.mp3" clipBegin="1s" clipEnd="2s"/></par></seq></body></smil>',
    );
    const result = await analyzeEpub(await writeEpub(data), { maxUncompressedBytes: 10_000_000 });
    expect(result.profile.karaoke.granularity).toBe('word');
    expect(result.profile.karaoke.granularityCounts.word).toBe(2);
    expect(result.profile.karaoke.timingIssues).toBe(1);
    expect(result.findings.some((finding) => finding.checkId === 'SMIL-004' && /overlap/.test(finding.finding))).toBe(true);
  });
  it('reads manifest-item media-overlay references even when itemref has no attribute', async () => {
    const zip = new AdmZip(epubWithOverlay(
      '<html><body><p><span id="sentence-1" class="sentence">Narration.</span></p></body></html>',
      '<smil><body><seq><par><text src="chapter.xhtml#sentence-1"/><audio src="audio.mp3" clipBegin="0s" clipEnd="1s"/></par></seq></body></smil>',
      false,
      true,
    ));
    const packageXml = zip.getEntry('OEBPS/content.opf')!.getData().toString('utf8')
      .replace('</metadata>', '<meta property="media:duration" refines="#overlay">00:00:01.250</meta><meta property="media:duration">00:00:01.250</meta></metadata>');
    zip.updateFile('OEBPS/content.opf', Buffer.from(packageXml));
    const data = zip.toBuffer();
    const result = await analyzeEpub(await writeEpub(data), { maxUncompressedBytes: 10_000_000 });
    expect(result.profile.karaoke.hasMediaOverlays).toBe(true);
    expect(result.profile.karaoke.coveragePercent).toBe(100);
    expect(result.profile.spineItems[0]?.mediaOverlayHref).toBe('overlay.smil');
    expect(result.profile.karaoke.chapterDurationsSec['chapter.xhtml']).toBe(1.25);
    expect(result.profile.karaoke.totalDurationSec).toBe(1.25);
  });
  it('tolerates 10ms clock precision and groups timing details per SMIL file', async () => {
    const data = epubWithOverlay(
      '<html><body><p><span id="s1" class="sentence">One.</span><span id="s2" class="sentence">Two.</span><span id="s3" class="sentence">Three.</span><span id="s4" class="sentence">Four.</span></p></body></html>',
      '<smil><body><seq><par><text src="chapter.xhtml#s1"/><audio src="audio.mp3" clipBegin="0:00:00.000" clipEnd="1.234s"/></par><par><text src="chapter.xhtml#s2"/><audio src="audio.mp3" clipBegin="0:00:01.229" clipEnd="2.234s"/></par><par><text src="chapter.xhtml#s3"/><audio src="audio.mp3" clipBegin="12.34s" clipEnd="13.34s"/></par><par><text src="chapter.xhtml#s4"/><audio src="audio.mp3" clipBegin="0:00:13.329" clipEnd="14s"/></par></seq></body></smil>',
    );
    const result = await analyzeEpub(await writeEpub(data), { maxUncompressedBytes: 10_000_000 });
    const timingFindings = result.findings.filter((finding) => finding.checkId === 'SMIL-004');
    expect(result.profile.karaoke.timingIssues).toBe(1);
    expect(timingFindings).toHaveLength(1);
    expect(timingFindings[0]?.details).toHaveLength(1);
    expect(timingFindings[0]?.finding).toContain('1 overlapping or backward boundary issue');
  });
  it('collapses 52 repeated clip issues into one SMIL finding with expandable details', async () => {
    const parts = Array.from({ length: 53 }, () =>
      '<par><text src="chapter.xhtml#sentence-1"/><audio src="audio.mp3" clipBegin="0s" clipEnd="1s"/></par>').join('');
    const data = epubWithOverlay(
      '<html><body><p><span id="sentence-1" class="sentence">Narration.</span></p></body></html>',
      `<smil><body><seq>${parts}</seq></body></smil>`,
    );
    const result = await analyzeEpub(await writeEpub(data), { maxUncompressedBytes: 10_000_000 });
    const timingFindings = result.findings.filter((finding) => finding.checkId === 'SMIL-004');
    expect(result.profile.karaoke.timingIssues).toBe(52);
    expect(timingFindings).toHaveLength(1);
    expect(timingFindings[0]?.finding).toContain('52 clip timing issue(s)');
    expect(timingFindings[0]?.details).toHaveLength(52);
  });
  it('warns when explicit SMIL clip times are invalid or non-advancing', async () => {
    const data = epubWithOverlay(
      '<html><body><p><span id="sentence-1" class="sentence">One.</span><span id="sentence-2" class="sentence">Two.</span></p></body></html>',
      '<smil><body><seq><par><text src="chapter.xhtml#sentence-1"/><audio src="audio.mp3" clipBegin="not-a-time" clipEnd="1s"/></par><par><text src="chapter.xhtml#sentence-2"/><audio src="audio.mp3" clipBegin="2s" clipEnd="1s"/></par></seq></body></smil>',
    );
    const result = await analyzeEpub(await writeEpub(data), { maxUncompressedBytes: 10_000_000 });
    expect(result.profile.karaoke.timingIssues).toBe(2);
    const timingFindings = result.findings.filter((finding) => finding.checkId === 'SMIL-004');
    expect(timingFindings).toHaveLength(1);
    expect(timingFindings[0]?.details).toHaveLength(2);
  });
  it('detects Learning Ally DAISY Pipeline metadata without a narrator contributor', async () => {
    const zip = new AdmZip(epub());
    let packageXml = zip.getEntry('OEBPS/content.opf')!.getData().toString('utf8')
      .replace('<dc:identifier>id</dc:identifier>', '<dc:identifier>us-rfbd.EP-BA547</dc:identifier>')
      .replace('<dc:publisher>Little, Brown Books for Young Readers</dc:publisher>', '<dc:publisher>Learning Ally</dc:publisher>');
    packageXml = packageXml.replace('</manifest>', '<item id="legacy" href="Content/content_0.xhtml" media-type="application/xhtml+xml"/><item id="style" href="Content/ebook-styles.css" media-type="text/css"/></manifest>');
    zip.updateFile('OEBPS/content.opf', Buffer.from(packageXml));
    zip.addFile('OEBPS/Content/content_0.xhtml', Buffer.from('<html><head><meta name="dtb:sourcePublisher" content="Learning Ally"/></head><body/></html>'));
    zip.addFile('OEBPS/Content/ebook-styles.css', Buffer.from('body { color: black; }'));
    const result = await analyzeEpub(await writeEpub(zip.toBuffer()), { maxUncompressedBytes: 10_000_000 });
    expect(result.profile.pipeline).toBe('Learning Ally DAISY Pipeline (2018)');
    expect(result.profile.metadata.identifier).toBe('us-rfbd.EP-BA547');
    expect(result.profile.daisyProfile?.generation).toBe('A');
  });
  it('finds an inline copyright body-start fragment when navigation has no fragment', async () => {
    const zip = new AdmZip(epub());
    zip.updateFile('OEBPS/chapter.xhtml', Buffer.from('<html><body><div class="copyright">Copyright <div>Nested notice</div></div><h1 id="chapter-1">Chapter One</h1></body></html>'));
    const result = await analyzeEpub(await writeEpub(zip.toBuffer()), { maxUncompressedBytes: 10_000_000 });
    expect(result.profile.frontMatter.copyrightPlacement).toBe('inline');
    expect(result.profile.frontMatter.bodyStartHref).toBe('chapter.xhtml');
    expect(result.profile.frontMatter.bodyStartFragment).toBe('chapter-1');
  });
  it('reports SMIL files that are not bound to a spine item', async () => {
    const data = epubWithOverlay(
      '<html><body><p><span id="sentence-1" class="sentence">A complete sentence.</span></p></body></html>',
      '<smil><body><seq><par><text src="chapter.xhtml#sentence-1"/><audio src="audio.mp3" clipBegin="0s" clipEnd="1.5s"/></par></seq></body></smil>',
      false,
    );
    const result = await analyzeEpub(await writeEpub(data), { maxUncompressedBytes: 10_000_000 });
    expect(result.profile.karaoke.hasMediaOverlays).toBe(true);
    expect(result.profile.karaoke.coveragePercent).toBe(0);
    expect(result.findings.some((finding) => finding.checkId === 'SMIL-001' && finding.severity === 'Warning')).toBe(true);
  });
});
