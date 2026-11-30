# 数智分析系统

> 基于 Pi 与 Cube 的自然语言问数系统，面向销售和运营人员。

日常查数时，销售和运营人员可以直接提出业务问题，例如「每个客户的净收入是多少？」。系统识别要查的指标、分组和筛选条件，调用 Cube 按预先定义的口径查询 PostgreSQL，返回结果表格，并附上计算规则和统计范围。

比如，用户只说「收入」，系统会先确认是销售总额还是净收入。用户确认后，还可以接着问「只看张三呢？」。系统沿用上一轮的指标，只更新客户筛选条件。

## 开发进度

已完成 Pi 启动验证、Cube 与 PostgreSQL 对账，以及第 2 阶段的终端问数。终端支持指标搜索、口径澄清、真实查数和会话状态恢复。

项目启动器为 Pi 指定自己的配置目录 `.pi-local/` 和问数提示词。发布包依赖固定在 Pi 1.7.0，同版本的官方源码用于读代码和调试。

## 第 1 阶段 · 启动语义层并对账

启动 Docker Desktop，在项目根目录创建本地 `.env`。从 [配置模板](./.env.example) 复制，给三个密码或密钥分别填入自己的随机值。在 PowerShell 中也可以用下面的命令生成；如果 `.env` 已存在，命令会保留它。

~~~powershell
node -e 'const fs=require("node:fs");const {randomBytes}=require("node:crypto");if(!fs.existsSync(".env")){const keys=["PG_ADMIN_PASSWORD","PG_READER_PASSWORD","CUBEJS_API_SECRET"];fs.writeFileSync(".env",["CUBE_PORT=4000",...keys.map(k=>k+"="+randomBytes(32).toString("hex"))].join("\n")+"\n",{flag:"wx"});}'
docker compose --env-file .env -f deploy/compose.yaml up -d --wait
npm run catalog:build
npm run verify:stage1
npm test
~~~

- [Compose](./deploy/compose.yaml) 启动 Cube Core 1.8.35 和 PostgreSQL 17.7。Cube 默认监听本机 `127.0.0.1:4000`，PostgreSQL 在 Compose 网络内可达。两者与其他 Compose 项目分别管理。
- [建表与授权](./db/init/001-schema.sql) 和 [三笔订单](./db/init/002-seed.sql) 随 PostgreSQL 新数据卷初始化。Cube 用只读账号连接，Cube REST 调用使用本地签发的短期 JWT。
- [订单模型](./cube/model/cubes/orders.yml) 和 [客户模型](./cube/model/cubes/customers.yml) 定义销售总额、净收入、客户分组和关联关系。Catalog 用 Cube 的 `/meta` 和[业务配置](./config/catalog.zh-CN.json)生成 `catalog/latest.json`。版本取自有效目录内容，目录生成失败时保留上次文件。
- [验收脚本](./scripts/verify-stage1.ts) 先校验磁盘上的 `catalog/latest.json` 与当前配置及 Cube `/meta` 一致，再按快照中的成员比对 PostgreSQL 标准 SQL 与 Cube `/load`。十月按上海时间从 10 月 1 日凌晨起算，到 11 月 1 日凌晨为止，月末微秒级订单也纳入对账。脚本把实际请求、结果和快照版本保存到 `.pi-local/stage1-verification.json`。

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

会话保存在 `.pi-local/`。输入 `/resume` 可恢复会话，用 `/tree` 回到对应分支。澄清时回复「取消」可结束本题。查询进行中可按 Esc，客户端会停止等待并按请求号尝试撤销 Cube 队列任务。Cube 连接的 `CUBEJS_DB_QUERY_TIMEOUT` 将已经提交到 PostgreSQL 的单条语句限制在 10 秒。当前练习入口使用本地 `sales` 查询范围。

如果澄清时没能保存完整草稿，系统会保留原问题。选定口径后，先核对重新整理出的查询范围，再回复「确认执行」。如果确认后有个字段校验失败，可以修正该字段并继续，已经确认的口径和其他条件会保留。

~~~powershell
npm run typecheck
npm test
npm run verify:stage2
npm run verify:stage2 -- --live
~~~

两条阶段 2 验收命令均查询真实 Cube 和 PostgreSQL。第一条用固定的测试模型验证工具顺序、分支恢复、同名客户、时间粒度和在途取消，第二条用 DeepSeek 验证主流程。每轮成功查询都用独立 SQL 核对指标、条件、客户、金额和结果行。工具调用与对账结果分别保存到 `.pi-local/stage2-verification.json` 和 `.pi-local/stage2-live.json`。

