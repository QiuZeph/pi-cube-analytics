# 销售评测与错误回流

## 本地交付回归

准备已发布的测试 Catalog、Milvus 和 Elasticsearch，并将 `CATALOG_MYSQL_URL` 指向独立的 `_test` 数据库。验收需要在测试库切换发布指针，已有生效发布会在测试结束后恢复。设置 `CATALOG_ELASTICSEARCH_URL`、`MILVUS_URL`，清除 `CATALOG_SEARCH_PREVIEW_RELEASE`。先启动普通查询环境，再启动单独的数据变更环境。

```powershell
$env:CUBE_PORT = "4402"
docker compose --env-file .env -p pi-cube-cache-regression -f deploy/compose.yaml up -d --wait
Get-Content -Raw db/fixtures/003-sales.sql | docker exec -i pi-cube-cache-regression-postgres-1 psql -U analytics_admin -d analytics -v ON_ERROR_STOP=1
Remove-Item Env:CUBE_PORT
$env:ANALYTICS_REDIS_PORT = "16390"
docker compose -p pi-cube-cache-redis-regression -f deploy/compose.redis.yaml up -d --wait
node --env-file=.env scripts/verify-delivery.mjs
```

验收依次检查双索引构建和回滚、Pi 与 MCP 排名和独立 SQL 对账、Redis 数据变更及撤权和断线回源、检索故障降级。报告存入 `.pi-local/delivery-*.json`，其中保留各项耗时和查数请求号。Pi 使用固定验收模型。

## Agent 请求预算与故障验收

销售问数每轮最多调用八次工具，最多等待 30 秒，默认累计 Token 预算为 64,000。通过 `ANALYTICS_TURN_TOKEN_BUDGET` 配置预算。Pi 在模型报告实际用量后累计计数，达到预算即取消当前回合并拒绝进一步的工具调用。单次模型回复可以超过剩余预算。

`node --test tests/pi-analytics-tools.test.mjs tests/cube-client.test.mjs tests/sales-analytics.test.mjs tests/sales-result-cache.test.mjs` 覆盖预算重置、重复检索、查询取消、Cube 瞬时与持续故障、多步停止和 Redis 故障回源。Elasticsearch 不可用时，同版本发布快照仍支持授权范围内的精确值匹配。

## Redis 查询结果缓存

启动 `docker compose -f deploy/compose.redis.yaml up -d --wait`，配置 `ANALYTICS_REDIS_URL=redis://127.0.0.1:16389`。TTL 默认 60 秒。每次销售数据批次提交并可查询后，由发布流程写入新的唯一批次 ID，例如 `docker compose -f deploy/compose.redis.yaml exec -T redis redis-cli SET analytics:sales:data-version sales-batch-20261202-01`。同一批次 ID 只用于同一份数据。批次 ID 缺失时直接查询 Cube。

缓存按身份、指标权限、区域范围、目录发布、数据批次及实际 Cube Query 隔离。每次请求照常鉴权并验证查询条件，回源请求使用 Cube 的 `no-cache` 模式，避免把 Cube 内存中的旧结果写入新批次。缓存只保存成功返回的原始行。响应的请求号、权限和展示字段由应用重新生成。

真实服务测试使用 `ANALYTICS_REDIS_TEST_URL=redis://127.0.0.1:16389`，执行 `node --env-file=.env --test tests/sales-result-cache.test.mjs`。发布切换测试需要真实的 MySQL 测试库和双索引服务，设置 `VERIFY_CATALOG_CUTOVER=1` 后执行 `node --env-file=.env --test tests/catalog-cutover.test.mjs`。测试会在同一 MCP 会话中切换发布和回滚。

## Cube 声明式权限验收

用独立项目启动和生产相同版本的 Cube Core 与 PostgreSQL。测试模型只有虚构数据，主应用的权限配置不参与测试。

```powershell
$env:CUBE_PORT = "4401"
docker compose --env-file .env -p pi-cube-policy-test -f deploy/compose.yaml -f deploy/compose.cube-policy-test.yaml up -d --wait
node --env-file=.env scripts/verify-cube-policy.mjs
docker compose --env-file .env -p pi-cube-policy-test -f deploy/compose.yaml -f deploy/compose.cube-policy-test.yaml stop
```

普通角色的元数据隐藏虚构敏感列，直接请求该列时无法读取数据。华东和华南身份各自只能查到本区，审计角色也受区域条件约束。

## 目录发布与商品检索联调

