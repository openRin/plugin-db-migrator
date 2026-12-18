# D1 Region Migrator

`db-migrator` (`@openrin/plugin-db-migrator`, repo `openRin/plugin-db-migrator`) is a standalone common OpenRin plugin that works on **any OpenRin-based application** (Rin, Stats, and custom OpenRin apps). It safely migrates an entire schema and dataset between two Cloudflare D1 databases bound to the same Worker (for example, moving from `wnam` to `apac` or replacing an existing D1 instance). It introspects `sqlite_master`, topologically orders foreign keys, handles `WITHOUT ROWID` and FTS5 virtual tables, copies rows in bounded chunks over Cloudflare Queue, and verifies row counts table by table.

## Architecture & Directory Layout

```text
plugin-db-migrator/
├── rin.plugin.json
├── package.json
├── README.md
├── docs/
│   ├── zh_CN/index.md
│   └── en_US/index.md
└── src/
    ├── server.ts                        # Server entry: registers 4-locale errors, /v1/admin/db-migrator routes & 3 Queue consumers
    ├── admin.ts                         # Admin entry: registers 4-locale messages, /db-migrator route & system nav item
    ├── server/
    │   ├── routes.ts                    # GET /status, POST /start, POST /cancel, DELETE /job
    │   ├── errors.ts                    # Self-contained 4-locale server error registry (dbMigrator.*)
    │   ├── schema.ts                    # sqlite_master introspection, FK topo-sort, FTS5 shadow filtering & DDL normalization
    │   ├── engine.ts                    # Chunked row copying (copy-chunk) & row-count verification (verify)
    │   ├── engine-prepare.ts            # Chunked DDL drop/create execution (prepare)
    │   ├── engine-job.ts                # Distinct-DB probe, job state persistence & row-size estimation
    │   └── types.ts                     # Validation schema, task constants & DTOs
    └── admin/
        ├── DbMigratorPage.vue           # Migration wizard & binding selector
        ├── DbMigratorProgressCard.vue   # Phase progress bar & cancel/clear controls
        ├── DbMigratorTableList.vue      # Per-table source/target row counts & verification badges
        ├── use-db-migrator.ts           # Status polling & action composable
        ├── use-db-migrator-i18n.ts      # Self-contained plugin i18n hook
        ├── i18n.ts                      # 4-locale message bundle with compile-time parity checks
        ├── locales/                     # en, zh-CN, zh-TW, ja admin dictionaries
        └── api.ts                       # Admin API client
```

### Safety & Consistency Design

- **Distinct physical database probe (`assertDistinctPhysicalDatabases`)**: Writes a one-time probe key (`db_migrator.probe`) to the source DB and checks the target DB before starting, preventing accidental self-overwrite when two bindings point to the same physical D1 database.
- **Foreign-key topological sorting & FTS5 handling (`server/schema.ts`)**:
  - Skips internal `sqlite_*` and `_cf_*` objects as well as FTS5 shadow tables (`*_data`, `*_idx`, `*_content`, `*_docsize`, `*_config`).
  - Inspects `PRAGMA foreign_key_list` to create and populate parent tables before child tables, and drops them in reverse order when overwriting.
  - Copies FTS5 virtual tables by preserving explicit `rowid` (`DELETE` + `INSERT (rowid, ...)`).
- **Control-key exclusion**: Excludes `db_migrator.job` and `db_migrator.probe` when counting or copying `site_settings`.
- **Bounded chunk budgets (`server/engine.ts`)**: Each queue message copies at most **25 rows** (`COPY_ROW_LIMIT = 25`) and caps estimated payload at **256 KB** (`COPY_PAYLOAD_BUDGET_BYTES`), staying safely within Workers CPU and D1 batch limits.

## Manifest & Capabilities

| Field | Value |
| --- | --- |
| `manifestVersion` | `2` |
| `id` | `db-migrator` |
| `kind` | `plugin` |
| `author` | `openRin` |
| `defaultEnabled` | `true` |
| `server` | `./src/server.ts` |
| `admin` | `./src/admin.ts` |
| `serverCapabilities.routes` | `["/v1/admin/db-migrator"]` |
| `serverCapabilities.services` | `["queue"]` |

Server dependencies: `inject: { required: ["router"], optional: ["queue"] }`.

## HTTP API & Queue State Machine

### Admin HTTP API

Mounted at `/api/v1/admin/db-migrator`, guarded by `requirePermission("site:manage")` and `cacheScopeMiddleware("none")`:

| Method & Path | Payload / Query | Description |
| --- | --- | --- |
| `GET /api/v1/admin/db-migrator/status` | Optional `?light=1` (skips row counting for fast polling) | Lists all detected D1 bindings (`resolveAllD1Bindings`), `queueBound` flag, and current `job`. |
| `POST /api/v1/admin/db-migrator/start` | `{ sourceBinding, targetBinding, overwriteTarget? }` | Validates both bindings exist and are physically distinct; returns `409 CONFLICT` if target is non-empty and `overwriteTarget` is false. Introspects schema, stores job state, enqueues `db-migrator:prepare`, and responds with `202 Accepted`. |
| `POST /api/v1/admin/db-migrator/cancel` | None | Marks a `running` job as `cancelled`; in-flight queue handlers exit immediately upon seeing the cancelled state. |
| `DELETE /api/v1/admin/db-migrator/job` | None | Clears finished, failed, or cancelled job state (`409 CONFLICT` while running). |

### Three-Phase Queue Pipeline

| Phase / Queue `type` | Chunk Size | Behavior |
| --- | --- | --- |
| 1. `db-migrator:prepare` | 8 DDL statements (`DDL_CHUNK_SIZE = 8`) | If `overwriteTarget` is true, runs `dropStatements` first, then applies normalized `CREATE ... IF NOT EXISTS` statements for tables, virtual tables, indexes, views, and triggers. Transitions to `copying` (or `verifying` if all tables are empty). |
| 2. `db-migrator:copy-chunk` | <= 25 rows & <= 256 KB | Advances rowid tables via keyset cursor (`WHERE rowid > ?`), and `WITHOUT ROWID` tables via ordered `LIMIT/OFFSET`. Uses `INSERT OR REPLACE` so Queue retries remain idempotent. |
| 3. `db-migrator:verify` | 8 tables (`VERIFY_TABLE_CHUNK = 8`) | Compares source vs. target row counts per table. Marks the job `completed` if every table matches, or `completed_with_warnings` if any drift occurred. |

## Database Tables & Migrations

No dedicated database tables or migrations. Job state is stored in the primary database's `site_settings` table under `db_migrator.job` (and `db_migrator.probe` during preflight checks), so it works out of the box on any OpenRin application.

## Installation & Migration Workflow

1. **Install the plugin** in any OpenRin app via `RIN_PLUGINS`:

```bash
RIN_PLUGINS="openRin/plugin-db-migrator#main"
```

2. **Bind both source and target D1 databases in `wrangler.jsonc`** (or Cloudflare Dashboard, with `TASK_QUEUE` enabled):

```jsonc
{
  "d1_databases": [
    { "binding": "DB", "database_name": "app-old", "database_id": "<old-id>" },
    { "binding": "DB_TARGET", "database_name": "app-apac", "database_id": "<new-id>" }
  ]
}
```

3. Deploy, open **Admin -> System -> DB Migrator** (`/db-migrator`), pick `DB` as source and `DB_TARGET` as target, and start the migration.
4. Once status reaches `completed` with all tables verified, update `DB` to point to the new `database_id`, remove the temporary binding (and optionally remove `openRin/plugin-db-migrator#main` from `RIN_PLUGINS`), and redeploy.
