# D1 Region Migrator

`db-migrator` (`@openrin/plugin-db-migrator`) is an official utility plugin that works on **any OpenRin-based application** (Rin, Stats, and custom apps). It safely migrates an entire schema and dataset between two Cloudflare D1 databases bound to the same Worker (for example, moving from `wnam` to `apac` or replacing an existing D1 instance).

> [!NOTE]
> **Prerequisites**
>
> - At least **2 physically distinct D1 bindings** attached to the same Worker (e.g., `DB` and `DB_TARGET`);
> - **`TASK_QUEUE`** bound to the Worker (the migrator executes DDL, row copies, and verification asynchronously over Cloudflare Queues).

## Preview

![D1 Region Migrator admin binding check and environment readiness diagnostics](/screenshots/plugin-db-migrator-admin.webp)

## 4-Step Migration Wizard

1. **Install the plugin**: Click install for `openRin/plugin-db-migrator` under **Admin → Modules**, or add it to `RIN_PLUGINS`:

```bash
RIN_PLUGINS="openRin/plugin-db-migrator#main"
```

2. **Bind both source and target D1 databases in `wrangler.jsonc`**:

```jsonc
{
  "d1_databases": [
    { "binding": "DB", "database_name": "app-old", "database_id": "<old-id>" },
    { "binding": "DB_TARGET", "database_name": "app-apac", "database_id": "<new-id>" }
  ]
}
```

3. **Run the wizard**: Deploy, open **Admin → System → DB Migrator** (`/admin/db-migrator`), pick `DB` as source and `DB_TARGET` as target, and start the migration (explicitly enable overwrite if the target database is non-empty).
4. **Verify & cut over**: Once status reaches `completed` with every table's row count verified, update `DB` to the new `database_id`, remove the temporary binding (and optionally remove `openRin/plugin-db-migrator#main`), and redeploy.

## Safety Guarantees

- **Distinct physical database probe**: Writes a one-time probe key (`db_migrator.probe`) to the source DB and checks the target DB before starting, preventing accidental self-overwrite when two bindings point to the same physical D1 instance (skips the table probe gracefully if the source DB lacks `site_settings`).
- **Foreign-key topological sorting & FTS5 support**: Skips `sqlite_*`, `_cf_*`, and FTS5 shadow tables; creates and populates parent tables before child tables via `PRAGMA foreign_key_list` (dropping in reverse on overwrite) and preserves explicit `rowid` for FTS5 virtual tables.
- **Control-key exclusion**: Excludes `db_migrator.job` and `db_migrator.probe` when counting or copying `site_settings`.
- **Bounded chunk budgets**: Copies at most **100 rows** and caps estimated payload at **256 KB** per queue message, staying safely inside Workers Free Tier and D1 limits.

<details>
<summary>Developer Reference: Manifest, HTTP API & 3-Phase Queue Pipeline</summary>

### Manifest & Dependencies (`rin.plugin.json`)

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

### Admin HTTP API

Mounted at `/api/v1/admin/db-migrator`, guarded by `requirePermission("site:manage")` and `cacheScopeMiddleware("none")`:

| Method & Path | Payload / Query | Description |
| --- | --- | --- |
| `GET /api/v1/admin/db-migrator/status` | Optional `?light=1` (skips row counting for fast polling) | Lists detected D1 bindings, `queueBound` flag, and current `job`. |
| `POST /api/v1/admin/db-migrator/start` | `{ sourceBinding, targetBinding, overwriteTarget? }` | Validates bindings are distinct; returns `409 CONFLICT` if target is non-empty and `overwriteTarget` is false. Introspects schema, stores job state, enqueues `db-migrator:prepare`, and responds `202 Accepted`. |
| `POST /api/v1/admin/db-migrator/cancel` | None | Marks a `running` job as `cancelled`; in-flight queue handlers stop upon seeing the cancelled state. |
| `DELETE /api/v1/admin/db-migrator/job` | None | Clears finished, failed, or cancelled job state (`409 CONFLICT` while running). |

### Three-Phase Queue Pipeline

| Phase / Queue `type` | Chunk Size | Behavior |
| --- | --- | --- |
| 1. `db-migrator:prepare` | 8 DDL statements (`DDL_CHUNK_SIZE = 8`) | Runs `dropStatements` first if `overwriteTarget` is true, then applies normalized `CREATE ... IF NOT EXISTS` statements. Transitions to `copying` (or `verifying` for empty DBs). |
| 2. `db-migrator:copy-chunk` | `<= 100` rows & `<= 256 KB` | Uses single- or composite-PK keyset pagination (with NULL-safe continuation/fallback for nullable PKs), falling back to ordered `LIMIT/OFFSET` otherwise. Uses `ON CONFLICT ... DO UPDATE` / `DO NOTHING` (and `INSERT OR IGNORE` with preserved `rowid` for keyless/nullable-PK rows) for idempotent retries without triggering `ON DELETE CASCADE`. |
| 3. `db-migrator:verify` | 8 tables (`VERIFY_TABLE_CHUNK = 8`) | Compares source vs. target row counts per table; marks job `completed` on full match or `completed_with_warnings` if any drift occurred. |

### Storage Reuse

No dedicated database tables or migrations. Job state lives in `site_settings` under `db_migrator.job` (and `db_migrator.probe` during preflight checks).

</details>
