# Docker Instance Manager — CLAUDE.md

## Project Overview

A monorepo for managing Docker containers across multiple hosts. Consists of:
- **server/backend** — Fastify API server (control plane)
- **server/frontend** — React SPA
- **client** — Lightweight Node.js agent daemon running on each Docker host
- **shared** — Common TypeScript types, Zod schemas, constants

## Tech Stack

| Layer | Technology |
|---|---|
| Backend | Node.js 22+, Fastify 5, SQLite (better-sqlite3), Pino |
| Frontend | React 19, Vite 7, TanStack Query 5, Zustand, Tailwind CSS 3, React Router 7 |
| Client | Node.js, Fastify 5, Dockerode, ws |
| Shared | TypeScript, Zod 4 |
| Auth | JWT + optional OIDC |
| DB Migrations | Umzug |
| UI Components | @stefgo/react-ui-components |
| Icons | lucide-react |

## Monorepo Structure

```
docker-instance-manager/
├── shared/              # Types, Zod schemas, constants
├── client/              # Docker host agent
├── server/
│   ├── backend/         # Fastify REST + WebSocket API
│   └── frontend/        # React SPA (Vite)
├── docs/                # Documentation, published to GitHub Pages (mkdocs.yml)
├── docker/              # Dockerfiles
├── scripts/             # Build/version scripts
└── compose.yaml         # Production Docker Compose
```

## Development Commands

```bash
# Root-level
npm run dev:server       # Backend in watch mode
npm run dev:frontend     # Frontend dev server (Vite)
npm run dev:client       # Client in watch mode
npm run build            # Build all workspaces
npm run clean            # Clean build artifacts
npm run lint             # ESLint over shared, client and server/backend
npm run lint:frontend    # ESLint over server/frontend (its own config)
npm test                 # Vitest over shared, the frontend, client and backend, once
npm run test:watch       # Vitest, re-running what a change touches

# Frontend only (server/frontend)
npm run lint                 # ESLint
npm run typecheck            # tsc against the installed UI library
npm run typecheck:local-ui   # tsc against a sibling checkout of the UI library
```

The Vite build does not type-check, so `typecheck` is the frontend's only type gate. It covers
`src` and, through `tsconfig.node.json`, the Vite configuration.

`build` names its workspaces one by one instead of using `--workspaces`, because
`shared` has to be built first and the others need its output. `--workspaces` would
build `shared` a second time, and its ordering would rest only on the position of
`shared` in the `workspaces` array. **A new workspace has to be added to that list by hand.**

There is no `start:frontend`: the frontend is a Vite SPA that builds into
`server/dist/public`, which the backend serves itself (see `server/backend/src/index.ts`).
`npm run start:server` therefore serves the frontend too. To look at a production
bundle without the backend, use `npm run preview -w server/frontend`.

## Architecture Patterns

### Backend (server/backend)
- **Controller** → handles HTTP/WS routes
- **Service** → business logic (AuthService, DockerService)
- **Repository** → data access (UserRepository, ClientRepository, etc.)
- SQLite with WAL mode; schema managed via Umzug migrations in `migrations/`

### Frontend (server/frontend/src)
- Feature-based structure under `features/` (dashboard, clients, projects, containers, images,
  activity, users, webhooks, settings, auth, app)
- What is shown across hosts is computed by pure functions in a feature's `lib/`
  (`buildContainerGroups`, `buildImageTree`, `buildProjectMembers`), each next to a test; the
  hooks of the same name only read the cache and call them. The overview's cards and the
  sidebar's badges count with the same functions (`features/dashboard/lib/dashboard.ts`).
- Server data lives in a TanStack Query cache, read through `queries/` (clients, docker,
  projects, activity, scheduler, …). Every request goes through `lib/api.ts`, which parses
  the answer against a schema from `shared/src/responses.ts`. Zustand holds UI state only
  (`stores/useUIStore`).
- The dashboard socket's messages are one union in `shared/src/dashboardMessages.ts`; the
  `WebSocketProvider` writes them into the same cache. A new message type needs a member
  there, a typed send in the backend and a `case` in the provider — `typecheck` fails without.
- Routing is a data router with one tree in `features/app/routes.tsx`. Every path lives once
  in `lib/paths.ts` (`ROUTES`, `paths`) — no path literal anywhere else. The sidebar entry, the
  document title, the breadcrumb in a page's header (`lib/breadcrumb.ts`) and "back" (`useBackPath`:
  the parent in the tree) are read off the tree, so
  a new page is a route there and a pattern in `paths.ts`, and nothing passes `state.from`.
- An editor holds its draft in `useEntityForm`, which checks it against the schema the backend
  parses the request with, and leaves through `useUnsavedChangesGuard`. The rules of a form
  live in a pure `lib/*Form.ts` next to a test; no editor builds its own Escape handler or
  discard question.
