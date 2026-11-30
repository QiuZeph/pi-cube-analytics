# 数智分析系统

> 基于 Pi 与 Cube 的自然语言问数系统，面向销售和运营人员。

日常查数时，销售和运营人员可以直接提出业务问题，例如「每个客户的净收入是多少？」。系统识别要查的指标、分组和筛选条件，调用 Cube 按预先定义的口径查询 PostgreSQL，返回结果表格，并附上计算规则和统计范围。

比如，用户只说「收入」，系统会先确认是销售总额还是净收入。用户确认后，还可以接着问「只看张三呢？」。系统沿用上一轮的指标，只更新客户筛选条件。

## 开发进度

已完成第 0 阶段的 Pi 启动验证和第 1 阶段的 Cube、PostgreSQL 对账。指标搜索、需求澄清和多轮查询在第 2 阶段接入 Pi。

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

屏幕会显示工具 `phase0_echo`、工具结果“扩展收到：Cube”和最终回复“本地工具调用通过：扩展收到：Cube”。输入 `/quit` 退出。测试扩展通过命令参数显式加载。三个实际问数工具及其白名单在阶段 2 验收。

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
