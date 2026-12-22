# 数智分析系统

> 基于 Pi 与 Cube 的自然语言问数系统，面向销售和运营人员。

日常查数时，销售和运营人员可以直接提出业务问题，例如「每个客户的净收入是多少？」。系统识别要查的指标、分组和筛选条件，调用 Cube 按预先定义的口径查询 MySQL，返回结果表格，并附上计算规则和统计范围。

比如，用户只说「收入」，系统会先确认是销售总额还是净收入。用户确认后，还可以接着问「只看张三呢？」。系统沿用上一轮的指标，只更新客户筛选条件。

当前数据库、已验证入口及历史脚本迁移清单见 [MySQL 统一存储与教程对齐](./evaluation/MYSQL-ALIGNMENT.md)。下文的 PostgreSQL 验收记录对应旧版本。

## 核心能力与新版入口概览

- **Vue 3 流式问数工作台（`examples/sse-demo`）**：支持口径澄清交互、多步执行回执、原生 SVG 柱状图/折线图/表格切换与取消重试，构建后由服务端 `/demo/` 同源托管，详见 [电商问数演示页说明](./examples/sse-demo/README.md)。
- **多步依赖问数与受控执行（`SubQuestion` + `Skill` + `CLI`）**：支持 2 至 3 步跨指标线性依赖查询（区域 → 商品 → 趋势/折扣率）与并列自动暂停澄清；在线会话加载受控 [销售问数 Skill](./skills/sales-query/SKILL.md)，离线与脚本复用同 Schema 受限 CLI（`npm run sales:plan`），详见 [依赖问数与成本预检](./docs/dependent-sales.md)。
- **多路语义与枚举召回**：Milvus 检索指标名称、别名与业务描述；Elasticsearch 匹配地区、品牌、品类及商品枚举值并映射为标准 ID（`npm run verify:values-es`）。
- **细粒度权限治理与缓存复核**：覆盖指标级 RBAC、区域行过滤、商品名称动态脱敏、销售订单租户隔离（`tenant_id`），以及 Redis 缓存命中后的实时策略与键哈希二次复核（`scripts/verify-scope.ts`）。
- **SQL 安全与在线成本预检**：由 Cube 统一维护关联并按成员白名单编译 SQL；MySQL 驱动层（`cube/cost-guard.cjs`）在同一连接执行 `EXPLAIN FORMAT=JSON`，支持单步与多步计划累计预估扫描行数预算拦截、超时控制与最多 100 行返回限制。
- **自动化质量回归**：已配置 GitHub Actions 离线回归工作流（`.github/workflows/sales-quality.yml`），覆盖 TypeScript 主工程、Vue 3 前端单测构建与核心问数安全边界。

## 开发进度

销售域已跑通 Pi 终端、SDK/HTTP/SSE、RPC 和 MCP 结构化查询。Cube 按指标 View 生成 SQL，MySQL 同时承载业务表和目录发布数据，Milvus 检索指标和维度语义，Elasticsearch 查商品与区域，Redis 缓存已授权的销售查询结果。模型使用 DeepSeek API。

本地交付验收以同一道商品排名题对照 Pi、MCP 和独立 SQL，并串联双索引发布、目录回滚、缓存失效和依赖故障。真实模型、性能和权限的实测数据及环境限制集中记录在下列文件。

- [项目逐字稿](./evaluation/PROJECT-WALKTHROUGH.md)
- [评测与验收重跑](./evaluation/README.md)
- [直接生成 SQL 对照](./evaluation/TEXT2SQL.md) · [澄清失败复盘](./evaluation/CLARIFICATION-REVIEW.md)
- [MySQL 索引与 Redis 性能对照](./db/SALES-PERFORMANCE.md) · [运行监控与评测看板](./evaluation/operations.md)

已完成 Pi 启动验证、Cube 与 MySQL 对账、终端问数和销售分析。终端支持指标搜索、口径澄清、真实查数、会话恢复、商品排名和两步查询。

项目启动器为 Pi 指定自己的配置目录 `.pi-local/` 和问数提示词。发布包依赖固定在 Pi 1.7.0，同版本的官方源码用于读代码和调试。

可用一条命令执行四阶段验收和 MCP 对账。

~~~powershell
npm run verify:all
~~~

