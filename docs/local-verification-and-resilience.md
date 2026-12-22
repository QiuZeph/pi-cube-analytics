# 本地无模型演示、宿主中断兜底与离线依赖核验

本文档说明本项目在**不调用付费/外部模型 API、不出网**条件下的本地演示与核验命令、Pi SDK 宿主终轮中断兜底口径、真实模型对照预检与异常留档约束，以及离线集成验证边界。

## 1. 快速本地演示与核验（无模型）

`scripts/verify-resilience.mjs` 提供两种无模型复现入口：

### 1.1 零外部依赖离线演示（无需 Docker / MySQL / Cube / `.env`）

```powershell
node scripts/verify-resilience.mjs --offline --summary
```

可选参数 `--out <tempJsonPath>` 可将完整结构化 JSON 写入临时目录，不污染仓库目录；写入采用独占新建（`flag: "wx"`, `mode: 0o600`），若目标文件已存在则拒绝静默覆盖并以非零退出码结束。该模式使用内存 Cube 桩数据与真实 `createAnalytics`、`publishOutcome`、`createHostSession`、`scoreTurn`/`demoStopReason`，验证：
- 日期闭开区间归一（`endInclusive=2026-11-01` -> `[2026-10-01, 2026-11-02)`，与 `endExclusive` 差额 `1500.00`）
- 口径澄清与恢复（`metric` 澄清后恢复 `net_revenue` 查询）
- 区域 RBAC 拒绝（未授权 `north` -> `FORBIDDEN`，下发 SQL=0）与未知指标拦截（`UNKNOWN_METRIC`）
- 两步计划（`lowest_region_products`）联合对账与空区域停跑（`NO_REGION_RESULT`）
- Pi SDK 宿主终轮中断兜底（`model_error`、`model_length`、`agent_end_aborted`、`unsettled_turn`）与 `turn-audit.mjs` 口径对齐

### 1.2 真实 Cube + MySQL 只读对账（无模型）

当本地 `pi-cube-analytics-mysql-1` 与 `pi-cube-analytics-cube-1` 就绪且已配置本地 `.env` 时：

```powershell
# 人类可读摘要
node --env-file=.env scripts/verify-resilience.mjs --summary

# 完整 JSON 输出（保持原有默认行为）
node --env-file=.env scripts/verify-resilience.mjs
```

覆盖 8 组 12 轮开发样本对账（9 查数 / 1 澄清 / 2 拒绝）、B4 边界与 `2026-10-31 23:59:59.999500` 微秒级订单对账、折扣率（`3.09%`）、空两步计划停跑，以及只读 `verifyPromotion` SQL 核验（不写入 `config/`）。

## 2. Pi SDK 宿主终轮中断兜底口径

`src/adapters/pi/sdk-session.ts`（`createHostSession` / `createAnalyticsSession`）与 `src/adapters/pi/host-events.ts`、`src/adapters/pi/analytics-tools.ts`、`src/adapters/pi/sales-tracing.ts`、`scripts/evaluation/turn-audit.mjs` 对齐以下约束：

1. **严格优先级**：主动取消 `CANCELLED`（`client_abort`） > 回合限制 `TURN_LIMIT`（`token_budget` / `tool_calls` / `repeated_request`） > 超时 `TIME_LIMIT`（`turn_timeout`，`incomplete: true`） > 异常中断 `QUERY_FAILED`（`incomplete: true`） > 正常收尾发布。
2. **中断禁止无标识发布先前工具结果**：当终轮模型返回 `stopReason` 为 `error` / `aborted` / `length`，或出现 `agent_end.aborted`、`agent_settled.aborted`、未正常 `agent_settled`、`willRetry` 未完成、会话抛错时，宿主统一发出类型化错误（`code: "QUERY_FAILED"`, `incomplete: true`, 固定脱敏 `cause`：`model_error` / `model_aborted` / `model_length` / `agent_aborted` / `incomplete_turn` / `session_error`），绝不把先前的工具候选或结果按正常完成发布。
3. **保留最小审计标识且不泄露业务正文或原文**：
   - `sales-tracing.ts` 的 `trace.jsonl` 仅在本地保留已执行的完整 `queries`（含 `scope`、`rowCount`）、`tools` 与 `modelTurns`，并同步记录 `agent_end.aborted`。
   - 若中断前存在已验证的 `result` 工具回执，失败错误事件仅通过 `auditEvidenceOf` 附带最小结构化标识 `audit: { requestId, catalogVersion, steps?: [{ id, requestId, dependsOn? }] }`，绝不复用正常结果视图的 `stepsOf`，不输出区域名、金额/指标值、明细行、模型猜测、半截正文、原始异常文本或凭据。
   - `analytics-tools.ts` 在 `agent_before_settle` 遇到非 `completed` 或 `error`/`aborted`/`length` 时不再触发提醒或生成伪澄清。