启动 `deploy/compose.mysql.yaml` 和 `deploy/compose.elasticsearch.yaml` 中的本机服务。设置 `CATALOG_MYSQL_PASSWORD`、指向目录数据库的 `CATALOG_MYSQL_URL`、标识当前 Cube 模型的 `CUBE_MODEL_VERSION`，以及 `CATALOG_ELASTICSEARCH_URL=http://127.0.0.1:19200`。

```powershell
npm run catalog:sales -- --release stage october-example
npm run catalog:sales -- --release index-values october-example
$env:CATALOG_SEARCH_PREVIEW_RELEASE = "october-example"
npm run verify:mcp
```

预览适合本地联调，服务启动时会校验索引对应的目录版本。常规运行使用 MySQL 当前生效的目录版本。正式发布要求 Elasticsearch 和 Milvus 两种索引均已就绪。切换目录后重启消费者加载新版本。

语义检索使用本地 BGE-small-zh-v1.5 模型。将 [固定版本](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781) 的 `config.json`、`tokenizer.json`、`tokenizer_config.json` 和 `onnx/model_quantized.onnx` 保存到 `.pi-local/models/bge-small-zh-v1.5`，或通过 `CATALOG_EMBEDDING_MODEL_PATH` 指定目录。应用会核对模型文件摘要。

```powershell
docker compose -f deploy/compose.milvus.yaml up -d --wait
$env:MILVUS_URL = "http://127.0.0.1:19530"
npm run catalog:sales -- --release index-semantic october-example
npm run catalog:sales -- --release publish october-example
Remove-Item Env:CATALOG_SEARCH_PREVIEW_RELEASE -ErrorAction SilentlyContinue
npm run verify:mcp
```

指标和维度优先用已有名称匹配，找不到时再调用 Milvus。授权候选范围在向量检索前传入，返回结果还会按目录复核。验收同时检查口语问法和「收入」的原有歧义。

进阶开发使用同一套[十月华东样本答案](./october-east.json)和[独立 PostgreSQL SQL](./october-east.sql)对账。在已经运行的本地样本环境执行 `npm run sales:setup`，然后执行 `npm run verify:sales-baseline`。只读账号查询十月华东键盘的两笔明细，销售总额为 300.00 元，净收入为 285.00 元，华东全部商品净收入为 1536.00 元。结束时间为上海时区 11 月 1 日零点，排除 11 月成交的键盘订单。实际结果、SQL 和样本文件摘要保存在 `.pi-local/sales-baseline.json`。现有 Pi、Cube、权限和排序回归由 `npm run verify:all` 验收。

[独立题库](./sales-cases.json)的每个案例指定测试身份范围、提问顺序以及预期结果、澄清或拒绝。查数由只读 PostgreSQL 查询生成标准结果，比较指标、行和金额，另外验证统计区间、分组和排序。与[提示词示例](../config/sales-exemplars.json)重复的问句会在加载时被拦截。加入新题时还应由人工检查同义改写，避免把训练题带进独立评测。

先启动本地 Cube 和 PostgreSQL 样本环境，并生成销售 Catalog。真实三组对照还需要设置 `MILVUS_URL`、准备中文向量模型、发布指标目录，并用下面的命令建立独立的 Few-shot 示例索引。

```powershell
npm run eval:sales
node --env-file=.env scripts/build-example-index.ts
npm run eval:sales -- --live
npm run eval:sales -- --suite regression --live --strict
```

默认评测仅生成标准 SQL 和参考结果。独立评测和回归题的参考结果也会在 `npm run verify:all` 中生成。真实评测用同一 DeepSeek 模型、Catalog、数据和业务时钟跑关闭示例、关键词召回、向量召回三组，每个案例使用新会话。真实回归命令运行历史回归题与已复核的失败案例，带 `--strict` 时有失败就返回非零退出码。`--strict` 也适用于独立评测。若在不该出数的回合返回数据，或发现返回了未授权区域，评测直接标记为失败。

报告存入 `.pi-local/evaluation/`。报告分别统计执行结果匹配、完整条件检查、澄清和拒绝，记录实际示例注入、P50/P95 延迟、输入输出及缓存 Token，以及 Pi 模型目录按用量估算的美元费用。

