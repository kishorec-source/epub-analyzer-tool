# Titan EPUB Verifier — Workspace Instructions

- [x] Clarify Project Requirements — React/TypeScript, Node/TypeScript, PostgreSQL, generic OIDC, AWS ECS/RDS, LCP secrets in AWS Secrets Manager/KMS.
- [x] Scaffold the Project — pnpm monorepo with `web` and `api` apps.
- [ ] Customize the Project — implement ingestion, analysis, RBAC, persistence, reports, and AWS integration boundaries.
- [ ] Compile the Project — install dependencies and run type checks/tests.
- [ ] Create and Run Task — add and validate development tasks.
- [ ] Launch the Project — launch only after user confirmation.
- [x] Ensure Documentation is Complete — maintain `README.md` and workspace instructions.

## Architecture rules

- Never return, log, or persist LCP keys, passphrases, Reader API bearer tokens, or OIDC secrets outside AWS Secrets Manager/KMS.
- Keep all decryption and secret retrieval in the backend. Browser code receives only safe metadata and report data.
- Treat uploaded and downloaded EPUB content as untrusted. Limit sizes, detect ZIP bombs, avoid path traversal, and execute no EPUB scripts outside sandboxed Chromium.
- Every API authorization decision must be enforced server-side by role and permission.
- Full proprietary LCP decryption and external Reader API contracts are integration boundaries until validated; use explicit adapters and typed interfaces.
- Persist normalized findings by analysis, book, check, severity, file, location, message, and suggested fix.

## Validation

- Run `pnpm typecheck` and `pnpm test` before considering a change complete.
- Do not claim complete TTR-520 compliance until all checks and runtime/theme tests have evidence-backed implementations.
