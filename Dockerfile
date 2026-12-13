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

# Build-time version args — CI sets APP_VERSION to the semver tag on
# releases (empty on main builds, package.json version is shown then) and
# APP_COMMIT to the git SHA. Surfaced in the UI sidebar.
ARG APP_VERSION=
ARG APP_COMMIT=
ENV APP_VERSION=${APP_VERSION}
ENV APP_COMMIT=${APP_COMMIT}
ENV NODE_ENV=production
ENV PORT=8080

# Runtime dirs owned by the built-in node user (UID 1000).
RUN mkdir -p db logs public/uploads public/uploads/thumbs \
    && chown node:node /app db logs public/uploads public/uploads/thumbs

USER node

# Default port (override with -e PORT=xxxx; healthcheck follows it)
EXPOSE 8080

# Health check
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const http=require('http');http.get('http://localhost:'+(process.env.PORT||8080)+'/login',(r)=>{process.exit(r.statusCode===200?0:1)}).on('error',()=>process.exit(1))"

CMD ["node", "app.js"]
