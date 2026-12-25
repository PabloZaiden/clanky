# Build stage
FROM oven/bun:1 AS builder

WORKDIR /clanky
ARG TARGETARCH

# Keep dependency installation cacheable when application source changes.
COPY package.json bun.lock bunfig.toml ./

RUN bun install --frozen-lockfile --cache-dir=/tmp/bun-cache && rm -rf /tmp/bun-cache

# Copy only the files needed to build the standalone binary.
COPY tsconfig.json ./
COPY src ./src
COPY assets/privacy ./assets/privacy
COPY scripts/release-metadata.ts ./scripts/release-metadata.ts
COPY .github/release-metadata.json ./.github/release-metadata.json

# The CI version is resolved outside the image build so package changes do not
# invalidate the dependency layer on every image build.
ARG CLANKY_VERSION=0.0.0-development
ARG CLANKY_REVISION=

# Set the build version and build the standalone product binary in one layer.
RUN CLANKY_VERSION="$CLANKY_VERSION" bun -e 'const version = process.env["CLANKY_VERSION"]; if (!version) throw new Error("CLANKY_VERSION is required"); const path = "package.json"; const packageJson = await Bun.file(path).json(); packageJson.version = version; await Bun.write(path, `${JSON.stringify(packageJson, null, 2)}\n`);' && \
    BUN_TARGET="$(bun scripts/release-metadata.ts docker-bun-target "$TARGETARCH")" && \
    CLANKY_REVISION="$CLANKY_REVISION" bun src/build.ts --target="$BUN_TARGET" && \
    mv "dist/clanky-${BUN_TARGET#bun-}" /tmp/clanky && \
    rm -rf dist

# Shared production stage - minimal image
FROM debian:trixie-slim AS runtime

WORKDIR /app

# Install required packages:
# - ca-certificates: for HTTPS requests
# - curl: for HEALTHCHECK
# - tini: init process for proper signal handling (Ctrl+C works)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    tini \
    openssh-client \
  && rm -rf /var/lib/apt/lists/*

# Create data directory
RUN mkdir -p /app/data

# Copy the standalone product binary from builder
COPY --from=builder /tmp/clanky /app/clanky

# Set environment variables
ENV NODE_ENV=production
# Optional runtime controls:
# - CLANKY_HOST limits which interfaces Bun listens on (default: 127.0.0.1; set to 0.0.0.0 for all interfaces)
ENV CLANKY_PORT=8080
# Override the default 127.0.0.1 so the container is reachable from outside
ENV CLANKY_HOST=0.0.0.0
ENV CLANKY_DATA_DIR=/app/data
# The production image is intended to run behind a reverse proxy that
# sanitizes and overwrites the configured X-Forwarded-* headers.
ENV CLANKY_TRUST_PROXY=true
ENV CLANKY_TRUST_PROXY_HEADERS=proto,host,prefix
ENV CLANKY_TRUST_PROXY_CHAIN=first
ENV TERM=xterm-256color

# Expose port 8080
EXPOSE 8080

# Health check using the /api/health endpoint
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -f http://localhost:${CLANKY_PORT}/api/health || exit 1

# Use tini as init process for proper signal handling
ENTRYPOINT ["/usr/bin/tini", "--"]

# Dedicated relay image target.
FROM runtime AS relay
CMD ["/app/clanky", "relay"]

# Keep the main image as the default Dockerfile target.
FROM runtime AS server
CMD ["/app/clanky", "serve"]
