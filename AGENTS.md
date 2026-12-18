# AGENTS.md — `@openrin/plugin-db-migrator`

Official standalone D1-to-D1 region migration plugin (`rin.plugin.json`, `manifestVersion: 2`, id `db-migrator`) for any OpenRin app (Rin, Stats, custom apps): dynamic `sqlite_master` introspection, same-DB guard, bounded Cloudflare Queue pipeline (`services: ["queue"]`, `db-migrator:prepare` / `copy-chunk` / `verify`), and self-contained Admin UI (`/db-migrator`).

## Commands & Layout

- `bun run`: `check` (`tsc --noEmit`), `test` (`bun test`).
- Layout: `rin.plugin.json`, `src/server.ts` + `src/server/*` (schema introspection, queue engine, `/v1/admin/db-migrator` routes, localized errors), `src/admin.ts` + `src/admin/*` (Vue 3 `/db-migrator` UI, `src/admin/locales/`), `src/__tests__/*`, `docs/zh_CN/` & `docs/en_US/`.

## Branching & Release Governance

- Develop on `main` (`dev` is source-only — never publish `dev` to npm on push).
- Release train: `main` → daily `nightly` (when changed) → `release/X.Y` branch (`alpha` → `rc` → `release`). Features land on `main` only; bugfixes land on `main` first and cherry-pick to active `release/*` when applicable.
- Commits: Conventional (`feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`).

## Issue & PR Fix Protocol

When fixing `#N`:
1. Keep changes strictly localized to this plugin (`src/`, `rin.plugin.json`, `docs/`).
2. Verify with full checks (`bun run check && bun run test`) and concrete evidence (test output, `curl`, or browser screenshot).
3. Commit with `Fixes #N`, push `main` (and cherry-pick to active `release/*` if applicable).
4. Comment on `#N` in `en_US` with the fix summary, verification evidence, commit SHA(s), and upgrade channel/version.

## Architecture & Engineering Boundaries

- **Files**: Target `<300` lines per non-test source file. No `.mjs` (`.ts`/`.js` only).
- **Frameworks & UI**: Vue 3 (`<script setup lang="ts">`, typed `defineProps`/`defineEmits`) + `@openrin/ui` `Rin*` primitives (`RinSelect`/`RinCheckbox`/`RinDialog`/`RinPopover`, zero-CLS `toast`) + `lucide-vue-next` (`:size="N"`, no hand-written `<svg>`). Zero-Vue vanilla TS for any client islands. Never add React.
- **Styling**: Pure `.less` (no Tailwind). Use host CSS vars (`var(--rin-*)`) directly — NEVER bare-`@import "@openrin/ui/styles/*.less"` in plugins/themes (enforced by `@openrin/cli` build guard).
- **I18N**: Plugin-owned translations live inside the plugin (`src/i18n/` or `src/admin/locales/`) and load lazily via `admin.addLocaleLoader(...)` (or plugin public translator) — never leak plugin strings into core packages.
- **Caching & D1 Consistency**: Use typed `@openrin/server/cache-scope` helpers (`setCacheScope`, `resourceCacheScope`, `skipD1Bookmark`) — never hardcode raw `X-Rin-Cache-Scope` / `X-Rin-Skip-D1-Bookmark` headers.
- **Workers & Safety**: Workers-native APIs only; zero `waitUntil` (heavy migration steps run via `TASK_QUEUE` with bounded chunks); zero app-specific table coupling; no Node-only APIs in runtime code. `strict: true`, avoid `any`; validate inputs with `@openrin/contracts`; sanitize user HTML with `sanitizeRenderedHtml` (`@openrin/markdown/edge`).
- **Docs Sync (Mandatory)**: Update bilingual docs in `docs/zh_CN/` and `docs/en_US/` whenever user-facing features, Queue behavior, or `rin.plugin.json` change.
