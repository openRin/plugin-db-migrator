# D1 跨区域迁移

`db-migrator`（`@openrin/plugin-db-migrator`）是适用于**任何基于 OpenRin 的应用**（Rin、Stats 及自定义应用）的官方数据库迁移插件。它可将整个站点数据库安全迁移到同一个 Worker 上绑定的另一个 Cloudflare D1 实例（例如从 `wnam` 跨区域迁移至 `apac`，或平滑切换新实例）。

> [!NOTE]
> **前置条件**
>
> - 同一个 Worker 上至少绑定 **2 个物理独立的 D1 数据库**（例如源库 `DB` 与目标库 `DB_TARGET`）；
> - Worker 已绑定 **`TASK_QUEUE`**（迁移引擎通过 Cloudflare Queue 分片执行 DDL、复制与校验）。

## 界面预览

![D1 跨区域迁移后台绑定检查与环境就绪诊断面板](/screenshots/plugin-db-migrator-admin.webp)

## 4 步迁移向导流程

1. **安装插件**：在 **管理后台 → 模块** 中一键安装 `openRin/plugin-db-migrator`，或在部署环境变量中添加：

```bash
RIN_PLUGINS="openRin/plugin-db-migrator#main"
```

2. **在 `wrangler.jsonc` 绑定源与目标 D1**：

```jsonc
{
  "d1_databases": [
    { "binding": "DB", "database_name": "app-old", "database_id": "<old-id>" },
    { "binding": "DB_TARGET", "database_name": "app-apac", "database_id": "<new-id>" }
  ]
}
```

3. **运行迁移向导**：重新部署后进入管理后台「系统 → 数据库迁移」（`/admin/db-migrator`），选择源绑定 `DB` 与目标绑定 `DB_TARGET` 并启动迁移（若目标库非空，需显式勾选覆盖）。
4. **校验与切换**：等待所有表状态显示 `completed`（源/目标行数核验一致）后，将主绑定 `DB` 的 `database_id` 切换至新库、移除临时绑定（并可按需移除 `openRin/plugin-db-migrator#main`），重新部署即完成切换。

## 安全与一致性保障

- **物理同库防呆校验**：启动前向源库写入一次性探针键 `db_migrator.probe` 并检测目标库是否可见，杜绝将两个指向同一物理实例的绑定误设为源/目标导致自覆盖（源库缺少 `site_settings` 表时安全跳过探针写入）。
- **外键拓扑排序与 FTS5 支持**：自动跳过 `sqlite_*`、`_cf_*` 及 FTS5 影子表；按 `PRAGMA foreign_key_list` 先建先写父表（覆盖清表时逆序删除），FTS5 虚拟表保留精确 `rowid`。
- **控制键自过滤**：复制 `site_settings` 时自动排除 `db_migrator.job` 与 `db_migrator.probe`。
- **有界分片预算**：每片最多读取 **100 行** 且单批 SQL 估算负载不超过 **256 KB**，稳定适配 Workers Free Tier 与 D1 请求限制。

<details>
<summary>开发者参考：清单、HTTP API 与 Queue 三阶段流水线</summary>

### 清单与依赖（`rin.plugin.json`）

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

### 管理端 HTTP API

所有接口挂载于 `/api/v1/admin/db-migrator`，要求 `site:manage` 权限且强制 `X-Rin-Cache-Scope: none`：

| 方法与路径 | 请求 / 查询参数 | 说明 |
| --- | --- | --- |
| `GET /api/v1/admin/db-migrator/status` | 可选 `?light=1`（跳过行数统计快速轮询） | 返回检测到的全部 D1 绑定、`queueBound` 状态与当前迁移任务 `job`。 |
| `POST /api/v1/admin/db-migrator/start` | `{ sourceBinding, targetBinding, overwriteTarget? }` | 校验双绑定物理独立；目标非空且未启用 `overwriteTarget` 时返回 `409 CONFLICT`。通过后内省 Schema、写入任务并入队 `db-migrator:prepare`，返回 `202 Accepted`。 |
| `POST /api/v1/admin/db-migrator/cancel` | 无 | 将 `running` 任务标记为 `cancelled`，后续队列消息检测状态后自动终止。 |
| `DELETE /api/v1/admin/db-migrator/job` | 无 | 清除已结束/失败/取消的任务记录（运行中返回 `409 CONFLICT`）。 |

### Queue 三阶段流水线

| 阶段 / Queue `type` | 批处理策略 | 行为说明 |
| --- | --- | --- |
| 1. `db-migrator:prepare` | 每次 8 条 DDL（`DDL_CHUNK_SIZE = 8`） | 若启用 `overwriteTarget`，先逆序执行 `dropStatements`，再执行 `CREATE TABLE/VIRTUAL TABLE/INDEX/VIEW/TRIGGER IF NOT EXISTS`；完成后转入 `copying`（全空库直接转 `verifying`）。 |
| 2. `db-migrator:copy-chunk` | 每片 `<= 100` 行且 `<= 256 KB` | 含单列/复合主键的表使用游标分页（含可空主键 NULL 安全回退）；无主键表按首列 `LIMIT/OFFSET` 推进；使用 `ON CONFLICT ... DO UPDATE` / `DO NOTHING`（无主键或可空主键行保留 `rowid` 并使用 `INSERT OR IGNORE`）保证重试幂等且不触发 `ON DELETE CASCADE`。 |
| 3. `db-migrator:verify` | 每次校验 8 张表（`VERIFY_TABLE_CHUNK = 8`） | 逐表比对源/目标行数；全部一致置为 `completed`，存在差异置为 `completed_with_warnings`。 |

### 存储复用

无独立建表或迁移。任务进度以 JSON 形式暂存于 `site_settings` 表的 `db_migrator.job` 键中，同库检测使用临时键 `db_migrator.probe`。

</details>
