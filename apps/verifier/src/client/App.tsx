import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import type {
  Analysis,
  CopyrightKaraokeAssessment,
  Finding,
  Page,
  Role,
  RuntimeObservationInput,
  SourceType,
  User,
} from '../shared/contracts';
import { ApiError, api } from './api';
import './report.css';

const sourceLabels: Record<SourceType, string> = {
  'reader-api': 'Reader API',
  url: 'Public URL',
  'server-path': 'Server path',
  upload: 'Uploaded EPUB',
};
const severityClass = (severity: string) =>
  `severity severity-${severity === 'Error' ? 'critical' : severity === 'Warning' ? 'medium' : 'info'}`;
const reportCategories = [
  'Structure',
  'Navigation & Front Matter',
  'Audio & Karaoke',
  'DAISY Architecture & Pipeline',
  'Images & Performance',
  'Accessibility',
  'Security',
] as const;

export function App() {
  const [user, setUser] = useState<User>();
  const [authError, setAuthError] = useState<string>();
  const [analyses, setAnalyses] = useState<Page<Analysis>>({
    items: [],
    page: 1,
    pageSize: 12,
    total: 0,
  });
  const [selected, setSelected] = useState<Analysis>();
  const [findings, setFindings] = useState<Page<Finding>>({
    items: [],
    page: 1,
    pageSize: 20,
    total: 0,
  });
  const [busy, setBusy] = useState(false);
  const [queueRefreshing, setQueueRefreshing] = useState(false);
  const [deletingAnalysisId, setDeletingAnalysisId] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [runtimeNotice, setRuntimeNotice] = useState<string>();
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  const reportRef = useRef<HTMLElement | null>(null);
  const shouldScrollToReport = useRef(false);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const analysesRequestId = useRef(0);

  const loadAnalyses = useCallback(async (page = 1) => {
    const requestId = ++analysesRequestId.current;
    const value = await api.analyses(page);
    if (requestId === analysesRequestId.current) setAnalyses(value);
  }, []);
  useEffect(() => {
    api
      .me()
      .then(({ user }) => {
        setUser(user);
        return loadAnalyses();
      })
      .catch((error: ApiError) =>
        setAuthError(
          error.status === 401
            ? 'Sign in with your organization account to continue.'
            : error.message,
        ),
      );
  }, [loadAnalyses]);
  useEffect(() => {
    if (!user) return;
    const timer = window.setInterval(() => {
      void loadAnalyses(analyses.page).catch(() => undefined);
      if (selected)
        void api
          .analysis(selected.id)
          .then(setSelected)
          .catch(() => undefined);
    }, 4000);
    return () => clearInterval(timer);
  }, [user, analyses.page, selected, loadAnalyses]);
  useEffect(() => {
    if (!selected || !shouldScrollToReport.current) return;
    shouldScrollToReport.current = false;
    reportRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [selected]);
  const select = async (analysis: Analysis) => {
    shouldScrollToReport.current = true;
    setSelected(analysis);
    setFindings(await api.findings(analysis.id));
  };
  const uploadFile = async (file: File) => {
    setBusy(true);
    setNotice(undefined);
    try {
      const item = await api.upload(file);
      setNotice(`Queued “${item.title}”`);
      await loadAnalyses(1);
      await select(item);
    } catch (error) {
      setNotice(
        error instanceof Error ? error.message : 'Could not upload EPUB',
      );
    } finally {
      setBusy(false);
    }
  };
  const pageFindings = async (page: number) => {
    if (selected) setFindings(await api.findings(selected.id, page));
  };
  const refreshQueue = async () => {
    setQueueRefreshing(true);
    setNotice(undefined);
    try {
      await loadAnalyses(1);
      setNotice('Verification queue refreshed.');
    } catch (error) {
      setNotice(
        error instanceof Error
          ? `Could not refresh verification queue: ${error.message}`
          : 'Could not refresh verification queue.',
      );
    } finally {
      setQueueRefreshing(false);
    }
  };
  const submitRuntimeObservation = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selected) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const outcome = values.get('outcome');
    if (outcome !== 'passed' && outcome !== 'failed' && outcome !== 'blocked') {
      setRuntimeNotice('Choose a test outcome.');
      return;
    }
    const field = (name: string) => String(values.get(name) ?? '').trim();
    const observation: RuntimeObservationInput = {
      outcome,
      reader: field('reader'),
      version: field('version'),
      location: field('location'),
      steps: field('steps'),
      expected: field('expected'),
      actual: field('actual'),
    };
    setRuntimeBusy(true);
    setRuntimeNotice(undefined);
    try {
      await api.addRuntimeObservation(selected.id, observation);
      form.reset();
      try {
        setFindings(await api.findings(selected.id, 1));
        setRuntimeNotice('Runtime playback result added to the report.');
      } catch {
        setRuntimeNotice('Result saved, but the report could not be refreshed. Refresh the report to see it.');
      }
    } catch (error) {
      setRuntimeNotice(error instanceof Error ? error.message : 'Could not save runtime playback result.');
    } finally {
      setRuntimeBusy(false);
    }
  };
  const deleteAnalysis = async (analysis: Analysis) => {
    if (
      !window.confirm(
        `Delete “${analysis.title}” and its report? This cannot be undone.`,
      )
    )
      return;
    setDeletingAnalysisId(analysis.id);
    setNotice(undefined);
    try {
      await api.deleteAnalysis(analysis.id);
      setAnalyses((current) => ({
        ...current,
        items: current.items.filter((item) => item.id !== analysis.id),
        total: Math.max(0, current.total - 1),
      }));
      if (selected?.id === analysis.id) {
        setSelected(undefined);
        setFindings({ items: [], page: 1, pageSize: 20, total: 0 });
      }
      try {
        await loadAnalyses(1);
        setNotice(`Deleted “${analysis.title}”`);
      } catch (error) {
        const detail = error instanceof Error ? `: ${error.message}` : '.';
        setNotice(
          `Deleted “${analysis.title}”, but could not refresh the verification queue${detail}`,
        );
      }
    } catch (error) {
      setNotice(
        error instanceof Error ? error.message : 'Could not delete report',
      );
    } finally {
      setDeletingAnalysisId(undefined);
    }
  };

  if (!user)
    return (
      <div className="auth-screen">
        <div className="brand">
          <Logo /> Titan-Reader
        </div>
        <h1>Titan-Reader EPUB Analyzer.</h1>
        <p>{authError ?? 'Loading your verifier workspace…'}</p>
        {authError && (
          <a className="primary-button" href="/auth/login">
            Sign in with SSO
          </a>
        )}
      </div>
    );

  return (
    <div className="app-shell">
      <aside>
        <div className="brand">
          <Logo /> Titan-Reader
        </div>
        <div className="product">EPUB Verifier</div>
        <nav>
          <a className="active" href="#overview">
            Overview
          </a>
          <a href="#queue">
            Verification queue <span>{analyses.total}</span>
          </a>
          {selected && (
            <>
              <a href="#report">Report</a>
              {reportCategories.map((category) => (
                <a
                  className="nav-sub"
                  href={`#findings-${categoryAnchor(category)}`}
                  key={category}
                >
                  {category}
                </a>
              ))}
            </>
          )}
          {user.role === 'admin' && (
            <a href="#administration">Administration</a>
          )}
        </nav>
        <div className="aside-foot">
          <div className="avatar">{initials(user.name)}</div>
          <div>
            <strong>{user.name}</strong>
            <small>
              {user.role} · {user.email}
            </small>
          </div>
          {/* intentionally no unsafe logout link data */}
          <button
            className="logout"
            onClick={() => api.logout().then(() => location.assign('/'))}
          >
            ↪
          </button>
        </div>
      </aside>
      <main id="overview">
        <header>
          <div>
            <span className="eyebrow">Accessibility & conformance</span>
            <h1>Verification workspace</h1>
            <p>Inspect EPUB structure from trusted ingestion channels.</p>
          </div>
          <div className="secure-badge">
            <span /> Secure workspace
          </div>
        </header>
        <section className="stats">
          <Stat label="Reports" value={analyses.total} />
          <Stat
            label="Completed"
            value={
              analyses.items.filter((item) => item.status === 'completed')
                .length
            }
          />
          <Stat
            label="In progress"
            value={
              analyses.items.filter((item) =>
                ['queued', 'running'].includes(item.status),
              ).length
            }
          />
        </section>
        <div className="workspace-grid">
          <section className="panel queue" id="queue">
            <div className="panel-title">
              <div>
                <h2>Verification queue</h2>
                <p>Latest reports and processing status</p>
              </div>
              <div className="queue-actions">
                <input
                  ref={uploadInputRef}
                  accept=".epub,application/epub+zip"
                  hidden
                  type="file"
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = '';
                    if (file) void uploadFile(file);
                  }}
                />
                <button
                  className="primary-button"
                  disabled={busy || !['admin', 'editor'].includes(user.role)}
                  onClick={() => uploadInputRef.current?.click()}
                  type="button"
                >
                  {busy ? 'Uploading…' : 'Upload EPUB'}
                </button>
                <button
                  className="secondary"
                  disabled={queueRefreshing || Boolean(deletingAnalysisId)}
                  onClick={() => void refreshQueue()}
                  type="button"
                >
                  {queueRefreshing ? 'Refreshing…' : 'Refresh'}
                </button>
              </div>
            </div>
            {notice && <div className="notice">{notice}</div>}
            <div className="analysis-list">
              {analyses.items.map((item) => (
                <div
                  className={`analysis-row ${selected?.id === item.id ? 'selected' : ''}`}
                  key={item.id}
                >
                  <button
                    className="analysis-row-open"
                    onClick={() => void select(item)}
                    type="button"
                  >
                    <span className="book-icon">E</span>
                    <span className="analysis-meta">
                      <strong>{item.title}</strong>
                      <small>
                        {sourceLabels[item.sourceType]} ·{' '}
                        {formatDate(item.createdAt)}
                      </small>
                      <span className="progress">
                        <span style={{ width: `${item.progress}%` }} />
                      </span>
                    </span>
                  </button>
                  <span className={`status status-${item.status}`}>
                    {item.status}
                  </span>
                  {user.role === 'admin' && (
                    <button
                      aria-label={`Delete ${item.title}`}
                      className="analysis-delete"
                      disabled={
                        item.status === 'running' ||
                        queueRefreshing ||
                        Boolean(deletingAnalysisId)
                      }
                      onClick={() => void deleteAnalysis(item)}
                      title={
                        item.status === 'running'
                          ? 'Cannot delete a running analysis'
                          : 'Delete report'
                      }
                      type="button"
                    >
                        {deletingAnalysisId === item.id ? 'Deleting…' : 'Delete'}
                    </button>
                  )}
                </div>
              ))}
            </div>
            {!analyses.items.length && (
              <Empty
                title="No analyses yet"
                message="Submit a trusted source to begin structural verification."
              />
            )}
            <Pagination
              page={analyses.page}
              pageSize={analyses.pageSize}
              total={analyses.total}
              onPage={(page) => void loadAnalyses(page)}
            />
          </section>
          <section className="panel submit" id="new-verification">
            <div className="panel-title">
              <div>
                <h2>New verification</h2>
                <p>Queue a single EPUB for analysis</p>
              </div>
            </div>
            <AnalysisForm
              disabled={busy || !['admin', 'editor'].includes(user.role)}
              onSubmit={async (input) => {
                setBusy(true);
                setNotice(undefined);
                try {
                  const item = await api.create(input);
                  setNotice(`Queued “${item.title}”`);
                  await loadAnalyses(1);
                  await select(item);
                } catch (error) {
                  setNotice(
                    error instanceof Error
                      ? error.message
                      : 'Could not queue analysis',
                  );
                } finally {
                  setBusy(false);
                }
              }}
            />
            <div className="boundary-note">
              <strong>Security boundary</strong>
              <span>
                Public URLs are validated against private network ranges. Server
                paths are confined to the configured source root. LCP secrets
                never reach the browser.
              </span>
            </div>
          </section>
        </div>
        {selected && (
          <section className="panel report" id="report" ref={reportRef}>
            <div className="panel-title">
              <div>
                <span className="eyebrow">Report</span>
                <h2>{selected.title}</h2>
                <p className="epub-identification">
                  <span>
                    <strong>EPUB file</strong> {sourceFileName(selected)}
                  </span>
                  {selected.profile?.metadata.title && (
                    <span>
                      <strong>Book title</strong>{' '}
                      {selected.profile.metadata.title}
                    </span>
                  )}
                </p>
                <p>
                  {selected.sourceType} · {selected.status}
                  {selected.error ? ` · ${selected.error}` : ''}
                </p>
              </div>
              <a
                className="secondary"
                href={`/api/analyses/${selected.id}/export.csv`}
                download
              >
                Export CSV
              </a>
            </div>
            {selected.profile && (
              <section className="report-profile" aria-label="Book profile">
                <div className="book-summary">
                  <section>
                    <h3>Interest information</h3>
                    <ProfileFields
                      fields={[
                        [
                          'Author',
                          selected.profile.metadata.creator?.join(', ') || null,
                        ],
                        [
                          'Genre',
                          selected.profile.metadata.genre?.join(', ') || null,
                        ],
                        ['Language', selected.profile.metadata.language],
                        [
                          'Format',
                          selected.profile.metadata.formats?.join(', ') ||
                            'EPUB',
                        ],
                        [
                          'Subject',
                          selected.profile.metadata.subjects?.join(', ') ||
                            null,
                        ],
                        [
                          'Number of pages',
                          selected.profile.metadata.pageCount,
                        ],
                        [
                          'Length of narration',
                          formatDuration(
                            selected.profile.karaoke.totalDurationSec,
                          ),
                        ],
                        [
                          'Reading level',
                          selected.profile.metadata.readingLevel,
                        ],
                      ]}
                    />
                  </section>
                  <section>
                    <h3>Book detail</h3>
                    <ProfileFields
                      fields={[
                        [
                          'Copyright year',
                          selected.profile.metadata.copyrightYear,
                        ],
                        ['ISBN', selected.profile.metadata.isbn],
                        ['Publisher', selected.profile.metadata.publisher],
                        [
                          'EPUB size',
                          formatByteSize(selected.profile.epubSizeBytes),
                        ],
                        ['Pending requests', 'Unavailable from EPUB metadata'],
                      ]}
                    />
                  </section>
                </div>
                <h3 id="report-structure">Book metadata and structure</h3>
                <ProfileFields
                  fields={[
                    ['Book ID', selected.profile.bookId],
                    ['EPUB version', selected.profile.epubVersion],
                    ['Pipeline', selected.profile.pipeline],
                    ['Layout', selected.profile.layout],
                    ['Title', selected.profile.metadata.title],
                    ['Identifier', selected.profile.metadata.identifier],
                    ['Language', selected.profile.metadata.language],
                    ['Creator', selected.profile.metadata.creator.join(', ')],
                    ['Publisher', selected.profile.metadata.publisher],
                    ['Date', selected.profile.metadata.date],
                    ['DRM', selected.profile.drm],
                  ]}
                />
                {selected.profile.daisyProfile && (
                  <>
                    <h3 id="report-daisy">DAISY architecture and pipeline</h3>
                    <ProfileFields
                      fields={[
                        ['Generation', selected.profile.daisyProfile.generation],
                        ['Producer', selected.profile.daisyProfile.producer],
                        ['Fingerprint confidence', selected.profile.daisyProfile.generationConfidence],
                        ['Matched fingerprints', selected.profile.daisyProfile.matchedFingerprints.join(', ') || 'None'],
                        ['Content root', selected.profile.daisyProfile.contentRoot],
                        ['Chapter XHTML/SMIL pairs', selected.profile.daisyProfile.chapterPairCount],
                        ['Missing chapter pairs', selected.profile.daisyProfile.missingChapterPairs.join(', ') || 'None'],
                        ['Classic Audio semantic pairs', selected.profile.daisyProfile.classicAudio.semanticPairCount],
                        ['Classic stylesheet / placeholder', `${selected.profile.daisyProfile.classicAudio.hasClassicAudioStylesheet ? 'present' : 'missing'} / ${selected.profile.daisyProfile.classicAudio.hasPlaceholderImage ? 'present' : 'missing'}`],
                        ['Cover image', selected.profile.daisyProfile.coverImageHref],
                        ['Sequential interior images', selected.profile.daisyProfile.sequentialInteriorImageCount],
                        ['Missing interior image numbers', selected.profile.daisyProfile.missingInteriorImageNumbers.join(', ') || 'None'],
                        ['Front-matter pattern', selected.profile.daisyProfile.frontMatter.frontMatterType],
                        ['DAISY body start', `${selected.profile.daisyProfile.frontMatter.bodyStartHref ?? '—'}${selected.profile.daisyProfile.frontMatter.bodyStartFragment ? `#${selected.profile.daisyProfile.frontMatter.bodyStartFragment}` : ''}`],
                        ['Spine items before body start', selected.profile.daisyProfile.frontMatter.skippedSpineIndices.join(', ') || 'None'],
                        ['OPF linear="no" spine indices', selected.profile.daisyProfile.frontMatter.nonLinearSpineIndices.join(', ') || 'None'],
                        ['Front-matter landmarks', Object.entries(selected.profile.daisyProfile.frontMatter.landmarks).filter(([, href]) => href).map(([type, href]) => `${type}: ${href}`).join('; ') || 'None'],
                        ['Print page breaks', `${selected.profile.daisyProfile.pageBreaks.total} (${selected.profile.daisyProfile.pageBreaks.firstPageNumber ?? '—'}–${selected.profile.daisyProfile.pageBreaks.lastPageNumber ?? '—'}); front ${selected.profile.daisyProfile.pageBreaks.frontMatterCount}, body ${selected.profile.daisyProfile.pageBreaks.bodyMatterCount}`],
                        ['Page-list parity', selected.profile.daisyProfile.pageBreaks.pageListMismatch ? 'Mismatch' : 'In sync or not present'],
                        ['TOC/raw page numbering', selected.profile.daisyProfile.pageBreaks.pageNumberMapping
                          ? selected.profile.daisyProfile.pageBreaks.pageNumberMapping.status === 'in-sync'
                            ? `In sync (${selected.profile.daisyProfile.pageBreaks.pageNumberMapping.comparedCount}/${selected.profile.daisyProfile.pageBreaks.pageNumberMapping.entryCount} entries)`
                            : selected.profile.daisyProfile.pageBreaks.pageNumberMapping.status === 'mismatch'
                              ? `Mismatch (${selected.profile.daisyProfile.pageBreaks.pageNumberMapping.mismatchCount} of ${selected.profile.daisyProfile.pageBreaks.pageNumberMapping.comparedCount} compared entries)`
                              : selected.profile.daisyProfile.pageBreaks.pageNumberMapping.status === 'unverified'
                                ? `Unverified (${selected.profile.daisyProfile.pageBreaks.pageNumberMapping.unverifiedCount} entry/entries could not be checked)`
                                : 'No page-list mapping'
                          : 'Not evaluated by this analyzer version.'],
                        ['Page-number mismatch hrefs', selected.profile.daisyProfile.pageBreaks.pageNumberMapping
                          ? selected.profile.daisyProfile.pageBreaks.pageNumberMapping.issues
                            .filter((issue) => issue.status === 'mismatch')
                            .slice(0, 20)
                            .map((issue) => `${issue.source} ${issue.href}: TOC ${issue.tocPageNumber} -> raw ${issue.rawPageNumber}`)
                            .join('; ') || 'None'
                          : 'Not evaluated by this analyzer version.'],
                        ['Spine items with SMIL', `${selected.profile.daisyProfile.karaoke.spineItemsWithOverlay}/${selected.profile.daisyProfile.karaoke.spineItemsTotal}`],
                        ['SMIL durations', Object.entries(selected.profile.daisyProfile.karaoke.chapterDurationsSec).map(([href, seconds]) => `${href}: ${seconds.toFixed(2)} sec`).join('; ') || 'None'],
                        ['Uninspected SMIL files', selected.profile.daisyProfile.karaoke.smilFilesSkipped],
                        ['DAISY highlight granularity', selected.profile.daisyProfile.karaoke.granularity],
                        ['DAISY target counts', `Word ${selected.profile.daisyProfile.karaoke.granularityCounts.word}; Sentence ${selected.profile.daisyProfile.karaoke.granularityCounts.sentence}; Phrase ${selected.profile.daisyProfile.karaoke.granularityCounts.phrase}; Paragraph ${selected.profile.daisyProfile.karaoke.granularityCounts.paragraph}`],
                        ['Missing / broken overlay resources', `${selected.profile.daisyProfile.karaoke.missingSmilHrefs.length} SMIL files; ${selected.profile.daisyProfile.karaoke.brokenTextReferences} text targets; ${selected.profile.daisyProfile.karaoke.missingAudioReferences} audio files`],
                        ['Invalid SMIL clip intervals', selected.profile.daisyProfile.karaoke.invalidClipIntervals],
                        ['SMIL skippable structures', Object.entries(selected.profile.daisyProfile.karaoke.skippableTypes).filter(([, count]) => count > 0).map(([type, count]) => `${type}: ${count}`).join('; ') || 'None'],
                        ['Image load classification', selected.profile.daisyProfile.imageLoadRisk.classification],
                        ['Images / max per spine', `${selected.profile.daisyProfile.imageLoadRisk.totalImages} / ${selected.profile.daisyProfile.imageLoadRisk.maxImagesPerSpine}`],
                        ['Image bytes / XHTML bytes', `${selected.profile.daisyProfile.imageLoadRisk.totalImageBytes} / ${selected.profile.daisyProfile.imageLoadRisk.uncompressedXhtmlBytes}`],
                        ['Oversized / dimension-inspected images', `${selected.profile.daisyProfile.imageLoadRisk.oversizedImageCount} / ${selected.profile.daisyProfile.imageLoadRisk.imageDimensionsInspected}`],
                        ['Image wrappers', `imggroup ${selected.profile.daisyProfile.imageLoadRisk.imggroupCount}; figure ${selected.profile.daisyProfile.imageLoadRisk.figureCount}; SVG image ${selected.profile.daisyProfile.imageLoadRisk.svgImageCount}`],
                        ['Image remediation', selected.profile.daisyProfile.imageLoadRisk.recommendations.join(' ') || 'None'],
                        ['XHTML inspection coverage', `${selected.profile.daisyProfile.analysisCoverage.xhtmlFilesRead} read; ${selected.profile.daisyProfile.analysisCoverage.xhtmlFilesSkipped} skipped`],
                        ['Provenance metadata', [
                          ...selected.profile.daisyProfile.provenanceMeta.dtbSourcePublisher,
                          ...selected.profile.daisyProfile.provenanceMeta.dtbSourceDate,
                          ...selected.profile.daisyProfile.provenanceMeta.dtbRevisionDate,
                          ...selected.profile.daisyProfile.provenanceMeta.rfbdDumpVersion,
                          ...selected.profile.daisyProfile.provenanceMeta.rfbdDumpDate,
                          ...selected.profile.daisyProfile.provenanceMeta.trackSupplier,
                          ...selected.profile.daisyProfile.provenanceMeta.trackGuidelines,
                        ].join(', ') || 'None'],
                        ['Accessibility metadata', [
                          ...selected.profile.daisyProfile.provenanceMeta.schemaAccessMode,
                          ...selected.profile.daisyProfile.provenanceMeta.schemaAccessModeSufficient,
                          ...selected.profile.daisyProfile.provenanceMeta.schemaAccessibilityFeature,
                          ...selected.profile.daisyProfile.provenanceMeta.schemaAccessibilityHazard,
                          ...selected.profile.daisyProfile.provenanceMeta.schemaAccessibilitySummary,
                        ].join(', ') || 'None'],
                        ['Producer notes / image alt coverage', `${selected.profile.daisyProfile.provenanceMeta.prodnoteCount} / ${selected.profile.daisyProfile.provenanceMeta.imageAltCoveragePercent}%`],
                        ['Headings / language files', `${Object.entries(selected.profile.daisyProfile.provenanceMeta.headingCounts).map(([tag, count]) => `${tag} ${count}`).join(', ')}; xml:lang ${selected.profile.daisyProfile.provenanceMeta.xhtmlFilesWithXmlLang} present, ${selected.profile.daisyProfile.provenanceMeta.xhtmlFilesWithoutXmlLang} missing`],
                      ]}
                    />
                  </>
                )}
                <h3 id="report-navigation">Front matter and navigation</h3>
                <ProfileFields
                  fields={[
                    [
                      'Copyright placement',
                      selected.profile.frontMatter.copyrightPlacement,
                    ],
                    [
                      'Copyright karaoke skip',
                      formatCopyrightKaraoke(selected.profile.frontMatter.copyrightKaraoke),
                    ],
                    [
                      'Spine items before body start',
                      selected.profile.frontMatter.skippedSpineIndices.join(
                        ', ',
                      ) || 'None',
                    ],
                    [
                      'OPF linear="no" spine indices',
                      selected.profile.spineItems
                        .filter((item) => !item.linear)
                        .map((item) => item.index)
                        .join(', ') || 'None',
                    ],
                    ['Body start', selected.profile.frontMatter.bodyStartHref],
                    [
                      'Body start fragment',
                      selected.profile.frontMatter.bodyStartFragment,
                    ],
                    [
                      'Bodymatter landmark',
                      selected.profile.frontMatter.hasBodymatterLandmark
                        ? 'Present'
                        : 'Missing',
                    ],
                    [
                      'Copyright landmark',
                      selected.profile.frontMatter.hasCopyrightLandmark
                        ? 'Present'
                        : 'Missing',
                    ],
                    [
                      'Print page list',
                      selected.profile.frontMatter.hasPageList
                        ? 'Present'
                        : 'Missing',
                    ],
                    [
                      'TOC spine coverage',
                      `${selected.profile.frontMatter.tocCoveragePercent}%`,
                    ],
                  ]}
                />
                <h3 id="report-audio">Audio and karaoke</h3>
                <ProfileFields
                  fields={[
                    [
                      'Media overlays',
                      selected.profile.karaoke.hasMediaOverlays
                        ? 'Present'
                        : 'None',
                    ],
                    [
                      'Highlight granularity',
                      selected.profile.karaoke.granularity,
                    ],
                    [
                      'Highlight target counts',
                      `Word ${selected.profile.karaoke.granularityCounts?.word ?? 0}; Sentence ${selected.profile.karaoke.granularityCounts?.sentence ?? 0}; Phrase ${selected.profile.karaoke.granularityCounts?.phrase ?? 0}; Paragraph ${selected.profile.karaoke.granularityCounts?.paragraph ?? 0}`,
                    ],
                    [
                      'SMIL timing boundary issues',
                      selected.profile.karaoke.timingIssues ?? 0,
                    ],
                    [
                      'Spine overlay coverage',
                      `${selected.profile.karaoke.coveragePercent}%`,
                    ],
                    [
                      'Total duration',
                      `${selected.profile.karaoke.totalDurationSec.toFixed(2)} sec`,
                    ],
                    ['Audio files', selected.profile.totalAudioFiles],
                    [
                      'Broken SMIL references',
                      selected.profile.karaoke.brokenSmilRefs,
                    ],
                    [
                      'Chapter durations',
                      Object.entries(
                        selected.profile.karaoke.chapterDurationsSec,
                      )
                        .map(
                          ([href, seconds]) =>
                            `${href}: ${seconds.toFixed(2)} sec`,
                        )
                        .join('; ') || 'None',
                    ],
                  ]}
                />
                <h3 id="report-images">Images and media load risk</h3>
                <ProfileFields
                  fields={[
                    ['Risk severity', selected.profile.mediaLoadRisk.severity],
                    [
                      'Total images',
                      selected.profile.mediaLoadRisk.totalImages,
                    ],
                    [
                      'Maximum images per spine item',
                      selected.profile.mediaLoadRisk.maxImagesPerSpine,
                    ],
                    [
                      'Images missing dimensions',
                      selected.profile.mediaLoadRisk.missingImgDimensions,
                    ],
                    [
                      'Streamed resources recommended',
                      selected.profile.mediaLoadRisk.requiresStreamedResources
                        ? 'Yes'
                        : 'No',
                    ],
                    [
                      'Total XHTML size',
                      `${(selected.profile.totalXhtmlBytes / 1024).toFixed(1)} KB`,
                    ],
                  ]}
                />
                <h3 id="report-accessibility">Accessibility metadata</h3>
                <ProfileFields
                  fields={[
                    [
                      'Access mode',
                      selected.profile.accessibility.accessMode.join(', '),
                    ],
                    [
                      'Access mode sufficient',
                      selected.profile.accessibility.accessModeSufficient.join(
                        ', ',
                      ),
                    ],
                    [
                      'Accessibility features',
                      selected.profile.accessibility.accessibilityFeature.join(
                        ', ',
                      ),
                    ],
                    [
                      'Accessibility hazards',
                      selected.profile.accessibility.accessibilityHazard.join(
                        ', ',
                      ),
                    ],
                    [
                      'Accessibility summary',
                      selected.profile.accessibility.accessibilitySummary,
                    ],
                  ]}
                />
                <h3 id="report-spine">Spine and XHTML resources</h3>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Index</th>
                        <th>Item</th>
                        <th>Linear</th>
                        <th>Media overlay</th>
                        <th>Images</th>
                        <th>XHTML size</th>
                        <th>Audio duration</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selected.profile.spineItems.map((item) => (
                        <tr key={`${item.index}-${item.id}`}>
                          <td>{item.index}</td>
                          <td>{item.href || item.id}</td>
                          <td>{item.linear ? 'Yes' : 'No'}</td>
                          <td>{item.mediaOverlayHref ?? '—'}</td>
                          <td>{item.imageCount}</td>
                          <td>{(item.xhtmlBytes / 1024).toFixed(1)} KB</td>
                          <td>
                            {item.audioDurationSec === null
                              ? '—'
                              : `${item.audioDurationSec.toFixed(2)} sec`}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
            <div
              className="report-categories"
              aria-label="Findings by category"
            >
              {reportCategories.map((category) => {
                const summary = findings.summaries?.find(
                  (item) => item.category === category,
                );
                return (
                  <div
                    className="category-summary"
                    id={`findings-${categoryAnchor(category)}`}
                    key={category}
                  >
                    <strong>{category}</strong>
                    <span>
                      <i className="count-info">{summary?.info ?? 0}</i> Info
                    </span>
                    <span>
                      <i className="count-warning">{summary?.warning ?? 0}</i>{' '}
                      Warning
                    </span>
                    <span>
                      <i className="count-error">{summary?.error ?? 0}</i> Error
                    </span>
                  </div>
                );
              })}
            </div>
            {selected.status === 'completed' && user.role !== 'viewer' && (
              <RuntimeObservationForm
                busy={runtimeBusy}
                notice={runtimeNotice}
                onSubmit={submitRuntimeObservation}
              />
            )}
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Check</th>
                    <th>Severity</th>
                    <th>Finding</th>
                    <th>Location</th>
                  </tr>
                </thead>
                {reportCategories.map((category) => {
                  const categoryFindings = findings.items.filter(
                    (item) => item.category === category,
                  );
                  if (!categoryFindings.length) return null;
                  return (
                    <tbody key={category}>
                      <tr className="category-heading">
                        <th colSpan={4}>{category}</th>
                      </tr>
                      {categoryFindings.map((finding) => (
                        <tr key={finding.id}>
                          <td>
                            <strong>{finding.checkId}</strong>
                          </td>
                          <td>
                            <span className={severityClass(finding.severity)}>
                              {finding.severity}
                            </span>
                          </td>
                          <td>
                            {finding.finding}
                            {finding.details?.length ? (
                              <details className="finding-details">
                                <summary>{finding.details.length} detail(s)</summary>
                                <ul>
                                  {finding.details.map((detail, index) => (
                                    <li key={`${finding.id}-detail-${index}`}>{detail}</li>
                                  ))}
                                </ul>
                              </details>
                            ) : null}
                            <small>{finding.remediation}</small>
                          </td>
                          <td>{finding.location ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  );
                })}
              </table>
              {!findings.items.length && (
                <Empty
                  title={
                    selected.status === 'completed'
                      ? 'No findings'
                      : 'Report is not ready'
                  }
                  message={
                    selected.status === 'completed'
                      ? 'This file produced no structural findings.'
                      : 'The worker will populate this report after ingestion.'
                  }
                />
              )}
            </div>
            <Pagination
              page={findings.page}
              pageSize={findings.pageSize}
              total={findings.total}
              onPage={(page) => void pageFindings(page)}
            />
          </section>
        )}
        {user.role === 'admin' && <AdminPanel />}
      </main>
    </div>
  );
}

function RuntimeObservationForm({
  busy,
  notice,
  onSubmit,
}: {
  busy: boolean;
  notice?: string;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  return (
    <section className="runtime-observation" aria-labelledby="runtime-observation-title">
      <h3 id="runtime-observation-title">Runtime playback test</h3>
      <p>
        Run this manually in the target reader. The verifier records results but
        does not execute audio playback.
      </p>
      <details>
        <summary>Suggested pause/resume checks</summary>
        <ol>
          <li>Start playback at the reported page and check text/audio alignment.</li>
          <li>Pause and resume at least twice, including near a page boundary.</li>
          <li>Check that playback advances and note whether direct page navigation recovers it.</li>
        </ol>
      </details>
      <form className="runtime-observation-form" onSubmit={onSubmit}>
        <label>
          Outcome
          <select defaultValue="failed" name="outcome">
            <option value="passed">Passed</option>
            <option value="failed">Failed</option>
            <option value="blocked">Blocked</option>
          </select>
        </label>
        <label>
          Reader / app
          <input maxLength={160} name="reader" placeholder="Optional if unknown" />
        </label>
        <label>
          Version
          <input maxLength={80} name="version" placeholder="Optional" />
        </label>
        <label>
          Page or location
          <input maxLength={160} name="location" placeholder="e.g. print pages 30–31" />
        </label>
        <label>
          Reproduction steps
          <textarea maxLength={2000} name="steps" required rows={3} />
        </label>
        <label>
          Expected behavior
          <textarea maxLength={1500} name="expected" rows={2} />
        </label>
        <label>
          Observed behavior
          <textarea maxLength={2000} name="actual" required rows={3} />
        </label>
        <button className="primary-button" disabled={busy} type="submit">
          {busy ? 'Saving…' : 'Add result to report'}
        </button>
      </form>
      {notice && <div className="notice" role="status">{notice}</div>}
    </section>
  );
}

function AnalysisForm({
  disabled,
  onSubmit,
}: {
  disabled: boolean;
  onSubmit: (input: {
    title?: string;
    sourceType: SourceType;
    sourceReference: string;
  }) => Promise<void>;
}) {
  const [sourceType, setSourceType] = useState<SourceType>('url');
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void onSubmit({
      title: String(data.get('title') || '').trim() || undefined,
      sourceType,
      sourceReference: String(data.get('sourceReference') || ''),
    });
    event.currentTarget.reset();
  };
  return (
    <form onSubmit={submit}>
      <label>
        Report title{' '}
        <input
          name="title"
          maxLength={240}
          placeholder="Optional descriptive title"
        />
      </label>
      <label>
        Source type
        <select
          value={sourceType}
          onChange={(event) => setSourceType(event.target.value as SourceType)}
        >
          {(['reader-api', 'url', 'server-path'] as const).map((value) => (
            <option key={value} value={value}>
              {sourceLabels[value]}
            </option>
          ))}
        </select>
      </label>
      <label>
        {sourceType === 'reader-api'
          ? 'Reader book ID'
          : sourceType === 'server-path'
            ? 'Absolute server path'
            : 'EPUB URL'}
        <input
          name="sourceReference"
          required
          maxLength={2048}
          placeholder={
            sourceType === 'reader-api'
              ? 'book-123'
              : sourceType === 'server-path'
                ? '/safe/books/title.epub'
                : 'https://public.example.com/title.epub'
          }
        />
      </label>
      <button className="primary-button full" disabled={disabled}>
        {disabled ? 'Unavailable' : 'Queue verification'}
      </button>
    </form>
  );
}
function AdminPanel() {
  const [users, setUsers] = useState<User[]>([]);
  const [error, setError] = useState<string>();
  const load = () =>
    api
      .users()
      .then(({ items }) => setUsers(items))
      .catch((value) =>
        setError(
          value instanceof Error ? value.message : 'Unable to load users',
        ),
      );
  useEffect(() => {
    void load();
  }, []);
  return (
    <section className="panel admin" id="administration">
      <div className="panel-title">
        <div>
          <span className="eyebrow">Administration</span>
          <h2>Role management</h2>
          <p>Permissions are enforced server-side for every API request.</p>
        </div>
        <button className="secondary" onClick={load}>
          Refresh
        </button>
      </div>
      {error && <div className="notice">{error}</div>}
      <div className="user-grid">
        {users.map((user) => (
          <div className="user-row" key={user.id}>
            <div>
              <strong>{user.email}</strong>
              <small>{user.name}</small>
            </div>
            <select
              value={user.role}
              onChange={(event) =>
                void api
                  .role(user.id, event.target.value as Role)
                  .then((updated) =>
                    setUsers((current) =>
                      current.map((item) =>
                        item.id === updated.id ? updated : item,
                      ),
                    ),
                  )
              }
            >
              {(['admin', 'editor', 'support', 'viewer'] as Role[]).map(
                (role) => (
                  <option key={role}>{role}</option>
                ),
              )}
            </select>
          </div>
        ))}
      </div>
    </section>
  );
}
function categoryAnchor(category: string): string {
  return category
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}
function sourceFileName(analysis: Analysis): string {
  if (analysis.sourceType === 'reader-api') return analysis.sourceReference;
  let path = analysis.sourceReference;
  try {
    if (analysis.sourceType === 'url') path = new URL(path).pathname;
    return decodeURIComponent(path.split(/[\\/]/).pop() || path);
  } catch {
    return path.split(/[\\/]/).pop() || path;
  }
}
function formatDuration(seconds: number): string | null {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainingSeconds = total % 60;
  return `${hours}h ${String(minutes).padStart(2, '0')}m ${String(remainingSeconds).padStart(2, '0')}s`;
}
function formatByteSize(bytes: number | null): string | null {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}
function Pagination({
  page,
  pageSize,
  total,
  onPage,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="pagination">
      <span>
        {total
          ? `${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)} of ${total}`
          : '0 items'}
      </span>
      <div>
        <button disabled={page <= 1} onClick={() => onPage(page - 1)}>
          ←
        </button>
        <span>
          {page} / {pages}
        </span>
        <button disabled={page >= pages} onClick={() => onPage(page + 1)}>
          →
        </button>
      </div>
    </div>
  );
}
function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="stat">
      <span>{label}</span>
      <strong>{value}</strong>
      <small>Current workspace</small>
    </div>
  );
}
function formatCopyrightKaraoke(
  assessment: CopyrightKaraokeAssessment | undefined,
): string {
  if (!assessment) return 'Not evaluated by this analyzer version.';
  const spine = assessment.spineIndices.length
    ? `spine item(s) ${assessment.spineIndices.join(', ')}`
    : 'the copyright area';
  switch (assessment.status) {
    case 'not-detected':
      return 'No copyright area detected in the reading-order spine.';
    case 'not-narrated':
      return 'No karaoke overlays found for the copyright area.';
    case 'adequate':
      return `No skip recommendation (${assessment.targetCount} mapped target(s)).`;
    case 'insufficient':
      return `Skip recommended — insufficient karaoke coverage in ${spine} (${assessment.targetCount} mapped target(s)).`;
    case 'abnormal':
      return `Skip recommended — ${assessment.rapidTargetCount}/${assessment.targetCount} target(s) are too fast${assessment.maxEstimatedWordsPerMinute === null ? '' : ` (max ~${Math.round(assessment.maxEstimatedWordsPerMinute)} words/min)`}.`;
    case 'unverified':
      return 'Unverified — one or more copyright overlays could not be inspected.';
  }
}
function ProfileFields({
  fields,
}: {
  fields: [string, string | number | null][];
}) {
  return (
    <dl className="profile-grid">
      {fields.map(([label, value]) => (
        <div className="profile-field" key={label}>
          <dt>{label}</dt>
          <dd>{value ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}
function Empty({ title, message }: { title: string; message: string }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      <span>{message}</span>
    </div>
  );
}
function Logo() {
  return (
    <span className="logo" aria-hidden="true">
      T
    </span>
  );
}
function initials(name: string) {
  return name
    .split(' ')
    .map((part) => part[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
}
function formatDate(value: string) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value));
}
