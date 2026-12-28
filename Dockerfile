# Cherry Studio Web production image.
# Multi-stage Dockerfile without an external frontend image (`# syntax=...`) so it also builds
# behind registry mirrors that only proxy Docker Hub images.
# Build with the same libc (Debian bookworm slim) in build and runtime stages so native
# dependencies (@napi-rs/canvas) resolve to the matching linux-x64-gnu prebuilt binary.

FROM node:22-bookworm-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
# Keep the build stages' V8 heap bounded on small hosts (runtime stage sets its own NODE_OPTIONS).
ENV NODE_OPTIONS="--max-old-space-size=1024"
RUN npm install -g pnpm@11.9.0
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

FROM deps AS build
COPY . .
RUN pnpm build && node scripts/build-server.mjs

FROM deps AS prod-deps
# Remove devDependencies (vite, typescript, tailwind, concurrently, ...) from the runtime tree.
RUN pnpm prune --prod

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
# Optional Debian mirror for the runtime packages (useful on hosts where deb.debian.org is slow).
ARG APT_MIRROR=deb.debian.org

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    CHERRY_WEB_DATA_DIR=/data \
    NODE_OPTIONS=--max-old-space-size=768

# Runtime libraries for @napi-rs/canvas (PDF rasterization / OCR) and a basic font set.
RUN if [ "$APT_MIRROR" != "deb.debian.org" ]; then \
      grep -rl 'deb.debian.org' /etc/apt 2>/dev/null | xargs -r sed -i "s|deb.debian.org|$APT_MIRROR|g"; \
    fi \
    && apt-get update \
    && apt-get install -y --no-install-recommends libstdc++6 ca-certificates fontconfig fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
COPY --from=build /app/server ./server
COPY --from=build /app/shared ./shared
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/tsconfig.json ./tsconfig.json

RUN mkdir -p /data && chown -R node:node /app /data
USER node

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Run the precompiled bundle (plain node) instead of tsx to avoid the tsx CLI + esbuild processes.
CMD ["node", "dist-server/index.js"]