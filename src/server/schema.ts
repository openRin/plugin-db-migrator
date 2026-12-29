import { isD1ReadOnlyOrQuotaError } from "./engine-job.ts";
import { type DbMigrationTablePlan, IGNORED_MIGRATION_SETTING_KEYS } from "./types.ts";

interface SqliteMasterRow {
  type: "table" | "index" | "view" | "trigger";
  name: string;
  tbl_name: string;
  sql: string | null;
}
interface TableInfoRow {
  name: string;
  pk?: number;
}
interface ParsedSchemaObjects {
  objects: SqliteMasterRow[];
  virtualFtsNames: Set<string>;
  regularTableNames: string[];
  virtualTableNames: string[];
  tableSqlByName: Map<string, string>;
  isShadowTable: (name: string) => boolean;
}

const FTS5_SHADOW_SUFFIX_RE = /_(data|idx|content|docsize|config)$/;
const IGNORED_TABLE_PREFIXES = ["sqlite_", "_cf_"];

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function isIgnoredObjectName(name: string): boolean {
  return IGNORED_TABLE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function normalizeCreateDdl(type: SqliteMasterRow["type"], sql: string): string {
  const trimmed = sql.trim();
  if (type === "table") {
    if (/^CREATE\s+VIRTUAL\s+TABLE\s+/i.test(trimmed)) {
      return trimmed.replace(
        /^CREATE\s+VIRTUAL\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)/i,
        "CREATE VIRTUAL TABLE IF NOT EXISTS ",
      );
    }
    return trimmed.replace(
      /^CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)/i,
      "CREATE TABLE IF NOT EXISTS ",
    );
  }
  if (type === "index") {
    return trimmed.replace(
      /^CREATE\s+(UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS\b)/i,
      "CREATE $1INDEX IF NOT EXISTS ",
    );
  }
  if (type === "view") {
    return trimmed.replace(
      /^CREATE\s+VIEW\s+(?!IF\s+NOT\s+EXISTS\b)/i,
      "CREATE VIEW IF NOT EXISTS ",
    );
  }
  return trimmed.replace(
    /^CREATE\s+TRIGGER\s+(?!IF\s+NOT\s+EXISTS\b)/i,
    "CREATE TRIGGER IF NOT EXISTS ",
  );
}

function isVirtualFtsTableSql(sql: string | null): boolean {
  return Boolean(sql && /^CREATE\s+VIRTUAL\s+TABLE\b/i.test(sql.trim()));
}

function topoSortTables(
  tables: readonly string[],
  deps: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const tableSet = new Set(tables);
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();

  for (const t of tables) {
    inDegree.set(t, 0);
    children.set(t, []);
  }

  for (const t of tables) {
    const parents = deps.get(t);
    if (!parents) continue;
    for (const parent of parents) {
      if (parent === t || !tableSet.has(parent)) continue;
      inDegree.set(t, (inDegree.get(t) ?? 0) + 1);
      children.get(parent)!.push(t);
    }
  }

  const queue = tables.filter((t) => (inDegree.get(t) ?? 0) === 0).sort();
  const sorted: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    sorted.push(current);
    for (const child of children.get(current) ?? []) {
      const nextDeg = (inDegree.get(child) ?? 0) - 1;
      inDegree.set(child, nextDeg);
      if (nextDeg === 0) {
        queue.push(child);
        queue.sort();
      }
    }
  }

  // Deterministic fallback for any cyclic references
  for (const t of [...tables].sort()) {
    if (!sorted.includes(t)) {
      sorted.push(t);
    }
  }
  return sorted;
}

