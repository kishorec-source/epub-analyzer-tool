import { posix } from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import type { Finding, DaisyProfile, ReportCategory, ReportSeverity } from '../../shared/contracts.js';
import type { EpubArchive, EpubArchiveEntry } from './epub-archive.js';

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
const category: ReportCategory = 'DAISY Architecture & Pipeline';
const frontMatterClasses = [
  'doctitle',
  'docauthor',
  'copyright',
  'dedication',
  'frontmatter',
  'preface',
  'acknowledgments',
] as const;
const landmarkTypes = ['cover', 'titlepage', 'copyright-page', 'frontmatter', 'preface', 'dedication', 'toc', 'bodymatter'];
const skippableTypes = ['pagebreak', 'footnote', 'rearnote', 'sidebar', 'prodnote'];
const provenanceNames: Record<string, keyof DaisyProfile['provenanceMeta']> = {
  'dtb:sourcePublisher': 'dtbSourcePublisher',
  'dtb:sourceDate': 'dtbSourceDate',
  'dtb:revisionDate': 'dtbRevisionDate',
  'rfbd:dumpVersion': 'rfbdDumpVersion',
  'rfbd:dumpDate': 'rfbdDumpDate',
  'track:Supplier': 'trackSupplier',
  'track:Guidelines': 'trackGuidelines',
};
const accessibilityNames: Record<string, keyof DaisyProfile['provenanceMeta']> = {
  'schema:accessMode': 'schemaAccessMode',
  'schema:accessModeSufficient': 'schemaAccessModeSufficient',
  'schema:accessibilityFeature': 'schemaAccessibilityFeature',
  'schema:accessibilityHazard': 'schemaAccessibilityHazard',
  'schema:accessibilitySummary': 'schemaAccessibilitySummary',
};

interface ManifestItem {
  id: string;
  href: string;
  path: string;
  mediaType: string;
  properties: string[];
  mediaOverlayId: string | null;
}

interface SpineItem {
  index: number;
  id: string;
  href: string;
  path: string;
  linear: boolean;
  overlayId: string | null;
}

interface TextTarget {
  file: string;
  fragment: string | null;
}

interface PageNumberListEntry {
  source: 'nav' | 'ncx';
  base: string;
  href: string;
  pageNumber: string;
}

export interface DaisyAnalysisResult {
  profile: DaisyProfile;
  findings: Omit<Finding, 'id'>[];
}