先启动 Docker 服务并配置 `.env`。此命令依次执行 TypeScript 检查、自动化测试、阶段 1 到阶段 4 验收和 MCP 对账。遇到失败会停止。真实模型联调用下面的命令，会产生 DeepSeek API 用量。

~~~powershell
npm run verify:all -- --live
~~~

## 第 1 阶段 · 启动语义层并对账

启动 Docker Desktop，在项目根目录创建本地 `.env`。从 [配置模板](./.env.example) 复制，给三个密码或密钥分别填入自己的随机值。在 PowerShell 中也可以用下面的命令生成；如果 `.env` 已存在，命令会保留它。

~~~powershell
node -e 'const fs=require("node:fs");const {randomBytes}=require("node:crypto");if(!fs.existsSync(".env")){const keys=["MYSQL_ADMIN_PASSWORD","MYSQL_READER_PASSWORD","CUBEJS_API_SECRET"];fs.writeFileSync(".env",["CUBE_PORT=4000",...keys.map(k=>k+"="+randomBytes(32).toString("hex"))].join("\n")+"\n",{flag:"wx"});}'
docker compose --env-file .env -f deploy/compose.yaml up -d --wait
npm run catalog:build
npm run verify:stage1
npm test
~~~

- [Compose](./deploy/compose.yaml) 启动 Cube Core 1.8.35 和 MySQL 8.4。Cube 默认监听本机 `127.0.0.1:4000`，MySQL 默认映射至本机 33317。两者与其他 Compose 项目分别管理。
- [建表与授权](./db/init/001-schema.sql) 和 [三笔订单](./db/init/002-seed.sql) 为历史基准。当前 MySQL 初始化见 db/mysql/002-business.sql 和 003-demo.sql。Cube 用只读账号连接，Cube REST 调用使用本地签发的短期 JWT。
- [订单模型](./cube/model/cubes/orders.yml) 和 [客户模型](./cube/model/cubes/customers.yml) 定义销售总额、净收入、客户分组和关联关系。Catalog 用 Cube 的 `/meta` 和[业务配置](./config/catalog.zh-CN.json)生成 `catalog/latest.json`。版本取自有效目录内容，目录生成失败时保留上次文件。
- [验收脚本](./scripts/verify-stage1.ts) 先校验磁盘上的 `catalog/latest.json` 与当前配置及 Cube `/meta` 一致，再按快照中的成员比对 MySQL 标准 SQL 与 Cube `/load`。十月按上海时间从 10 月 1 日凌晨起算，到 11 月 1 日凌晨为止，月末微秒级订单也纳入对账。脚本把实际请求、结果和快照版本保存到 `.pi-local/stage1-verification.json`。

| 验收场景 | 销售总额（元） | 净收入（元） |
|---|---:|---:|
| 全期 | 240 | 225 |
| 张三（客户 101） | 180 | 170 |
| 李四（客户 102） | 60 | 55 |
| 2026 年 10 月 | 160 | 145 |
| 张三的 2026 年 10 月 | 100 | 90 |

如果 Docker 镜像加速器不提供 Cube 镜像，可以从 Docker Hub 官方地址拉取同一标签并在本机补上 Compose 使用的标签。

~~~powershell
docker pull registry-1.docker.io/cubejs/cube:v1.8.35
docker tag registry-1.docker.io/cubejs/cube:v1.8.35 cubejs/cube:v1.8.35
~~~

## 第 2 阶段 · 在终端问数

先启动阶段 1 的服务并生成 Catalog。将 `DEEPSEEK_API_KEY` 填入本地 `.env`。若已有 `OPENAI_API_KEY`，并且 `OPENAI_API_ENDPOINT` 配的是 `https://api.deepseek.com` 或同地址的 `/v1`，也可以沿用。默认使用 `deepseek-flash`，可通过 `DEEPSEEK_MODEL` 指定 Pi 支持的其他 DeepSeek 模型。

~~~powershell
npm install --ignore-scripts
npm run catalog:build
npm run ask
~~~

按顺序在终端输入这些问题。回复「净收入」时，应用会沿用澄清前的客户分组条件。

