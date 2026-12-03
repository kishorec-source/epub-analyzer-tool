import { describe, expect, it } from 'vitest';
import type { EpubArchive, EpubArchiveEntry } from './epub-archive.js';
import { analyzeDaisyArchive } from './daisy-analyzer.js';

function archive(files: Record<string, string | Buffer>): EpubArchive {
  const entries: EpubArchiveEntry[] = Object.entries(files).map(([name, value], index) => {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
    return {
      name,
      uncompressedSize: data.length,
      compressedSize: data.length,
      compressionMethod: 0,
      localHeaderOffset: index,
      data,
      contentSkipped: false,
    };
  });
  return { entries, totalUncompressedBytes: entries.reduce((sum, entry) => sum + entry.uncompressedSize, 0) };
}

function packageXml(options: {
  contributor?: boolean;
  manifest: string;
  spine: string;
  metadata?: string;
}): string {
  return `<package version="3.0"><metadata>
    <dc:publisher>Learning Ally</dc:publisher>
    <dc:identifier>us-rfbd.EP-TEST</dc:identifier>
    ${options.contributor ? '<dc:contributor id="narrator">DAISY Pipeline Narrator</dc:contributor><meta refines="#narrator" property="role" scheme="marc:relators">nrt</meta>' : ''}
    ${options.metadata ?? ''}
  </metadata><manifest>${options.manifest}</manifest><spine>${options.spine}</spine></package>`;
}

function imagePng(width: number, height: number): Buffer {
  const data = Buffer.alloc(24);
  data[0] = 0x89;
  data.write('PNG', 1, 'ascii');
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
}

function narratorBase(content: Record<string, string>, options: { inline?: boolean; heavy?: boolean } = {}): EpubArchive {
  const xhtmlFiles = Object.keys(content);
  const manifest = [
    ...xhtmlFiles.map((name, index) => `<item id="x${index}" href="Content/${name}" media-type="application/xhtml+xml"/>`),
    ...xhtmlFiles.map((name, index) => `<item id="s${index}" href="Content/${name.replace(/\.xhtml$/i, '.smil')}" media-type="application/smil+xml"/>`),
    '<item id="nav" href="Content/ncc.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="ncx" href="Content/ncx.xml" media-type="application/x-dtbncx+xml"/>',
    '<item id="css" href="Content/ebook-styles.css" media-type="text/css"/>',
    '<item id="cover" href="Content/TEST.jpg" media-type="image/jpeg" properties="cover-image"/>',
  ].join('');
  const spine = xhtmlFiles.map((name, index) => `<itemref idref="x${index}" media-overlay="s${index}"${index < 2 && !options.inline ? ' linear="no"' : ''}/>`).join('');
  const files: Record<string, string | Buffer> = {
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="EPUB/package.opf"/></rootfiles></container>',
    'EPUB/package.opf': packageXml({
      contributor: true,
      manifest,
      spine,
      metadata: xhtmlFiles.map((_, index) => `<meta property="media:duration" refines="#s${index}">00:00:08.000</meta>`).join('') +
        '<meta property="media:duration">00:00:20.000</meta><meta property="schema:accessMode">textual</meta>',
    }),
    'EPUB/Content/ebook-styles.css': '.-epub-media-overlay-active { background: yellow; }',
    'EPUB/Content/TEST.jpg': imagePng(800, 900),
    'EPUB/Content/ncc.xhtml': '<html><body><nav epub:type="landmarks"><a epub:type="bodymatter" href="content_2.xhtml#ch_1">Start</a><a epub:type="titlepage" href="content_0.xhtml">Title</a></nav><nav epub:type="page-list"><a href="content_2.xhtml#page-2">2</a></nav></body></html>',
    'EPUB/Content/ncx.xml': '<ncx><navMap/><pageList><pageTarget value="2"><content src="content_2.xhtml#page-2"/></pageTarget></pageList></ncx>',
    ...Object.fromEntries(Object.entries(content).map(([name, text]) => [`EPUB/Content/${name}`, text])),
    ...Object.fromEntries(xhtmlFiles.map((name, index) => [
      `EPUB/Content/${name.replace(/\.xhtml$/i, '.smil')}`,
      `<smil><body><seq><par epub:type="pagebreak"><text src="${name}${index === 2 ? '#sentence_1' : ''}"/><audio src="audio.mp3" clipBegin="0s" clipEnd="8s"/></par></seq></body></smil>`,
    ])),
    'EPUB/Content/audio.mp3': Buffer.from('audio'),
  };
  if (options.heavy) {
    files['EPUB/Content/content_2.xhtml'] = `<html xml:lang="en"><head><meta name="dtb:sourcePublisher" content="Learning Ally"/><meta name="rfbd:dumpVersion" content="3.1"/></head><body><h1 id="ch_1">Chapter 1</h1><span class="sentence" id="sentence_1">Narrated sentence.</span><span class="page-normal" epub:type="pagebreak" id="page-2">2</span>${Array.from({ length: 16 }, (_, index) => `<div class="imggroup"><img src="image${String(index + 1).padStart(3, '0')}.jpg" alt="image ${index + 1}" width="2000" height="2500"/></div>`).join('')}</body></html>`;
    for (let index = 1; index <= 16; index += 1) files[`EPUB/Content/image${String(index).padStart(3, '0')}.jpg`] = imagePng(2000, 2500);
  }
  return archive(files);
}