- A list's `emptyMessage` is an `EmptyState`, a search without a hit a `noResultsMessage`. The
  search goes to the view as `searchFilter`, never applied to `data` beforehand, or the view
  cannot tell the two apart. The exceptions filter in front and tell the two apart themselves,
  from the rows before the search: a tree whose search keeps a row for a match below it (the
  view's filter sees the top rows only), and the activity, whose rows are formed after filtering.
- A list's buttons have one place, `extraActions` (the card's header). A button there that
  acts on rows acts on the picked rows once something is picked, and on what the list shows
  without a pick. The check button says "Check" whatever it reaches (`CheckLabel`). A button
  that only makes sense for picked rows stays in place, disabled until something is picked.
  With a pick every button asks first and names how many rows it reaches (a `describe*` in
  the feature's `confirmations.ts`). The check in a header asks with or without a pick, through
  `useConfirmCheck` (`features/images/hooks`); a row's own check goes out at once.
  A button that reaches several rows reports through `useBatch` (`hooks/`): one toast with a
  bar, then the outcome with every refusal — never a toast per request. Its requests go out
  through the `…Async` actions of `useDockerActions`, which report nothing themselves.
  Every pull & recreate — a row's, a header's, a project's — goes through `usePull`
  (`features/app/context/PullContext.ts`): the button describes what it pulls as a
  `PullRequest`, and the one dialog, the sending and the report are the same everywhere.
- A list the socket also delivers whole (clients, activity) is read through `readUnlessPushed`
  (`lib/queryClient.ts`), so an answer under way cannot overwrite the push that came meanwhile.
- Every key in the browser's storage lives once in `lib/storageKeys.ts` (`STORAGE_KEYS`,
  `dim.<area>.<what>`) — no key literal anywhere else. A rename forgets the stored value and
  needs a line in `docs/upgrade-notes.md`, not a migration.
- React Contexts: WebSocketContext, AuthContext, BreadcrumbContext, PullContext; the theme's provider and
  `useTheme` come from the UI library, which also has the column of settings tabs (`SideTab`),
  the message box (`Alert`), the copy field and the layout every list shares
- Vite proxies `/api` and `/ws` to backend in dev

### Client (client)
- Persistent WebSocket connection to server
- Both connection modes end their handshake in `Connection.onAuthenticated()`. What the agent
  sends is a state (`StateReporter` channel: sent on every connect and on change), an event
  (`ActivityService` queue, acknowledged) or an answer — a new state is one more channel there
- Wraps Dockerode for local Docker management
- Optional built-in Fastify web server

### Shared (shared)
- Single source of truth for types and validation across all workspaces
- Always build shared first when making type changes: `npm run build -w shared`
- Two entry points: `@dim/shared` (types, schemas, constants — imported by the frontend)
  and `@dim/shared/node` (Node-only code, currently the pino logger). Anything that needs
  Node goes behind `/node`, or it lands in the browser bundle.

## Configuration

- Server config: `server/config.yaml` (from `config.example.yaml`)
- Client config: `client/config.yaml` (from `config.example.yaml`)
- `VITE_USE_LOCAL_UI` / `VITE_UI_COMPONENTS_PATH` (shell environment of the frontend
  build, not read from `.env`): set `VITE_USE_LOCAL_UI=true` to build against a sibling
  checkout of `@stefgo/react-ui-components` instead of the installed package
  (default path `../react-ui-components`). **Off by default**, so a build never depends
  on a checkout that CI and containers do not have. Vite, Tailwind and
  `tsconfig.local-ui.json` (`npm run typecheck:local-ui`) all switch on it; use them
  together, or the compiler and the bundler see two versions of the same module.
  Tailwind swaps the **preset** as well as its content glob: the preset carries the theme,
  so a local build on the installed preset would run new components on the old theme.

## Code Style

- **Indentation**: 4 spaces in all workspaces and config files, no tabs. No formatter is
  configured — match the surrounding file.
- **Linting**: two configs, one per kind of code, because a file must not be matched by
  both. `eslint.config.mjs` at the root covers `shared`, `client` and `server/backend`
  (js, mjs, ts; Node globals; typescript-eslint recommended, no type information) and
  ignores `server/frontend`; `server/frontend/eslint.config.js` covers the frontend's
  `src/**/*.{ts,tsx}` and adds react-hooks and react-refresh. A new Node workspace is
  covered by the root config without another file. Errors fail the run; no rule is
  downgraded to a warning. `prefer-const` runs with `ignoreReadBeforeAssign`, for the
  `let` a closure reads before anything assigns it.
  A context is split into a JSX-free `XContext.ts` (context object and hook) and an
  `XProvider.tsx`, so `react-refresh/only-export-components` stays an error.
  `react-hooks/set-state-in-effect` is an error too: a loader lives inside its effect and
  sets state only after an `await` (a reload bumps a counter the effect depends on), and
  state derived from props is reseeded while rendering, not in an effect.