| 输入 | 样本结果 |
| --- | --- |
| 每个客户的收入是多少 | 请先选择销售总额或净收入 |
| 净收入 | 张三 170 元、李四 55 元 |
| 只看张三 | 170 元 |
| 只看 2026 年 10 月 | 90 元 |
| 去掉客户筛选 | 张三 90 元、李四 55 元 |
| 新问题，销售总额是多少 | 240 元 |

会话保存在 `.pi-local/`。输入 `/resume` 可恢复会话，用 `/tree` 回到对应分支。澄清时回复「取消」可结束本题。查询进行中可按 Esc，客户端会停止等待并按请求号尝试撤销 Cube 队列任务。MySQL 分别为元数据锁等待和只读 SELECT 配置 10 秒超时。

如果澄清时没能保存完整草稿，系统会保留原问题。选定口径后，先核对重新整理出的查询范围，再回复「确认执行」。如果确认后有个字段校验失败，可以修正该字段并继续，已经确认的口径和其他条件会保留。

~~~powershell
npm run typecheck
npm test
npm run verify:stage2
npm run verify:stage2 -- --live
~~~

两条阶段 2 验收命令均查询真实 Cube 和 MySQL。第一条用固定的测试模型验证工具顺序、分支恢复、同名客户、时间粒度和在途取消，第二条用 DeepSeek 验证主流程。每轮成功查询都用独立 SQL 核对指标、条件、客户、金额和结果行。工具调用与对账结果分别保存到 `.pi-local/stage2-verification.json` 和 `.pi-local/stage2-live.json`。

取消用例临时锁住本地练习库的订单表，观测一个真实 SQL 在锁上等待。报告分别记录 Pi 停止等待的耗时、Cube 的队列撤销确认和 MySQL 语句结束的耗时。当前 MySQL 驱动在队列撤销后仍可能执行已经提交的语句，直到 10 秒超时。验收结束会释放锁并清理同名客户的临时测试数据。

### 代码阅读路线

1. [scripts/ask.mjs](./scripts/ask.mjs) 固定启动参数和三种工具。[扩展入口](./.pi/extensions/analytics.ts) 加载已核对的 Catalog，并组装应用和 Cube 客户端。
2. [analytics-tools.ts](./src/adapters/pi/analytics-tools.ts) 注册 Pi 工具，提取真实用户回复，保存和恢复当前分支的状态，渲染结果。
3. [analytics.ts](./src/application/analytics.ts) 按 [QueryState](./src/domain/query-state.ts) 合并条件，校验指标、权限和澄清状态。仅在真实查数成功后更新上一次成功条件。
4. [应用层的数据接口](./src/application/analytics-data.ts) 只需要客户查找和按业务条件执行查询。[Cube 适配层](./src/infrastructure/cube/analytics-data.ts) 负责对接 Catalog 成员、查找客户和转换返回表格。[query-plan.ts](./src/infrastructure/cube/query-plan.ts) 构建 Cube 请求，包含开始日，从结束日零点起排除。[client.ts](./src/infrastructure/cube/client.ts) 统一处理鉴权、等待、超时和取消。

## 第 3 阶段 · 销售分析与评测

在阶段 1 的服务已经启动后导入首批样本。脚本可以重复执行，数据写入 MySQL 的 `sales` schema。销售 Catalog 存在 `catalog/sales.json`，销售终端会话存在 `.pi-local/sales/sessions/`。

~~~powershell
npm run sales:setup
docker compose --env-file .env -f deploy/compose.yaml restart cube
docker compose --env-file .env -f deploy/compose.yaml up -d --no-deps --wait cube
npm run catalog:sales
~~~

用下面的命令将业务时钟固定到 2026 年 11 月 30 日，方便复现样本。退出终端后可以清除环境变量，恢复实时日期。

~~~powershell
$env:ANALYTICS_FIXED_NOW = '2026-11-30T12:00:00Z'
npm run ask:sales
$env:ANALYTICS_FIXED_NOW = $null
~~~

| 输入 | 2026 年 10 月的结果 |
| --- | --- |
| 上个月华东销售总额排名前五的商品有哪些？ | 显示器 520 元、键盘 300 元、鼠标 300 元、耳机 180 元、扩展坞 120 元 |
| 只看华南。 | 耳机 410 元、鼠标 325 元、显示器 260 元、充电器 150 元、扩展坞 100 元 |
| 找出上个月销售总额最低的地区，再列出该地区销售总额最高的前五种商品。 | 先查到华北 305 元，再列出摄像头 120 元、显示器 90 元、键盘 50 元、耳机 30 元、鼠标 10 元 |

