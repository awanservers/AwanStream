# syntax=docker/dockerfile:1
# ─── Stage 1: Install dependencies ─────────────────────────────────────────
# No compile toolchain: the only native dep (better-sqlite3) ships musl
# prebuilds for amd64+arm64, so npm ci just downloads them. Keeping
# python3/make/g++ here cost ~10s per platform for nothing.
FROM node:20-alpine AS builder

WORKDIR /app

COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --no-audit --no-fund

# ─── Stage 2: Production image ──────────────────────────────────────────────
FROM node:20-alpine

RUN --mount=type=cache,target=/var/cache/apk \
    apk add ffmpeg vnstat

WORKDIR /app

# Copy node_modules from builder (includes native better-sqlite3).
# --chown on COPY avoids a slow recursive chown over all of /app later.
COPY --from=builder --chown=node:node /app/node_modules ./node_modules

# Copy application code
COPY --chown=node:node package*.json ./
COPY --chown=node:node . .

# Build-time version arg — set by CI to the git SHA. Surfaced in the UI
# sidebar so you can verify which container is actually serving requests.
# Build with: docker build --build-arg APP_VERSION=$(git rev-parse HEAD)
ARG APP_VERSION=dev
ENV APP_VERSION=${APP_VERSION}
ENV NODE_ENV=production

# Runtime dirs owned by the built-in node user (UID 1000).
RUN mkdir -p db logs public/uploads public/uploads/thumbs \
    && chown node:node /app db logs public/uploads public/uploads/thumbs

USER node

# Default port
EXPOSE 7575

# Health check
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const http=require('http');http.get('http://localhost:7575/login',(r)=>{process.exit(r.statusCode===200?0:1)}).on('error',()=>process.exit(1))"

CMD ["node", "app.js"]