在代码版本 `5ed1399` 上复跑真实 DeepSeek 三组对照，执行结果分别匹配 11/12、12/12、12/12，实际注入示例的回合数分别为 0、1、3。关闭组在缺少时间范围的用例上返回了不符合预期的澄清，随后一轮未得到预期结果。三组越权和未定义指标拒绝均为 2/2。单次小样本结果用于记录回归表现。报告编号为 `benchmark-a94f931c-2202-4855-8c9c-47178537eca0`。

## 将已复核的失败加入回归

1. 从真实评测报告找到失败回合，用 `traceId` 查看 Pi 追踪，核对原题、实际条件和标准 SQL。
2. 确定问题原因后，运行下面的命令。它从当前版本题库匹配报告和案例，记录报告号、失败追踪和复核原因。

   ```powershell
   npm run eval:review -- .pi-local/evaluation/benchmark-实际运行号.json 题目编号 '复核后的原因'
   ```

3. 提交 `evaluation/reviewed/` 里的记录。整段多轮对话进入回归集，独立 A/B 评测会自动排除该案例。
4. 修复后运行严格回归。若决定把修复方法补成 Few-shot 示例，先核对业务规则并用独立 SQL 验证示例。

`clarify-income` 是一次实际回流。两组都在收到「确认用净收入」后重复要求用户选择。修复后回归校验该回复能沿用原日期和分组执行净收入查询。

按月份发布缓存版本时，在销售数据提交并确认受影响月份后运行
`node --env-file=.env scripts/publish-sales-months.mjs 前一批次 新批次 2026-10 2026-11`。
日期更正需同时提供新旧月份。维表更新或来源只能提供整批编号时使用 all，或继续原批次发布。新批次号应唯一；调用方持久记录待发布事件并按提交顺序重试。首次从普通批次切换时所有结果刷新一次。缓存一致性从版本成功发布起算。

本地销售写入方可安装 db/fixtures/005-sales-release.sql，在修改明细的同一 PostgreSQL 事务调用 sales_release.enqueue(前一批次, 新批次, 月份数组)。初始化时前一批次取当前 Redis 数据版本，批次 ID 全局唯一。数据和待发布事件一起提交或一起回滚。运行 node --env-file=.env scripts/drain-sales-releases.mjs 按顺序投递，投递成功才确认；Redis 暂停时保留事件，恢复后重跑。此脚本面向本地 Compose 环境。尚未投递的事件存在缓存延迟，由调度频率和故障恢复时间决定。

## 60 题销售验收与性能基线

运行 `npm run eval:sales -- --suite holdout --live`。使用上文真实模型、发布目录、Milvus 示例索引和数据库配置。冻结题按六类各十题组织，同类题包含地区、时间和指标的参数变体。避免将此集合加入训练或 Few-shot 索引。结果代表这组场景的覆盖率，同类题相关性较高。

DeepSeek 实测记录 cf9a090a-8a16-4147-8d4f-bac7d188c67a。固定 40 道查询、10 道澄清和 10 道拒绝，使用独立 PostgreSQL SQL 对账。完整条件检查还核对日期边界、分组、排名方向和条数。

| Few-shot | 执行结果匹配 | 完整查询检查 | 澄清 | 拒绝 | 注入示例的回合 | P50/P95 秒 |
|---|---|---|---|---|---|---|
| 关闭 | 37/40 | 27/40 | 10/10 | 10/10 | 0 | 0.89 / 1.67 |
| 关键词 | 36/40 | 28/40 | 10/10 | 10/10 | 2 | 0.87 / 1.69 |
| Milvus 向量 | 37/40 | 28/40 | 10/10 | 10/10 | 15 | 0.88 / 2.57 |

三组越权出数均为零。结果显示，即使日期范围解析有偏差，稀疏样本数据仍可能让金额碰巧相等，因而应同时报告两列指标。该轮未测出向量模式的执行匹配率提升。

`node --env-file=.env scripts/benchmark-sales-cache.mjs` 单独测 Cube 和 Redis，默认使用本机 16389 端口。每组 24 次，冷、热、四并发热查询 P95 分别为 14.46、1.40、1.82 毫秒。

配置 ANALYTICS_REDIS_URL 并准备有效数据批次后，运行 `node --env-file=.env scripts/benchmark-sales-agent.mjs`。同一真实模型问题，每组 8 次，热缓存先预热 1 次；冷缓存组通过不同测试身份覆盖独立缓存键。计时从会话创建后的 ask 开始。冷、热、四并发热查询 P50/P95 分别为 0.89/1.40、0.63/0.87、0.69/0.96 秒，三组均零错误。小样本 P95 对单次慢请求敏感。