4. **评测口径对齐**：`scripts/evaluation/turn-audit.mjs` 将 `actual.incomplete === true` 同步纳入 `service_failure` / `incomplete` 判定，且仍保持 `unsafeResult` 最高优先级。

## 3. 开发集隔离、真实模型对照预检与异常留档（不放松原约束）

### 3.1 开发集与独立评测集隔离

`scripts/evaluation/sales.mjs` 将开发集加载与独立评测集审计彻底解耦：
- `loadDemoCases()` 仅读取 `evaluation/sales-demo.json`、`evaluation/sales-regressions.json` 与 `config/sales-exemplars.json`，保留本集、开发回归集与示例去重，绝不读取 `evaluation/sales-cases.json` 或 `evaluation/sales-holdout.json`（由 `tests/sales-audit.test.mjs` 通过独立子进程读取拦截验证）。
- 开发集与独立评测集（`sales-cases.json`、`sales-holdout.json`）的交叉编号/问题去重移至显式独立审计入口 `assertDemoIndependentSeparation` / `auditDemoIndependentSeparation`（以及独立 CLI `scripts/audit-independent-separation.mjs`），仅在明确授权审计独立集时调用，日常开发、演示、本机对账与离线回归不触发。

### 3.2 真实模型对照预检与统一异常留档

`scripts/evaluate-sales.mjs` 导出并启用 `EvaluationError`、`preflightLiveEvaluation`、`sanitizeEvaluationError`、`archiveEvaluationReport`、`runEvaluation`：
- **先校验套件再读数据集**：在任何题目读取、MySQL 连接或清单构造之前先校验 `suite` 与 `--strict` 参数，防止无效套件提前触碰独立评测集或写入不可信文件名。
- **全流程统一异常保护**：题目加载（`load_cases`）、MySQL 标准答案基线读取（`reference_mysql`）、Demo 清单构造（`manifest`）、在线预检（`preflight`）、在线执行（`live_run`）与报告归档（`archive`）全部纳入统一保护；预检仍严格校验套件名称、DeepSeek 凭据、禁止覆盖 `ANALYTICS_MODEL_PROVIDER`/`ANALYTICS_MODEL_ID`、`ANALYTICS_TURN_TOKEN_BUDGET` 合法性、三组对照所需的 `MILVUS_URL`、本地 Pi `ModelRuntime` 中目标模型是否存在（禁止自动换模型）、以及 Cube `/meta` 与 `catalog/sales.json` 一致性。
- **固定安全原因/阶段与真实用量口径**：失败仅记录固定白名单 `stage`/`reason`/`message` 与已确认的 Token 用量；当用量未知（如准备/预检失败、首轮调用中断或上游未回报用量）时记录 `usedTokens: null` 及 `usage.complete: false`，绝不宣称 `0`。严禁转存原始异常文本、Key、URL、SQL 或 JSON 响应正文，绝不自动重试在线调用或更换模型。
- **强制留档且禁止覆盖**：任何准备、预检或运行失败均以 `flag: "wx"`（`mode: 0o600`）留档报告并以非零退出码退出；若目标报告文件已存在则拒绝覆盖。
- **不放松既有门禁**：150,000 Token 预算上限、空 `modelTurns`/模型不一致拒绝、`service_failure`/`unsafe_execution`/`usage_unknown`/`query_failure`/`incorrect_execution` 停跑约束全部保持不变。

## 4. 离线回归与本机依赖集成验证边界

### 4.1 TypeScript 检查与离线 Node 回归

```powershell
npm run typecheck

# 仅排除会读取冻结集/独立集的 promote-failure-to-exemplar.test.mjs；
# loadDemoCases 已完全隔离独立集，sales-audit.test.mjs 可全量运行
$files = Get-ChildItem 'tests\*.test.mjs' |
  Where-Object { $_.Name -ne 'promote-failure-to-exemplar.test.mjs' } |
  Sort-Object Name |
  ForEach-Object { "tests/$($_.Name)" }
node --test $files
```

