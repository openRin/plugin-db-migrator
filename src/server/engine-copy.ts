import { quoteIdent } from "./schema.ts";
import { type DbMigrationTablePlan, IGNORED_MIGRATION_SETTING_KEYS } from "./types.ts";

const IGNORED_KEYS_SQL = `key NOT IN (${IGNORED_MIGRATION_SETTING_KEYS.map(() => "?").join(", ")})`;

export interface BuiltSelectQuery {
  sql: string;
  args: unknown[];
}

function buildNullSafeKeysetClause(
  quotedCols: readonly string[],
  values: readonly unknown[],
  argsOut: unknown[],
): string {
  const buildFrom = (idx: number): string => {
    const col = quotedCols[idx]!;
    const val = values[idx];
    const isLast = idx === quotedCols.length - 1;
    if (isLast) {
      if (val === null || val === undefined) {
        return `${col} IS NOT NULL`;
      }
      argsOut.push(val);
      return `${col} > ?`;
    }
    if (val === null || val === undefined) {
      return `((${col} IS NULL AND ${buildFrom(idx + 1)}) OR ${col} IS NOT NULL)`;
    }
    argsOut.push(val);
    const tail = buildFrom(idx + 1);
    argsOut.push(val);
    return `((${col} = ? AND ${tail}) OR ${col} > ?)`;
  };
  return buildFrom(0);
}

export function buildSelectChunkQuery(
  table: DbMigrationTablePlan,
  isSiteSettings: boolean,
  lastRowId: number | null,
  offset: number,
  lastPkValues: readonly unknown[] | null,
  rowLimit: number,
): BuiltSelectQuery {
  const quotedTbl = quoteIdent(table.name);
  const colList = table.columns.map(quoteIdent).join(", ");
  const pkCols = table.pkColumns ?? [];
  const useKeysetPk = !table.hasRowId && pkCols.length > 0;

  if (table.hasRowId) {
    const hasCursor = lastRowId !== null && Number.isFinite(lastRowId);
    const whereParts: string[] = [];
    const args: unknown[] = [];
    if (isSiteSettings) {
      whereParts.push(IGNORED_KEYS_SQL);
      args.push(...IGNORED_MIGRATION_SETTING_KEYS);
    }
    if (hasCursor) {
      whereParts.push("rowid > ?");
      args.push(lastRowId);
    }
    args.push(rowLimit);
    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")} ` : "";
    return {
      sql: `SELECT rowid AS __rin_rowid, ${colList} FROM ${quotedTbl} ${whereClause}ORDER BY rowid ASC LIMIT ?`,
      args,
    };
  }

  if (useKeysetPk) {
    const orderCols = pkCols.map((c) => `${quoteIdent(c)} ASC`).join(", ");
    const hasLastPk = lastPkValues !== null && lastPkValues.length === pkCols.length;
    const trailingPkIsNull =
      hasLastPk &&
      (lastPkValues[pkCols.length - 1] === null || lastPkValues[pkCols.length - 1] === undefined);

    if (trailingPkIsNull) {
      const sql = isSiteSettings
        ? `SELECT ${colList} FROM ${quotedTbl} WHERE ${IGNORED_KEYS_SQL} ORDER BY ${orderCols} LIMIT ? OFFSET ?`
        : `SELECT ${colList} FROM ${quotedTbl} ORDER BY ${orderCols} LIMIT ? OFFSET ?`;
      const args = isSiteSettings
        ? [...IGNORED_MIGRATION_SETTING_KEYS, rowLimit, offset]
        : [rowLimit, offset];
      return { sql, args };
    }

    const whereParts: string[] = [];
    const args: unknown[] = [];
    if (isSiteSettings) {
      whereParts.push(IGNORED_KEYS_SQL);
      args.push(...IGNORED_MIGRATION_SETTING_KEYS);
    }
    if (hasLastPk) {
      const quotedPk = pkCols.map(quoteIdent);
      const hasAnyNull = lastPkValues.some((val) => val === null || val === undefined);
      if (hasAnyNull) {
        whereParts.push(buildNullSafeKeysetClause(quotedPk, lastPkValues, args));
      } else if (quotedPk.length === 1) {
        whereParts.push(`${quotedPk[0]!} > ?`);
        args.push(lastPkValues[0]);
      } else {
        const pkPlaceholders = quotedPk.map(() => "?").join(", ");
        whereParts.push(`(${quotedPk.join(", ")}) > (${pkPlaceholders})`);
        args.push(...lastPkValues);
      }
    }
    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")} ` : "";
    args.push(rowLimit);
    return {
      sql: `SELECT ${colList} FROM ${quotedTbl} ${whereClause}ORDER BY ${orderCols} LIMIT ?`,
      args,
    };
  }

  const orderCols = table.columns[0] ? `ORDER BY ${quoteIdent(table.columns[0])} ASC` : "";
  const sql = isSiteSettings
    ? `SELECT ${colList} FROM ${quotedTbl} WHERE ${IGNORED_KEYS_SQL} ${orderCols} LIMIT ? OFFSET ?`
    : `SELECT ${colList} FROM ${quotedTbl} ${orderCols} LIMIT ? OFFSET ?`;
  const args = isSiteSettings
    ? [...IGNORED_MIGRATION_SETTING_KEYS, rowLimit, offset]
    : [rowLimit, offset];
  return { sql, args };
}