describe('DAISY architecture analyzer', () => {
  it('classifies Generation A and detects standalone, image-heavy front matter and page lists', () => {
    const result = analyzeDaisyArchive(narratorBase({
      'content_0.xhtml': '<html><head><meta name="dtb:sourceDate" content="2019"/></head><body><div class="doctitle" id="tp_d1e1"><h1>Title</h1></div></body></html>',
      'content_1.xhtml': '<html><body><div class="docauthor">Author</div><div class="copyright">Copyright</div><div class="dedication">Dedication</div></body></html>',
      'content_2.xhtml': '<html><body><h1 id="ch_1">Chapter 1</h1><span class="sentence" id="sentence_1">Narrated sentence.</span><span class="page-normal" epub:type="pagebreak" id="page-2">2</span></body></html>',
    }, { heavy: true }));

    expect(result.profile.generation).toBe('A');
    expect(result.profile.producer).toBe('DAISY Pipeline Narrator');
    expect(result.profile.generationConfidence).toBe('high');
    expect(result.profile.frontMatter.frontMatterType).toBe('standalone_spine');
    expect(result.profile.frontMatter.skippedSpineIndices).toEqual([0, 1]);
    expect(result.profile.frontMatter.bodyStartHref).toBe('Content/content_2.xhtml');
    expect(result.profile.frontMatter.bodyStartFragment).toBe('ch_1');
    expect(result.profile.pageBreaks.total).toBe(1);
    expect(result.profile.pageBreaks.nccPageList).toBe(true);
    expect(result.profile.pageBreaks.ncxPageTargetCount).toBe(1);
    expect(result.profile.pageBreaks.pageNumberMapping.status).toBe('in-sync');
    expect(result.profile.pageBreaks.pageNumberMapping.comparedCount).toBe(2);
    expect(result.profile.imageLoadRisk.classification).toBe('image-heavy-reflowable');
    expect(result.profile.imageLoadRisk.maxImagesPerSpine).toBe(16);
    expect(result.profile.imageLoadRisk.totalImageBytes).toBeGreaterThan(0);
    expect(result.profile.coverImageHref).toBe('Content/TEST.jpg');
    expect(result.profile.sequentialInteriorImageCount).toBe(16);
    expect(result.profile.provenanceMeta.dtbSourceDate).toContain('2019');
    expect(result.profile.provenanceMeta.schemaAccessMode).toContain('textual');
    expect(result.profile.karaoke.granularityCounts.sentence).toBeGreaterThan(0);
  });

  it('detects inline copyright and locates the first chapter heading fragment', () => {
    const result = analyzeDaisyArchive(narratorBase({
      'content_0.xhtml': '<html><body><div class="doctitle" id="tp_title">Title</div></body></html>',
      'content_1.xhtml': '<html><body><div class="copyright">Copyright block</div><h1 id="ch_1">Chapter 1</h1></body></html>',
    }, { inline: true }));

    expect(result.profile.generation).toBe('A');
    expect(result.profile.frontMatter.frontMatterType).toBe('inline_with_chapter_1');
    expect(result.profile.frontMatter.bodyStartHref).toBe('Content/content_1.xhtml');
    expect(result.profile.frontMatter.bodyStartFragment).toBe('ch_1');
  });

  it('flags nav and NCX page labels that disagree with their linked raw pagebreak anchors', () => {
    const book = narratorBase({
      'content_0.xhtml': '<html><body><div class="doctitle" id="tp_title">Title</div></body></html>',
      'content_1.xhtml': '<html><body><div class="copyright">Copyright</div><h1 id="ch_1">Chapter 1</h1></body></html>',
      'content_2.xhtml': '<html><body><h1 id="ch_1">Chapter</h1><a class="page-normal" epub:type="pagebreak" id="page-2">2</a></body></html>',
    }, { inline: true });
    const nav = book.entries.find((entry) => entry.name === 'EPUB/Content/ncc.xhtml');
    const ncx = book.entries.find((entry) => entry.name === 'EPUB/Content/ncx.xml');
    nav!.data = Buffer.from(nav!.data!.toString('utf8').replace('>2</a>', '>3</a>'));
    ncx!.data = Buffer.from(ncx!.data!.toString('utf8').replace('value="2"', 'value="4"'));

    const result = analyzeDaisyArchive(book);
    const mapping = result.profile.pageBreaks.pageNumberMapping;

    expect(mapping.status).toBe('mismatch');
    expect(mapping.mismatchCount).toBe(2);
    expect(mapping.issues).toContainEqual({
      source: 'nav',
      status: 'mismatch',
      href: 'content_2.xhtml#page-2',
      tocPageNumber: '3',
      rawPageNumber: '2',
    });
    expect(mapping.issues).toContainEqual({
      source: 'ncx',
      status: 'mismatch',
      href: 'content_2.xhtml#page-2',
      tocPageNumber: '4',
      rawPageNumber: '2',
    });
    expect(result.findings.some((finding) => finding.checkId === 'DAISY-PAGE-003')).toBe(true);
  });

  it('falls back to the first narrated sentence when the inline chapter heading has no id', () => {
    const result = analyzeDaisyArchive(narratorBase({
      'content_0.xhtml': '<html><body><div class="doctitle" id="tp_title">Title</div></body></html>',
      'content_1.xhtml': '<html><body><div class="copyright">Copyright</div><h1>Chapter 1</h1><span class="sentence" id="sentence_start">Narration begins.</span></body></html>',
    }, { inline: true }));

    expect(result.profile.frontMatter.frontMatterType).toBe('inline_with_chapter_1');
    expect(result.profile.frontMatter.bodyStartHref).toBe('Content/content_1.xhtml');
    expect(result.profile.frontMatter.bodyStartFragment).toBe('sentence_start');
  });

  it('classifies the Classic Audio template from its stylesheet, placeholder, and semantic filenames', () => {
    const result = analyzeDaisyArchive(archive({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="Content/package.opf"/></rootfiles></container>',
      'Content/package.opf': packageXml({
        manifest: '<item id="pre" href="aprefmat.xhtml" media-type="application/xhtml+xml"/><item id="text" href="text01-1.xhtml" media-type="application/xhtml+xml"/><item id="end" href="endmat.xhtml" media-type="application/xhtml+xml"/><item id="preSmil" href="aprefmat.smil" media-type="application/smil+xml"/><item id="textSmil" href="text01-1.smil" media-type="application/smil+xml"/><item id="endSmil" href="endmat.smil" media-type="application/smil+xml"/><item id="classic" href="ClassicAudio.css" media-type="text/css"/><item id="placeholder" href="AudioOnlyDefaultImg.png" media-type="image/png"/><item id="ncc" href="ncc.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="ncx" href="ncx.xml" media-type="application/x-dtbncx+xml"/>',
        spine: '<itemref idref="pre" media-overlay="preSmil"/><itemref idref="text" media-overlay="textSmil"/><itemref idref="end" media-overlay="endSmil"/>',
      }),
      'Content/ClassicAudio.css': 'body { color: black; }',
      'Content/AudioOnlyDefaultImg.png': imagePng(100, 100),
      'Content/aprefmat.xhtml': '<html><body><div class="frontmatter">Preface</div></body></html>',
      'Content/text01-1.xhtml': '<html><body><span class="word" id="w_1">Chapter</span><p id="ch_1">Chapter text</p></body></html>',
      'Content/endmat.xhtml': '<html><body><div class="endmatter">End</div></body></html>',
      'Content/aprefmat.smil': '<smil><body><par><text src="aprefmat.xhtml"/><audio src="audio.mp3" clipBegin="0s" clipEnd="1s"/></par></body></smil>',
      'Content/text01-1.smil': '<smil><body><par><text src="text01-1.xhtml#w_1"/><audio src="audio.mp3" clipBegin="1s" clipEnd="2s"/></par></body></smil>',
      'Content/endmat.smil': '<smil><body><par><text src="endmat.xhtml"/><audio src="audio.mp3" clipBegin="2s" clipEnd="3s"/></par></body></smil>',
      'Content/ncc.xhtml': '<html><body><nav epub:type="page-list"><a href="text01-1.xhtml#p1">1</a></nav></body></html>',
      'Content/ncx.xml': '<ncx><pageList><pageTarget value="1"/></pageList></ncx>',
      'Content/audio.mp3': Buffer.from('audio'),
    }));

    expect(result.profile.generation).toBe('B');
    expect(result.profile.producer).toBe('Learning Ally Classic Audio');
    expect(result.profile.generationConfidence).toBe('high');
    expect(result.profile.classicAudio.semanticPairCount).toBe(3);
    expect(result.profile.classicAudio.hasPlaceholderImage).toBe(true);
    expect(result.profile.karaoke.granularity).toBe('word');
    expect(result.profile.karaoke.granularityCounts.word).toBe(1);
  });

  it('classifies a commercial EPUB without DAISY fingerprints as Generation C', () => {
    const result = analyzeDaisyArchive(archive({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="package.opf"/></rootfiles></container>',
      'package.opf': '<package version="3.0"><metadata><dc:publisher>Independent Press</dc:publisher><dc:identifier>book-1</dc:identifier></metadata><manifest/><spine/></package>',
    }));
    expect(result.profile.generation).toBe('C');
    expect(result.profile.producer).toBe('Standard / Commercial EPUB');
  });

  it('does not report missing SMIL fragments when an XHTML entry was intentionally not retained', () => {
    const book = narratorBase({
      'content_0.xhtml': '<html><body><div class="doctitle" id="tp_title">Title</div></body></html>',
      'content_1.xhtml': '<html><body><div class="copyright">Copyright</div><h1 id="ch_1">Chapter</h1></body></html>',
      'content_2.xhtml': '<html><body><span class="sentence" id="sentence_1">Narrated text.</span></body></html>',
    });
    const skipped = book.entries.find((entry) => entry.name === 'EPUB/Content/content_2.xhtml');
    if (!skipped) throw new Error('Expected generated XHTML fixture entry');
    skipped.data = undefined;
    skipped.contentSkipped = true;

    const result = analyzeDaisyArchive(book);
    expect(result.profile.analysisCoverage.complete).toBe(false);
    expect(result.profile.analysisCoverage.xhtmlFilesSkipped).toBe(1);
    expect(result.profile.karaoke.brokenTextReferences).toBe(0);
  });
});
