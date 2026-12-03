# Titan EPUB Verifier

Production-oriented React/Vite and Express/TypeScript application in `apps/verifier`. It is independent of the legacy `apps/web` and `apps/api` packages. The Express process serves the compiled frontend, owns database access, and runs one queue worker inside the service process.

## MVP scope

- Queue EPUB jobs from a Reader API book ID, public HTTP(S) URL, or absolute server path.
- Structural checks: mimetype, container/package document, EPUB version, required metadata, manifest resources, spine references, and navigation declaration.
- Media Overlay analysis reports the actual SMIL text-target granularity (word, sentence, phrase, paragraph, or mixed), per-granularity counts, and invalid/backward/overlapping clip timing that can contribute to audio-text boundary errors.
- DAISY architecture analysis classifies Learning Ally Pipeline Narrator and Classic Audio templates, locates front-matter boundaries, compares print page lists and their TOC/NCX href labels against raw XHTML pagebreak anchors, validates spine/SMIL references, reports karaoke-target granularity, and summarizes image, provenance, and accessibility risks. The same normalized `daisyProfile` is included in reports and CSV exports.
- PostgreSQL-backed users, OIDC transactions, sessions, analyses, and normalized findings.
- Cursor-independent report paging, analysis paging, and CSV export. CSV values are quoted and formula-prefixed fields are neutralized.
- Generic OIDC authorization-code flow with PKCE/nonce, JWKS verification, HttpOnly sessions, and bearer-token support for trusted frontends.
- Server-enforced roles: `admin`, `editor`, `support`, and `viewer`.
- AWS Secrets Manager boundaries for Reader/OIDC/LCP credentials and an explicit KMS encryption helper. Proprietary LCP decryption remains intentionally disabled until its contract and security review are supplied. Raw LCP values are never logged, persisted by this app, or sent to the browser.

This MVP does **not** claim complete TTR-520 compliance, execute EPUB scripts, or support LCP decryption. See the implementation of `analyzeEpub` before extending the check catalog.

### Audio/text synchronization diagnostic scope

The verifier statically inspects EPUB 3 Media Overlay SMIL, resolving overlay declarations from either spine `itemref` or XHTML manifest `item` entries. It reports whether overlay targets are word-only, sentence-only, or mixed and warns about malformed, non-advancing, or overlapping explicit `clipBegin`/`clipEnd` intervals. Boundary comparisons allow 10 ms of clock precision noise; timing warnings are grouped by SMIL file, with affected clips expandable in the report and included in CSV details. This can surface publication-level risks that contribute to highlights lagging or audio repeating at segment boundaries.

The verifier is not an EPUB playback engine: it cannot reproduce pause/resume clock drift, audio buffering latency, reader pagination, or page-transition state races. Those require runtime tests in the target reader with `audio.currentTime` as the playback clock, immediate resynchronization on play/pause/seek, and guarded spine/page transitions. No claim of runtime playback validation is made by these static checks.

The report also scans copyright/front-matter text found in the OPF reading-order spine and inspects its matching Media Overlay targets. Empty targets and semantic/DAISY pagebreak targets are not counted as narratable text. `KARAOKE-005` recommends skipping the copyright area during karaoke when it has no usable mapped targets despite other narration, or when a text target of at least three words is timed below 100 ms or above an estimated 300 words per minute. This is a conservative static heuristic; it does not edit the EPUB or prove that a reader will visibly flash or scroll too quickly. The report's “Copyright karaoke skip” field records the status and affected spine indices.

“Spine items before body start” means items before the EPUB's bodymatter landmark; it does not mean they have `linear="no"`. The report lists OPF `linear="no"` items separately. A reader may still choose to open at the bodymatter landmark, so actual start behavior must be confirmed in the target reader.

### Runtime playback observations

Completed reports let admins, editors, and support users record a manual playback result from the target reader: outcome, reader/version, location, reproduction steps, expected behavior, and observed behavior. These entries are labeled as tester-reported and appear in Audio & Karaoke findings and CSV exports. The verifier does not control a reader or automatically verify the reported behavior; use the suggested pause/resume checks in the report form and keep the target reader details with each result.

### DAISY analysis coverage and memory

The archive reader streams every ZIP entry to validate declared sizes while retaining at most 32 MiB of text resources and 8 MiB of image headers for analysis. DAISY image-byte and image-count metrics use ZIP directory metadata; XHTML-level metrics use retained text and the report explicitly counts XHTML resources skipped by the retention limits. This is a bounded-memory full archive scan, not a 2 MiB total-read guarantee. Raster dimensions are inspected only when an image header is retained.

Static diagnostics cover OCF mimetype placement, duplicate archive/package/document ids, required OPF metadata, manifest/spine consistency, XML well-formedness and undeclared entities, navigation targets and print page lists, media-overlay resources/timing/highlight CSS, image/layout risks, and selected accessibility metadata and semantics, including common footnote/pagebreak role mappings. TOC/raw page-number parity compares page-list or NCX labels with the number in the linked XHTML pagebreak element; unresolved targets are reported as unverified, and definite label differences produce a warning with the href and both numbers. This cannot determine pagination rendered by an individual reading system and complements, but does not replace, EPUBCheck or DAISY Ace. Complex CSS color contrast and exhaustive `epub:type`/ARIA role mapping are not inferred because reliable results require style-cascade and semantic review; use an accessibility audit for those checks.