取消用例临时锁住本地练习库的订单表，观测一个真实 SQL 在锁上等待。报告分别记录 Pi 停止等待的耗时、Cube 的队列撤销确认和 PostgreSQL 语句结束的耗时。当前 PostgreSQL 驱动在队列撤销后仍可能执行已经提交的语句，直到 10 秒超时。验收结束会释放锁并清理同名客户的临时测试数据。

### 代码阅读路线

1. [scripts/ask.mjs](./scripts/ask.mjs) 固定启动参数和三种工具。[扩展入口](./.pi/extensions/analytics.ts) 加载已核对的 Catalog，并组装应用和 Cube 客户端。
2. [analytics-tools.ts](./src/adapters/pi/analytics-tools.ts) 注册 Pi 工具，提取真实用户回复，保存和恢复当前分支的状态，渲染结果。
3. [analytics.ts](./src/application/analytics.ts) 按 [QueryState](./src/domain/query-state.ts) 合并条件，校验指标、权限和澄清状态。仅在真实查数成功后更新上一次成功条件。
4. [应用层的数据接口](./src/application/analytics-data.ts) 只需要客户查找和按业务条件执行查询。[Cube 适配层](./src/infrastructure/cube/analytics-data.ts) 负责对接 Catalog 成员、查找客户和转换返回表格。[query-plan.ts](./src/infrastructure/cube/query-plan.ts) 构建 Cube 请求，包含开始日，从结束日零点起排除。[client.ts](./src/infrastructure/cube/client.ts) 统一处理鉴权、等待、超时和取消。

## 本地版本

| 项目 | 版本或位置 |
|---|---|
| Pi 源码 | 工作区旁边的 `pi-upstream/`，标签 `v1.7.0`，提交 `fb0fe823539f6d04850f6e34748c01f01f212e1f` |
| CLI 和 SDK | `@earendil-works/pi-coding-agent@1.7.0` |
| Node.js | Pi 要求 22.19.0 或更新，本机验证为 24.15.0 |
| npm | 本机验证为 11.12.1，应用依赖由 `package-lock.json` 固定 |

## 验证启动器与扩展

首次克隆后，在本项目目录安装依赖，再验证版本和扩展调用。

~~~powershell
npm install --ignore-scripts
npm run pi -- --version
npm test
~~~

自动测试用 Pi 的本地测试模型，检查项目提示词和模型可见的工具，完成一次“用户输入 → Pi 调用测试扩展 → Pi 收到工具结果 → 输出最终回复”。它使用固定测试输入，所以可以在配置真实模型账号前重复运行。

在交互终端看同样的过程：

~~~powershell
npm run pi -- --no-session --extension ./tests/fixtures/phase0-smoke.ts --tools phase0_echo --provider phase0 --model local-smoke "运行本地扩展验收"
~~~

屏幕会显示工具 `phase0_echo`、工具结果“扩展收到：Cube”和最终回复“本地工具调用通过：扩展收到：Cube”。输入 `/quit` 退出。这个命令通过参数显式加载阶段 0 的测试扩展。

## 从官方源码跟踪

新克隆的 Pi 源码需要安装依赖并生成模型目录。在 `pi-upstream/` 中运行：

~~~powershell
npm install --ignore-scripts
npm run hydrate:model-data
./pi-test.ps1 --version
~~~

回到本问数项目目录，从源码运行相同的扩展：

~~~powershell
$piUpstream = (Resolve-Path ../../pi-upstream).Path
$piConfigDir = Join-Path (Get-Location) '.pi-local'
& (Join-Path $piUpstream 'pi-test.ps1') --agent-dir $piConfigDir --mode json --no-session --no-extensions --no-mcp --no-skills --no-prompt-templates --no-context-files --system-prompt ./prompts/analytics.md --extension ./tests/fixtures/phase0-smoke.ts --tools phase0_echo --provider phase0 --model local-smoke "运行本地扩展验收"
~~~

可沿着源码里的 `runPrintMode`、`AgentSession.prompt` 和 `executeToolCalls` 阅读。输出里可以找到 `tool_execution_start`、`tool_execution_end` 及最终的 `message_end`。[命令入口](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/modes/print-mode.ts) · [会话逻辑](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/agent-session.ts) · [工具执行循环](https://github.com/earendil-works/pi/blob/v1.7.0/packages/agent/src/agent-loop.ts) · [项目自身的测试扩展](./tests/fixtures/phase0-smoke.ts)