[Cube 销售模型](./cube/model/cubes/sales_items.yml) 定义金额公式和关联，[销售 Catalog](./config/catalog.sales.zh-CN.json) 配置可查的指标、分组和区域别名。应用层校验工具参数、管理追问条件，并把第一步查到的区域 ID 交给第二步。商品销售额并列时按商品 ID 升序，区域汇总缺省按区域 ID 升序。销售查询必须有日期，跨度最多 366 天，追问可以沿用已确认的日期。每轮最多调用八次工具，查数最多返回 100 行，Pi 运行和两步查询共用 30 秒上限。每条数据库语句仍由 Cube 的数据库超时配置约束。

~~~powershell
npm run verify:stage3
npm run verify:stage3 -- --live
~~~

第一条命令用固定模型验证查询链路、错误停止与恢复。第二条命令用同一个 DeepSeek 模型分别在关闭和开启 Few-shot 的情况下跑相同题目。两条命令都会用[独立 MySQL SQL](./scripts/verification/stage3-mysql.mjs)核对实际金额、结果行和排序，单独记录指标匹配、澄清、拒绝及耗时。报告分别存入 `.pi-local/stage3-verification.json` 和 `.pi-local/stage3-live.json`。真实模型报告会保留失败用例，便于对照和复盘。

两步模板支持全部区域及“只在华东和华南里找……”形式的明确区域列表。排除条件和无法解析的子集会停止查询。可用普通查询分别查看指定区域。普通查询和两步计划在同一轮重复提交同样的无效参数时都会停止。

[示例文件](./config/sales-exemplars.json)保留已对账的过滤、趋势、排名和比较案例。两组评测开始前用独立 SQL 对账，报告记录 SQL、预期和实际结果。按问题关键词选择，每种类型最多注入一条，发给模型的内容只有示例问题和工具参数。练习时如果要关闭示例，在启动前将 `ANALYTICS_FEW_SHOT` 设为 `0`。交互追踪存入 `.pi-local/sales/traces.jsonl`，按 `traceId` 查看原问题、目录版本和工具调用。每次 Cube 请求单独记录请求号、耗时、返回行数或错误码，第二步失败时仍保留第一步的记录。

更完整的独立题库、模型用量和失败回流见[销售评测说明](./evaluation/README.md)。用 `npm run eval:sales -- --live` 运行真实模型对照，用 `npm run eval:sales -- --suite regression --live --strict` 验收已修复的案例。

## 第 4 阶段 · SDK/SSE、RPC 与权限验收

Node.js 宿主用 Pi SDK 为每个会话装配原来的三个问数工具，并将进度、澄清、结果、错误和结束事件发给客户端。结果表格来自工具。模型文字只在与服务端核验的事实文本完全一致时发出，其余情况由服务端按实际结果生成说明。连接中断会请求 Pi 取消当前回合。

### 本地启动与验证

```powershell
docker compose --env-file .env -f deploy/compose.yaml up -d --wait
npm run sales:setup
npm run catalog:sales
npm run verify:stage4
```

验收使用两组本地身份和真实 Cube、MySQL。华东与华南身份用同一题对账，跨区查询被拒绝，「改查全国」仍只返回授权区域。测试还会模拟模型输出「170 万元」，检查 SSE 事件中没有该文字，并验证会话串用、客户端断开取消、OIDC 登录及 RPC 生命周期。HTTP 对账证据保存在 `.pi-local/stage4-http.json`。