## Local setup

Prerequisites: Node 22+, pnpm 10+, and Docker.

```sh
cp apps/verifier/.env.example apps/verifier/.env
pnpm install
docker compose up -d postgres
pnpm dev:verifier

Before using real credentials, run `pnpm --filter @titan/verifier config:check` from the repository root. It lists which settings are still missing for the configured `AUTH_MODE` and never prints values.
```

Open `http://localhost:5174`. Development identity defaults to `admin@localhost`; override it with `x-user-email` and `x-user-role` headers only in non-production requests. The API listens on `http://localhost:4001` and Vite proxies `/api` and `/auth`.

Server paths are resolved with `realpath` and must remain under `BOOK_SOURCE_ROOT`. Public downloads reject credentials, localhost/private DNS answers, redirects into private ranges, and configured byte limits. ZIP traversal names and aggregate uncompressed sizes are rejected before reading content. Archives are never extracted to disk.

## Commands

```sh
pnpm --filter @titan/verifier typecheck
pnpm --filter @titan/verifier test
pnpm --filter @titan/verifier migrate
pnpm --filter @titan/verifier build
pnpm --filter @titan/verifier start
```

Run the repository-level `pnpm typecheck` and `pnpm test` after changes.

## Database

The app applies idempotent schema migrations at startup. PostgreSQL 15+ is required for the current schema; Compose uses PostgreSQL 17. `analyses` and `findings` provide normalized report persistence with foreign keys and indexes. The initial versioned schema is in `migrations/001_initial.sql` and can be applied explicitly with `pnpm --filter @titan/verifier migrate`. Use a least-privilege migration identity for production releases.

## OIDC

Set `AUTH_MODE=oidc`, `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, and `OIDC_CALLBACK_URL`. A confidential client may store `clientSecret` in the JSON secret referenced by `OIDC_CLIENT_SECRET_ARN`. Discovery supplies authorization, token, and JWKS endpoints. The first login derives `admin` only when a role from `OIDC_ROLE_CLAIM` equals `OIDC_ADMIN_ROLE`; other users begin as `viewer`. Existing roles are retained and may be changed by an admin.

Terminate TLS at an ALB. Keep the callback URL aligned with the public ALB hostname. `/health/live` does not access dependencies; `/api/health/ready` requires authentication then checks PostgreSQL. For an unauthenticated ECS readiness probe, add an ALB-specific health endpoint with no user data if policy permits it.

## AWS ECS and RDS

1. Build with `docker build -f apps/verifier/Dockerfile .` and push the image to ECR.
2. Provision PostgreSQL RDS in private subnets, PostgreSQL TLS, encryption, backups, and Multi-AZ as required. Store the full database connection URI in Secrets Manager.
3. Replace every `REPLACE_*` value in `infra/ecs-task-definition.json`; grant the task role read access only to the named secrets and `kms:Decrypt`/`kms:Encrypt` for the designated KMS key.
4. Run at least two Fargate tasks behind an ALB. PostgreSQL row locking (`FOR UPDATE SKIP LOCKED`) prevents duplicate job claims across workers.
5. Mount an EFS or otherwise controlled read-only book volume when `server-path` ingestion is required, and set `BOOK_SOURCE_ROOT` to that mount.
6. Configure CloudWatch alarms on task health, RDS connections/storage, queue age, and failed analyses. Do not emit source contents or secret values to logs.

The included task definition is a deliberately explicit deployment template, not a claim that IAM, VPC, RDS, ALB, or DNS resources already exist.

## API summary

- `GET /api/me`
- `GET/POST /api/analyses`, `POST /api/analyses/batch`
- `POST /api/analyses/upload` (raw EPUB body, streamed and size-limited)
- `GET /api/analyses/:id`
- `GET /api/analyses/:id/findings?page=&pageSize=`
- `POST /api/analyses/:id/runtime-observations` (admin/editor/support; manual runtime test result)
- `GET /api/analyses/:id/export.csv`
- `GET /api/users`, `PATCH /api/users/:id/role` (admin)
- `GET /auth/login`, `GET /auth/callback`, `POST /auth/logout`

## Production extension checklist

- Add a dedicated migrator task for production rollout.
- Add representative EPUB samples under `fixtures/` for fixture-backed regression tests.
- Replace the in-process worker with SQS and an autoscaled worker service at higher throughput.
- Validate Reader API contracts against deployed OpenAPI and use signed/private download controls.
- Add malware scanning, canonical content hashing, retention policies, audit trails, rate limits, and organization tenancy if required.
- Implement TTR-520 checks with fixture-backed evidence and runtime/theme tests.
- Integrate the separately reviewed proprietary LCP decryptor without exposing key material.