export function analyzeDaisyArchive(archive: EpubArchive): DaisyAnalysisResult {
  const findings: Omit<Finding, 'id'>[] = [];
  const entries = new Map(archive.entries.map((entry) => [cleanPath(entry.name), entry]));
  const profile = emptyProfile();
  const add = (
    checkId: string,
    severity: ReportSeverity,
    finding: string,
    location: string | null,
    remediation: string,
  ): void => {
    findings.push({ checkId, category, severity, finding, location, remediation });
  };

  const container = parseXml(entries.get('META-INF/container.xml')?.data);
  const rootfile = asArray(get(get(get(container, 'container'), 'rootfiles'), 'rootfile'))[0];
  const packagePath = attr(rootfile, 'full-path');
  if (!packagePath || !safeArchivePath(packagePath)) {
    profile.analysisCoverage.complete = archive.entries.every((entry) => !isXhtml(entry.name) || Boolean(entry.data));
    profile.analysisCoverage.xhtmlFilesRead = archive.entries.filter((entry) => isXhtml(entry.name) && entry.data).length;
    profile.analysisCoverage.xhtmlFilesSkipped = archive.entries.filter((entry) => isXhtml(entry.name) && !entry.data).length;
    return { profile, findings };
  }

  const packageEntry = entries.get(cleanPath(packagePath));
  const packageXml = parseXml(packageEntry?.data);
  const pkg = get(packageXml, 'package');
  const metadata = get(pkg, 'metadata');
  const manifestItems = asArray(get(get(pkg, 'manifest'), 'item'));
  const packageDirectory = posix.dirname(packagePath) === '.' ? '' : posix.dirname(packagePath);
  const manifest: ManifestItem[] = manifestItems.flatMap((item) => {
    const id = attr(item, 'id');
    const href = attr(item, 'href');
    if (!id || !href) return [];
    const properties = (attr(item, 'properties') ?? '').split(/\s+/).filter(Boolean);
    return [{
      id,
      href,
      path: resolvePath(packageDirectory, href),
      mediaType: attr(item, 'media-type') ?? '',
      properties,
      mediaOverlayId: attr(item, 'media-overlay') ?? null,
    }];
  });
  const manifestById = new Map(manifest.map((item) => [item.id, item]));
  const metaItems = asArray(get(metadata, 'meta'));
  const spine = asArray(get(get(pkg, 'spine'), 'itemref')).flatMap((item, index) => {
    const id = attr(item, 'idref');
    const manifestItem = id ? manifestById.get(id) : undefined;
    if (!id || !manifestItem) return [];
    return [{
      index,
      id,
      href: manifestItem.href,
      path: manifestItem.path,
      linear: (attr(item, 'linear') ?? 'yes').toLowerCase() !== 'no',
      overlayId: attr(item, 'media-overlay') ?? manifestItem.mediaOverlayId,
    }];
  });
  const xhtmlEntries = archive.entries.filter((entry) => isXhtml(entry.name));
  const xhtmlByPath = new Map(xhtmlEntries.map((entry) => [cleanPath(entry.name), entry]));
  const xhtmlTexts = new Map<string, string>();
  for (const entry of xhtmlEntries) if (entry.data) xhtmlTexts.set(cleanPath(entry.name), entry.data.toString('utf8'));
  profile.analysisCoverage.xhtmlFilesRead = xhtmlTexts.size;
  profile.analysisCoverage.xhtmlFilesSkipped = xhtmlEntries.length - xhtmlTexts.size;
  profile.analysisCoverage.complete = profile.analysisCoverage.xhtmlFilesSkipped === 0;

  const publisher = textValues(get(metadata, 'dc:publisher'));
  const identifiers = textValues(get(metadata, 'dc:identifier'));
  const contributors = asArray(get(metadata, 'dc:contributor'));
  const narrator = contributors.find((item) => /daisy pipeline narrator/i.test(valueText(item)));
  const narratorId = narrator ? attr(narrator, 'id') : undefined;
  const narratorRole = Boolean(narratorId && metaItems.some((item) =>
    attr(item, 'refines') === `#${narratorId}` &&
    attr(item, 'property') === 'role' &&
    /marc:relators/i.test(attr(item, 'scheme') ?? '') &&
    valueText(item).toLowerCase() === 'nrt'));
  const hasLearningAlly = publisher.some((value) => /learning ally/i.test(value));
  const hasRfbdIdentifier = identifiers.some((value) => /^us-rfbd\.EP-/i.test(value));
  const hasDtbMetadata = [...xhtmlTexts.values()].some((raw) => /name\s*=\s*["'](?:dtb:|rfbd:|track:)/i.test(headContent(raw)));
  const cssFiles = manifest.filter((item) => /\.css$/i.test(item.href));
  const hasClassicStylesheet = cssFiles.some((item) => /(?:^|\/)ClassicAudio\.css$/i.test(item.href));
  const hasDefaultAudioImage = manifest.some((item) => /(?:^|\/)AudioOnlyDefaultImg\.png$/i.test(item.href));
  const hasNarratorSignature = Boolean(narrator);
  const contentRoot = findContentRoot(packageDirectory, archive.entries);
  const contentPaths = archive.entries.map((entry) => relativeToRoot(contentRoot, entry.name));
  const hasAChapterNaming = contentPaths.some((path) => /^content_\d+\.xhtml$/i.test(path));
  const hasAStylesheet = cssFiles.some((item) => /(?:^|\/)ebook-styles\.css$/i.test(item.href));
  const hasAHeadFingerprint = [...xhtmlTexts.values()].some((raw) =>
    Object.keys(provenanceNames).some((name) => new RegExp(`name\\s*=\\s*["']${escapeRegExp(name)}["']`, 'i').test(headContent(raw))));
  const hasNcc = manifest.some((item) => /(?:^|\/)ncc\.xhtml$/i.test(item.href));
  const hasNcx = manifest.some((item) => /(?:^|\/)(?:ncx|toc)\.xml$/i.test(item.href) || /x-dtbncx\+xml/i.test(item.mediaType));
  const hasMediaDurations = metaItems.some((item) => attr(item, 'property') === 'media:duration');
  const hasCoverManifest = manifest.some((item) => item.properties.includes('cover-image'));
  const hasClassicSemanticFiles = contentPaths.some((path) => /^(?:aprefmat|text\d+-\d+|endmat)\.xhtml$/i.test(path));
  const isGenerationA = hasLearningAlly && hasRfbdIdentifier &&
    (hasNarratorSignature || (hasAChapterNaming && hasAStylesheet && hasAHeadFingerprint));
  const isGenerationB = hasLearningAlly && hasRfbdIdentifier && hasClassicStylesheet && hasDefaultAudioImage && !hasNarratorSignature;
  const hasDaisySignature = hasLearningAlly || hasRfbdIdentifier || hasDtbMetadata;

  if (isGenerationA) {
    profile.generation = 'A';
    profile.producer = 'DAISY Pipeline Narrator';
    profile.generationConfidence = narratorRole && hasAStylesheet && hasAChapterNaming && hasAHeadFingerprint && hasMediaDurations && hasCoverManifest && hasNcc && hasNcx ? 'high' : 'partial';
    profile.matchedFingerprints.push('Learning Ally publisher', 'us-rfbd.EP identifier');
    if (hasNarratorSignature) profile.matchedFingerprints.push('DAISY Pipeline Narrator contributor');
    if (narratorRole) profile.matchedFingerprints.push('MARC relator role nrt');
    if (hasAStylesheet) profile.matchedFingerprints.push('ebook-styles.css');
    if (hasAChapterNaming) profile.matchedFingerprints.push('sequential content_N.xhtml naming');
    if (hasAHeadFingerprint) profile.matchedFingerprints.push('DAISY/RFB&D XHTML head metadata');
    if (hasMediaDurations) profile.matchedFingerprints.push('media:duration metadata');
    if (hasNcc) profile.matchedFingerprints.push('ncc.xhtml navigation');
    if (hasNcx) profile.matchedFingerprints.push('NCX navigation');
    if (hasCoverManifest) profile.matchedFingerprints.push('manifest cover-image resource');
    if (!narratorRole) add('DAISY-GEN-001', 'Warning', 'The Pipeline Narrator contributor is present without its expected MARC relator role nrt.', packagePath, 'Add a role refinement using scheme="marc:relators" and value "nrt" for the narrator contributor.');
  } else if (isGenerationB) {
    profile.generation = 'B';
    profile.producer = 'Learning Ally Classic Audio';
    profile.generationConfidence = hasClassicSemanticFiles && hasNcc && hasNcx ? 'high' : 'partial';
    profile.matchedFingerprints.push('Learning Ally publisher', 'us-rfbd.EP identifier', 'ClassicAudio.css', 'AudioOnlyDefaultImg.png');
    if (hasClassicSemanticFiles) profile.matchedFingerprints.push('named Classic Audio semantic XHTML files');
    if (hasNcc) profile.matchedFingerprints.push('ncc.xhtml navigation');
    if (hasNcx) profile.matchedFingerprints.push('NCX navigation');
  } else {
    profile.generation = 'C';
    profile.producer = hasDaisySignature ? 'Unclassified EPUB with DAISY / Learning Ally signatures' : 'Standard / Commercial EPUB';
    profile.generationConfidence = hasDaisySignature ? 'partial' : 'standard';
    if (hasDaisySignature) {
      add('DAISY-GEN-002', 'Warning', 'DAISY or Learning Ally metadata is present, but the EPUB does not match the complete Generation A or B fingerprint.', packagePath, 'Verify the producer template and restore the expected Learning Ally identifier, contributor, stylesheet, and content-path fingerprints.');
    } else {
      profile.matchedFingerprints.push('No us-rfbd.EP, Learning Ally publisher, or dtb/rfbd/track signatures');
    }
  }

  profile.contentRoot = contentRoot || null;
  const relativeContentPaths = contentPaths;
  const coverImage = manifest.find((item) => item.properties.includes('cover-image'));
  profile.coverImageHref = coverImage?.href ?? null;
  const interiorImageNumbers = relativeContentPaths.flatMap((path) => {
    const match = /^image(\d+)\.jpg$/i.exec(path);
    return match ? [Number(match[1])] : [];
  }).sort((a, b) => a - b);
  profile.sequentialInteriorImageCount = interiorImageNumbers.length;
  const interiorImageNumberSet = new Set(interiorImageNumbers);
  const maxInteriorImageNumber = Math.min(interiorImageNumbers.at(-1) ?? 0, 100000);
  for (let number = 1; number <= maxInteriorImageNumber && profile.missingInteriorImageNumbers.length < 100; number += 1) {
    if (!interiorImageNumberSet.has(number)) profile.missingInteriorImageNumbers.push(number);
  }
  if (interiorImageNumbers.length && profile.generation === 'A') profile.matchedFingerprints.push('sequential interior image filenames');
  const chapterIndices = new Set<number>();
  for (const path of relativeContentPaths) {
    const match = /^content_(\d+)\.(?:xhtml|smil)$/i.exec(path);
    if (match) chapterIndices.add(Number(match[1]));
  }
  const missingChapterPairs: string[] = [];
  for (const index of [...chapterIndices].sort((a, b) => a - b)) {
    const xhtml = `content_${index}.xhtml`;
    const smil = `content_${index}.smil`;
    if (!relativeContentPaths.some((path) => path.toLowerCase() === xhtml.toLowerCase()) ||
        !relativeContentPaths.some((path) => path.toLowerCase() === smil.toLowerCase())) {
      missingChapterPairs.push(xhtml);
    }
  }
  profile.chapterPairCount = [...chapterIndices].filter((index) =>
    relativeContentPaths.some((path) => path.toLowerCase() === `content_${index}.xhtml`) &&
    relativeContentPaths.some((path) => path.toLowerCase() === `content_${index}.smil`)).length;
  profile.missingChapterPairs = missingChapterPairs;

  const semanticFiles = relativeContentPaths.filter((path) => /^(?:aprefmat|text\d+-\d+|endmat)\.xhtml$/i.test(path));
  const semanticSmilFiles = relativeContentPaths.filter((path) => /^(?:aprefmat|text\d+-\d+|endmat)\.smil$/i.test(path));
  const unpairedSemanticFiles = [
    ...semanticFiles.filter((path) =>
      !relativeContentPaths.some((candidate) => candidate.toLowerCase() === path.replace(/\.xhtml$/i, '.smil').toLowerCase())),
    ...semanticSmilFiles.filter((path) =>
      !relativeContentPaths.some((candidate) => candidate.toLowerCase() === path.replace(/\.smil$/i, '.xhtml').toLowerCase())),
  ];
  profile.classicAudio = {
    hasClassicAudioStylesheet: hasClassicStylesheet,
    hasPlaceholderImage: hasDefaultAudioImage,
    semanticPairCount: semanticFiles.length - unpairedSemanticFiles.length,
    unpairedSemanticFiles,
  };
  if (profile.generation === 'A' && missingChapterPairs.length) {
    add('DAISY-STRUCT-001', 'Warning', `The sequential DAISY chapter set has ${missingChapterPairs.length} XHTML file(s) without a matching SMIL pair.`, missingChapterPairs.join(', '), 'Restore the matching content_N.smil or content_N.xhtml resources and ensure every chapter pair is declared in the manifest.');
  }
  if (profile.generation === 'B' && unpairedSemanticFiles.length) {
    add('DAISY-STRUCT-002', 'Warning', `${unpairedSemanticFiles.length} Classic Audio semantic XHTML file(s) do not have a same-name SMIL overlay.`, unpairedSemanticFiles.join(', '), 'Add a matching .smil overlay for each narrated semantic XHTML file, or remove non-narrated files from the mapping expectation.');
  }
  if ((profile.generation === 'A' || profile.generation === 'B') && profile.generationConfidence === 'partial') {
    add('DAISY-GEN-003', 'Warning', `The ${profile.producer} fingerprint is partial; one or more expected producer-template markers are absent.`, packagePath, 'Compare the EPUB metadata, manifest paths, stylesheet, navigation files, and media-duration declarations with the expected pipeline-generation template.');
  }

  const activeStylesheets = cssFiles.filter((item) => profile.generation === 'A'
    ? /(?:^|\/)ebook-styles\.css$/i.test(item.href)
    : profile.generation === 'B'
      ? /(?:^|\/)ClassicAudio\.css$/i.test(item.href)
      : true);
  const cssText = activeStylesheets.map((item) => entries.get(item.path)?.data?.toString('utf8') ?? '').join('\n');
  const overlayById = new Map(manifest.filter((item) => /smil\+xml/i.test(item.mediaType) || /\.smil$/i.test(item.href)).map((item) => [item.id, item]));
  const overlaySpineCount = spine.filter((item) => {
    const overlay = item.overlayId ? overlayById.get(item.overlayId) : undefined;
    return Boolean(overlay);
  }).length;
  const unmappedSpineHrefs = spine.filter((item) => !item.overlayId || !overlayById.has(item.overlayId)).map((item) => item.href);
  const missingSmilHrefs: string[] = [];
  let smilFilesRead = 0;
  const smilFilesSkipped = archive.entries.filter((entry) => /\.smil$/i.test(entry.name) && !entry.data).length;
  let brokenTextReferences = 0;
  let missingAudioReferences = 0;
  let invalidClipIntervals = 0;
  let totalDurationSec = 0;
  const chapterDurationsSec: Record<string, number> = {};
  const granularityCounts = { word: 0, sentence: 0, phrase: 0, paragraph: 0 };
  const skippableCounts: Record<string, number> = Object.fromEntries(skippableTypes.map((type) => [type, 0]));
  const durationMeta = metaItems.filter((item) => attr(item, 'property') === 'media:duration');
  const invalidDurationMetadata = durationMeta.filter((item) => valueText(item) && parseClock(valueText(item)) === null).length;
  const totalDuration = durationMeta.find((item) => !attr(item, 'refines'));
  totalDurationSec = parseClock(valueText(totalDuration)) ?? 0;
  for (const spineItem of spine) {
    const overlay = spineItem.overlayId ? overlayById.get(spineItem.overlayId) : undefined;
    if (!overlay) continue;
    const refinedDuration = durationMeta.find((item) => attr(item, 'refines') === `#${spineItem.overlayId}`);
    const duration = parseClock(valueText(refinedDuration));
    if (duration !== null) chapterDurationsSec[spineItem.href] = duration;
    const smilEntry = entries.get(overlay.path);
    if (!smilEntry) {
      missingSmilHrefs.push(overlay.href);
      continue;
    }
    if (!smilEntry.data) continue;
    smilFilesRead += 1;
    const smilText = smilEntry.data.toString('utf8');
    const smilBase = posix.dirname(overlay.path) === '.' ? '' : posix.dirname(overlay.path);
    for (const match of smilText.matchAll(/<text\b([^>]*)\/?\s*>/gi)) {
      const src = htmlAttr(match[1] ?? '', 'src');
      if (!src || isExternalReference(src)) continue;
      const target = resolveTarget(smilBase, src);
      const targetEntry = entries.get(target.file);
      const targetText = xhtmlTexts.get(target.file);
      if (!targetEntry || (target.fragment && targetText && !hasId(targetText, target.fragment))) {
        brokenTextReferences += 1;
        continue;
      }
      if (!target.fragment || !targetText) continue;
      const classification = classifyTarget(targetText, target.fragment);
      granularityCounts[classification] = (granularityCounts[classification] ?? 0) + 1;
    }
    for (const match of smilText.matchAll(/<(?:seq|par)\b([^>]*)>/gi)) {
      const tokens = (htmlAttr(match[1] ?? '', 'epub:type') ?? '').split(/\s+/);
      for (const type of skippableTypes) {
        if (tokens.includes(type)) skippableCounts[type] = (skippableCounts[type] ?? 0) + 1;
      }
    }
    for (const match of smilText.matchAll(/<audio\b([^>]*)\/?\s*>/gi)) {
      const attrs = match[1] ?? '';
      const src = htmlAttr(attrs, 'src');
      if (!src || (!isExternalReference(src) && !entries.has(resolveTarget(smilBase, src).file))) missingAudioReferences += 1;
      const begin = parseClock(htmlAttr(attrs, 'clipBegin'));
      const end = parseClock(htmlAttr(attrs, 'clipEnd'));
      if (begin !== null && end !== null && begin >= end) invalidClipIntervals += 1;
    }
  }
  if (!totalDurationSec) totalDurationSec = Object.values(chapterDurationsSec).reduce((sum, duration) => sum + duration, 0);
  const granularityKinds = Object.entries(granularityCounts).filter(([, count]) => count > 0).map(([name]) => name);
  const granularity = granularityKinds.length === 0 ? 'unknown' : granularityKinds.length > 1 ? 'mixed' : granularityKinds[0] as DaisyProfile['karaoke']['granularity'];
  const activeClass = metaItems.find((item) => attr(item, 'property') === 'media:active-class');
  const activeCssClass = valueText(activeClass).replace(/^\./, '') || '-epub-media-overlay-active';
  const activeCssRule = new RegExp(`\\.${escapeRegExp(activeCssClass)}(?:\\b|[\\s:#.,>+~{])`, 'i')
    .test(cssText.replace(/\/\*[\s\S]*?\*\//g, ''));
  profile.karaoke = {
    spineItemsTotal: spine.length,
    spineItemsWithOverlay: overlaySpineCount,
    unmappedSpineHrefs,
    smilFileCount: archive.entries.filter((entry) => /\.smil$/i.test(entry.name)).length,
    smilFilesRead,
    smilFilesSkipped,
    missingSmilHrefs,
    granularity,
    granularityCounts,
    totalDurationSec,
    chapterDurationsSec,
    invalidDurationMetadata,
    brokenTextReferences,
    missingAudioReferences,
    invalidClipIntervals,
    skippableTypes: skippableCounts,
    hasActiveCssRule: activeCssRule,
  };

  const navigationItem = manifest.find((item) => item.properties.includes('nav')) ??
    manifest.find((item) => /(?:^|\/)ncc\.xhtml$/i.test(item.href));
  const nccPath = navigationItem?.path;
  const nccText = nccPath ? xhtmlTexts.get(nccPath) ?? '' : '';
  const ncxItem = manifest.find((item) => /(?:^|\/)(?:ncx|toc)\.xml$/i.test(item.href) || /x-dtbncx\+xml/i.test(item.mediaType));
  const ncxText = ncxItem ? entries.get(ncxItem.path)?.data?.toString('utf8') ?? '' : '';
  const pageListNav = [...nccText.matchAll(/<nav\b([^>]*)>([\s\S]*?)<\/nav\s*>/gi)].find((match) =>
    (htmlAttr(match[1] ?? '', 'epub:type') ?? '').split(/\s+/).includes('page-list'));
  const nccPageList = Boolean(pageListNav);
  const nccPageLinkCount = pageListNav ? (pageListNav[2]?.match(/<a\b/gi) ?? []).length : 0;
  const ncxHasPageList = /<pageList\b/i.test(ncxText);
  const ncxPageTargetCount = [...ncxText.matchAll(/<pageTarget\b/gi)].length;
  const navPageEntries: PageNumberListEntry[] = pageListNav
    ? [...(pageListNav[2] ?? '').matchAll(/<a\b([^>]*?)(?:\/>|>([\s\S]*?)<\/a\s*>)/gi)].map((match) => ({
      source: 'nav',
      base: posix.dirname(nccPath ?? ''),
      href: htmlAttr(match[1] ?? '', 'href') ?? '',
      pageNumber: stripMarkup(match[2] ?? ''),
    }))
    : [];
  const ncxPageList = ncxText.match(/<pageList\b[^>]*>([\s\S]*?)<\/pageList\s*>/i)?.[1] ?? '';
  const ncxPageEntries: PageNumberListEntry[] = [...ncxPageList.matchAll(/<pageTarget\b([^>]*?)(?:\/>|>([\s\S]*?)<\/pageTarget\s*>)/gi)].map((match) => {
    const body = match[2] ?? '';
    const navLabel = body.match(/<navLabel\b[^>]*>([\s\S]*?)<\/navLabel\s*>/i)?.[1] ?? '';
    const textLabel = navLabel.match(/<text\b[^>]*>([\s\S]*?)<\/text\s*>/i)?.[1] ?? navLabel;
    const contentAttrs = body.match(/<content\b([^>]*)\/?\s*>/i)?.[1] ?? '';
    return {
      source: 'ncx',
      base: posix.dirname(ncxItem?.path ?? ''),
      href: htmlAttr(contentAttrs, 'src') ?? '',
      pageNumber: htmlAttr(match[1] ?? '', 'value') ?? stripMarkup(textLabel),
    };
  });
  const landmarks: Record<string, string | null> = Object.fromEntries(landmarkTypes.map((type) => [type, null]));
  for (const match of nccText.matchAll(/<a\b([^>]*)>/gi)) {
    const attrs = match[1] ?? '';
    const types = (htmlAttr(attrs, 'epub:type') ?? '').split(/\s+/);
    const href = htmlAttr(attrs, 'href');
    if (!href) continue;
    for (const type of types) if (landmarkTypes.includes(type) && landmarks[type] === null) landmarks[type] = href;
  }
  const explicitBody = landmarks.bodymatter;
  const bodyTarget = explicitBody ? resolveTarget(posix.dirname(nccPath ?? ''), explicitBody) : null;
  const bodySpineIndexFromLandmark = bodyTarget ? spine.find((item) => item.path === bodyTarget.file)?.index : undefined;
  const nonLinearSpineIndices = spine.filter((item) => !item.linear).map((item) => item.index);
  const detectedClasses = new Set<string>();
  const frontFiles: Array<{ spine: SpineItem; raw: string; classes: Set<string> }> = [];
  const headingBySpine = new Map<number, Array<{ id: string | null; level: number; index: number }>>();
  for (const spineItem of spine) {
    const raw = xhtmlTexts.get(spineItem.path) ?? '';
    const classes = new Set<string>();
    for (const match of raw.matchAll(/\bclass\s*=\s*["']([^"']+)["']/gi)) {
      const tokens = match[1]?.split(/\s+/) ?? [];
      for (const known of frontMatterClasses) if (tokens.includes(known)) {
        detectedClasses.add(known);
        classes.add(known);
      }
    }
    frontFiles.push({ spine: spineItem, raw, classes });
    const headings = [...raw.matchAll(/<h([1-6])\b([^>]*)>/gi)].map((match) => ({
      id: htmlAttr(match[2] ?? '', 'id'),
      level: Number(match[1]),
      index: match.index ?? 0,
    }));
    headingBySpine.set(spineItem.index, headings);
  }
  let bodySpineIndex = bodySpineIndexFromLandmark;
  let bodyHref = explicitBody ?? null;
  let bodyFragment = bodyTarget?.fragment ?? null;
  if (bodySpineIndex === undefined) {
    outer: for (const { spine: spineItem, raw } of frontFiles) {
      for (const heading of headingBySpine.get(spineItem.index) ?? []) {
        if (heading.id && /^(?:ch_|d1e)/i.test(heading.id)) {
          bodySpineIndex = spineItem.index;
          bodyHref = spineItem.href;
          bodyFragment = heading.id;
          break outer;
        }
      }
      const copyright = /class\s*=\s*["'][^"']*\bcopyright\b/i.exec(raw);
      if (copyright) {
        const fragment = findDaisyBodyStartFragment(raw);
        if (fragment) {
          bodySpineIndex = spineItem.index;
          bodyHref = spineItem.href;
          bodyFragment = fragment;
          break;
        }
      }
    }
  } else {
    const spineItem = spine.find((item) => item.index === bodySpineIndex);
    const raw = spineItem ? xhtmlTexts.get(spineItem.path) ?? '' : '';
    const firstChapterHeading = (headingBySpine.get(bodySpineIndex) ?? []).find((heading) => heading.id);
    if (bodyTarget?.fragment) bodyFragment = bodyTarget.fragment;
    else if (firstChapterHeading) bodyFragment = firstChapterHeading.id;
    else bodyFragment = findDaisyBodyStartFragment(raw);
  }
  if (bodySpineIndex !== undefined && bodySpineIndex !== null) {
    const bodySpine = spine.find((item) => item.index === bodySpineIndex);
    if (bodySpine) bodyHref = bodySpine.href;
  }
  const hasEarlyFrontMatter = frontFiles.some(({ spine: item, classes }) =>
    item.index < (bodySpineIndex ?? Number.POSITIVE_INFINITY) && [...classes].some((name) => ['doctitle', 'docauthor', 'copyright', 'dedication', 'frontmatter', 'preface'].includes(name))) ||
    landmarkTypes.some((type) => type !== 'bodymatter' && type !== 'toc' && landmarks[type] !== null);
  const inlineCopyright = frontFiles.some(({ spine: item, raw }) =>
    item.index === bodySpineIndex && /\bclass\s*=\s*["'][^"']*\bcopyright\b/i.test(raw) && Boolean(findDaisyBodyStartFragment(raw)));
  const frontMatterType: DaisyProfile['frontMatter']['frontMatterType'] = inlineCopyright
    ? 'inline_with_chapter_1'
    : bodySpineIndex !== undefined && bodySpineIndex >= 2 && hasEarlyFrontMatter
      ? 'standalone_spine'
      : hasEarlyFrontMatter ? 'unknown' : 'none';
  profile.frontMatter = {
    frontMatterType,
    skippedSpineIndices: bodySpineIndex === undefined ? [] : spine.filter((item) => item.index < bodySpineIndex!).map((item) => item.index),
    bodyStartHref: bodyHref ? normalizeHref(bodyHref, packageDirectory) : null,
    bodyStartFragment: bodyFragment,
    bodyStartSpineIndex: bodySpineIndex ?? null,
    landmarks,
    detectedClasses: [...detectedClasses].sort(),
    nonLinearSpineIndices,
  };

  const pageMarkers: Array<{ page: string; id: string | null; file: string; spineIndex: number | null; position: number }> = [];
  const spineIndexByPath = new Map(spine.map((item) => [item.path, item.index]));
  for (const entry of xhtmlEntries) {
    const file = cleanPath(entry.name);
    const raw = xhtmlTexts.get(file) ?? '';
    const spineIndex = spineIndexByPath.get(file) ?? null;
    for (const match of raw.matchAll(/<(span|a)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi)) {
      const elementAttrs = match[2] ?? '';
      const classes = htmlAttr(elementAttrs, 'class') ?? '';
      const epubType = htmlAttr(elementAttrs, 'epub:type') ?? '';
      if (!/(?:^|\s)page-(?:normal|front|special)(?:\s|$)/i.test(classes) && !epubType.split(/\s+/).includes('pagebreak')) continue;
      const id = htmlAttr(elementAttrs, 'id');
      const page = stripMarkup(match[3] ?? '').trim() ||
        htmlAttr(elementAttrs, 'title') ||
        htmlAttr(elementAttrs, 'aria-label') ||
        id ||
        '';
      pageMarkers.push({ page, id, file, spineIndex, position: match.index ?? 0 });
    }
  }
  pageMarkers.sort((left, right) =>
    (left.spineIndex ?? Number.MAX_SAFE_INTEGER) - (right.spineIndex ?? Number.MAX_SAFE_INTEGER) ||
    left.position - right.position);
  let frontMatterCount = 0;
  let bodyMatterCount = 0;
  let unclassifiedCount = 0;
  for (const marker of pageMarkers) {
    if (bodySpineIndex === undefined || marker.spineIndex === null) unclassifiedCount += 1;
    else if (marker.spineIndex < bodySpineIndex) frontMatterCount += 1;
    else bodyMatterCount += 1;
  }
  const pageListMismatch = (nccPageList !== ncxHasPageList) ||
    (nccPageList && ncxHasPageList && nccPageLinkCount !== ncxPageTargetCount);
  const pageNumberEntries = [...navPageEntries, ...ncxPageEntries];
  const markersByTarget = new Map<string, typeof pageMarkers>();
  for (const marker of pageMarkers) {
    if (!marker.id) continue;
    const key = `${marker.file}#${marker.id}`;
    markersByTarget.set(key, [...(markersByTarget.get(key) ?? []), marker]);
  }
  const mappingIssues: DaisyProfile['pageBreaks']['pageNumberMapping']['issues'] = [];
  let comparedCount = 0;
  let mismatchCount = 0;
  let unverifiedCount = 0;
  for (const entry of pageNumberEntries) {
    const recordUnverified = (): void => {
      unverifiedCount += 1;
      if (mappingIssues.length < 100) {
        mappingIssues.push({
          source: entry.source,
          status: 'unverified',
          href: entry.href || '(missing href)',
          tocPageNumber: entry.pageNumber || '(missing label)',
          rawPageNumber: null,
        });
      }
    };
    if (!entry.href || !entry.pageNumber || isExternalReference(entry.href)) {
      recordUnverified();
      continue;
    }
    const target = resolveTarget(entry.base, entry.href);
    const markers = target.fragment ? markersByTarget.get(`${target.file}#${target.fragment}`) ?? [] : [];
    if (markers.length !== 1 || !markers[0]?.page) {
      recordUnverified();
      continue;
    }
    const rawPageNumber = markers[0].page;
    comparedCount += 1;
    if (normalizePageNumber(entry.pageNumber) === normalizePageNumber(rawPageNumber)) continue;
    mismatchCount += 1;
    if (mappingIssues.length < 100) {
      mappingIssues.push({
        source: entry.source,
        status: 'mismatch',
        href: entry.href,
        tocPageNumber: entry.pageNumber,
        rawPageNumber,
      });
    }
  }
  const hasPageList = nccPageList || ncxHasPageList;
  const pageNumberMapping: DaisyProfile['pageBreaks']['pageNumberMapping'] = {
    status: !hasPageList
      ? 'not-present'
      : mismatchCount
        ? 'mismatch'
        : unverifiedCount || pageNumberEntries.length === 0
          ? 'unverified'
          : 'in-sync',
    entryCount: pageNumberEntries.length,
    comparedCount,
    mismatchCount,
    unverifiedCount,
    issues: mappingIssues,
  };
  profile.pageBreaks = {
    total: pageMarkers.length,
    firstPageNumber: pageMarkers[0]?.page ?? null,
    lastPageNumber: pageMarkers.at(-1)?.page ?? null,
    frontMatterCount,
    bodyMatterCount,
    unclassifiedCount,
    nccPageList,
    nccPageLinkCount,
    ncxHasPageList,
    ncxPageTargetCount,
    pageListMismatch,
    pageNumberMapping,
  };
  if (pageNumberMapping.mismatchCount) {
    const examples = pageNumberMapping.issues
      .filter((issue) => issue.status === 'mismatch')
      .slice(0, 5)
      .map((issue) => `${issue.source} ${issue.href}: TOC ${issue.tocPageNumber} -> raw ${issue.rawPageNumber}`)
      .join('; ');
    add(
      'DAISY-PAGE-003',
      'Warning',
      `${pageNumberMapping.mismatchCount} page-list target(s) label a different number than the linked raw pagebreak marker.`,
      examples || packagePath,
      'Align each nav page-list or NCX pageTarget label with the page number on its linked XHTML pagebreak anchor.',
    );
  }

  const imageEntries = archive.entries.filter((entry) => isImage(entry.name));
  const imageBytes = imageEntries.reduce((sum, entry) => sum + entry.uncompressedSize, 0);
  const spineImageMetrics = spine.map((item) => {
    const raw = xhtmlTexts.get(item.path) ?? '';
    const imageCount = [...raw.matchAll(/<img\b/gi)].length + [...raw.matchAll(/<svg\b[\s\S]*?<image\b/gi)].length;
    return { href: item.href, imageCount, xhtmlBytes: xhtmlByPath.get(item.path)?.uncompressedSize ?? 0 };
  });
  const allXhtmlBytes = spineImageMetrics.reduce((sum, item) => sum + item.xhtmlBytes, 0);
  let missingImgDimensions = 0;
  let referencedImageCount = 0;
  let imggroupCount = 0;
  let figureCount = 0;
  let svgImageCount = 0;
  const referencedPaths = new Set<string>();
  for (const spineItem of spine) {
    const raw = xhtmlTexts.get(spineItem.path) ?? '';
    imggroupCount += [...raw.matchAll(/<div\b[^>]*class\s*=\s*["'][^"']*\bimggroup\b[^"']*["']/gi)].length;
    figureCount += [...raw.matchAll(/<figure\b/gi)].length;
    svgImageCount += [...raw.matchAll(/<svg\b[\s\S]*?<image\b/gi)].length;
    for (const match of raw.matchAll(/<img\b([^>]*)>/gi)) {
      const attrs = match[1] ?? '';
      const src = htmlAttr(attrs, 'src');
      if (src) {
        const path = resolveTarget(posix.dirname(spineItem.path), src).file;
        referencedPaths.add(path);
      }
      if (!htmlAttr(attrs, 'width') || !htmlAttr(attrs, 'height')) missingImgDimensions += 1;
    }
  }
  referencedImageCount = referencedPaths.size;
  const oversizedImagePaths: string[] = [];
  let imageDimensionsInspected = 0;
  for (const image of imageEntries) {
    const path = cleanPath(image.name);
    const dimensions = image.data ? rasterDimensions(image.data, path) : null;
    if (dimensions) imageDimensionsInspected += 1;
    if (image.uncompressedSize > 500 * 1024 || (dimensions && Math.max(dimensions.width, dimensions.height) > 1600)) {
      if (oversizedImagePaths.length < 100) oversizedImagePaths.push(image.name);
    }
  }
  const oversizedImageCount = imageEntries.filter((image) => {
    const dimensions = image.data ? rasterDimensions(image.data, image.name) : null;
    return image.uncompressedSize > 500 * 1024 || Boolean(dimensions && Math.max(dimensions.width, dimensions.height) > 1600);
  }).length;
  const reflowable = !metaItems.some((item) => attr(item, 'property') === 'rendition:layout' && valueText(item) === 'pre-paginated');
  const maxImagesPerSpine = Math.max(0, ...spineImageMetrics.map((item) => item.imageCount));
  const averageImagesPerSpine = spine.length ? spineImageMetrics.reduce((sum, item) => sum + item.imageCount, 0) / spine.length : 0;
  const imageHeavy = reflowable && (imageEntries.length > 30 || maxImagesPerSpine > 15);
  const recommendations = imageHeavy ? [
    'Split monolithic XHTML spine items to no more than 15 images and approximately 300 KB per file, updating SMIL text src paths.',
    'Add intrinsic width and height attributes to every img element.',
    'Downsample raster images whose longest edge exceeds 1600 px; consider pre-paginated fixed layout when semantic reflow is not required.',
  ] : [];
  profile.imageLoadRisk = {
    classification: imageHeavy ? 'image-heavy-reflowable' : reflowable ? 'normal' : 'unknown',
    totalImages: imageEntries.length,
    referencedImageCount,
    maxImagesPerSpine,
    averageImagesPerSpine: Math.round(averageImagesPerSpine * 100) / 100,
    totalImageBytes: imageBytes,
    uncompressedXhtmlBytes: allXhtmlBytes,
    spine: spineImageMetrics,
    missingImgDimensions,
    imageDimensionsInspected,
    oversizedImageCount,
    oversizedImagePaths,
    imggroupCount,
    figureCount,
    svgImageCount,
    chunkSizeMinusOneLikely: imageHeavy && (maxImagesPerSpine > 15 || allXhtmlBytes > 300 * 1024),
    recommendations,
  };

  const provenance = profile.provenanceMeta;
  for (const raw of xhtmlTexts.values()) {
    const head = headContent(raw);
    for (const match of head.matchAll(/<meta\b([^>]*)\/?\s*>/gi)) {
      const name = htmlAttr(match[1] ?? '', 'name');
      const content = htmlAttr(match[1] ?? '', 'content');
      if (!name || content === null) continue;
      const key = provenanceNames[name] ?? accessibilityNames[name];
      if (key && Array.isArray(provenance[key])) (provenance[key] as string[]).push(content);
    }
    provenance.prodnoteCount += [...raw.matchAll(/class\s*=\s*["'][^"']*\bprodnote\b[^"']*["']/gi)].length;
    for (const match of raw.matchAll(/<img\b([^>]*)>/gi)) {
      provenance.imageCount += 1;
      const attrs = match[1] ?? '';
      const alt = htmlAttr(attrs, 'alt');
      if (alt !== null) provenance.imagesWithAlt += 1;
    }
    for (const match of raw.matchAll(/<h([1-6])\b/gi)) {
      const key = `h${match[1]}`;
      provenance.headingCounts[key] = (provenance.headingCounts[key] ?? 0) + 1;
    }
    const levels = [...raw.matchAll(/<h([1-6])\b/gi)].map((match) => Number(match[1]));
    for (let index = 1; index < levels.length; index += 1) {
      if (levels[index]! > levels[index - 1]! + 1) provenance.headingLevelSkips += 1;
    }
    if (/<html\b[^>]*\bxml:lang\s*=\s*["'][^"']+["']/i.test(raw)) provenance.xhtmlFilesWithXmlLang += 1;
    else provenance.xhtmlFilesWithoutXmlLang += 1;
  }
  for (const item of metaItems) {
    const property = attr(item, 'property');
    const key = property ? accessibilityNames[property] : undefined;
    const value = valueText(item);
    if (key && value) (provenance[key] as string[]).push(value);
  }
  for (const key of [...Object.values(provenanceNames), ...Object.values(accessibilityNames)]) {
    const values = provenance[key];
    if (Array.isArray(values)) provenance[key] = [...new Set(values)] as never;
  }
  provenance.imageAltCoveragePercent = provenance.imageCount
    ? Math.round((provenance.imagesWithAlt / provenance.imageCount) * 100)
    : 100;

  profile.karaoke.spineItemsTotal = spine.length;
  if (profile.generation === 'A' || profile.generation === 'B') {
    add('DAISY-001', 'Info', `Detected ${profile.producer} Generation ${profile.generation} template (${profile.generationConfidence} confidence).`, packagePath, 'No action is required when this producer template is expected.');
    if (profile.frontMatter.frontMatterType === 'unknown') add('DAISY-FRONT-001', 'Warning', 'Front-matter content was found, but a reliable body-matter boundary could not be determined.', packagePath, 'Add a bodymatter landmark or place front matter in dedicated early spine items with identifiable chapter headings.');
    if (!nccPageList && !ncxHasPageList) add('DAISY-PAGE-001', 'Warning', 'Neither ncc.xhtml nor ncx.xml declares a print page list.', packagePath, 'Add a page-list navigation in ncc.xhtml and matching pageList/pageTarget entries in ncx.xml when print-page navigation is available.');
    else if (pageListMismatch) add('DAISY-PAGE-002', 'Warning', 'The ncc.xhtml page-list and ncx.xml page targets are missing on one side or have different entry counts.', packagePath, 'Keep the ncc page-list links and NCX pageTarget entries in sync.');
    if (unmappedSpineHrefs.length) add('DAISY-SMIL-002', 'Warning', `${unmappedSpineHrefs.length} spine item(s) do not map to a declared SMIL media overlay.`, unmappedSpineHrefs.join(', '), 'Bind every narrated spine item to its SMIL overlay, or explicitly document non-narrated spine items.');
    if (missingSmilHrefs.length) add('DAISY-SMIL-006', 'Error', `${missingSmilHrefs.length} declared SMIL media overlay file(s) are missing from the archive.`, missingSmilHrefs.join(', '), 'Add each declared SMIL resource to the archive or correct the manifest and spine media-overlay reference.');
    if (invalidDurationMetadata) add('DAISY-SMIL-007', 'Warning', `${invalidDurationMetadata} media:duration value(s) are not valid clock values.`, packagePath, 'Use valid EPUB duration clock syntax such as HH:MM:SS.mmm for per-overlay and total media durations.');
    if (smilFilesSkipped) add('DAISY-COVERAGE-002', 'Warning', `${smilFilesSkipped} SMIL resource(s) exceeded archive retention limits and could not be inspected.`, null, 'Reduce oversized SMIL resources or adjust the bounded archive text-retention limits before relying on overlay findings.');
    if (brokenTextReferences) add('DAISY-SMIL-003', 'Error', `${brokenTextReferences} SMIL text target(s) point to a missing XHTML file or fragment.`, null, 'Correct each SMIL text src path and fragment so it resolves to an element in the target XHTML.');
    if (missingAudioReferences) add('DAISY-SMIL-004', 'Error', `${missingAudioReferences} SMIL audio reference(s) point to a missing archive resource.`, null, 'Add the referenced audio files to the EPUB and declare them in the manifest.');
    if (invalidClipIntervals) add('DAISY-SMIL-005', 'Error', `${invalidClipIntervals} SMIL audio clip interval(s) have clipBegin greater than or equal to clipEnd.`, null, 'Set valid, increasing clipBegin and clipEnd values within the referenced audio file duration.');
    if (profile.imageLoadRisk.classification === 'image-heavy-reflowable') add('DAISY-IMG-001', 'Warning', `This reflowable book contains ${imageEntries.length} images and up to ${maxImagesPerSpine} images in a single spine item.`, null, recommendations.join(' '));
    if (profile.imageLoadRisk.oversizedImageCount) add('DAISY-IMG-004', 'Warning', `${profile.imageLoadRisk.oversizedImageCount} image(s) exceed 1600 px on the longest edge or 500 KB.`, profile.imageLoadRisk.oversizedImagePaths.join(', '), 'Downsample raster images to a longest edge of 1600 px or less and compress files to 500 KB or less where visual quality allows.');
    if (missingImgDimensions) add('DAISY-IMG-002', 'Warning', `${missingImgDimensions} XHTML image element(s) lack explicit width or height attributes.`, null, 'Add intrinsic width and height attributes to img elements to reduce layout shifts during reflow and pagination.');
    if (profile.missingInteriorImageNumbers.length) add('DAISY-IMG-003', 'Warning', `The sequential interior image set has ${profile.missingInteriorImageNumbers.length} missing number(s).`, profile.missingInteriorImageNumbers.join(', '), 'Check the image sequence and repair missing or misnamed interior image resources.');
    if (provenance.imageCount && provenance.imagesWithAlt < provenance.imageCount) add('DAISY-A11Y-001', 'Warning', `${provenance.imageCount - provenance.imagesWithAlt} image(s) do not have an alt attribute.`, null, 'Add meaningful alt text for informative images, or use alt="" for decorative images.');
    if (provenance.xhtmlFilesWithoutXmlLang) add('DAISY-A11Y-002', 'Warning', `${provenance.xhtmlFilesWithoutXmlLang} XHTML file(s) do not declare xml:lang.`, null, 'Declare the document language using xml:lang on each XHTML root element.');
    if (provenance.headingLevelSkips) add('DAISY-A11Y-003', 'Warning', `Heading hierarchy skips one or more levels ${provenance.headingLevelSkips} time(s).`, null, 'Use headings in a logical hierarchy without skipping levels.');
  } else if (profile.generation === 'C') {
    add('DAISY-001', 'Info', 'No complete Learning Ally DAISY template fingerprint was detected; the EPUB is classified as standard/commercial or unclassified.', packagePath, 'No action is required unless this book is expected to follow a Learning Ally DAISY pipeline template.');
  }
  if (!profile.analysisCoverage.complete && (profile.generation === 'A' || profile.generation === 'B')) {
    add('DAISY-COVERAGE-001', 'Warning', `${profile.analysisCoverage.xhtmlFilesSkipped} XHTML resource(s) exceeded archive retention limits and could not be structurally inspected.`, null, 'Reduce oversized XHTML resources or increase the bounded per-entry and aggregate text-retention limits before relying on content-level DAISY findings.');
  }

  return { profile, findings };
}

function emptyProfile(): DaisyProfile {
  return {
    generation: 'C',
    generationConfidence: 'standard',
    producer: 'Standard / Commercial EPUB',
    matchedFingerprints: [],
    contentRoot: null,
    chapterPairCount: 0,
    missingChapterPairs: [],
    coverImageHref: null,
    sequentialInteriorImageCount: 0,
    missingInteriorImageNumbers: [],
    classicAudio: { hasClassicAudioStylesheet: false, hasPlaceholderImage: false, semanticPairCount: 0, unpairedSemanticFiles: [] },
    frontMatter: {
      frontMatterType: 'none',
      skippedSpineIndices: [],
      bodyStartHref: null,
      bodyStartFragment: null,
      bodyStartSpineIndex: null,
      landmarks: Object.fromEntries(landmarkTypes.map((type) => [type, null])),
      detectedClasses: [],
      nonLinearSpineIndices: [],
    },
    pageBreaks: {
      total: 0,
      firstPageNumber: null,
      lastPageNumber: null,
      frontMatterCount: 0,
      bodyMatterCount: 0,
      unclassifiedCount: 0,
      nccPageList: false,
      nccPageLinkCount: 0,
      ncxHasPageList: false,
      ncxPageTargetCount: 0,
      pageListMismatch: false,
      pageNumberMapping: {
        status: 'not-present',
        entryCount: 0,
        comparedCount: 0,
        mismatchCount: 0,
        unverifiedCount: 0,
        issues: [],
      },
    },
    karaoke: {
      spineItemsTotal: 0,
      spineItemsWithOverlay: 0,
      unmappedSpineHrefs: [],
      smilFileCount: 0,
      smilFilesRead: 0,
      smilFilesSkipped: 0,
      missingSmilHrefs: [],
      granularity: 'unknown',
      granularityCounts: { word: 0, sentence: 0, phrase: 0, paragraph: 0 },
      totalDurationSec: 0,
      chapterDurationsSec: {},
      invalidDurationMetadata: 0,
      brokenTextReferences: 0,
      missingAudioReferences: 0,
      invalidClipIntervals: 0,
      skippableTypes: Object.fromEntries(skippableTypes.map((type) => [type, 0])),
      hasActiveCssRule: false,
    },
    imageLoadRisk: {
      classification: 'normal',
      totalImages: 0,
      referencedImageCount: 0,
      maxImagesPerSpine: 0,
      averageImagesPerSpine: 0,
      totalImageBytes: 0,
      uncompressedXhtmlBytes: 0,
      spine: [],
      missingImgDimensions: 0,
      imageDimensionsInspected: 0,
      oversizedImageCount: 0,
      oversizedImagePaths: [],
      imggroupCount: 0,
      figureCount: 0,
      svgImageCount: 0,
      chunkSizeMinusOneLikely: false,
      recommendations: [],
    },
    provenanceMeta: {
      dtbSourcePublisher: [],
      dtbSourceDate: [],
      dtbRevisionDate: [],
      rfbdDumpVersion: [],
      rfbdDumpDate: [],
      trackSupplier: [],
      trackGuidelines: [],
      schemaAccessMode: [],
      schemaAccessModeSufficient: [],
      schemaAccessibilityFeature: [],
      schemaAccessibilityHazard: [],
      schemaAccessibilitySummary: [],
      prodnoteCount: 0,
      imageCount: 0,
      imagesWithAlt: 0,
      imageAltCoveragePercent: 0,
      headingCounts: { h1: 0, h2: 0, h3: 0, h4: 0, h5: 0, h6: 0 },
      headingLevelSkips: 0,
      xhtmlFilesWithXmlLang: 0,
      xhtmlFilesWithoutXmlLang: 0,
    },
    analysisCoverage: { xhtmlFilesRead: 0, xhtmlFilesSkipped: 0, complete: true },
  };
}

function parseXml(data: Buffer | undefined): Record<string, unknown> | undefined {
  if (!data) return undefined;
  try {
    const result: unknown = parser.parse(data.toString('utf8'));
    return asRecord(result);
  } catch {
    return undefined;
  }
}

function get(value: unknown, key: string): unknown {
  return asRecord(value)?.[key];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function asArray(value: unknown): Record<string, unknown>[] {
  if (value === undefined || value === null) return [];
  const items = Array.isArray(value) ? value : [value];
  return items.map(asRecord).filter((item): item is Record<string, unknown> => Boolean(item));
}

function attr(value: unknown, key: string): string | undefined {
  const result = get(value, `@_${key}`);
  return result === undefined ? undefined : String(result);
}

function valueText(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value).trim();
  const text = get(value, '#text');
  return text === undefined ? '' : String(text).trim();
}

function textValues(value: unknown): string[] {
  return (Array.isArray(value) ? value : value === undefined ? [] : [value]).map(valueText).filter(Boolean);
}

function cleanPath(path: string): string {
  return path.replace(/^\.\//, '');
}

function safeArchivePath(path: string): boolean {
  return Boolean(path) && !path.startsWith('/') && !path.includes('\\') && !path.split('/').includes('..');
}

function resolvePath(base: string, href: string): string {
  let path = href.split(/[?#]/, 1)[0] ?? '';
  try {
    path = decodeURIComponent(path);
  } catch {
    // Keep malformed encoded paths unmatched so the report can identify broken references.
  }
  return cleanPath(posix.normalize(posix.join(base, path)));
}

function resolveTarget(base: string, href: string): TextTarget {
  const fragmentIndex = href.indexOf('#');
  const queryIndex = href.indexOf('?');
  const cut = [fragmentIndex, queryIndex].filter((index) => index >= 0).reduce((a, b) => Math.min(a, b), href.length);
  const pathPart = href.slice(0, cut);
  const fragment = fragmentIndex >= 0 ? decodeFragment(href.slice(fragmentIndex + 1).split('?')[0] ?? '') : null;
  return { file: resolvePath(base, pathPart), fragment: fragment || null };
}

function decodeFragment(fragment: string): string {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
}

function normalizeHref(href: string, packageDirectory: string): string {
  return href.startsWith('#') ? href : resolvePath(packageDirectory, href).replace(packageDirectory ? `${packageDirectory}/` : '\u0000', '');
}

function findContentRoot(packageDirectory: string, entries: EpubArchiveEntry[]): string {
  const paths = entries.map((entry) => cleanPath(entry.name));
  if (paths.some((path) => path.toLowerCase() === `${packageDirectory}/content/package.opf`.toLowerCase())) {
    return `${packageDirectory}/Content`;
  }
  if (posix.basename(packageDirectory).toLowerCase() === 'content') return packageDirectory;
  const candidates = [
    `${packageDirectory}/Content`,
    `${packageDirectory}/content`,
    'Content',
  ].filter((candidate) => candidate !== '');
  return candidates.find((candidate) => paths.some((path) => path.toLowerCase().startsWith(`${candidate}/`.toLowerCase()))) ?? packageDirectory;
}

function relativeToRoot(root: string, path: string): string {
  const clean = cleanPath(path);
  if (!root) return clean;
  return clean.toLowerCase().startsWith(`${root}/`.toLowerCase()) ? clean.slice(root.length + 1) : clean;
}

function isXhtml(path: string): boolean {
  return /\.(?:xhtml|html)$/i.test(path);
}

function isImage(path: string): boolean {
  return /\.(?:png|jpe?g|gif|webp|svg)$/i.test(path);
}

function isExternalReference(href: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href);
}

function htmlAttr(attributes: string, name: string): string | null {
  const escaped = escapeRegExp(name);
  const match = attributes.match(new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return match ? match[1] ?? match[2] ?? match[3] ?? '' : null;
}

function headContent(raw: string): string {
  return /<head\b[^>]*>([\s\S]*?)<\/head\s*>/i.exec(raw)?.[1] ?? raw;
}

function hasId(raw: string, id: string): boolean {
  return [...raw.matchAll(/<([a-z][\w:-]*)\b([^>]*)>/gi)].some((match) => htmlAttr(match[2] ?? '', 'id') === id);
}

function classifyTarget(raw: string, id: string): keyof DaisyProfile['karaoke']['granularityCounts'] {
  const escaped = escapeRegExp(id);
  const match = new RegExp(`<([a-z][\\w:-]*)\\b([^>]*\\bid\\s*=\\s*["']${escaped}["'][^>]*)>`, 'i').exec(raw);
  if (!match) return 'paragraph';
  const tag = match[1]?.toLowerCase() ?? '';
  const classes = (htmlAttr(match[2] ?? '', 'class') ?? '').split(/\s+/);
  if (classes.includes('word') || /^w_/i.test(id)) return 'word';
  if (classes.includes('sentence')) return 'sentence';
  if (tag === 'p') return 'paragraph';
  if (tag === 'div' && classes.includes('line')) return 'phrase';
  if (tag === 'span') return 'phrase';
  return 'paragraph';
}

function parseClock(value: string | null | undefined): number | null {
  if (!value) return null;
  const normalized = value.trim().replace(/^npt=/i, '');
  const clock = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(normalized);
  if (clock) return Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
  const minutes = /^(\d+):(\d{2}(?:\.\d+)?)$/.exec(normalized);
  if (minutes) return Number(minutes[1]) * 60 + Number(minutes[2]);
  const unit = /^(\d+(?:\.\d+)?)(ms|s|min|h)$/i.exec(normalized);
  if (unit) {
    const amount = Number(unit[1]);
    switch (unit[2]?.toLowerCase()) {
      case 'ms': return amount / 1000;
      case 'min': return amount * 60;
      case 'h': return amount * 3600;
      default: return amount;
    }
  }
  const numeric = Number(normalized);
  return Number.isFinite(numeric) ? numeric : null;
}

export function findDaisyBodyStartFragment(raw: string): string | null {
  const copyright = /<(div|section|p)\b([^>]*\bclass\s*=\s*["'][^"']*\bcopyright\b[^"']*["'][^>]*)>/i.exec(raw);
  const titlePage = copyright ? null : /<([a-z][\w:-]*)\b([^>]*\bid\s*=\s*["']tp_[^"']+["'][^>]*)>/i.exec(raw);
  const marker = copyright ?? titlePage;
  const start = marker ? elementEnd(raw, marker) : 0;
  const candidates = [...raw.matchAll(/<(h[12]|div|span|img)\b([^>]*)>/gi)]
    .filter((match) => (match.index ?? 0) >= start)
    .filter((match) => {
      const tag = match[1]?.toLowerCase();
      const classes = (htmlAttr(match[2] ?? '', 'class') ?? '').split(/\s+/);
      return tag === 'h1' || tag === 'h2' ||
        (tag === 'div' && (classes.includes('chapter') || classes.includes('imggroup'))) ||
        (tag === 'span' && classes.includes('sentence')) ||
        tag === 'img';
    })
    .sort((left, right) => (left.index ?? 0) - (right.index ?? 0));
  for (const candidate of candidates) {
    const id = htmlAttr(candidate[2] ?? '', 'id');
    if (id) return id;
  }
  for (const match of raw.matchAll(/<[a-z][\w:-]*\b([^>]*)>/gi)) {
    if ((match.index ?? 0) < start) continue;
    const id = htmlAttr(match[1] ?? '', 'id');
    if (id) return id;
  }
  return null;
}

function elementEnd(raw: string, match: RegExpExecArray): number {
  const tag = match[1]?.toLowerCase();
  if (!tag) return (match.index ?? 0) + match[0].length;
  const openingEnd = (match.index ?? 0) + match[0].length;
  if (['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'].includes(tag) ||
      /\/\s*>$/.test(match[0])) return openingEnd;
  const tags = new RegExp(`<\\/?${escapeRegExp(tag)}\\b[^>]*>`, 'gi');
  tags.lastIndex = openingEnd;
  let depth = 1;
  for (const token of raw.matchAll(tags)) {
    if (/^<\//.test(token[0])) depth -= 1;
    else if (!/\/\s*>$/.test(token[0])) depth += 1;
    if (depth === 0) return (token.index ?? 0) + token[0].length;
  }
  return openingEnd;
}

function stripMarkup(value: string): string {
  return value.replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').trim();
}

function normalizePageNumber(value: string): string {
  const normalized = stripMarkup(value).replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const match = normalized.match(/(?:^|[^a-z0-9])(\d+|[ivxlcdm]+)(?:$|[^a-z0-9])/i);
  if (!match?.[1]) return normalized.toLocaleLowerCase();
  return /^\d+$/.test(match[1]) ? String(Number(match[1])) : match[1].toLocaleLowerCase();
}

function rasterDimensions(data: Buffer, path: string): { width: number; height: number } | null {
  if (/\.png$/i.test(path) && data.length >= 24 && data[0] === 0x89 && data.toString('ascii', 1, 4) === 'PNG') {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (!/\.jpe?g$/i.test(path) || data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < data.length) {
    if (data[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = data[offset + 1] ?? 0;
    const length = data.readUInt16BE(offset + 2);
    if ([0xc0, 0xc2].includes(marker)) {
      return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) };
    }
    if (length < 2) return null;
    offset += length + 2;
  }
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