本地手动体验时，在 `.env` 中配置下面的内容。用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` 生成令牌，并替换示例中的占位值。

```dotenv
ANALYTICS_HTTP_AUTH=local
ANALYTICS_HTTP_LOCAL_USERS='[{"subject":"east-demo","regions":["east"],"accessTags":["sales"],"token":"填入刚生成的令牌"}]'
```

在项目目录执行 `npm run serve`。服务监听 `127.0.0.1:3200`。在另一 PowerShell 终端运行下列命令，从本地配置读取令牌，创建会话并查看 SSE。

```powershell
$base = 'http://127.0.0.1:3200'
$analyticsToken = node --env-file=.env -p 'JSON.parse(process.env.ANALYTICS_HTTP_LOCAL_USERS)[0].token'
$session = Invoke-RestMethod -Method Post -Uri "$base/api/sessions" -Headers @{ Authorization = "Bearer $analyticsToken" }
@{ question = '按区域列出 2026 年 10 月的销售总额' } | ConvertTo-Json -Compress |
  curl.exe -N -H "Authorization: Bearer $analyticsToken" -H "Content-Type: application/json" --data-binary '@-' "$base/api/sessions/$($session.sessionId)/ask"
```

追问继续使用同一个会话 ID。完成后可用 `DELETE /api/sessions/{id}` 关闭会话。每个身份最多同时持有 8 个问数会话，进程总量上限为 64；会话空闲 30 分钟后会自动取消并释放，进行中的问题不会因空闲计时被打断。OIDC 退出、身份凭据到期或用同一浏览器重新登录时，关联会话会被取消并释放；正在执行的请求也会一并取消。会话 JSONL 和追踪按身份哈希及会话 ID 放在 `.pi-local/host/` 下。当前 HTTP 宿主是单进程，会话 ID 随进程结束失效。正式多副本前应确定会话归属和共享存储方案。

### RPC 与 OIDC

```powershell
npm run ask:rpc -- --sales '查 2026 年 10 月华东销售额最高的五种商品' '只看华南'
npm run verify:stage4 -- --live
```

RPC 客户端在独立 Pi 子进程中发送 JSONL 请求，按请求 ID 关联响应。进程收到 Ctrl+C 后请求 Pi 取消当前回合。默认验收用固定模型，`--live` 额外运行真实 DeepSeek 的 RPC 对账。

组织接入时，将 `ANALYTICS_HTTP_AUTH` 设为 `oidc`，配置 `OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_CLIENT_SECRET` 和登记在身份提供方的 `OIDC_REDIRECT_URI`。回调路径为 `/auth/callback`，用户从 `/auth/login` 发起登录。服务从已校验的 ID Token 取 `sub`，并在服务端身份目录中查询授权。例如 `ANALYTICS_HTTP_DIRECTORY='{"oidc-subject":{"regions":["east"],"accessTags":["sales"]}}'`。Cube 使用服务端签发的短期凭据执行行和成员权限。部署到组织环境时，按实际身份提供方验证回调、权限和 TLS，再开放访问。

终端入口为 `npm run ask:sales`。HTTP、RPC 和 MCP 有各自的入口。

### 第四阶段完成情况

- 已完成：Pi SDK 会话、HTTP/SSE、RPC、本地身份权限、模拟 OIDC 登录/退出、空闲会话回收和退出联动；有真实 Cube/MySQL 的本地验收脚本。
- 待接真实环境：用组织实际的 OIDC 身份提供方完成登录、回调和授权映射验收。目前 OIDC 自动化测试使用本地模拟提供方。
- 已提供独立的 HTTPS 测试部署和[运营看板接入样例](./examples/dashboard/README.md)。实际 BI 或运营后台、组织身份和云环境可以在试点中接入。HTTP 问数当前采用单进程会话。

## MCP 查询接口

完成销售数据导入和 Catalog 生成后，在本地 `.env` 配置 MCP 调用方。下例仅授权查询华东。可运行 `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` 生成令牌。

```dotenv
ANALYTICS_MCP_LOCAL_USERS='[{"subject":"bi-demo","regions":["east"],"accessTags":["sales"],"token":"填入生成的令牌"}]'
```

运行 `npm run serve:mcp`，MCP 客户端使用 Streamable HTTP 连接 `http://127.0.0.1:3210/mcp`，在请求头里传 `Authorization: Bearer <令牌>`。每次请求都按令牌对应的授权执行。

| 工具 | 参数示例 |
|---|---|
| `cube_search` 查指标 | `{"term":"收入"}` |
| `cube_dimensions` 查指标维度 | `{"metric":"gross_revenue"}` |
| `cube_query` 查数据 | `{"metric":"gross_revenue","time":{"month":"2026-10"},"groupBy":["region"]}` |

