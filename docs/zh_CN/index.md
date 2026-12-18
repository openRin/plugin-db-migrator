# D1 跨区域迁移

`db-migrator`（包名 `@openrin/plugin-db-migrator`，仓库 `openRin/plugin-db-migrator`）是 OpenRin 通用官方插件，适用于 **任何基于 OpenRin 的应用**（如 Rin、Stats 及自定义 OpenRin 应用），用于将整个站点数据库安全、无停机风险地从一个 Cloudflare D1 实例迁移到另一个已绑定的 D1 实例（例如跨区域从 `wnam` 迁移至 `apac`，或切换新的 D1 实例）。迁移引擎通过 `sqlite_master` 自动内省表结构、外键拓扑排序、`WITHOUT ROWID` 表与 FTS5 虚拟表，再借助 Cloudflare Queue 按行与字节预算分片复制并逐表校验行数。

## 架构与目录结构

```text
plugin-db-migrator/
├── rin.plugin.json
├── package.json
├── README.md
├── docs/
│   ├── zh_CN/index.md
│   └── en_US/index.md
└── src/
    ├── server.ts                        # 服务端入口：注册 4 语言服务端错误、/v1/admin/db-migrator 路由与 3 个 Queue 消费者
    ├── admin.ts                         # 管理端入口：注入 4 语言词条、注册 /db-migrator 路由与系统菜单项
    ├── server/
    │   ├── routes.ts                    # GET /status、POST /start、POST /cancel、DELETE /job
    │   ├── errors.ts                    # 自包含 4 语言服务端错误注册（dbMigrator.*）
    │   ├── schema.ts                    # sqlite_master 内省、外键拓扑排序、FTS5 影子表过滤与 DDL 规范化
    │   ├── engine.ts                    # 分片数据复制（copy-chunk）与逐表校验（verify）
    │   ├── engine-prepare.ts            # 目标库 DDL 分批建表/清表（prepare）
    │   ├── engine-job.ts                # 物理同库探针检测、任务状态持久化与行字节估算
    │   └── types.ts                     # Schema 校验、任务常量与 DTO 定义
    └── admin/
        ├── DbMigratorPage.vue           # 迁移向导与绑定选择主页面
        ├── DbMigratorProgressCard.vue   # 阶段进度条与取消/清理控制
        ├── DbMigratorTableList.vue      # 逐表源/目标行数与校验状态列表
        ├── use-db-migrator.ts           # 状态轮询与操作 Composable
        ├── use-db-migrator-i18n.ts      # 插件自包含多语言 Hook
        ├── i18n.ts                      # 4 语言字典聚合与编译期键一致性校验
        ├── locales/                     # en / zh-CN / zh-TW / ja 管理端翻译
        └── api.ts                       # 管理端 API 客户端
```

### 安全与一致性保障

- **物理同库防呆校验（`assertDistinctPhysicalDatabases`）**：启动迁移前向源库写入一次性探针键 `db_migrator.probe` 并检测目标库是否可见，防止将指向同一个物理 D1 实例的两个绑定误配置为源/目标导致自覆盖。
- **外键拓扑排序与 FTS5 支持（`server/schema.ts`）**：
  - 自动跳过 `sqlite_*`、`_cf_*` 内部表及 FTS5 影子表（`*_data`、`*_idx`、`*_content`、`*_docsize`、`*_config`）。
  - 通过 `PRAGMA foreign_key_list` 对普通表执行拓扑排序，确保父表先建先写、子表后建后写，覆盖清表时逆序删除。
  - FTS5 虚拟表在目标库按 `rowid` 先删后插，保留精确的 `rowid` 对齐关系。
- **自过滤元数据**：复制 `site_settings` 时自动排除 `db_migrator.job` 与 `db_migrator.probe` 两个迁移控制键，避免污染目标库。
- **双阈值分片预算（`server/engine.ts`）**：每片最多读取 **25 行**（`COPY_ROW_LIMIT = 25`）且单批 SQL 估算负载不超过 **256 KB**（`COPY_PAYLOAD_BUDGET_BYTES`），保证在 Workers Free Tier CPU 与 D1 请求大小限制内稳定执行。

