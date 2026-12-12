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
# Vite inlines this at build time; Railway passes service variables as build args.
ARG VITE_CLERK_PUBLISHABLE_KEY
ENV VITE_CLERK_PUBLISHABLE_KEY=$VITE_CLERK_PUBLISHABLE_KEY
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web ./
RUN npm run build

FROM node:22-slim AS runtime
LABEL org.opencontainers.image.source="https://github.com/anunay999/trove" \
      org.opencontainers.image.description="Living bitemporal memory graph for AI agents over MCP and HTTP" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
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