- **Quotes**: double quotes for string literals in every workspace, double quotes for JSX
  attributes. Template literals where they earn it. There is no formatter, so this is a rule
  rather than a setting: what matters is that a file does not mix the two.
- **Language**: TypeScript throughout

## Commits

- **Conventional Commits**, checked locally by `.githooks/commit-msg` against
  `commitlint.config.mjs`. The root `prepare` script sets `core.hooksPath` on every
  `npm install`. `ci.yml` lints commits only on pull requests, and this repository is
  maintained without them, so the hook is the check that actually runs.
- **With `bump: auto` the commit type is the only input the version number comes from**: `feat` raises the
  minor, `fix`, `perf` and `revert` the patch, every other type releases nothing.
- **Commit messages are written in English** — subject and body. The existing history is
  German and stays as it is; the rule applies going forward.
- **No `!` in the header** (`feat!: …` is rejected by the `no-breaking-bang` rule): the
  Angular preset semantic-release reads commits with does not know it, so such a commit
  would release nothing. A breaking change is declared with a `BREAKING CHANGE:` footer,
  which raises the **minor** position, not the major one.
- **A body line that starts with one word and a colon** (`happened: …`) is parsed as the
  start of the footer. Rephrase it.
- `subject-case` is off, so an English subject in sentence case is fine
  (`fix: Validate the settings before saving them`).
- Release commits (`chore(release): x.y.z`) are exempt from commitlint; their body is the
  generated release notes.
- Dependency updates come from Renovate as commits on `dev`. What reaches the running
  system — npm `dependencies`, the base images of the shipped Dockerfiles, the lock file
  refresh — is `fix(deps):`: with `bump: auto` a patch, and Renovate notes it in
  `.release/next.md` itself. Everything else is `ci(deps):` / `chore(deps):` and releases
  nothing. Its rules live in `stefgo/renovate-config` (preset `:react`), not here;
  `.github/renovate.json5` only connects the repository.
- Once a day, before Renovate, the same runner moves `main` to `dev` by fast forward — but
  only while everything `dev` is ahead by are green commits of the bot. A commit of your
  own on `dev` holds that, and every later update with it, until `dev` is merged by hand.
  So `git pull` before working on either branch. It releases nothing, but the push to
  `main` rebuilds the rolling `:main` image.
- `.githooks/pre-push` allows pushing `main` and `dev` only; topic branches stay local.

## Versioning and Releases

`semantic-release` owns the version. It runs from `.github/workflows/release.yml`, which is
**`workflow_dispatch` only and releases from `main` (a release) or `dev` (a beta,
`x.y.z-beta.n`)**: a release is an action, not a side effect of pushing. **Never bump a
version or create a `v*` tag by hand.**

