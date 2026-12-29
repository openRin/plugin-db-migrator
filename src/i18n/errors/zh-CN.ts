export const dbMigratorErrorsZhCN = {
  "dbMigrator.needTwoDatabases": "需要绑定两个不同的 D1 数据库（例如 DB 与 DB_TARGET）才能执行迁移",
  "dbMigrator.bindingNotFound": '未找到 D1 数据库绑定 "{{name}}"',
  "dbMigrator.sameBinding": "源数据库与目标数据库不能选择同一个绑定名",
  "dbMigrator.samePhysicalDatabase": "源绑定与目标绑定指向了同一个物理 D1 数据库，无法原地自迁移",
  "dbMigrator.targetNotEmpty": "目标 D1 数据库非空，如需覆盖迁移请先确认覆盖选项",
  "dbMigrator.jobAlreadyRunning": "当前已有 D1 数据库迁移任务正在执行中",
  "dbMigrator.invalidPayload": "数据库迁移参数无效",
} as const;