查询结果在 `structuredContent` 中，`kind: "result"` 包含 `columns`、`rows`、`metric`、`truncated` 和 `requestId`。金额采用字符串保留精度。若指标有歧义，返回 `kind: "clarification"` 及候选，调用方选定后重新提交完整查询。被拒绝的查询返回 `kind: "error"` 及业务错误码。

销售问数的终端、HTTP 和 RPC 入口使用 Pi 进程内的 MCP 客户端调用这套工具。Pi 会在自己的会话里保留澄清和追问条件，在条件完整后把查询交给 MCP。两步查询仍由 Pi 依次提交。外部系统通过独立的 HTTP 入口调用同一套工具。基线订单练习使用自己的 Catalog 和查询入口。

运行 `npm run verify:mcp`，对华东、华南身份分别通过独立 MCP 和 Pi 的 HTTP/SSE 入口查数，和 MySQL SQL 对账，并验证指标澄清、追问及区域隔离。默认用固定模型。运行 `npm run verify:mcp -- --live` 则使用 DeepSeek 重跑同一套验收。报告分别保存在 `.pi-local/mcp-verification.json` 和 `.pi-local/mcp-live.json`，记录金额、Catalog 版本和请求号。两种模式分别包含在 `npm run verify:all` 和 `npm run verify:all -- --live` 中。

### OAuth 接入

外部 MCP 客户端可通过受保护资源元数据发现授权服务器。服务验证签名、签发方、受众和有效期，再按访问令牌的 `sub` 匹配本地身份目录。令牌使用 `at+jwt` 类型、`RS256`、`PS256` 或 `ES256` 签名，并在 `scope` 声明中提供以空格分隔的授权范围。 [MCP Authorization 规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)

```dotenv
ANALYTICS_MCP_AUTH=oauth
ANALYTICS_MCP_OAUTH_ISSUER=https://id.example.com
ANALYTICS_MCP_OAUTH_JWKS_URI=https://id.example.com/jwks
ANALYTICS_MCP_OAUTH_RESOURCE=https://analytics.example.com/mcp
ANALYTICS_MCP_DIRECTORY='{"sales-east":{"regions":["east"],"accessTags":["sales"]}}'
```

将 `ANALYTICS_MCP_OAUTH_RESOURCE` 设为客户端访问的完整 MCP 地址，并将相同地址作为授权服务器的资源标识和 JWT 受众。若经 HTTPS 反向代理部署，将 `/mcp` 和 `/.well-known/oauth-protected-resource/mcp` 转发给 MCP 服务。使用 HTTPS 测试部署时，同样的变量可写入 `.env.pilot`，资源地址使用测试网关的域名和端口。

`catalog:read` 授权调用 `cube_search` 和 `cube_dimensions`，`query:execute` 授权调用 `cube_query`。工具列表只显示当前令牌可调用的工具。令牌缺失或无效时返回 HTTP 401，工具范围不足时返回 HTTP 403。区域隔离、指标标签和 Cube 成员权限仍由服务端执行。

运行 `node --test tests/mcp-oauth.test.mjs`，以本地模拟授权服务器和 MCP SDK 客户端验证发现、取令牌、工具范围和应用权限。导入销售数据并生成 Catalog 后，可在 PowerShell 中连接本地 Cube 重跑同一组检查。

```powershell
$env:ANALYTICS_VERIFY_OAUTH_CUBE = '1'
node --env-file=.env --test tests/mcp-oauth.test.mjs
Remove-Item Env:ANALYTICS_VERIFY_OAUTH_CUBE
```

组织身份提供方的实际授权流程、令牌配置和成员映射另行联调。

## 运行环境与版本要求

| 组件 | 版本要求 |
|---|---|
| Pi Agent SDK | `@earendil-works/pi-coding-agent@1.7.0` |
| Cube Core / MySQL | `cubejs/cube:v1.8.35`、`mysql:8.4` |
| Node.js / npm | Node.js `>= 22.19.0`（推荐 24.x），依赖由 `package-lock.json` 锁定 |

## 快速校验与离线测试

首次克隆后，在本项目目录安装依赖，即可运行完整类型检查、前端构建测试与离线回归（无需配置在线大模型密钥）：

~~~powershell
npm install --ignore-scripts
npm run typecheck
npm run demo:typecheck
npm run demo:test
npm run demo:build
npm test
~~~
