# Builds the website (apps/web). Build context is the repository root:  docker build -t arctictern-web .
# Other apps get their own Dockerfile next to their code (e.g. apps/auth/Dockerfile), with the same root context.

# ---- build stage: full toolchain, never shipped ----
FROM node:26-trixie-slim AS build
WORKDIR /repo
RUN npm install -g pnpm@10.10.0
# Manifests first, so dependency installs are cached until one of them changes
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json /repo/
COPY apps/web/package.json /repo/apps/web/
COPY apps/auth/package.json /repo/apps/auth/
COPY packages/db/package.json /repo/packages/db/
COPY packages/x509/package.json /repo/packages/x509/
# pnpm patches (patchedDependencies in package.json); the install fails without them
COPY patches /repo/patches/
RUN pnpm install --frozen-lockfile
COPY . /repo
# The web app and the workspace packages it depends on (@arctictern/db: prisma generate + tsc)
RUN pnpm --filter "@arctictern/web..." build
# A self-contained copy of the web app with only its production dependencies (workspace packages copied in)
RUN pnpm --filter @arctictern/web deploy --legacy --prod /out

# ---- runtime stage: what actually gets deployed and scanned ----
FROM node:26-trixie-slim
# Pull Debian security fixes (e.g. zlib1g) and drop the bundled npm/corepack,
# which carry their own vulnerable copies of brace-expansion/undici and aren't
# needed at runtime.
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
              /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /app
ARG SOURCE_COMMIT
ENV SOURCE_COMMIT=$SOURCE_COMMIT
ENV NODE_ENV=production
ENV TS_NODE_BASEURL=./.build
# package.json, tsconfig.json, .build/, views/, static/, webroot/, users/ and node_modules/ (incl. @arctictern/db
# with its prisma/ schema + migrations). express.static / view lookup resolve relative to the working directory.
COPY --from=build /out /app
USER node
HEALTHCHECK --interval=30s --timeout=10s --retries=3 CMD node -e "fetch('http://127.1.1.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# Apply pending database migrations before starting, when a database is configured. A failed migration stops the
# container rather than running new code against an old schema.
CMD ["sh", "-c", "if [ -n \"$DATABASE_URL\" ]; then node node_modules/@arctictern/db/migrate.js || exit 1; fi; exec node -r tsconfig-paths/register .build/src/server.js"]
