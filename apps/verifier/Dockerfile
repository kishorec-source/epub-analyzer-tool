FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /workspace
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.json ./
COPY apps/verifier/package.json apps/verifier/package.json
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN pnpm install --frozen-lockfile
COPY apps/verifier apps/verifier
RUN pnpm --filter @titan/verifier build
RUN pnpm --filter @titan/verifier deploy --prod /opt/verifier

FROM node:22-alpine AS runtime
RUN addgroup -S verifier && adduser -S verifier -G verifier
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY --from=build --chown=verifier:verifier /opt/verifier/ ./
COPY --from=build --chown=verifier:verifier /workspace/apps/verifier/dist ./dist
USER verifier
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD wget -qO- http://127.0.0.1:8080/health/live || exit 1
CMD ["node", "dist/server/server/index.js"]
