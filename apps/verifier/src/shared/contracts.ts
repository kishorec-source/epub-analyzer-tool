export const roles = ['admin', 'editor', 'support', 'viewer'] as const;
export type Role = (typeof roles)[number];
export type SourceType = 'reader-api' | 'url' | 'server-path' | 'upload';
export type AnalysisStatus = 'queued' | 'running' | 'completed' | 'failed';
export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type ReportSeverity = 'Info' | 'Warning' | 'Error';
export type ReportCategory =
	| 'Structure'
	| 'Navigation & Front Matter'
	| 'Audio & Karaoke'
	| 'DAISY Architecture & Pipeline'
	| 'Images & Performance'
	| 'Accessibility'
	| 'Security';

export interface User { id: string; email: string; name: string; role: Role }
export interface KaraokeProfile { hasMediaOverlays: boolean; granularity: string; granularityCounts: { word: number; sentence: number; phrase: number; paragraph: number }; coveragePercent: number; totalDurationSec: number; brokenSmilRefs: number; timingIssues: number }
export interface CopyrightKaraokeAssessment {
	status: 'not-detected' | 'not-narrated' | 'adequate' | 'insufficient' | 'abnormal' | 'unverified';
	skipRecommended: boolean;
	spineIndices: number[];
	targetCount: number;
	rapidTargetCount: number;
	maxEstimatedWordsPerMinute: number | null;
}
export interface FrontMatterProfile { copyrightPlacement: 'standalone_spine' | 'inline' | 'none' | 'unknown'; skippedSpineIndices: number[]; bodyStartHref: string | null; bodyStartFragment: string | null; hasBodymatterLandmark: boolean; hasCopyrightLandmark: boolean; hasPageList: boolean; tocCoveragePercent: number; copyrightKaraoke?: CopyrightKaraokeAssessment }
export interface MediaLoadRiskProfile { severity: ReportSeverity; totalImages: number; maxImagesPerSpine: number; missingImgDimensions: number; requiresStreamedResources: boolean }
export interface AccessibilityProfile { accessMode: string[]; accessModeSufficient: string[]; accessibilityFeature: string[]; accessibilityHazard: string[]; accessibilitySummary: string | null }
export interface SpineItemProfile { index: number; id: string; href: string; linear: boolean; mediaOverlayHref: string | null; imageCount: number; xhtmlBytes: number; audioDurationSec: number | null }
export interface BookMetadata { title: string | null; identifier: string | null; language: string | null; creator: string[]; publisher: string | null; date: string | null; genre: string[]; subjects: string[]; formats: string[]; isbn: string | null; copyrightYear: string | null; pageCount: number | null; readingLevel: string | null }
export interface DaisyFrontMatterProfile {
	frontMatterType: 'standalone_spine' | 'inline_with_chapter_1' | 'unknown' | 'none';
	skippedSpineIndices: number[];
	bodyStartHref: string | null;
	bodyStartFragment: string | null;
	bodyStartSpineIndex: number | null;
	landmarks: Record<string, string | null>;
	detectedClasses: string[];
	nonLinearSpineIndices: number[];
}
export interface DaisyPageNumberMappingIssue {
	source: 'nav' | 'ncx';
	status: 'mismatch' | 'unverified';
	href: string;
	tocPageNumber: string;
	rawPageNumber: string | null;
}
export interface DaisyPageNumberMappingProfile {
	status: 'not-present' | 'in-sync' | 'mismatch' | 'unverified';
	entryCount: number;
	comparedCount: number;
	mismatchCount: number;
	unverifiedCount: number;
	issues: DaisyPageNumberMappingIssue[];
}
export interface DaisyPageBreakProfile {
	total: number;
	firstPageNumber: string | null;
	lastPageNumber: string | null;
	frontMatterCount: number;
	bodyMatterCount: number;
	unclassifiedCount: number;
	nccPageList: boolean;
	nccPageLinkCount: number;
	ncxHasPageList: boolean;
	ncxPageTargetCount: number;
	pageListMismatch: boolean;
	pageNumberMapping: DaisyPageNumberMappingProfile;
}
export interface DaisyKaraokeProfile {
	spineItemsTotal: number;
	spineItemsWithOverlay: number;
	unmappedSpineHrefs: string[];
	smilFileCount: number;
	smilFilesRead: number;
	smilFilesSkipped: number;
	missingSmilHrefs: string[];
	granularity: 'word' | 'sentence' | 'phrase' | 'paragraph' | 'mixed' | 'unknown';
	granularityCounts: { word: number; sentence: number; phrase: number; paragraph: number };
	totalDurationSec: number;
	chapterDurationsSec: Record<string, number>;
	invalidDurationMetadata: number;
	brokenTextReferences: number;
	missingAudioReferences: number;
	invalidClipIntervals: number;
	skippableTypes: Record<string, number>;
	hasActiveCssRule: boolean;
}
export interface DaisySpineImageProfile { href: string; imageCount: number; xhtmlBytes: number }
export interface DaisyImageLoadRiskProfile {
	classification: 'image-heavy-reflowable' | 'normal' | 'unknown';
	totalImages: number;
	referencedImageCount: number;
	maxImagesPerSpine: number;
	averageImagesPerSpine: number;
	totalImageBytes: number;
	uncompressedXhtmlBytes: number;
	spine: DaisySpineImageProfile[];
	missingImgDimensions: number;
	imageDimensionsInspected: number;
	oversizedImageCount: number;
	oversizedImagePaths: string[];
	imggroupCount: number;
	figureCount: number;
	svgImageCount: number;
	chunkSizeMinusOneLikely: boolean;
	recommendations: string[];
}
export interface DaisyProvenanceMeta {
	dtbSourcePublisher: string[];
	dtbSourceDate: string[];
	dtbRevisionDate: string[];
	rfbdDumpVersion: string[];
	rfbdDumpDate: string[];
	trackSupplier: string[];
	trackGuidelines: string[];
	schemaAccessMode: string[];
	schemaAccessModeSufficient: string[];
	schemaAccessibilityFeature: string[];
	schemaAccessibilityHazard: string[];
	schemaAccessibilitySummary: string[];
	prodnoteCount: number;
	imageCount: number;
	imagesWithAlt: number;
	imageAltCoveragePercent: number;
	headingCounts: Record<string, number>;
	headingLevelSkips: number;
	xhtmlFilesWithXmlLang: number;
	xhtmlFilesWithoutXmlLang: number;
}
export interface DaisyClassicAudioProfile {
	hasClassicAudioStylesheet: boolean;
	hasPlaceholderImage: boolean;
	semanticPairCount: number;
	unpairedSemanticFiles: string[];
}
export interface DaisyProfile {
	generation: 'A' | 'B' | 'C';
	generationConfidence: 'high' | 'partial' | 'standard';
	producer: string;
	matchedFingerprints: string[];
	contentRoot: string | null;
	chapterPairCount: number;
	missingChapterPairs: string[];
	coverImageHref: string | null;
	sequentialInteriorImageCount: number;
	missingInteriorImageNumbers: number[];
	classicAudio: DaisyClassicAudioProfile;
	frontMatter: DaisyFrontMatterProfile;
	pageBreaks: DaisyPageBreakProfile;
	karaoke: DaisyKaraokeProfile;
	imageLoadRisk: DaisyImageLoadRiskProfile;
	provenanceMeta: DaisyProvenanceMeta;
	analysisCoverage: { xhtmlFilesRead: number; xhtmlFilesSkipped: number; complete: boolean };
}
export interface BookProfile { bookId: string | null; pipeline: string; layout: 'reflowable' | 'pre-paginated' | 'unknown'; metadata: BookMetadata; spineItems: SpineItemProfile[]; karaoke: KaraokeProfile & { chapterDurationsSec: Record<string, number> }; frontMatter: FrontMatterProfile; mediaLoadRisk: MediaLoadRiskProfile; accessibility: AccessibilityProfile; daisyProfile?: DaisyProfile; drm: string; epubVersion: string | null; totalAudioFiles: number; totalXhtmlBytes: number; epubSizeBytes: number | null }
export interface Analysis { id: string; title: string; sourceType: SourceType; sourceReference: string; status: AnalysisStatus; progress: number; error: string | null; createdAt: string; completedAt: string | null; profile?: BookProfile | null }
export interface Finding { id: string; checkId: string; category: ReportCategory; severity: ReportSeverity; finding: string; location: string | null; remediation: string; details?: string[] }
export interface FindingCategorySummary { category: ReportCategory; info: number; warning: number; error: number }
export interface Page<T> { items: T[]; page: number; pageSize: number; total: number; summaries?: FindingCategorySummary[] }
export interface CreateAnalysis { title?: string; sourceType: SourceType; sourceReference: string }
export type RuntimeObservationOutcome = 'passed' | 'failed' | 'blocked';
export interface RuntimeObservationInput {
	outcome: RuntimeObservationOutcome;
	reader?: string;
	version?: string;
	location?: string;
	steps: string;
	expected?: string;
	actual: string;
}