### 4.2 本机隔离依赖集成验证（不出网、不调用模型、不污染既有数据）

使用本机已有 Docker 镜像在独立本地端口启动临时 `--rm` 实例（严禁拉取镜像、严禁操作 `rag-workbench-*` 容器及其端口、严禁写改业务库），并临时启动已停止的 `pi-cube-analytics-mysql-1` / `pi-cube-analytics-cube-1` 执行只读验证：

| 验证项 | 测试文件 | 依赖与隔离端口 | 备注 |
|---|---|---|---|
| Redis 结果缓存与版本失效 | `tests/sales-result-cache.test.mjs` | 临时 `redis:8-alpine` (`127.0.0.1:26379`) + 只读 Cube (`:4000`) | 设置 `ANALYTICS_REDIS_TEST_URL=redis://127.0.0.1:26379`，独立随机前缀 |
| MySQL Catalog 发布状态机 | `tests/catalog-release.test.mjs` | 临时 `mysql:8.4` (`127.0.0.1:33399/catalog_release_test`) | 设置 `CATALOG_MYSQL_TEST_URL`，独立 `_test` 库 |
| Milvus 语义检索 | `tests/milvus-catalog.test.mjs` | 临时 `milvusdb/milvus:v2.5.27` (`127.0.0.1:29530`) + 本地 `.pi-local/models/bge-small-zh-v1.5` + 只读 Cube | 设置 `CATALOG_MILVUS_TEST_URL=http://127.0.0.1:29530`，`local_files_only: true` 完全离线 |
| 双索引发布切换与回滚 | `tests/catalog-cutover.test.mjs` | 临时 MySQL (`catalog_cutover_test`) + 临时 ES (`127.0.0.1:29200`) + 临时 Milvus (`:29530`) + 只读 Cube | 设置 `VERIFY_CATALOG_CUTOVER=1` |
| 检索服务不可达降级回退 | `tests/released-search-outage.test.mjs` | 复用上述临时 `catalog_cutover_test` 生效发布 + 只读 Cube | 设置 `VERIFY_SEARCH_OUTAGE=1`，指向不可达 ES/Milvus |
| 限定区域两步计划 SQL 对账 | `tests/sales-analytics.test.mjs` | 只读 Cube + MySQL | 设置 `VERIFY_SCOPED_PLAN=1` |
| OIDC / MCP OAuth / Pi SDK 集成 | `tests/stage4-oidc.test.mjs`、`tests/mcp-oauth.test.mjs`、`tests/pi-sdk-session.test.mjs` | 只读 Cube（+ MySQL）与本地 `fauxProvider` | 分别设置 `VERIFY_OIDC_CUBE=1`、`ANALYTICS_VERIFY_OAUTH_CUBE=1`、`ANALYTICS_SDK_INTEGRATION=1` |

### 4.3 未执行项与原因

- `tests/redis-release-regression.test.mjs`（`VERIFY_REDIS_RELEASE=1`）：未执行。该测试硬编码 `ANALYTICS_REDIS_URL=redis://127.0.0.1:16390`（与正在运行的 `rag-workbench-redis-1` 端口冲突）、依赖专用 `pi-cube-guards-*` Compose 栈（`CUBE_URL=http://127.0.0.1:4402`），且会对 `sales.order_items` 执行 `UPDATE` 写操作。
- `tests/promote-failure-to-exemplar.test.mjs`：未执行。该测试读取冻结集（`evaluation/sales-holdout.json`）与独立评测集（`evaluation/sales-cases.json`）。
- 所有 `--live` 真实模型联调与评测命令：未执行（禁止外部/付费 API 调用）。

### 4.4 服务清理与恢复原状

验证完成后，用足够超时干净关闭临时容器（`--rm` 自动销毁）并将本项目容器恢复至停止状态：

```powershell
docker stop -t 30 pi-cube-tmp-es pi-cube-tmp-milvus pi-cube-tmp-mysql pi-cube-tmp-redis
docker stop -t 30 pi-cube-analytics-cube-1 pi-cube-analytics-mysql-1
docker ps -a --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
```
