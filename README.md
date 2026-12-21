# @openrin/plugin-db-migrator

Standalone D1-to-D1 region migration plugin for any [OpenRin](https://github.com/openRin) application (Rin, Stats, and custom OpenRin apps).

## Features

- **Zero-App-Coupling Schema Introspection**: Dynamically discovers tables, indexes, views, triggers, foreign keys (`PRAGMA foreign_key_list`), `WITHOUT ROWID` tables, and FTS5 virtual tables from `sqlite_master`, automatically skipping `sqlite_*`, `_cf_*`, and FTS5 shadow tables.
- **Physical Same-DB Guard**: Probes `site_settings` (`db_migrator.probe`) before starting to prevent accidentally migrating a D1 database onto itself under two binding names (skips the table probe gracefully when the source DB lacks `site_settings`).
- **Bounded Cloudflare Queue Pipeline**: Runs in three idempotent Queue phases (`db-migrator:prepare`, `db-migrator:copy-chunk`, `db-migrator:verify`) with 8 DDL statements per prepare batch, `<= 100` rows & `<= 256 KB` payload per copy chunk, cascade-safe `ON CONFLICT` upserts, and per-table row-count verification.
- **Self-Contained Admin UI & 4-Locale I18N**: Built-in `en`, `zh-CN`, `zh-TW`, and `ja` translations for both admin UI and server errors, with live progress polling, overwrite protection, cancellation, and per-table verification breakdown.

## Preview

<a href="https://docs.openrin.org/screenshots/plugin-db-migrator-admin.webp"><img src="https://docs.openrin.org/screenshots/plugin-db-migrator-admin-1440w.webp" alt="D1 Region Migrator admin binding check and environment readiness diagnostics" /></a>

## Installation

Add to `RIN_PLUGINS` in your OpenRin app deployment environment:

```bash
RIN_PLUGINS="openRin/plugin-db-migrator#main"
```

Bind both the source D1 database (`DB`) and target D1 database (e.g., `DB_TARGET`) alongside `TASK_QUEUE`, deploy, and open **Admin -> System -> DB Migrator** (`/db-migrator`).

## Documentation

- [中文文档](./docs/zh_CN/index.md)
- [English Docs](./docs/en_US/index.md)

## Development

```bash
bun install
bun run check
bun run test
```
