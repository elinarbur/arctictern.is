# Sign-in service (apps/auth). Build context is the repository root:  docker build -f apps/auth/Dockerfile -t arctictern-auth .

FROM node:26-trixie-slim AS build
WORKDIR /repo
RUN npm install -g pnpm@10.10.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json /repo/
COPY apps/web/package.json /repo/apps/web/
COPY apps/auth/package.json /repo/apps/auth/
COPY packages/db/package.json /repo/packages/db/
COPY packages/x509/package.json /repo/packages/x509/
# pnpm patches (patchedDependencies in package.json); the install fails without them
COPY patches /repo/patches/
RUN pnpm install --frozen-lockfile
COPY . /repo
RUN pnpm --filter "@arctictern/auth..." build
RUN pnpm --filter @arctictern/auth deploy --legacy --prod /out

FROM node:26-trixie-slim
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
              /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3100
COPY --from=build /out /app
USER node
HEALTHCHECK --interval=30s --timeout=10s --retries=3 CMD node -e "fetch('http://127.1.1.1:3100/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