## 清单与能力声明

| 字段 | 值 |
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

服务端依赖声明：`inject: { required: ["router"], optional: ["queue"] }`。

## HTTP API 与 Queue 状态机

### 管理端 HTTP API

所有接口挂载在 `/api/v1/admin/db-migrator`，要求 `site:manage` 权限且强制 `X-Rin-Cache-Scope: none`：

| 方法与路径 | 请求 / 查询参数 | 说明 |
| --- | --- | --- |
| `GET /api/v1/admin/db-migrator/status` | 可选 `?light=1`（跳过行数统计快速轮询） | 检测 Worker 上所有 D1 绑定（`resolveAllD1Bindings`）、`queueBound` 状态与当前迁移任务 `job`。 |
| `POST /api/v1/admin/db-migrator/start` | `{ sourceBinding, targetBinding, overwriteTarget? }` | 校验双绑定存在且物理独立；若目标库非空且 `overwriteTarget !== true` 返回 `409 CONFLICT`。通过后内省 Schema、写入任务并入队 `db-migrator:prepare`，返回 `202 Accepted`。 |
| `POST /api/v1/admin/db-migrator/cancel` | 无 | 将 `running` 任务标记为 `cancelled`，后续队列消息检测到状态变化后自动终止。 |
| `DELETE /api/v1/admin/db-migrator/job` | 无 | 清除已结束/失败/取消的任务记录（运行中返回 `409 CONFLICT`）。 |

### Queue 三阶段状态机

| 阶段 / Queue `type` | 批处理策略 | 行为说明 |
| --- | --- | --- |
| 1. `db-migrator:prepare` | 每次 8 条 DDL（`DDL_CHUNK_SIZE = 8`） | 若启用 `overwriteTarget`，先逆序执行 `dropStatements`，再按顺序执行 `CREATE TABLE/VIRTUAL TABLE/INDEX/VIEW/TRIGGER IF NOT EXISTS`。完成后转入 `copying`（全空库则直接转 `verifying`）。 |
| 2. `db-migrator:copy-chunk` | 每片 ≤ 25 行且 ≤ 256 KB | 含 `rowid` 的表采用游标 `WHERE rowid > ?` 推进；`WITHOUT ROWID` 表按首列排序 `LIMIT/OFFSET` 推进；使用 `INSERT OR REPLACE` 保证队列重试幂等。 |
| 3. `db-migrator:verify` | 每次校验 8 张表（`VERIFY_TABLE_CHUNK = 8`） | 逐表比对源库与目标库行数；全部一致置为 `completed`，存在差异置为 `completed_with_warnings`。 |

## 数据库表与迁移

无独立数据库表或迁移。任务进度以 JSON 形式暂存于主数据库 `site_settings` 表的 `db_migrator.job` 键中，同库检测使用临时键 `db_migrator.probe`。任何包含标准 OpenRin `site_settings` 表的应用均可直接安装使用。

## 安装、配置与跨区域迁移流程

1. **安装插件**（在任意 OpenRin 应用的构建环境变量 `RIN_PLUGINS` 中引入本仓库）：

```bash
RIN_PLUGINS="openRin/plugin-db-migrator#main"
```

2. **在 `wrangler.jsonc` 或 Cloudflare Dashboard 同时绑定源 D1 与新区域目标 D1**（需确保 `TASK_QUEUE` 已绑定）：

```jsonc
{
  "d1_databases": [
    { "binding": "DB", "database_name": "app-old", "database_id": "<old-id>" },
    { "binding": "DB_TARGET", "database_name": "app-apac", "database_id": "<new-id>" }
  ]
}
```

3. 重新部署后进入管理后台「系统 -> 数据库迁移」（`/db-migrator`），选择源绑定 `DB` 与目标绑定 `DB_TARGET` 并启动迁移。
4. 等待所有表状态显示 `completed`（校验通过）后，将主绑定 `DB` 切换至新 `database_id`，移除临时绑定并可从 `RIN_PLUGINS` 中移除 `openRin/plugin-db-migrator#main` 后重新部署。
