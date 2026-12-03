import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { posix } from 'node:path';
import type { BookProfile, CopyrightKaraokeAssessment, Finding, ReportCategory, ReportSeverity, SpineItemProfile } from '../../shared/contracts.js';
import type { EpubArchive, EpubArchiveEntry } from './epub-archive.js';
import { analyzeDaisyArchive, findDaisyBodyStartFragment } from './daisy-analyzer.js';

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
const categories: ReportCategory[] = ['Structure', 'Navigation & Front Matter', 'Audio & Karaoke', 'DAISY Architecture & Pipeline', 'Images & Performance', 'Accessibility', 'Security'];
const defaultRemediation = 'Review the affected EPUB content and correct it before publishing.';
const MAX_TIMING_ISSUE_DETAILS = 500;
const COPYRIGHT_FAST_CLIP_SECONDS = 0.1;
const COPYRIGHT_FAST_WORDS_PER_MINUTE = 300;
const COPYRIGHT_MIN_WORDS_FOR_SPEED = 3;

export interface EpubAnalysisResult { findings: Omit<Finding, 'id'>[]; profile: BookProfile }

export function analyzeEpubArchive(archive: EpubArchive): EpubAnalysisResult {
  const findings: Omit<Finding, 'id'>[] = [];
  const byName = new Map(archive.entries.map((entry) => [cleanPath(entry.name), entry]));
  const profile: BookProfile = {
    bookId: null,
    pipeline: 'custom/unrecognized',
    layout: 'unknown',
    metadata: { title: null, identifier: null, language: null, creator: [], publisher: null, date: null, genre: [], subjects: [], formats: ['EPUB'], isbn: null, copyrightYear: null, pageCount: null, readingLevel: null },
    spineItems: [],
    karaoke: { hasMediaOverlays: false, granularity: 'unknown', granularityCounts: { word: 0, sentence: 0, phrase: 0, paragraph: 0 }, coveragePercent: 0, totalDurationSec: 0, brokenSmilRefs: 0, timingIssues: 0, chapterDurationsSec: {} },
    frontMatter: { copyrightPlacement: 'unknown', skippedSpineIndices: [], bodyStartHref: null, bodyStartFragment: null, hasBodymatterLandmark: false, hasCopyrightLandmark: false, hasPageList: false, tocCoveragePercent: 0, copyrightKaraoke: { status: 'unverified', skipRecommended: false, spineIndices: [], targetCount: 0, rapidTargetCount: 0, maxEstimatedWordsPerMinute: null } },
    mediaLoadRisk: { severity: 'Info', totalImages: 0, maxImagesPerSpine: 0, missingImgDimensions: 0, requiresStreamedResources: false },
    accessibility: { accessMode: [], accessModeSufficient: [], accessibilityFeature: [], accessibilityHazard: [], accessibilitySummary: null },
    drm: 'none',
    epubVersion: null,
    totalAudioFiles: 0,
    totalXhtmlBytes: 0,
    epubSizeBytes: null,
  };
  const add = (checkId: string, category: ReportCategory, severity: ReportSeverity, finding: string, location: string | null, remediation = defaultRemediation, details?: string[]) => {
    findings.push({ checkId, category, severity, finding, location, remediation, ...(details ? { details } : {}) });
  };
  const finalize = (): EpubAnalysisResult => {
    const daisy = analyzeDaisyArchive(archive);
    profile.daisyProfile = daisy.profile;
    findings.push(...daisy.findings);
    return { findings, profile };
  };

  const firstEntry = [...archive.entries].filter((entry) => entry.uncompressedSize >= 0).sort((a, b) => a.localHeaderOffset - b.localHeaderOffset)[0];
  const mimetype = byName.get('mimetype');
  const seenArchiveNames = new Set<string>();
  const duplicateArchiveNames: string[] = [];
  for (const entry of archive.entries) {
    const name = cleanPath(entry.name);
    if (seenArchiveNames.has(name)) duplicateArchiveNames.push(name);
    else seenArchiveNames.add(name);
  }
  if (duplicateArchiveNames.length) add('PKG-002', 'Structure', 'Error', `${duplicateArchiveNames.length} duplicate ZIP entry name(s) make resource resolution ambiguous.`, duplicateArchiveNames.join(', '), 'Remove duplicate ZIP entries and keep exactly one resource for each archive path.');
  if (!mimetype || mimetype.data?.toString('utf8').trim() !== 'application/epub+zip') {
    add('EPUB-001', 'Structure', 'Error', 'The EPUB mimetype file is missing or invalid.', 'mimetype', 'Add an uncompressed first-entry mimetype file containing application/epub+zip.');
  } else {
    add('EPUB-001', 'Structure', 'Info', 'EPUB mimetype is valid.', 'mimetype');
    if (firstEntry?.name !== 'mimetype' || mimetype.localHeaderOffset !== 0 ||
      mimetype.localDataOffset !== 38 || mimetype.compressionMethod !== 0) {
      add('SEC-001', 'Security', 'Error', 'The mimetype entry is not first, uncompressed, and stored at byte offset 38.', 'mimetype', 'Place mimetype first with no local extra field, store it without compression, and ensure its data begins at byte offset 38.');
    }
  }

  const container = byName.get('META-INF/container.xml');
  const containerXml = parseXml(container?.data);
  const rootfile = asArray(get(get(get(containerXml, 'container'), 'rootfiles'), 'rootfile'))[0];
  const packagePath = attr(rootfile, 'full-path');
  if (!packagePath || !safeArchivePath(packagePath)) {
    add('EPUB-002', 'Structure', 'Error', 'No safe package document path is declared in META-INF/container.xml.', 'META-INF/container.xml', 'Repair the container rootfile declaration and point it to the package OPF.');
    return finalize();
  }
  const opfEntry = byName.get(cleanPath(packagePath));
  const opf = parseXml(opfEntry?.data);
  const pkg = get(opf, 'package');
  if (!opfEntry || !pkg) {
    add('EPUB-003', 'Structure', 'Error', 'The declared package document is missing, too large to inspect, or malformed.', packagePath, 'Provide a valid, readable package OPF at the path declared by container.xml.');
    return finalize();
  }

  const epubVersion = attr(pkg, 'version') ?? 'unknown';
  profile.epubVersion = epubVersion;
  add('EPUB-004', 'Structure', epubVersion.startsWith('3') ? 'Info' : 'Warning', `Detected EPUB version ${epubVersion}.`, packagePath, epubVersion.startsWith('3') ? 'No action needed.' : 'Consider EPUB 3 for modern navigation, accessibility, and media-overlay support.');
  const duplicatePackageIds = duplicateAttributeValues(opfEntry.data?.toString('utf8') ?? '');
  if (duplicatePackageIds.length) add('OPF-002', 'Structure', 'Error', `The package document contains duplicate id values: ${duplicatePackageIds.join(', ')}.`, packagePath, 'Give every package-document id a unique value and update references that point to it.');

  const metadataNode = get(pkg, 'metadata');
  const metaItems = asArray(get(metadataNode, 'meta'));
  const dcTitle = firstText(get(metadataNode, 'dc:title'));
  const dcIdentifier = firstText(get(metadataNode, 'dc:identifier'));
  const dcLanguage = firstText(get(metadataNode, 'dc:language'));
  const creators = textValues(get(metadataNode, 'dc:creator'));
  const identifiers = valueArray(get(metadataNode, 'dc:identifier'));
  const metadataFormats = textValues(get(metadataNode, 'dc:format'));
  const dcDate = firstText(get(metadataNode, 'dc:date'));
  const dcRights = firstText(get(metadataNode, 'dc:rights'));
  profile.metadata = {
    title: dcTitle || null,
    identifier: dcIdentifier || null,
    language: dcLanguage || null,
    creator: creators,
    publisher: firstText(get(metadataNode, 'dc:publisher')) || null,
    date: dcDate || null,
    genre: [...new Set([...metaValues(metaItems, ['schema:genre']), ...textValues(get(metadataNode, 'dc:type'))])],
    subjects: textValues(get(metadataNode, 'dc:subject')),
    formats: [...new Set(['EPUB', ...metadataFormats.map((format) => /application\/epub\+zip/i.test(format) ? 'EPUB' : format)])],
    isbn: findIsbn(identifiers, metaItems),
    copyrightYear: yearFromText(dcRights) ?? yearFromText(dcDate),
    pageCount: parsePositiveInteger(firstMetaValue(metaItems, ['schema:numberOfPages', 'schema:pageCount'])),
    readingLevel: firstMetaValue(metaItems, ['schema:readingLevel', 'schema:educationalLevel', 'schema:typicalAgeRange']),
  };
  profile.bookId = dcIdentifier || null;
  for (const [label, value, checkId] of [['title', dcTitle, 'META-001'], ['identifier', dcIdentifier, 'META-002'], ['language', dcLanguage, 'META-003']] as const) {
    add(checkId, 'Structure', value ? 'Info' : 'Warning', value ? `Dublin Core ${label} is present: ${value}.` : `Dublin Core ${label} is missing.`, packagePath, value ? 'No action needed.' : `Add a valid dc:${label} value to the package metadata.`);
  }
  if (dcDate && !isIsoPublicationDate(dcDate)) add('OPF-005', 'Structure', 'Warning', `Dublin Core date '${dcDate}' is not a valid ISO 8601 date value.`, packagePath, 'Use an ISO 8601 date or date-time such as 2022-08-03 or 2022-08-03T10:30:00Z.');
  if (epubVersion.startsWith('3')) {
    const modified = metaItems.find((item) => attr(item, 'property') === 'dcterms:modified');
    const modifiedValue = valueText(modified) || attr(modified, 'content') || '';
    const validModified = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(modifiedValue) &&
      Number.isFinite(Date.parse(modifiedValue));
    if (!validModified) add('OPF-001', 'Structure', 'Warning', 'EPUB 3 package metadata is missing a valid dcterms:modified timestamp.', packagePath, 'Add meta property="dcterms:modified" with an ISO 8601 date-time including a timezone, such as 2024-01-31T12:00:00Z.');
  }

  const renditionLayout = metaItems.map((item) => ({ property: attr(item, 'property'), value: valueText(item) || attr(item, 'content') || '' }))
    .find((item) => item.property === 'rendition:layout')?.value;
  profile.layout = renditionLayout === 'pre-paginated' ? 'pre-paginated' : renditionLayout === 'reflowable' || !renditionLayout ? 'reflowable' : 'unknown';
  add('LAYOUT-001', 'Structure', 'Info', `Rendition layout is ${profile.layout}${renditionLayout ? '.' : ' (EPUB default).'} `, packagePath, 'No action needed.');

  const manifest = asArray(get(pkg, 'manifest') && get(get(pkg, 'manifest'), 'item'));
  const spine = asArray(get(pkg, 'spine') && get(get(pkg, 'spine'), 'itemref'));
  const manifestById = new Map(manifest.map((item) => [attr(item, 'id'), item]).filter((pair): pair is [string, Record<string, unknown>] => Boolean(pair[0])));
  const packageDirectory = posix.dirname(cleanPath(packagePath));
  const manifestByPath = new Map<string, Record<string, unknown>>();
  for (const item of manifest) {
    const href = attr(item, 'href');
    if (!attr(item, 'media-type')) add('OPF-004', 'Structure', 'Error', `Manifest item '${attr(item, 'id') ?? href ?? ''}' has no media-type.`, packagePath, 'Declare the correct media-type for every manifest resource.');
    if (!href) {
      add('EPUB-013', 'Structure', 'Error', `Manifest item '${attr(item, 'id') ?? ''}' has no href.`, packagePath, 'Add a valid href to the manifest item.');
      continue;
    }
    const resolved = resolveHref(packageDirectory, href);
    manifestByPath.set(resolved.path, item);
    if (!safeArchivePath(resolved.path)) {
      add('EPUB-014', 'Security', 'Error', `Manifest href '${href}' resolves outside the EPUB package.`, packagePath, 'Use a safe package-relative resource path without traversal segments.');
      continue;
    }
    if (!byName.has(resolved.path)) {
      const actualCase = [...byName.keys()].find((name) => name.toLowerCase() === resolved.path.toLowerCase());
      add(actualCase ? 'SEC-002' : 'EPUB-014', actualCase ? 'Security' : 'Structure', 'Error', actualCase ? `Manifest href '${href}' has a case mismatch; archive entry is '${actualCase}'.` : `Manifest resource '${href}' is missing.`, packagePath, 'Make the manifest href match the archive path exactly, including letter case.');
    }
  }

  const xhtmlItems = manifest.filter((item) => /(?:application\/xhtml\+xml|\.xhtml?$)/i.test(`${attr(item, 'media-type') ?? ''} ${attr(item, 'href') ?? ''}`));
  const xhtmlByPath = new Map<string, string>();
  const getEntry = (path: string) => byName.get(cleanPath(path));
  for (const item of xhtmlItems) {
    const href = attr(item, 'href') ?? '';
    const path = resolveHref(packageDirectory, href).path;
    const raw = getEntry(path)?.data?.toString('utf8') ?? '';
    xhtmlByPath.set(path, raw);
    const bytes = getEntry(path)?.uncompressedSize ?? 0;
    profile.totalXhtmlBytes += bytes;
    if (bytes > 300 * 1024) add('PERF-001', 'Images & Performance', 'Warning', `XHTML spine resource is ${Math.round(bytes / 1024)} KB and may behave like a monolithic chapter.`, href, 'Split oversized chapters into smaller semantic sections to reduce reader load and gateway timeout risk.');
  }

  const spineProfiles: SpineItemProfile[] = spine.map((itemref, index) => {
    const idref = attr(itemref, 'idref') ?? '';
    const item = manifestById.get(idref);
    const href = attr(item, 'href') ?? '';
    const path = resolveHref(packageDirectory, href).path;
    const raw = xhtmlByPath.get(path) ?? '';
    const imageCount = countTags(raw, 'img') + countTags(raw, 'image');
    const overlayId = attr(itemref, 'media-overlay') ?? attr(item, 'media-overlay');
    const overlayItem = overlayId ? manifestById.get(overlayId) : undefined;
    const overlayHref = attr(overlayItem, 'href') ?? null;
    const seconds = overlayId ? durationFor(metaItems, overlayId) : null;
    if (seconds !== null && href) profile.karaoke.chapterDurationsSec[href] = seconds;
    return { index, id: idref, href, linear: attr(itemref, 'linear') !== 'no', mediaOverlayHref: overlayHref, imageCount, xhtmlBytes: getEntry(path)?.uncompressedSize ?? 0, audioDurationSec: seconds };
  });
  profile.spineItems = spineProfiles;
  if (!spine.length) add('EPUB-011', 'Structure', 'Error', 'The package spine is empty.', packagePath, 'Add reading-order itemrefs for the publication content.');
  for (const itemref of spine) {
    const idref = attr(itemref, 'idref') ?? '';
    const item = manifestById.get(idref);
    if (!item) add('EPUB-012', 'Structure', 'Error', `Spine itemref '${idref}' is absent from the manifest.`, packagePath, 'Add the referenced resource to the manifest or remove the broken spine itemref.');
    else if (!['application/xhtml+xml', 'image/svg+xml'].includes(attr(item, 'media-type') ?? '')) {
      add('OPF-003', 'Structure', 'Error', `Spine item '${idref}' has unsupported media-type '${attr(item, 'media-type') ?? 'missing'}'.`, attr(item, 'href') ?? packagePath, 'Only XHTML and SVG content documents may be placed in the spine.');
    }
  }

  const generatorMeta = metaItems.find((item) => /generator/i.test(attr(item, 'name') ?? attr(item, 'property') ?? ''));
  const generator = attr(generatorMeta, 'content') ?? valueText(generatorMeta);
  const archiveNames = [...byName.keys()];
  const learningAllyDaisyIdentity = textValues(get(metadataNode, 'dc:identifier')).some((identifier) => /^us-rfbd\.EP-/i.test(identifier)) &&
    /learning ally/i.test(profile.metadata.publisher ?? '');
  const daisyTemplateEvidence = archiveNames.some((name) =>
    /(?:^|\/)(?:content_0\.xhtml|ebook-styles\.css)$/i.test(name)) ||
    [...xhtmlByPath.values()].some((raw) => /name\s*=\s*["'](?:dtb|rfbd|track):/i.test(raw));
  if (/DAISY Pipeline Narrator/i.test(generator) || (archiveNames.some((name) => /ebook-styles\.css$/i.test(name)) && /daisy/i.test(generator))) profile.pipeline = generator || 'DAISY Pipeline Narrator';
  else if (/Learning Ally Classic Audio/i.test(generator) || (archiveNames.some((name) => /ClassicAudio\.css$/i.test(name)) && archiveNames.some((name) => /AudioOnlyDefaultImg\.png$/i.test(name)))) profile.pipeline = generator || 'Learning Ally Classic Audio';
  else if (learningAllyDaisyIdentity && daisyTemplateEvidence) profile.pipeline = 'Learning Ally DAISY Pipeline (2018)';
  else if (/indesign/i.test(generator)) profile.pipeline = generator || 'Adobe InDesign';
  else if (/calibre/i.test(generator)) profile.pipeline = generator || 'Calibre';
  else if (generator) profile.pipeline = generator;
  add('STRUCT-002', 'Structure', 'Info', `Generator profile: ${profile.pipeline}.`, packagePath, 'No action needed; generator detection is signature-based and may be incomplete.');

  const accessProperties = ['schema:accessMode', 'schema:accessModeSufficient', 'schema:accessibilityFeature', 'schema:accessibilityHazard'];
  const accessibilityValues = new Map(accessProperties.map((property) => [property, metaItems.filter((item) => attr(item, 'property') === property).map(valueText).filter(Boolean)]));
  const accessibilitySummary = metaItems.find((item) => attr(item, 'property') === 'schema:accessibilitySummary');
  profile.accessibility = {
    accessMode: accessibilityValues.get('schema:accessMode') ?? [],
    accessModeSufficient: accessibilityValues.get('schema:accessModeSufficient') ?? [],
    accessibilityFeature: accessibilityValues.get('schema:accessibilityFeature') ?? [],
    accessibilityHazard: accessibilityValues.get('schema:accessibilityHazard') ?? [],
    accessibilitySummary: valueText(accessibilitySummary) || null,
  };
  const requiredAccessibilityProperties = [...accessProperties, 'schema:accessibilitySummary'];
  const missingAccessibilityProperties = requiredAccessibilityProperties.filter((property) =>
    property === 'schema:accessibilitySummary'
      ? !profile.accessibility.accessibilitySummary
      : !(accessibilityValues.get(property)?.length));
  add(
    'A11Y-001',
    'Accessibility',
    missingAccessibilityProperties.length ? 'Warning' : 'Info',
    missingAccessibilityProperties.length
      ? `Schema.org accessibility metadata is missing: ${missingAccessibilityProperties.join(', ')}.`
      : 'Schema.org accessibility metadata is present.',
    packagePath,
    'Declare access mode, sufficient access mode, accessibility features and hazards, and a concise accessibility summary in the package metadata.',
  );

  const navItem = manifest.find((item) => (attr(item, 'properties') ?? '').split(/\s+/).includes('nav'));
  const ncxItem = manifest.find((item) => /application\/x-dtbncx\+xml/i.test(attr(item, 'media-type') ?? '') || /\.ncx$/i.test(attr(item, 'href') ?? ''));
  if (epubVersion.startsWith('3') && !navItem) add('NAV-001', 'Navigation & Front Matter', 'Error', 'The EPUB 3 manifest does not declare a navigation document with properties="nav".', packagePath, 'Add an XHTML navigation document to the manifest and mark it with properties="nav".');
  const navHref = attr(navItem ?? ncxItem, 'href') ?? '';
  const navPath = resolveHref(packageDirectory, navHref).path;
  const navRaw = getEntry(navPath)?.data?.toString('utf8') ?? '';
  const ncxHref = attr(ncxItem, 'href') ?? '';
  const ncxPath = resolveHref(packageDirectory, ncxHref).path;
  const ncxRaw = getEntry(ncxPath)?.data?.toString('utf8') ?? '';
  const pageList = navRaw.match(/<nav\b(?=[^>]*epub:type\s*=\s*["'][^"']*page-list)[^>]*>[\s\S]*?<\/nav>/i)?.[0] ?? '';
  profile.metadata.pageCount ??= (pageList.match(/<a\b[^>]*\bhref\s*=/gi) ?? []).length || null;
  const landmarks = navRaw.match(/<nav\b(?=[^>]*epub:type\s*=\s*["'][^"']*landmarks)[^>]*>[\s\S]*?<\/nav>/i)?.[0] ?? '';
  const bodyLink = linkWithType(landmarks, 'bodymatter');
  const copyrightLink = linkWithType(landmarks, 'copyright-page');
  const tocBlock = navRaw.match(/<nav\b(?=[^>]*epub:type\s*=\s*["'][^"']*toc)[^>]*>[\s\S]*?<\/nav>/i)?.[0] ?? (ncxItem ? navRaw : '');
  profile.frontMatter.hasBodymatterLandmark = Boolean(bodyLink);
  profile.frontMatter.hasCopyrightLandmark = Boolean(copyrightLink);
  profile.frontMatter.hasPageList = /<nav\b(?=[^>]*epub:type\s*=\s*["'][^"']*page-list)/i.test(navRaw) || /<pageList\b/i.test(ncxRaw);
  inspectNavigationLinks(navRaw, navPath, byName, add);
  if (ncxRaw && ncxPath !== navPath) inspectNavigationLinks(ncxRaw, ncxPath, byName, add);
  if (!bodyLink) add('NAV-002', 'Navigation & Front Matter', 'Warning', 'Navigation landmarks do not declare bodymatter.', navHref || packagePath, 'Add a landmarks nav with an epub:type="bodymatter" link to the start of the main content.');
  if (!copyrightLink) add('NAV-003', 'Navigation & Front Matter', 'Warning', 'Navigation landmarks do not declare a copyright-page.', navHref || packagePath, 'Add an epub:type="copyright-page" landmark when the publication has a copyright page.');
  if (!tocBlock) add('NAV-004', 'Navigation & Front Matter', 'Warning', 'A table of contents was not found.', navHref || packagePath, 'Provide a complete EPUB navigation TOC or NCX for all reading-order sections.');

  const tocTargets = new Set([...tocBlock.matchAll(/(?:href|src)\s*=\s*["']([^"']+)["']/gi)].map((match) => resolveHref(posix.dirname(navPath), match[1] ?? '').path));
  const spinePaths = spineProfiles.map((item) => resolveHref(packageDirectory, item.href).path).filter(Boolean);
  const covered = spinePaths.filter((path) => tocTargets.has(path)).length;
  profile.frontMatter.tocCoveragePercent = spinePaths.length ? Math.round((covered / spinePaths.length) * 100) : 0;
  if (tocBlock && profile.frontMatter.tocCoveragePercent < 100) add('NAV-005', 'Navigation & Front Matter', 'Warning', `The TOC covers ${profile.frontMatter.tocCoveragePercent}% of spine XHTML items.`, navHref, 'Add a navigation entry for each major spine document and verify its href and fragment.');
  const hasPrintPageBreaks = [...xhtmlByPath.values()].some((raw) => /epub:type\s*=\s*["'][^"']*\bpagebreak\b/i.test(raw) || /class\s*=\s*["'][^"']*\bpage-(?:normal|front|special)\b/i.test(raw));
  if (hasPrintPageBreaks && !profile.frontMatter.hasPageList) add('NAV-007', 'Navigation & Front Matter', 'Warning', 'Print pagebreak markers are present but no nav page-list or NCX pageList exists.', navHref || packagePath, 'Add page-list navigation targets that correspond to the XHTML print-page markers.');

  const bodyTarget = bodyLink ? resolveHref(posix.dirname(navPath), bodyLink) : null;
  let bodyIndex = bodyTarget ? spinePaths.findIndex((path) => path === bodyTarget.path) : -1;
  if (bodyIndex < 0) bodyIndex = spineProfiles.findIndex((item) => /epub:type\s*=\s*["'][^"']*bodymatter/i.test(xhtmlByPath.get(resolveHref(packageDirectory, item.href).path) ?? ''));
  if (bodyIndex < 0 && spineProfiles.length) bodyIndex = spineProfiles.findIndex((item) => item.linear);
  if (bodyIndex >= 0) {
    const bodyItem = spineProfiles[bodyIndex];
    const raw = xhtmlByPath.get(resolveHref(packageDirectory, bodyItem?.href ?? '').path) ?? '';
    const fragment = bodyTarget?.fragment ?? findDaisyBodyStartFragment(raw);
    profile.frontMatter.bodyStartHref = bodyItem?.href ?? null;
    profile.frontMatter.bodyStartFragment = fragment;
    profile.frontMatter.skippedSpineIndices = spineProfiles.slice(0, bodyIndex).map((item) => item.index);
    const copyrightBeforeBody = spineProfiles.slice(0, bodyIndex).some((item) => /copyright|\.copyright|tp_copyright/i.test(xhtmlByPath.get(resolveHref(packageDirectory, item.href).path) ?? ''));
    const copyrightInline = /copyright|\.copyright|tp_copyright/i.test(raw) && hasFrontMatterBeforeHeading(raw);
    profile.frontMatter.copyrightPlacement = copyrightBeforeBody ? 'standalone_spine' : copyrightInline ? 'inline' : 'none';
  } else profile.frontMatter.copyrightPlacement = 'unknown';

  const hasSpineOverlays = spineProfiles.some((item) => Boolean(item.mediaOverlayHref));
  const manifestSmilPaths = new Set(manifest
    .filter((item) => /application\/smil\+xml/i.test(attr(item, 'media-type') ?? '') || /\.smil$/i.test(attr(item, 'href') ?? ''))
    .map((item) => resolveHref(packageDirectory, attr(item, 'href') ?? '').path));
  const smilEntries = archive.entries.filter((entry) => /\.smil$/i.test(entry.name) || manifestSmilPaths.has(cleanPath(entry.name)));
  profile.karaoke.hasMediaOverlays = hasSpineOverlays || smilEntries.length > 0;
  profile.karaoke.coveragePercent = spineProfiles.length ? Math.round((spineProfiles.filter((item) => item.mediaOverlayHref).length / spineProfiles.length) * 100) : 0;
  if (hasSpineOverlays) add('SMIL-001', 'Audio & Karaoke', 'Info', 'Media overlays are present on one or more spine items.', null, 'No action needed.');
  else if (smilEntries.length) add('SMIL-001', 'Audio & Karaoke', 'Warning', 'SMIL resources are present, but no spine item references a media overlay.', null, 'Reference each SMIL overlay from its matching spine item with the media-overlay attribute, or remove unused SMIL resources.');
  const audioEntries = archive.entries.filter((entry) => /\.(?:mp3|m4a|m4b|aac|wav|ogg|opus)$/i.test(entry.name));
  profile.totalAudioFiles = audioEntries.length;
  const granularityCounts = new Map<string, number>();
  for (const smil of smilEntries) inspectSmil(smil, byName, xhtmlByPath, add, profile, granularityCounts);
  profile.karaoke.granularityCounts = {
    word: granularityCounts.get('word') ?? 0,
    sentence: granularityCounts.get('sentence') ?? 0,
    phrase: granularityCounts.get('phrase') ?? 0,
    paragraph: granularityCounts.get('paragraph') ?? 0,
  };
  const detectedGranularities = Object.entries(profile.karaoke.granularityCounts).filter(([, count]) => count > 0);
  profile.karaoke.granularity = detectedGranularities.length === 1 ? detectedGranularities[0]![0] : detectedGranularities.length > 1 ? 'mixed' : 'unknown';
  profile.karaoke.totalDurationSec = durationFor(metaItems, null) ?? Object.values(profile.karaoke.chapterDurationsSec).reduce((sum, duration) => sum + duration, 0);
  profile.karaoke.brokenSmilRefs = findings.filter((item) => item.checkId === 'SMIL-002').length;
  if (profile.karaoke.hasMediaOverlays) {
    const granularitySummary = detectedGranularities.map(([name, count]) => `${count} ${name}`).join(', ') || 'no resolvable text targets';
    add('KARAOKE-004', 'Audio & Karaoke', 'Info', `Media overlay highlight granularity: ${profile.karaoke.granularity} (${granularitySummary}).`, packagePath, 'No action needed; this reports the XHTML elements targeted by SMIL and does not guarantee reader playback behavior.');
    const activeClass = metaItems.find((item) => attr(item, 'property') === 'media:active-class');
    const playbackClass = metaItems.find((item) => attr(item, 'property') === 'media:playback-active-class');
    if (!activeClass || !playbackClass) add('KARAOKE-002', 'Audio & Karaoke', 'Warning', 'Media overlay active-class metadata is incomplete.', packagePath, 'Declare media:active-class and media:playback-active-class and style both classes in the publication CSS.');
  }
  profile.frontMatter.copyrightKaraoke = assessCopyrightKaraoke({
    spine: spineProfiles,
    entries: byName,
    xhtml: xhtmlByPath,
    packageDirectory,
    bodyIndex,
    bodyStartFragment: profile.frontMatter.bodyStartFragment,
    copyrightTarget: copyrightLink ? resolveHref(posix.dirname(navPath), copyrightLink) : null,
    hasMediaOverlays: profile.karaoke.hasMediaOverlays,
    add,
  });

  const imageEntries = archive.entries.filter((entry) => /\.(?:png|jpe?g|gif|webp|svg)$/i.test(entry.name));
  profile.mediaLoadRisk.totalImages = imageEntries.length;
  profile.mediaLoadRisk.maxImagesPerSpine = Math.max(0, ...spineProfiles.map((item) => item.imageCount));
  for (const spineItem of spineProfiles) {
    const path = resolveHref(packageDirectory, spineItem.href).path;
    const raw = xhtmlByPath.get(path) ?? '';
    if (profile.layout === 'pre-paginated' && !/<meta\b(?=[^>]*\bname\s*=\s*["']viewport["'])/i.test(raw)) {
      add('LAYOUT-003', 'Images & Performance', 'Warning', 'A pre-paginated XHTML spine document has no viewport meta tag.', spineItem.href, 'Add a viewport declaration with the fixed-layout page dimensions to each pre-paginated XHTML document.');
    }
    for (const tag of raw.matchAll(/<img\b([^>]*)>/gi)) {
      const attrs = tag[1] ?? '';
      const alt = htmlAttr(attrs, 'alt');
      const role = htmlAttr(attrs, 'role');
      const hidden = htmlAttr(attrs, 'aria-hidden') === 'true';
      const decorative = role === 'presentation' || role === 'none' || hidden || alt === '';
      if (!/\bwidth\s*=/.test(attrs) || !/\bheight\s*=/.test(attrs)) profile.mediaLoadRisk.missingImgDimensions += 1;
      if ((alt === null || !alt.trim()) && !decorative && !htmlAttr(attrs, 'aria-describedby')) add('A11Y-002', 'Accessibility', 'Warning', 'An image has no useful alt text or description reference.', spineItem.href, 'Add concise alt text, or mark the image decorative with alt="" and role="presentation" when appropriate.');
    }
    if (spineItem.imageCount > 15) add('PERF-001', 'Images & Performance', 'Warning', `This spine item contains ${spineItem.imageCount} images.`, spineItem.href, 'Split the chapter or consider fixed layout for image-led content; optimize image delivery to reduce reader load.');
    inspectXhtml(raw, spineItem.href, add);
  }
  profile.mediaLoadRisk.requiresStreamedResources = profile.mediaLoadRisk.totalImages > 30 || profile.mediaLoadRisk.maxImagesPerSpine > 15;
  if (profile.mediaLoadRisk.totalImages > 30) add('LAYOUT-002', 'Images & Performance', 'Warning', `The EPUB contains ${profile.mediaLoadRisk.totalImages} images.`, null, profile.layout === 'reflowable' ? 'Review whether image-led sections should use fixed layout, or split the title into smaller chapters.' : 'Optimize and review image loading behavior for the target readers.');
  if (profile.layout === 'reflowable' && profile.mediaLoadRisk.requiresStreamedResources) profile.mediaLoadRisk.severity = 'Warning';
  if (profile.mediaLoadRisk.missingImgDimensions) add('IMG-002', 'Images & Performance', 'Warning', `${profile.mediaLoadRisk.missingImgDimensions} image elements are missing explicit width or height.`, null, 'Add intrinsic width and height attributes to reduce layout shifts during pagination.');
  for (const image of imageEntries) {
    const dimensions = image.data ? imageDimensions(image.data, image.name) : null;
    if (image.uncompressedSize > 500 * 1024 || (dimensions && Math.max(dimensions.width, dimensions.height) > 1600)) add('IMG-001', 'Images & Performance', 'Warning', `Image ${image.name} is oversized${dimensions ? ` (${dimensions.width}×${dimensions.height})` : ''}${image.uncompressedSize > 500 * 1024 ? ` (${Math.round(image.uncompressedSize / 1024)} KB)` : ''}.`, image.name, 'Resize raster images to the display dimensions needed by readers and compress them before publication.');
  }
  const stylesheet = archive.entries.filter((entry) => /\.css$/i.test(entry.name)).map((entry) => entry.data?.toString('utf8') ?? '').join('\n');
  const stylesheetCode = stylesheet.replace(/\/\*[\s\S]*?\*\//g, '');
  if (/url\s*\(\s*(?:""|''|)\s*\)/i.test(stylesheetCode)) add('CSS-001', 'Images & Performance', 'Warning', 'CSS contains an empty url() resource reference.', null, 'Remove the empty url() declaration or provide a valid resource URL.');
  if (profile.layout === 'reflowable' && /page-break-inside\s*:\s*avoid/i.test(stylesheetCode) && /(?:img|image|figure)/i.test(stylesheetCode)) add('PERF-002', 'Images & Performance', 'Warning', 'CSS combines page-break avoidance with image or figure styling in a reflowable publication.', null, 'Avoid forcing large image wrappers to stay together across pages in reflowable books.');
  if (profile.layout === 'reflowable' && /position\s*:\s*fixed/i.test(stylesheetCode)) add('PERF-003', 'Images & Performance', 'Warning', 'CSS uses position: fixed in a reflowable publication, which can overlap content in readers.', null, 'Replace fixed positioning with reader-friendly flow or use a supported fixed-layout design.');
  if (profile.layout === 'reflowable') {
    for (const match of stylesheetCode.matchAll(/(?:width|min-width)\s*:\s*(\d{4,})px/gi)) add('PERF-004', 'Images & Performance', 'Warning', `CSS declares a fixed width of ${match[1]}px in a reflowable publication.`, null, 'Use relative sizing or a max-width constraint so content fits narrow screens.');
  }
  if (profile.karaoke.hasMediaOverlays) {
    const activeClass = metaItems.find((item) => attr(item, 'property') === 'media:active-class');
    const playbackClass = metaItems.find((item) => attr(item, 'property') === 'media:playback-active-class');
    const activeClasses = [...new Set([
      valueText(activeClass).replace(/^\./, '') || '-epub-media-overlay-active',
      valueText(playbackClass).replace(/^\./, ''),
    ].filter(Boolean))];
    for (const className of activeClasses) {
      if (!new RegExp(`\\.${escapeRegExp(className)}(?:\\b|[\\s:#.,>+~{])`).test(stylesheetCode)) {
        add('KARAOKE-003', 'Audio & Karaoke', 'Warning', `No CSS rule was found for media overlay class '${className}'.`, null, 'Add a visible active-state rule for the declared or default media overlay class.');
      }
    }
  }

  const semanticRoleIssues: string[] = [];
  const untypedSkippableStructures: string[] = [];
  const semanticRoleMap: Record<string, string> = {
    footnote: 'doc-footnote',
    endnote: 'doc-endnote',
    noteref: 'doc-noteref',
    pagebreak: 'doc-pagebreak',
  };
  const skippableClassTypes: Record<string, string> = {
    footnote: 'footnote',
    sidebar: 'sidebar',
    prodnote: 'prodnote',
    pagebreak: 'pagebreak',
    'page-normal': 'pagebreak',
    'page-front': 'pagebreak',
    'page-special': 'pagebreak',
  };
  for (const entry of archive.entries.filter((item) => /\.xhtml?$/i.test(item.name))) {
    const raw = entry.data?.toString('utf8') ?? '';
    const duplicateIds = duplicateAttributeValues(raw);
    if (duplicateIds.length) add('HTM-002', 'Structure', 'Error', `XHTML contains duplicate id values: ${duplicateIds.join(', ')}.`, entry.name, 'Make every id unique within the XHTML document and update navigation and SMIL references.');
    if (/\bdata-[\w:-]*[A-Z][\w:-]*\s*=/g.test(raw)) add('HTM-003', 'Accessibility', 'Warning', 'XHTML contains a data-* attribute with uppercase characters, which is not exposed consistently through the HTML dataset API.', entry.name, 'Use lowercase characters in data-* attribute names.');
    if (/<script\b/i.test(raw)) add('SEC-004', 'Security', 'Warning', 'An XHTML resource contains an inline script.', entry.name, 'Remove executable scripts unless a documented, sandboxed reader feature requires them.');
    if (/<(?:img|audio|source|script|link)\b[^>]*(?:src|href)\s*=\s*["']https?:\/\//i.test(raw)) add('SEC-003', 'Security', 'Warning', 'An XHTML resource references an external HTTP(S) asset.', entry.name, 'Bundle required publication assets locally or document the remote dependency and privacy implications.');
    if (!/<html\b[^>]*(?:xml:lang|\blang)\s*=/i.test(raw)) add('A11Y-004', 'Accessibility', 'Warning', 'An XHTML document has no xml:lang or lang attribute on its root element.', entry.name, 'Set xml:lang and lang on the html element to match the declared publication language.');
    for (const element of raw.matchAll(/<([a-z][\w:-]*)\b([^>]*)>/gi)) {
      const attributes = element[2] ?? '';
      const semanticTypes = (htmlAttr(attributes, 'epub:type') ?? '').split(/\s+/);
      const roles = (htmlAttr(attributes, 'role') ?? '').split(/\s+/);
      const classNames = (htmlAttr(attributes, 'class') ?? '').split(/\s+/);
      for (const [className, semanticType] of Object.entries(skippableClassTypes)) {
        if (classNames.includes(className) && !semanticTypes.includes(semanticType)) {
          untypedSkippableStructures.push(`${entry.name}: <${element[1]} class="${className}"> has no matching epub:type="${semanticType}".`);
        }
      }
      for (const [semanticType, role] of Object.entries(semanticRoleMap)) {
        if (semanticTypes.includes(semanticType) && !roles.includes(role)) {
          semanticRoleIssues.push(`${entry.name}: <${element[1]} epub:type="${semanticType}"> should expose role="${role}".`);
        }
      }
      if (untypedSkippableStructures.length) add(
        'NAV-006',
        'Navigation & Front Matter',
        'Warning',
        `${untypedSkippableStructures.length} skippable structure(s) use a recognized class without the matching epub:type.`,
        null,
        'Add epub:type annotations for pagebreak, footnote, sidebar, and producer-note structures.',
        untypedSkippableStructures.slice(0, 500),
      );
    }
  }
  if (semanticRoleIssues.length) add(
    'A11Y-006',
    'Accessibility',
    'Warning',
    `${semanticRoleIssues.length} EPUB semantic element(s) lack a corresponding ARIA role.`,
    null,
    'Add the matching DPUB-ARIA role to footnote, endnote, noteref, and pagebreak elements.',
    semanticRoleIssues.slice(0, 500),
  );
  for (const entry of archive.entries.filter((item) => /\.(?:opf|xml|xhtml?|ncx|smil|svg)$/i.test(item.name))) {
    if (!entry.data) continue;
    const validationError = validateXmlText(entry.data.toString('utf8'));
    if (validationError) add('XML-001', 'Structure', 'Error', `XML is not well-formed: ${validationError}.`, entry.name, 'Repair XML syntax and use only declared or predefined entities in XHTML/XML resources.');
  }

  const encryption = byName.get('META-INF/encryption.xml')?.data?.toString('utf8') ?? '';
  const license = byName.get('META-INF/license.lcpl')?.data?.toString('utf8') ?? '';
  if (/license\.lcpl|readium\.org\/lcp|\blcp\b/i.test(license + encryption)) profile.drm = 'Readium LCP';
  else if (/adobe\.com\/pdf\/2006\/idpf|idpf\.org\/2008\/embedding/i.test(encryption)) profile.drm = 'font obfuscation';
  else if (encryption) profile.drm = 'encrypted/unknown';
  for (const match of encryption.matchAll(/<EncryptedData\b[^>]*>([\s\S]*?)<\/EncryptedData>/gi)) {
    const block = match[1] ?? '';
    const algorithm = block.match(/<EncryptionMethod\b[^>]*\bAlgorithm\s*=\s*["']([^"']+)["']/i)?.[1] ?? '';
    const uri = block.match(/<CipherReference\b[^>]*\bURI\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!uri || !/(?:idpf\.org\/2008\/embedding|adobe\.com\/pdf\/2006\/idpf)/i.test(algorithm)) continue;
    const resourcePath = resolveHref('', uri).path;
    if (!/\.(?:otf|ttf|woff|woff2)$/i.test(resourcePath)) {
      add('SEC-006', 'Security', 'Error', `Font obfuscation is declared for non-font resource '${uri}'.`, 'META-INF/encryption.xml', 'Apply IDPF or Adobe font obfuscation only to font resources; remove the encryption entry or correct its URI.');
    }
  }
  if (profile.drm === 'Readium LCP') add('SEC-005', 'Security', 'Info', 'Readium LCP protection metadata is present; protected content is not decrypted by this verifier.', 'META-INF/license.lcpl', 'No action needed for protected publication; verify that the intended reader has a valid license and decryption integration.');
  else if (profile.drm === 'font obfuscation') add('SEC-005', 'Security', 'Info', 'Standard EPUB font obfuscation is present.', 'META-INF/encryption.xml', 'No action needed if font obfuscation is intentional.');
  else if (profile.drm === 'encrypted/unknown') add('SEC-005', 'Security', 'Warning', 'Encryption metadata is present but its method was not recognized.', 'META-INF/encryption.xml', 'Confirm the encryption method is supported by target readers and does not indicate unintended DRM.');

  return finalize();
}

function parseXml(data: Buffer | undefined): Record<string, any> | undefined {
  if (!data) return undefined;
  try { return parser.parse(data.toString('utf8')); } catch { return undefined; }
}
function validateXmlText(raw: string): string | null {
  const validation = XMLValidator.validate(raw);
  if (validation !== true) return validation.err.msg;
  const source = raw.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]/g, '');
  const declaredEntities = new Set([...source.matchAll(/<!ENTITY\s+([A-Za-z_:][\w:.-]*)\s+(?:"[^"]*"|'[^']*')\s*>/gi)].map((match) => match[1]));
  const predefinedEntities = new Set(['amp', 'apos', 'gt', 'lt', 'quot']);
  for (const match of source.matchAll(/&([A-Za-z_:][\w:.-]*);/g)) {
    const entity = match[1] ?? '';
    if (!predefinedEntities.has(entity) && !declaredEntities.has(entity)) return `Undeclared entity '&${entity};'`;
  }
  return null;
}
function get(value: unknown, key: string): unknown { return value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined; }
function asArray(value: unknown): Record<string, unknown>[] { return value === undefined ? [] : (Array.isArray(value) ? value : [value]).filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object')); }
function valueArray(value: unknown): unknown[] { return value === undefined ? [] : Array.isArray(value) ? value : [value]; }
function textValues(value: unknown): string[] { return valueArray(value).map(valueText).filter(Boolean); }
function attr(value: unknown, key: string): string | undefined { const result = get(value, `@_${key}`); return result === undefined ? undefined : String(result); }
function valueText(value: unknown): string { if (typeof value === 'string' || typeof value === 'number') return String(value).trim(); const text = get(value, '#text'); return text === undefined ? '' : String(text).trim(); }
function firstText(value: unknown): string { return valueArray(value).map(valueText).find(Boolean) ?? ''; }
function metaValues(items: Record<string, unknown>[], properties: string[]): string[] {
  return items.filter((item) => properties.includes(attr(item, 'property') ?? '')).map(valueText).filter(Boolean);
}
function firstMetaValue(items: Record<string, unknown>[], properties: string[]): string | null {
  return metaValues(items, properties)[0] ?? null;
}
function findIsbn(identifiers: unknown[], metaItems: Record<string, unknown>[]): string | null {
  for (const identifier of identifiers) {
    const id = attr(identifier, 'id');
    const type = metaItems.find((item) => attr(item, 'property') === 'identifier-type' && attr(item, 'refines') === `#${id}`);
    const rawValue = valueText(identifier);
    const candidate = rawValue.replace(/^urn:isbn:/i, '').replace(/[^0-9X]/gi, '').toUpperCase();
    if (/^(?:\d{9}[\dX]|\d{13})$/.test(candidate) || /isbn/i.test(`${attr(identifier, 'scheme') ?? ''} ${valueText(type)}`)) return candidate || rawValue;
  }
  return null;
}
function isIsoPublicationDate(value: string): boolean {
  return /^\d{4}(?:-\d{2}(?:-\d{2})?)?(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/i.test(value) &&
    Number.isFinite(Date.parse(value));
}
function yearFromText(value: string): string | null { return value.match(/\b(?:18|19|20|21)\d{2}\b/)?.[0] ?? null; }
function parsePositiveInteger(value: string | null): number | null {
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}
function cleanPath(path: string): string { return path.replace(/^\.\//, ''); }
function safeArchivePath(path: string): boolean { return Boolean(path) && !path.startsWith('/') && !path.includes('\\') && !path.split('/').some((part) => part === '..'); }
function resolveHref(base: string, href: string): { path: string; fragment: string | null } {
  const cleanHref = href.split(/[?#]/, 1)[0] ?? '';
  let decoded = cleanHref;
  try { decoded = decodeURIComponent(cleanHref); } catch { /* malformed escapes remain detectable as missing paths */ }
  let fragment = href.includes('#') ? href.slice(href.indexOf('#') + 1).split('?')[0] || null : null;
  if (fragment) {
    try { fragment = decodeURIComponent(fragment); } catch { /* malformed escapes remain detectable as missing fragments */ }
  }
  return { path: cleanPath(posix.normalize(posix.join(base, decoded))), fragment };
}
function htmlAttr(attributes: string, name: string): string | null { const match = attributes.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i')); return match?.[1] ?? null; }
function countTags(raw: string, tag: string): number { return [...raw.matchAll(new RegExp(`<${tag}\\b`, 'gi'))].length; }
function duplicateAttributeValues(raw: string): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const match of raw.matchAll(/(?:^|\s)(?:xml:)?id\s*=\s*(["'])(.*?)\1/gi)) {
    const value = match[2] ?? '';
    if (seen.has(value)) duplicates.add(value);
    else seen.add(value);
  }
  return [...duplicates];
}
function inspectNavigationLinks(
  raw: string,
  sourcePath: string,
  entries: Map<string, EpubArchiveEntry>,
  add: (id: string, category: ReportCategory, severity: ReportSeverity, finding: string, location: string | null, remediation?: string, details?: string[]) => void,
): void {
  const issues: string[] = [];
  for (const match of raw.matchAll(/<(a|area|content)\b([^>]*)>/gi)) {
    const tag = match[1]?.toLowerCase();
    const href = htmlAttr(match[2] ?? '', tag === 'content' ? 'src' : 'href');
    if (!href || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) continue;
    const hasPath = Boolean(href.split(/[?#]/, 1)[0]);
    const resolved = hasPath
      ? resolveHref(posix.dirname(sourcePath), href)
      : { path: sourcePath, fragment: resolveHref('', href).fragment };
    if (!safeArchivePath(resolved.path)) {
      issues.push(`${href}: unsafe target path`);
      continue;
    }
    const target = entries.get(resolved.path);
    if (!target) {
      const actualCase = [...entries.keys()].find((name) => name.toLowerCase() === resolved.path.toLowerCase());
      issues.push(`${href}: ${actualCase ? `case mismatch (archive path ${actualCase})` : 'target file is missing'}`);
      continue;
    }
    if (resolved.fragment && target.data) {
      const escapedFragment = escapeRegExp(resolved.fragment);
      if (!new RegExp(`(?:\\bid|xml:id)\\s*=\\s*["']${escapedFragment}["']`).test(target.data.toString('utf8'))) {
        issues.push(`${href}: fragment '${resolved.fragment}' does not exist in ${resolved.path}`);
      }
    }
  }
  if (issues.length) add(
    'NAV-008',
    'Navigation & Front Matter',
    'Error',
    `${issues.length} navigation link target(s) are broken or unsafe in this document.`,
    sourcePath,
    'Correct navigation href/src paths and fragments to match the case-sensitive archive paths and target-document ids.',
    issues.slice(0, 500),
  );
}
function linkWithType(raw: string, type: string): string | null {
  for (const match of raw.matchAll(/<a\b([^>]*)>/gi)) if ((htmlAttr(match[1] ?? '', 'epub:type') ?? '').split(/\s+/).includes(type)) return htmlAttr(match[1] ?? '', 'href');
  return null;
}
function hasFrontMatterBeforeHeading(raw: string): boolean {
  const marker = /copyright|\.copyright|tp_copyright/i.exec(raw);
  const heading = /<h[12]\b/i.exec(raw);
  return Boolean(marker && (!heading || marker.index < heading.index));
}
function durationFor(items: Record<string, unknown>[], id: string | null): number | null {
  for (const item of items) {
    if (attr(item, 'property') !== 'media:duration') continue;
    if (id ? attr(item, 'refines') !== `#${id}` : attr(item, 'refines')) continue;
    const seconds = parseDuration(valueText(item) || attr(item, 'content') || '');
    if (seconds !== null) return seconds;
  }
  return null;
}
function parseDuration(value: string): number | null {
  const clean = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(clean)) return Number(clean);
  const parts = clean.split(':').map(Number);
  if (parts.length === 3 && parts.every(Number.isFinite)) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  if (parts.length === 2 && parts.every(Number.isFinite)) return parts[0]! * 60 + parts[1]!;
  return null;
}
interface IndexedXhtmlElement {
  tag: string;
  start: number;
  openEnd: number;
  contentEnd: number;
  end: number;
}
interface CopyrightScope {
  index: number;
  href: string;
  path: string;
  start: number;
  end: number;
  mediaOverlayHref: string | null;
  raw: string;
  elements: Map<string, IndexedXhtmlElement>;
}
function assessCopyrightKaraoke(options: {
  spine: SpineItemProfile[];
  entries: Map<string, EpubArchiveEntry>;
  xhtml: Map<string, string>;
  packageDirectory: string;
  bodyIndex: number;
  bodyStartFragment: string | null;
  copyrightTarget: { path: string; fragment: string | null } | null;
  hasMediaOverlays: boolean;
  add: (checkId: string, category: ReportCategory, severity: ReportSeverity, finding: string, location: string | null, remediation?: string, details?: string[]) => void;
}): CopyrightKaraokeAssessment {
  const scopes = findCopyrightScopes(options);
  const assessment: CopyrightKaraokeAssessment = {
    status: 'not-detected',
    skipRecommended: false,
    spineIndices: [...new Set(scopes.map((scope) => scope.index))],
    targetCount: 0,
    rapidTargetCount: 0,
    maxEstimatedWordsPerMinute: null,
  };
  if (!scopes.length) return assessment;

  let insufficient = false;
  let unverified = false;
  let measuredTargetCount = 0;
  const details: string[] = [];
  for (const scope of scopes) {
    if (!scope.mediaOverlayHref) {
      if (options.hasMediaOverlays) {
        insufficient = true;
        details.push(`Spine item ${scope.index} (${scope.href}) has copyright content but no attached Media Overlay.`);
      }
      continue;
    }

    const smilPath = resolveHref(options.packageDirectory, scope.mediaOverlayHref).path;
    const smil = options.entries.get(smilPath);
    if (!smil?.data) {
      unverified = true;
      details.push(`Could not inspect the Media Overlay for spine item ${scope.index} (${scope.href}).`);
      continue;
    }

    for (const match of smil.data.toString('utf8').matchAll(/<par\b[^>]*>([\s\S]*?)<\/par>/gi)) {
      const body = match[1] ?? '';
      const textAttributes = /<text\b([^>]*)\/?\s*>/i.exec(body)?.[1];
      const textSource = textAttributes ? htmlAttr(textAttributes, 'src') : null;
      if (!textSource) continue;
      const target = resolveHref(posix.dirname(smilPath), textSource);
      if (target.path !== scope.path) continue;
      if (!target.fragment) {
        insufficient = true;
        details.push(`A copyright-area SMIL target in ${smilPath} addresses the full document instead of a specific text element.`);
        continue;
      }
      const element = scope.elements.get(target.fragment);
      if (!element) {
        unverified = true;
        continue;
      }
      if (element.start < scope.start || element.start >= scope.end) continue;
      if (isPageBreakTarget(scope.raw, element)) {
        details.push(`Ignored pagebreak target ${target.fragment} in ${smilPath}; it does not provide narrated copyright text.`);
        continue;
      }
      const wordCount = wordsInElement(scope.raw, element);
      if (wordCount === 0) {
        details.push(`Copyright-area target ${target.fragment} in ${smilPath} contains no readable text.`);
        continue;
      }

      assessment.targetCount += 1;
      const audioAttributes = /<audio\b([^>]*)\/?\s*>/i.exec(body)?.[1];
      const rawBegin = audioAttributes ? htmlAttr(audioAttributes, 'clipBegin') ?? htmlAttr(audioAttributes, 'clip-begin') : null;
      const rawEnd = audioAttributes ? htmlAttr(audioAttributes, 'clipEnd') ?? htmlAttr(audioAttributes, 'clip-end') : null;
      const begin = rawBegin === null ? null : parseSmilTime(rawBegin);
      const end = rawEnd === null ? null : parseSmilTime(rawEnd);
      if (begin === null || end === null || end <= begin) {
        insufficient = true;
        details.push(`Copyright-area target ${target.fragment} in ${smilPath} has no usable audio interval.`);
        continue;
      }

      measuredTargetCount += 1;
      if (wordCount < COPYRIGHT_MIN_WORDS_FOR_SPEED) continue;
      const duration = end - begin;
      const wordsPerMinute = (wordCount / duration) * 60;
      assessment.maxEstimatedWordsPerMinute = Math.max(
        assessment.maxEstimatedWordsPerMinute ?? 0,
        Math.round(wordsPerMinute),
      );
      if (duration < COPYRIGHT_FAST_CLIP_SECONDS || wordsPerMinute > COPYRIGHT_FAST_WORDS_PER_MINUTE) {
        assessment.rapidTargetCount += 1;
        details.push(`${scope.href}#${target.fragment}: ${wordCount} words in ${duration.toFixed(3)} sec (estimated ${Math.round(wordsPerMinute)} words/min).`);
      }
    }
  }

  if (assessment.targetCount === 0 && options.hasMediaOverlays && !unverified) {
    insufficient = true;
    details.push('Copyright content has no usable text-bearing Media Overlay targets.');
  } else if (assessment.targetCount > measuredTargetCount && !unverified) {
    insufficient = true;
  }

  if (assessment.rapidTargetCount) assessment.status = 'abnormal';
  else if (insufficient) assessment.status = 'insufficient';
  else if (unverified) assessment.status = 'unverified';
  else if (assessment.targetCount) assessment.status = 'adequate';
  else assessment.status = 'not-narrated';
  assessment.skipRecommended = assessment.status === 'abnormal' || assessment.status === 'insufficient';

  if (assessment.skipRecommended) {
    const reason = assessment.status === 'abnormal'
      ? `${assessment.rapidTargetCount} copyright-area target(s) exceed ${COPYRIGHT_FAST_WORDS_PER_MINUTE} estimated words/min or are shorter than ${COPYRIGHT_FAST_CLIP_SECONDS} sec`
      : 'copyright text has no usable or sufficiently mapped Media Overlay targets';
    options.add(
      'KARAOKE-005',
      'Audio & Karaoke',
      'Warning',
      `Copyright-area karaoke is ${assessment.status}; skipping this area during karaoke playback is recommended (${reason}).`,
      scopes.map((scope) => scope.href).join(', '),
      'Review the affected copyright text and SMIL clips. If it is not intended to be read aloud, mark a dedicated copyright spine item linear="no" or exclude its overlay; split inline copyright content into a separate item before changing spine linearity. Verify skip behavior in the target reader.',
      details.slice(0, 100),
    );
  }
  return assessment;
}

function findCopyrightScopes(options: {
  spine: SpineItemProfile[];
  xhtml: Map<string, string>;
  packageDirectory: string;
  bodyIndex: number;
  bodyStartFragment: string | null;
  copyrightTarget: { path: string; fragment: string | null } | null;
}): CopyrightScope[] {
  const scopes: CopyrightScope[] = [];
  const lastFrontMatterIndex = options.bodyIndex >= 0 ? options.bodyIndex : 0;
  for (const item of options.spine) {
    const path = resolveHref(options.packageDirectory, item.href).path;
    const isLandmarkedCopyright = path === options.copyrightTarget?.path;
    if (!isLandmarkedCopyright && item.index > lastFrontMatterIndex) continue;
    const raw = options.xhtml.get(path);
    if (!raw) continue;
    const elements = indexXhtmlElements(raw);
    const bodyStart = item.index === options.bodyIndex && options.bodyStartFragment
      ? elements.get(options.bodyStartFragment)?.start
      : undefined;
    const explicitStart = isLandmarkedCopyright && options.copyrightTarget?.fragment
      ? elements.get(options.copyrightTarget.fragment)?.start
      : undefined;
    const end = bodyStart !== undefined && (explicitStart === undefined || explicitStart < bodyStart)
      ? bodyStart
      : raw.length;
    const marker = findCopyrightMarker(raw.slice(0, end));
    if (!isLandmarkedCopyright && !marker) continue;
    const start = explicitStart ?? (marker ? copyrightScopeStart(marker.index, elements) : 0);
    if (start >= end) continue;
    scopes.push({
      index: item.index,
      href: item.href,
      path,
      start,
      end,
      mediaOverlayHref: item.mediaOverlayHref,
      raw,
      elements,
    });
  }
  return scopes;
}

function findCopyrightMarker(raw: string): RegExpExecArray | null {
  const patterns = [
    /<[a-z][\w:-]*\b[^>]*\b(?:class|id)\s*=\s*["'][^"']*\bcopyright\b[^"']*["'][^>]*>/i,
    /<[a-z][\w:-]*\b[^>]*\bepub:type\s*=\s*["'][^"']*\bcopyright-page\b[^"']*["'][^>]*>/i,
    /\b(?:copyright\s*(?:©|\(c\)|(?:18|19|20|21)\d{2})|all rights reserved|©\s*(?:18|19|20|21)\d{2})/i,
  ];
  const matches = patterns.map((pattern) => pattern.exec(raw)).filter((match): match is RegExpExecArray => Boolean(match));
  return matches.sort((left, right) => left.index - right.index)[0] ?? null;
}

function copyrightScopeStart(position: number, elements: Map<string, IndexedXhtmlElement>): number {
  const enclosing = [...elements.values()]
    .filter((element) => element.start <= position && element.end > position)
    .sort((left, right) => (left.end - left.start) - (right.end - right.start));
  const block = enclosing.find((element) => /^(?:p|div|section|article|li|blockquote|aside|main|td|th|h[1-6])$/i.test(element.tag));
  return (block ?? enclosing[0])?.start ?? position;
}

function indexXhtmlElements(raw: string): Map<string, IndexedXhtmlElement> {
  const elements = new Map<string, IndexedXhtmlElement>();
  const stack: IndexedXhtmlElement[] = [];
  const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  for (const match of raw.matchAll(/<(\/?)([a-z][\w:-]*)\b([^>]*)>/gi)) {
    const closing = Boolean(match[1]);
    const tag = (match[2] ?? '').toLowerCase();
    const attributes = match[3] ?? '';
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (closing) {
      let stackIndex = stack.length - 1;
      while (stackIndex >= 0 && stack[stackIndex]?.tag !== tag) stackIndex -= 1;
      if (stackIndex < 0) continue;
      for (let index = stack.length - 1; index >= stackIndex; index -= 1) {
        const element = stack[index];
        if (element && element.contentEnd < 0) {
          element.contentEnd = start;
          element.end = end;
        }
      }
      stack.length = stackIndex;
      continue;
    }

    const id = htmlAttr(attributes, 'id') ?? htmlAttr(attributes, 'xml:id');
    const element: IndexedXhtmlElement = { tag, start, openEnd: end, contentEnd: -1, end: -1 };
    if (id && !elements.has(id)) elements.set(id, element);
    if (voidTags.has(tag) || /\/\s*$/.test(attributes)) {
      element.contentEnd = end;
      element.end = end;
    } else stack.push(element);
  }
  for (const element of stack) {
    if (element.contentEnd < 0) element.contentEnd = raw.length;
    if (element.end < 0) element.end = raw.length;
  }
  return elements;
}

function wordsInElement(raw: string, element: IndexedXhtmlElement): number {
  const text = raw.slice(element.openEnd, element.contentEnd)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|apos|copy);|&#(?:x[\da-f]+|\d+);/gi, ' ');
  return (text.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? []).length;
}

function isPageBreakTarget(raw: string, element: IndexedXhtmlElement): boolean {
  const attributes = raw.slice(element.start, element.openEnd);
  const types = (htmlAttr(attributes, 'epub:type') ?? '').split(/\s+/);
  const roles = (htmlAttr(attributes, 'role') ?? '').split(/\s+/);
  const classes = (htmlAttr(attributes, 'class') ?? '').split(/\s+/);
  return types.includes('pagebreak') ||
    roles.includes('doc-pagebreak') ||
    classes.some((className) => /^(?:page[-_](?:front|normal|number)|pagebreak|page-break|pagenum)$/i.test(className));
}

function inspectSmil(
  smil: EpubArchiveEntry,
  entries: Map<string, EpubArchiveEntry>,
  xhtml: Map<string, string>,
  add: (id: string, category: ReportCategory, severity: ReportSeverity, finding: string, location: string | null, remediation?: string, details?: string[]) => void,
  profile: BookProfile,
  granularityCounts: Map<string, number>,
): void {
  const raw = smil.data?.toString('utf8') ?? '';
  const smilPath = cleanPath(smil.name);
  const previousClipByAudio = new Map<string, { begin: number; end: number | null }>();
  const timingIssues: string[] = [];
  const timingIssue = (message: string) => timingIssues.push(message);
  for (const match of raw.matchAll(/<text\b([^>]*)\/?\s*>/gi)) {
    const src = htmlAttr(match[1] ?? '', 'src');
    if (!src) continue;
    const resolved = resolveHref(posix.dirname(smilPath), src);
    const target = entries.get(resolved.path);
    const document = xhtml.get(resolved.path);
    if (!target || !document || (resolved.fragment && !new RegExp(`\\bid\\s*=\\s*["']${escapeRegExp(resolved.fragment)}["']`, 'i').test(document))) {
      profile.karaoke.brokenSmilRefs += 1;
      add('SMIL-002', 'Audio & Karaoke', 'Error', `SMIL text target '${src}' does not resolve to an XHTML element.`, smilPath, 'Correct the SMIL text src path and fragment so it matches an existing XHTML id.');
      continue;
    }
    const element = elementForId(document, resolved.fragment);
    const granularity = /\bword\b/i.test(element.attributes) ? 'word' : /\bsentence\b/i.test(element.attributes) ? 'sentence' : /\bphrase\b/i.test(element.attributes) ? 'phrase' : element.tag === 'p' ? 'paragraph' : element.tag === 'span' ? 'phrase' : 'paragraph';
    granularityCounts.set(granularity, (granularityCounts.get(granularity) ?? 0) + 1);
  }
  for (const match of raw.matchAll(/<audio\b([^>]*)\/?\s*>/gi)) {
    const attributes = match[1] ?? '';
    const src = htmlAttr(attributes, 'src');
    if (!src) continue;
    const resolved = resolveHref(posix.dirname(smilPath), src).path;
    if (!entries.has(resolved)) add('SMIL-003', 'Audio & Karaoke', 'Error', `SMIL audio source '${src}' is missing.`, smilPath, 'Add the referenced audio resource to the EPUB and verify path case.');
  }
  for (const match of raw.matchAll(/<par\b[^>]*>([\s\S]*?)<\/par>/gi)) {
    const audioAttributes = match[1]?.match(/<audio\b([^>]*)\/?\s*>/i)?.[1];
    const src = audioAttributes ? htmlAttr(audioAttributes, 'src') : null;
    if (!audioAttributes || !src) continue;
    const audioPath = resolveHref(posix.dirname(smilPath), src).path;
    const rawBegin = htmlAttr(audioAttributes, 'clipBegin') ?? htmlAttr(audioAttributes, 'clip-begin');
    const rawEnd = htmlAttr(audioAttributes, 'clipEnd') ?? htmlAttr(audioAttributes, 'clip-end');
    const begin = rawBegin === null ? null : parseSmilTime(rawBegin);
    const end = rawEnd === null ? null : parseSmilTime(rawEnd);
    if ((rawBegin !== null && begin === null) || (rawEnd !== null && end === null)) {
      timingIssue(`SMIL audio clip for '${src}' has an invalid clipBegin or clipEnd value.`);
      continue;
    }
    if (begin !== null && end !== null && end <= begin) {
      timingIssue(`SMIL audio clip for '${src}' ends at or before it begins (${rawBegin}–${rawEnd}).`);
      continue;
    }
    if (begin !== null) {
      const previous = previousClipByAudio.get(audioPath);
      const precisionToleranceSec = 0.01;
      if (previous && (begin < previous.begin - precisionToleranceSec ||
        (previous.end !== null && begin < previous.end - precisionToleranceSec))) {
        timingIssue(`SMIL audio clip for '${src}' moves backward or overlaps the previous clip (${rawBegin}).`);
      }
      previousClipByAudio.set(audioPath, { begin, end });
    }
  }
  if (timingIssues.length) {
    profile.karaoke.timingIssues += timingIssues.length;
    const overlaps = timingIssues.filter((issue) => /moves backward or overlaps/i.test(issue)).length;
    const otherIssues = timingIssues.length - overlaps;
    const summary = [
      overlaps ? `${overlaps} overlapping or backward boundary issue(s)` : '',
      otherIssues ? `${otherIssues} invalid clip interval issue(s)` : '',
    ].filter(Boolean).join('; ');
    const details = timingIssues.slice(0, MAX_TIMING_ISSUE_DETAILS);
    if (timingIssues.length > details.length) details.push(`${timingIssues.length - details.length} additional timing issue(s) omitted from this detail list.`);
    add(
      'SMIL-004',
      'Audio & Karaoke',
      'Warning',
      `${timingIssues.length} clip timing issue(s) in ${smilPath}: ${summary}.`,
      smilPath,
      'Review the expanded clip list and correct malformed, backward, or genuinely overlapping intervals; adjacent boundaries within 10 ms are treated as clock precision noise.',
      details,
    );
  }
}
function parseSmilTime(value: string): number | null {
  const clean = value.trim().replace(/^npt\s*=\s*/i, '');
  const clock = clean.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  if (clock) {
    const hours = Number(clock[1] ?? 0);
    const minutes = Number(clock[2]);
    const seconds = Number(clock[3]);
    if (minutes >= 60 || seconds >= 60) return null;
    return hours * 3600 + minutes * 60 + seconds;
  }
  const numeric = clean.match(/^(\d+(?:\.\d+)?)\s*(ms|s)?$/i);
  if (!numeric) return null;
  const amount = Number(numeric[1]);
  return numeric[2]?.toLowerCase() === 'ms' ? amount / 1000 : amount;
}
function elementForId(raw: string, id: string | null): { tag: string; attributes: string } {
  if (!id) return { tag: 'p', attributes: '' };
  const escaped = escapeRegExp(id);
  const match = raw.match(new RegExp(`<([a-z][\\w:-]*)\\b(?=[^>]*\\bid\\s*=\s*["']${escaped}["'])[^>]*>`, 'i'));
  return { tag: match?.[1]?.toLowerCase() ?? 'p', attributes: match?.[0] ?? '' };
}
function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function imageDimensions(data: Buffer, name: string): { width: number; height: number } | null {
  if (/\.png$/i.test(name) && data.length >= 24 && data.toString('ascii', 1, 4) === 'PNG') return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  if (!/\.jpe?g$/i.test(name) || data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < data.length) {
    if (data[offset] !== 0xff) { offset += 1; continue; }
    const marker = data[offset + 1];
    const length = data.readUInt16BE(offset + 2);
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker ?? 0)) return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) };
    if (length < 2) break;
    offset += 2 + length;
  }
  return null;
}
function inspectXhtml(raw: string, location: string, add: (id: string, category: ReportCategory, severity: ReportSeverity, finding: string, location: string | null, remediation?: string) => void): void {
  const headings = [...raw.matchAll(/<h([1-6])\b/gi)].map((match) => Number(match[1]));
  for (let index = 1; index < headings.length; index += 1) if (headings[index]! > headings[index - 1]! + 1) add('A11Y-003', 'Accessibility', 'Warning', `Heading hierarchy skips from h${headings[index - 1]} to h${headings[index]}.`, location, 'Use sequential heading levels so document structure is navigable.');
  for (const table of raw.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)) if (!/<th\b/i.test(table[1] ?? '')) add('A11Y-005', 'Accessibility', 'Warning', 'A data table has no header cells.', location, 'Use th elements with appropriate scope for row and column headers.');
}