export function prepareCountTableRows(db: D1Database, tableName: string): D1PreparedStatement {
  if (tableName === "site_settings") {
    const placeholders = IGNORED_MIGRATION_SETTING_KEYS.map(() => "?").join(", ");
    return db
      .prepare(`SELECT COUNT(*) AS cnt FROM site_settings WHERE key NOT IN (${placeholders})`)
      .bind(...IGNORED_MIGRATION_SETTING_KEYS);
  }
  return db.prepare(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(tableName)}`);
}

export async function countTableRows(db: D1Database, tableName: string): Promise<number> {
  const row = await prepareCountTableRows(db, tableName).first<{ cnt?: number }>();
  return Number(row?.cnt ?? 0);
}

export async function summarizeBinding(
  db: D1Database,
): Promise<{ tableCount: number; totalRows: number }> {
  const master = await db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'")
    .all<{ name: string; sql: string | null }>();
  const rows = master.results ?? [];
  const ftsTables = new Set(rows.filter((r) => isVirtualFtsTableSql(r.sql)).map((r) => r.name));
  const userTables = rows
    .map((r) => r.name)
    .filter((name) => {
      if (isIgnoredObjectName(name)) return false;
      const shadowMatch = name.match(FTS5_SHADOW_SUFFIX_RE);
      if (shadowMatch) {
        const base = name.slice(0, shadowMatch.index);
        if (ftsTables.has(base)) return false;
      }
      return true;
    });

  let totalRows = 0;
  if (userTables.length > 0) {
    try {
      const batchRes = await db.batch<{ cnt?: number }>(
        userTables.map((tbl) => prepareCountTableRows(db, tbl)),
      );
      for (const res of batchRes) {
        totalRows += Number(res.results?.[0]?.cnt ?? 0);
      }
    } catch (err) {
      if (isD1ReadOnlyOrQuotaError(err)) {
        throw err;
      }
      for (const tbl of userTables) {
        totalRows += await countTableRows(db, tbl).catch((rowErr) => {
          if (isD1ReadOnlyOrQuotaError(rowErr)) {
            throw rowErr;
          }
          return 0;
        });
      }
    }
  }
  return { tableCount: userTables.length, totalRows };
}

async function fetchSchemaObjects(db: D1Database): Promise<ParsedSchemaObjects> {
  const masterRes = await db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL")
    .all<SqliteMasterRow>();
  const objects = (masterRes.results ?? []).filter(
    (o) => !isIgnoredObjectName(o.name) && !isIgnoredObjectName(o.tbl_name),
  );
  const virtualFtsNames = new Set(
    objects.filter((o) => o.type === "table" && isVirtualFtsTableSql(o.sql)).map((o) => o.name),
  );
  const isShadowTable = (name: string): boolean => {
    const match = name.match(FTS5_SHADOW_SUFFIX_RE);
    return Boolean(match && virtualFtsNames.has(name.slice(0, match.index)));
  };
  const tableObjects = objects.filter((o) => o.type === "table" && !isShadowTable(o.name));
  const regularTableNames = tableObjects
    .filter((o) => !virtualFtsNames.has(o.name))
    .map((o) => o.name);
  const virtualTableNames = tableObjects
    .filter((o) => virtualFtsNames.has(o.name))
    .map((o) => o.name)
    .sort();
  const tableSqlByName = new Map(tableObjects.map((o) => [o.name, o.sql!]));
  return {
    objects,
    virtualFtsNames,
    regularTableNames,
    virtualTableNames,
    tableSqlByName,
    isShadowTable,
  };
}

function parseFkDeps(
  regularTableNames: readonly string[],
  fkResults: ReadonlyArray<D1Result<{ table?: string }> | undefined> | null,
): Map<string, Set<string>> {
  const fkDeps = new Map<string, Set<string>>();
  for (let i = 0; i < regularTableNames.length; i += 1) {
    const parents = new Set<string>();
    for (const fk of fkResults?.[i]?.results ?? []) {
      if (fk.table) parents.add(fk.table);
    }
    fkDeps.set(regularTableNames[i]!, parents);
  }
  return fkDeps;
}

function buildDropStatements(
  objects: readonly SqliteMasterRow[],
  virtualTableNames: readonly string[],
  orderedRegular: readonly string[],
): string[] {
  const stmts: string[] = [];
  for (const obj of objects) {
    if (obj.type === "view") stmts.push(`DROP VIEW IF EXISTS ${quoteIdent(obj.name)}`);
    else if (obj.type === "trigger") stmts.push(`DROP TRIGGER IF EXISTS ${quoteIdent(obj.name)}`);
  }
  for (const tbl of [...virtualTableNames].reverse())
    stmts.push(`DROP TABLE IF EXISTS ${quoteIdent(tbl)}`);
  for (const tbl of [...orderedRegular].reverse())
    stmts.push(`DROP TABLE IF EXISTS ${quoteIdent(tbl)}`);
  return stmts;
}

export async function introspectDropStatements(db: D1Database): Promise<string[]> {
  const { objects, regularTableNames, virtualTableNames } = await fetchSchemaObjects(db);
  const fkBatch =
    regularTableNames.length > 0
      ? await db
          .batch<{ table?: string }>(
            regularTableNames.map((tbl) =>
              db.prepare(`PRAGMA foreign_key_list(${quoteIdent(tbl)})`),
            ),
          )
          .catch((err) => {
            if (isD1ReadOnlyOrQuotaError(err)) {
              throw err;
            }
            return null;
          })
      : null;
  const orderedRegular = topoSortTables(regularTableNames, parseFkDeps(regularTableNames, fkBatch));
  return buildDropStatements(objects, virtualTableNames, orderedRegular);
}

export interface IntrospectedDatabase {
  tables: DbMigrationTablePlan[];
  ddlStatements: string[];
  dropStatements: string[];
  totalRows: number;
}

export async function introspectDatabase(db: D1Database): Promise<IntrospectedDatabase> {
  const {
    objects,
    virtualFtsNames,
    regularTableNames,
    virtualTableNames,
    tableSqlByName,
    isShadowTable,
  } = await fetchSchemaObjects(db);
  const allTableNames = [...regularTableNames, ...virtualTableNames];
  const fkCount = regularTableNames.length;
  const allCount = allTableNames.length;

  let batchResults: D1Result<unknown>[] = [];
  if (allCount > 0) {
    const stmts: D1PreparedStatement[] = [
      ...regularTableNames.map((tbl) => db.prepare(`PRAGMA foreign_key_list(${quoteIdent(tbl)})`)),
      ...allTableNames.map((tbl) => db.prepare(`PRAGMA table_info(${quoteIdent(tbl)})`)),
      ...allTableNames.map((tbl) => prepareCountTableRows(db, tbl)),
    ];
    batchResults = await db.batch(stmts);
  }

  const fkResults = batchResults.slice(0, fkCount) as D1Result<{ table?: string }>[];
  const orderedRegular = topoSortTables(
    regularTableNames,
    parseFkDeps(regularTableNames, fkResults),
  );
  const orderedAllTables = [...orderedRegular, ...virtualTableNames];

  const metaByTable = new Map<string, DbMigrationTablePlan>();
  let totalRows = 0;

  for (let i = 0; i < allCount; i += 1) {
    const tbl = allTableNames[i]!;
    const infoRes = batchResults[fkCount + i] as D1Result<TableInfoRow> | undefined;
    const countRes = batchResults[fkCount + allCount + i] as D1Result<{ cnt?: number }> | undefined;
    const infoRows = infoRes?.results ?? [];
    const columns = infoRows.map((c) => c.name).filter(Boolean);
    const pkColumns = infoRows
      .filter((c) => Boolean(c.name) && Number(c.pk ?? 0) > 0)
      .sort((a, b) => Number(a.pk ?? 0) - Number(b.pk ?? 0))
      .map((c) => c.name);
    const isVirtualFts = virtualFtsNames.has(tbl);
    const hasRowId = isVirtualFts || !/\bWITHOUT\s+ROWID\b/i.test(tableSqlByName.get(tbl) ?? "");
    const sourceRows = Number(countRes?.results?.[0]?.cnt ?? 0);
    totalRows += sourceRows;
    metaByTable.set(tbl, { name: tbl, columns, pkColumns, hasRowId, isVirtualFts, sourceRows });
  }

  const tables = orderedAllTables.map((tbl) => metaByTable.get(tbl)!);
  const ddlStatements: string[] = [];
  for (const tbl of orderedAllTables) {
    const sql = tableSqlByName.get(tbl);
    if (sql) ddlStatements.push(normalizeCreateDdl("table", sql));
  }
  for (const obj of objects) {
    if (obj.type === "table" || isShadowTable(obj.tbl_name)) continue;
    if (obj.sql) ddlStatements.push(normalizeCreateDdl(obj.type, obj.sql));
  }

  return {
    tables,
    ddlStatements,
    dropStatements: buildDropStatements(objects, virtualTableNames, orderedRegular),
    totalRows,
  };
}
