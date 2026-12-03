# Titan EPUB Verifier

![alt text](image.png)

![alt text](image-1.png)

![alt text](image-3.png)

![alt text](image-2.png)

pnpm monorepo for EPUB verification experiments and the production-oriented verifier application.

## Applications

- `apps/verifier` — React/Vite frontend plus Express TypeScript API/worker with PostgreSQL, OIDC/RBAC, secure source ingestion, report pagination/export, and AWS deployment assets.
- `apps/web` and `apps/api` — existing applications retained as-is.

## Start the verifier locally

```sh
pnpm install
docker compose up -d postgres
cp apps/verifier/.env.example apps/verifier/.env
pnpm dev:verifier
```

The UI runs at `http://localhost:5174`; the API runs at `http://localhost:4001`.

See [`apps/verifier/README.md`](apps/verifier/README.md) for the architecture, OIDC setup, API, MVP boundaries, and ECS/RDS deployment guidance.

## Validation

```sh
pnpm typecheck
pnpm test
pnpm build
```

## Workspace rules

See [`.github/copilot-instructions.md`](.github/copilot-instructions.md). In particular, LCP and OIDC secrets remain backend-only in AWS Secrets Manager/KMS, and TTR-520 compliance requires evidence-backed checks.

## ============================== Run the app locally ==============================

# 1. Prerequisites: Node 22+, pnpm 10, and Docker Desktop running

node -v
corepack enable # or: npm i -g pnpm@10

# 2. Install dependencies

pnpm install

# 3. Start PostgreSQL in Docker

docker compose up -d postgres
docker compose ps # postgres should show "healthy"

# 4. Create your local config and point book sources at the fixtures folder

cp apps/verifier/.env.example apps/verifier/.env
perl -pi -e "s|^BOOK_SOURCE_ROOT=.*|BOOK_SOURCE_ROOT=$PWD/apps/verifier/fixtures|" apps/verifier/.env

# 5. Create the database schema

pnpm --filter @titan/verifier migrate

# 6. Check settings (some are expected to be missing until we get customer credentials)

pnpm --filter @titan/verifier config:check

# 7. Start the app

pnpm dev:verifier