The workflow calls [stefgo/release-workflows](https://github.com/stefgo/release-workflows),
which carries semantic-release and its configuration for every stefgo project. There is no
`release` entry in `package.json` and no semantic-release package installed here.

- Inputs: `dry_run` (default on) shows the next version and the complete notes and changes
  nothing; `bump` (`auto` | `patch` | `minor` | `major`) takes the step from the commit types
  or is the step itself, whatever the commits say. `major` is the only way a major version is
  created. A run that was asked for and produces no release fails.
- **Every release needs hand-written notes in `.release/next.md`** — what is new, what an
  upgrade needs. They go above the generated list of commits; without them the workflow
  refuses. A beta keeps the text, the release from `main` empties the file. Write it as part
  of the change that deserves a sentence, not at release time.
- **`dev` is merged into `main` with its history — never squashed or rebased** — and `main`
  back into `dev` before the next beta. The workflow checks both and refuses otherwise.
- The root `package.json` is the single source of truth for the version. It started at
  `0.0.5`, the last tag from before semantic-release; the workspace manifests keep `1.0.0`
  and nothing reads them.
- semantic-release pushes the tag over `GITHUB_TOKEN`, which starts no workflow, so
  `release.yml` dispatches `build.yml` on the tag ref itself and waits for it. That build is
  what moves `latest`.
- A push to `main` or `dev` publishes the rolling `:main` / `:dev` image plus `sha-<short>`
  — no tag, no version, no changelog entry.
- The version string is derived in one order everywhere: build argument, then the root
  `package.json` (with `+<hash>` when the commit carries no release tag), then git. The
  order lives in `scripts/generate-version.sh` and, mirrored, in
  `server/frontend/vite.config.ts`. Only the client agent ships a `dist/VERSION` file.

### The release notes are part of the commit

Before every commit, read `.release/next.md` and bring it up to date with what the commit
changes — in the same commit, not at release time.

- A commit that changes what a user sees or has to do — a feature, a fix, a changed
  default, a renamed setting, anything an upgrade needs — is reflected in the text. A
  `feat`, `fix` or `perf` commit that leaves the file untouched needs a reason.
- A commit that changes nothing for a user (`ci`, `test`, `refactor`, `docs`, `chore`,
  most of `build`) leaves the file alone. No line is added for the sake of it.
- Revise the text as a whole instead of appending a line per commit: it describes the
  release, not its history. Merge what belongs together, and remove a sentence a later
  commit made untrue — a feature taken back before the release is not in its notes.
- Write for someone who uses the project, in their terms: what is new, why it matters,
  what an upgrade needs. No file names and no internals; the list of commits below the
  text already names every change.
- The text goes below the HTML comment at the top of the file, with `###` headings. If
  the file holds only the comment, the text starts with this commit.

## Testing

Vitest, configured in `vitest.config.mts` at the root with one project per workspace:
`shared`, `frontend`, `client` and `backend`. All run in plain Node, so what is tested is
logic — nothing renders a component or starts the backend.

- A test lives next to its module (`projectQuery.ts`, `projectQuery.test.ts`).
- Every project but `shared` sets the `development` condition, so its tests read
  `shared/src` and need no build first.
- `shared`, `client` and `server/backend` build with `tsconfig.build.json`, which keeps the
  tests out of `dist`; `npm run typecheck -w <workspace>` is what type-checks them.
- Logic inside a class with side effects is moved into a pure module first and tested there.
- A backend module that imports `core/Database.js` or `config/AppConfig.js` reads the real
  `server.db` and `config.yaml` the moment it is imported. Its test replaces both with
  `vi.mock`; `src/testing/memoryDatabase.ts` gives an in-memory database on the current
  schema. **No test may open the files of a running installation.**

CI (`.github/workflows/ci.yml`) runs `npm run build`, `npm test`, `npm run typecheck` for
`shared`, `client`, `server/backend` and `server/frontend`, `npm run lint -w server/frontend`
and `npm run lint` on every branch and pull request; `build.yml` calls the same workflow and
only builds images once it passes. Run the eight locally before pushing.

## Docs

See `docs/` for detailed documentation:
- `docs/index.md` — Landing page of the published site; **not** a copy of the README, and
  the only page that exists solely for the site
- `docs/api.md` — REST and WebSocket API
- `docs/backend.md` — Backend architecture
- `docs/frontend.md` — Frontend structure
- `docs/client.md` — Client agent architecture
- `docs/development.md` — Development guidelines, the documentation site itself
- `docs/quickstart.md` — First installation: server, sign-in, first agent
- `docs/configuration.md` — Both `config.yaml` files and the environment variables
- `docs/guide/` — Using DIM: `clients.md`, `updates.md` (incl. projects and auto-update), `activity.md`,
  `webhooks.md` (filters, body templates, examples)
- `docs/security.md`, `docs/operations.md` — Reverse proxy/TLS/address checks; tags, upgrades, backup, health
- `docs/upgrade-notes.md` — Per-release upgrade instructions, newest first

### The docs are rendered twice

`docs/` is both the GitHub-browsable directory and the `docs_dir` of
[`mkdocs.yml`](mkdocs.yml) (MkDocs Material), published to
<https://stefgo.github.io/docker-instance-manager/> by
[`docs.yml`](.github/workflows/docs.yml) on pushes to `main`. **Every page has to
render in both**, which constrains three things:

- **A link out of `docs/` must be absolute**
  (`https://github.com/stefgo/docker-instance-manager/blob/main/…`). A relative
  `../compose.yaml` resolves on GitHub and nowhere else — MkDocs cannot follow a path
  outside its `docs_dir`, and `--strict` fails the build on it. Links between pages
  inside `docs/` stay relative.
- **`api.md` has a hand-written TOC with GitHub anchors** — the emoji is dropped and
  the leading space becomes a dash (`#-authentication`). `mkdocs.yml` sets
  `pymdownx.slugs.slugify(case=lower)` for exactly that reason. Changing the slugify
  function silently breaks those links.
- **A new page has to be added to `nav` in `mkdocs.yml`**; `--strict` fails on a page
  outside the navigation.

The workflow is deliberately **not** part of `ci.yml`/`build.yml`: that chain is the
gate on a release, and a documentation typo must not block one. The strict build runs on
every branch that touches the docs; only `main` deploys.
