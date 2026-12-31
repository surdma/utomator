# syntax=docker/dockerfile:1.7

FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable pnpm

FROM base AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/backend/package.json ./apps/backend/package.json
COPY apps/frontend/package.json ./apps/frontend/package.json
RUN pnpm install --frozen-lockfile --filter @utomator/backend...

FROM deps AS builder
WORKDIR /app
COPY apps/backend ./apps/backend
RUN pnpm --filter @utomator/backend build

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV UTOMATOR_BIND_HOST=0.0.0.0
ENV UTOMATOR_PORT=3101
ENV UTOMATOR_DOCKER_INTERNAL=true

RUN groupadd --system --gid 1001 utomator \
  && useradd --system --uid 1001 --gid utomator --create-home utomator \
  && mkdir -p /app/apps/backend/.runtime \
  && chown -R utomator:utomator /app

COPY --from=builder --chown=utomator:utomator /app/node_modules ./node_modules
COPY --from=builder --chown=utomator:utomator /app/apps/backend/node_modules ./apps/backend/node_modules
COPY --from=builder --chown=utomator:utomator /app/apps/backend/package.json ./apps/backend/package.json
COPY --from=builder --chown=utomator:utomator /app/apps/backend/dist ./apps/backend/dist
COPY --from=builder --chown=utomator:utomator /app/apps/backend/growth ./apps/backend/growth
COPY --from=builder --chown=utomator:utomator /app/apps/backend/crafts ./apps/backend/crafts

WORKDIR /app/apps/backend
USER utomator
EXPOSE 3101

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3101/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server.js"]