function appendPackedInserts(
  stmts: D1PreparedStatement[],
  targetDb: D1Database,
  rows: ReadonlyArray<Record<string, unknown>>,
  table: DbMigrationTablePlan,
  maxBindParams: number,
  options: { prefixSql: string; suffixSql: string; includeRowId: boolean },
): void {
  if (rows.length === 0) return;
  const colsPerRow = table.columns.length + (options.includeRowId ? 1 : 0);
  const rowsPerStmt = Math.max(1, Math.floor(maxBindParams / Math.max(1, colsPerRow)));
  const rowPlaceholder = `(${Array.from({ length: colsPerRow }, () => "?").join(", ")})`;

  for (let i = 0; i < rows.length; i += rowsPerStmt) {
    const chunk = rows.slice(i, i + rowsPerStmt);
    const valuesClause =
      chunk.length === 1
        ? rowPlaceholder
        : Array.from({ length: chunk.length }, () => rowPlaceholder).join(", ");
    const bindValues: unknown[] = [];
    for (const row of chunk) {
      if (options.includeRowId) bindValues.push(Number(row.__rin_rowid));
      for (const c of table.columns) bindValues.push(row[c] ?? null);
    }
    const suffix = options.suffixSql ? ` ${options.suffixSql}` : "";
    stmts.push(
      targetDb.prepare(`${options.prefixSql} VALUES ${valuesClause}${suffix}`).bind(...bindValues),
    );
  }
}

export function buildCopyStatements(
  targetDb: D1Database,
  table: DbMigrationTablePlan,
  selectedRows: ReadonlyArray<Record<string, unknown>>,
  maxBindParams: number,
): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [];
  const quotedTbl = quoteIdent(table.name);
  const colList = table.columns.map(quoteIdent).join(", ");

  if (table.isVirtualFts) {
    const placeholders = table.columns.map(() => "?").join(", ");
    for (const row of selectedRows) {
      const rid = Number(row.__rin_rowid);
      const vals = table.columns.map((c) => row[c] ?? null);
      stmts.push(targetDb.prepare(`DELETE FROM ${quotedTbl} WHERE rowid = ?`).bind(rid));
      stmts.push(
        targetDb
          .prepare(`INSERT INTO ${quotedTbl} (rowid, ${colList}) VALUES (?, ${placeholders})`)
          .bind(rid, ...vals),
      );
    }
    return stmts;
  }

  const pkCols = table.pkColumns ?? [];
  if (pkCols.length === 0) {
    const includeRowId = table.hasRowId;
    const targetCols = includeRowId ? `rowid, ${colList}` : colList;
    appendPackedInserts(stmts, targetDb, selectedRows, table, maxBindParams, {
      prefixSql: `INSERT OR IGNORE INTO ${quotedTbl} (${targetCols})`,
      suffixSql: "",
      includeRowId,
    });
    return stmts;
  }

  // Separate rows with NULL primary keys (allowed in SQLite non-WITHOUT ROWID tables)
  // so ON CONFLICT (pk) never inserts duplicate rows on Queue retries.
  const normalRows: Array<Record<string, unknown>> = [];
  const nullPkRows: Array<Record<string, unknown>> = [];
  for (const row of selectedRows) {
    if (pkCols.some((c) => row[c] === null || row[c] === undefined)) {
      nullPkRows.push(row);
    } else {
      normalRows.push(row);
    }
  }

  // Insert NULL-PK rows with explicit rowid first so auto-assigned rowids from
  // subsequent normal rows in the same chunk cannot collide with them under OR IGNORE.
  if (nullPkRows.length > 0) {
    const includeRowId = table.hasRowId;
    const targetCols = includeRowId ? `rowid, ${colList}` : colList;
    appendPackedInserts(stmts, targetDb, nullPkRows, table, maxBindParams, {
      prefixSql: `INSERT OR IGNORE INTO ${quotedTbl} (${targetCols})`,
      suffixSql: "",
      includeRowId,
    });
  }

  if (normalRows.length > 0) {
    const pkSet = new Set(pkCols);
    const nonPkCols = table.columns.filter((c) => !pkSet.has(c));
    const quotedPk = pkCols.map(quoteIdent).join(", ");
    const suffixSql =
      nonPkCols.length > 0
        ? `ON CONFLICT (${quotedPk}) DO UPDATE SET ${nonPkCols
            .map((c) => `${quoteIdent(c)} = excluded.${quoteIdent(c)}`)
            .join(", ")}`
        : "ON CONFLICT DO NOTHING";
    appendPackedInserts(stmts, targetDb, normalRows, table, maxBindParams, {
      prefixSql: `INSERT INTO ${quotedTbl} (${colList})`,
      suffixSql,
      includeRowId: false,
    });
  }

  return stmts;
}
