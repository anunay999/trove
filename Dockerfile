FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build
RUN npm prune --omit=dev

FROM node:22-slim AS web
WORKDIR /app/web
# CLERK_PUBLISHABLE_KEY and POSTHOG_PROJECT_TOKEN are served at runtime via
# GET /v1/config, so prebuilt images need no rebuild to configure them.
# Optional build-time fallbacks kept for existing Railway deployments passing
# legacy VITE_* service variables as build args.
ARG VITE_CLERK_PUBLISHABLE_KEY
ENV VITE_CLERK_PUBLISHABLE_KEY=$VITE_CLERK_PUBLISHABLE_KEY
ARG VITE_POSTHOG_PROJECT_TOKEN
ENV VITE_POSTHOG_PROJECT_TOKEN=$VITE_POSTHOG_PROJECT_TOKEN
# Optional PostHog source-map upload during the production build so the shipped
# JS chunks carry matching chunkId metadata and .map files are stripped before runtime.
ARG POSTHOG_CLI_API_KEY
ARG POSTHOG_CLI_PROJECT_ID
ARG POSTHOG_CLI_HOST=https://us.posthog.com
ARG RAILWAY_GIT_COMMIT_SHA
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web ./
RUN npm run build
RUN if [ -n "$POSTHOG_CLI_API_KEY" ] && [ -n "$POSTHOG_CLI_PROJECT_ID" ]; then \
      set -- --directory ./dist --release-name trove-web --delete-after; \
      if [ -n "$RAILWAY_GIT_COMMIT_SHA" ]; then \
        set -- "$@" --release-version "$RAILWAY_GIT_COMMIT_SHA"; \
      fi; \
      POSTHOG_CLI_API_KEY="$POSTHOG_CLI_API_KEY" \
      POSTHOG_CLI_PROJECT_ID="$POSTHOG_CLI_PROJECT_ID" \
      npx --yes @posthog/cli@0.20.2 --host "$POSTHOG_CLI_HOST" sourcemap process "$@"; \
    else \
      find ./dist -name '*.map' -delete; \
    fi

FROM node:22-slim AS runtime
LABEL org.opencontainers.image.source="https://github.com/anunay999/trove" \
      org.opencontainers.image.description="Living bitemporal memory graph for AI agents over MCP and HTTP" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=web --chown=node:node /app/web/dist ./web/dist
COPY --chown=node:node package.json ./
COPY --chown=node:node db ./db
# Served at /skills.md and as MCP prompts; see src/skills.ts.
COPY --chown=node:node skills ./skills
RUN chown node:node /app
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# Run node directly rather than via `npm run start:container`. Going through npm
# put four processes between the container and the server
# (npm -> sh -> npm -> sh -> node, ~88 MB of wrappers) and, worse, left npm as
# PID 1: SIGTERM stopped at the wrapper, so the server's own handler never ran
# and the job worker never shut down cleanly. `exec` hands node PID 1 once
# migrations succeed.
CMD ["sh", "-c", "node dist/scripts/applyMigrations.js && exec node dist/src/server.js"]
