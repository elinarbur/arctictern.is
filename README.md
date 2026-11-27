# Arctic Tern

pnpm monorepo. Deployable services live in `apps/`, shared code in `packages/`.

| Path | What |
| --- | --- |
| `apps/web` | arctictern.is: the public site, payments (`/greida`), webhook explorer (`/hook`) and Bakvinnsla (`/bakvinnsla`) |
| `apps/auth` | Sign-in service (placeholder, only `/health` so far) |
| `packages/db` | `@arctictern/db`: Postgres schema, migrations and the shared Prisma client |

## Development

```sh
pnpm install
cp .env.example .env    # at the root (or apps/web/.env); never overrides real environment variables
pnpm dev                # builds @arctictern/db, then runs apps/web with live reload + Tailwind
```

Without `DATABASE_URL` (outside production) the web app runs on in-memory sample data.

- `pnpm db:migrate`: create/apply a migration after changing `packages/db/prisma/schema.prisma`
- `pnpm typecheck`: every app and package
- `pnpm payment-link`, `pnpm portal:cert`: the web app's CLI scripts

Apps import shared code by package name (`import { db, Prisma } from "@arctictern/db"`). Packages are built to
`dist/` (`pnpm --filter @arctictern/db build`, which `pnpm dev` does for you).

## Ids

Every record id is `<prefix>_<uuidv7 hex>`, e.g. `inv_0193a4b2c3d47e8f9a0b1c2d3e4f5a6b`, made by
`new_id("invoice")` from `@arctictern/db`. The prefixes are listed in [packages/db/src/ids.ts](packages/db/src/ids.ts);
add new models there. Ids aren't secret: public URLs use separate random tokens.

## Deployment

Each app has a Dockerfile that builds from the repository root:

```sh
docker build -t arctictern-web .                              # apps/web; applies migrations on start
docker build -f apps/auth/Dockerfile -t arctictern-auth .
```
