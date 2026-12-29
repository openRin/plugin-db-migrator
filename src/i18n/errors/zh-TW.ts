export const dbMigratorErrorsZhTW = {
  "dbMigrator.needTwoDatabases": "需要綁定兩個不同的 D1 資料庫（例如 DB 與 DB_TARGET）才能執行遷移",
  "dbMigrator.bindingNotFound": '找不到 D1 資料庫綁定 "{{name}}"',
  "dbMigrator.sameBinding": "來源資料庫與目標資料庫不能選擇相同的綁定名稱",
  "dbMigrator.samePhysicalDatabase": "來源綁定與目標綁定指向同一個實體 D1 資料庫，無法進行原地遷移",
  "dbMigrator.targetNotEmpty": "目標 D1 資料庫非空，如需覆寫遷移請先確認覆寫選項",
  "dbMigrator.jobAlreadyRunning": "目前已有 D1 資料庫遷移任務正在執行中",
  "dbMigrator.invalidPayload": "資料庫遷移參數無效",
} as const;
