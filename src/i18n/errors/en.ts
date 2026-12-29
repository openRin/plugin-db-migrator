export const dbMigratorErrorsEn = {
  "dbMigrator.needTwoDatabases":
    "Two distinct D1 database bindings are required (for example DB and DB_TARGET)",
  "dbMigrator.bindingNotFound": 'D1 database binding "{{name}}" was not found',
  "dbMigrator.sameBinding": "Source and target bindings must be different",
  "dbMigrator.samePhysicalDatabase":
    "Source and target bindings point to the exact same physical D1 database",
  "dbMigrator.targetNotEmpty":
    "Target D1 database is not empty; enable overwriteTarget to replace its contents",
  "dbMigrator.jobAlreadyRunning": "A D1 database migration job is already running",
  "dbMigrator.invalidPayload": "Invalid database migration parameters",
} as const;
