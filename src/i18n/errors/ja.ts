export const dbMigratorErrorsJa = {
  "dbMigrator.needTwoDatabases":
    "移行を実行するには 2 つの異なる D1 データベースバインディング（例: DB と DB_TARGET）が必要です",
  "dbMigrator.bindingNotFound": 'D1 データベースバインディング "{{name}}" が見つかりません',
  "dbMigrator.sameBinding": "移行元と移行先のバインディングは異なる必要があります",
  "dbMigrator.samePhysicalDatabase":
    "移行元と移行先のバインディングが同一の物理 D1 データベースを指しています",
  "dbMigrator.targetNotEmpty":
    "移行先の D1 データベースが空ではありません。上書き移行を行う場合は上書きオプションを有効にしてください",
  "dbMigrator.jobAlreadyRunning": "D1 データベース移行ジョブは既に実行中です",
  "dbMigrator.invalidPayload": "データベース移行パラメータが無効です",
} as const;
