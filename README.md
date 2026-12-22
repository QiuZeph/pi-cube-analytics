# 电商自然语言问数平台（Pi-Cube Analytics）

面向电商销售与运营场景的自然语言问数（Text2SQL / 语义层问数）系统，基于 **TypeScript、Node.js、Pi Agent、Cube 语义层与 Vue 3** 构建。

## 为什么这么做

让大模型直接对着业务数据库手写 SQL，落地时最容易踩两个坑：
1. **口径算不准**：业务口语里的“收入”，可能指未扣折扣的**销售总额**，也可能指折后**净收入**；让模型自由拼多表 `JOIN` 和过滤条件，很容易悄悄算错公式。
2. **权限与慢查询难兜底**：直接放开 SQL 生成，租户隔离、区域权限、敏感字段脱敏以及大表全表扫描都很难在执行前稳妥拦住。

因此本项目**不让大模型直接写 SQL**，而是把链路拆开：
- **Cube 语义层**统一维护表关联、指标公式（如销售总额、折后净收入、折扣率）以及成员白名单；
- **Pi Agent** 只负责理解用户问题、遇到歧义先追问确认、把复杂问题拆成有先后依赖的子步骤（`SubQuestion`），再生成结构化查询参数交给 Cube 编译执行。

## 整体链路

```mermaid
flowchart LR
    U["用户提问 (Vue 3 / CLI / MCP)"] --> A["Pi Agent 会话与状态管理"]
    A --> R1["Milvus 召回指标定义与 Few-shot 示例"]
    A --> R2["Elasticsearch 匹配地区 / 品牌 / 品类 / 商品 ID"]
    R1 --> P["参数白名单校验 / 歧义追问 / 多步依赖拆解"]
    R2 --> P
    P --> C{"Redis 授权缓存检查 + 实时权限复核"}
    C -->|"命中且权限有效"| V["返回表格 / 原生 SVG 图表 / 口径说明"]
    C -->|"未命中"| G["Cube 编译 SQL + 在线 EXPLAIN 扫描行数预检"]
    G --> M[("MySQL 8.4 只读查询")]
    M --> V
```

## 主要功能

- **口径歧义先澄清，多轮追问继承上下文**：当用户只问“十月华东收入是多少”或缺少时间范围时，系统不会瞎猜口径，而是先弹出候选项让用户确认，并在后续“只看华南”“换成键盘呢”等追问中自动保留上一轮已确认的指标与时间条件。
- **语义召回与业务实体对齐**：通过 **Milvus** 检索指标名称、业务别名与同权限/同类型的 Few-shot 示例；通过 **Elasticsearch** 将口语中的商品名、品牌、品类、地区匹配为数据库标准 ID，避免拿原始文本硬拼 `LIKE`。
- **2～3 步跨指标依赖查询（`SubQuestion`）**：支持诸如 *“先找销售额最高的区域 → 再找该区域净收入最高的商品 → 最后看它的月度折扣率”* 的多步线性依赖拆解；若中间步骤出现并列第一或空结果，自动暂停执行并提示澄清，不静默任选其一。在线会话通过受控 [销售问数 Skill](./skills/sales-query/SKILL.md) 约束规划边界，离线脚本共用同一套受限 CLI（`npm run sales:plan`）。
- **多层权限隔离与缓存实时复核**：支持指标级访问控制、销售订单租户隔离（`tenant_id`）、区域行级过滤与敏感商品名称动态脱敏；**Redis** 按身份、目录版本与月度数据批次隔离缓存，且命中缓存后仍会实时复核当前账号授权，权限回收后立即拦截、不会读出旧缓存。
- **在线 `EXPLAIN` 成本预检与运行护栏**：MySQL 驱动层（`cube/cost-guard.cjs`）在执行真实查询前先跑 `EXPLAIN FORMAT=JSON`，对单步及多步累计预估扫描行数超预算的查询直接拦截并提示缩小范围；单轮对话同时受工具调用次数、超时与 Token 预算约束，流式连接断开或模型异常中断时绝不把半截候选当正常结果发出。
- **多端接入**：内置 **Vue 3 流式问数工作台**（支持口径选择按钮、多步执行回执、柱状图/折线图/表格切换与取消重试），同时提供终端交互、HTTP/SSE、RPC 以及面向外部看板的 **MCP Server**（支持 OAuth / Bearer 鉴权）。

## 技术栈与目录结构

- **运行与编排**：TypeScript、Node.js（`>= 22.19`）、Pi Agent SDK、MCP SDK
- **语义层与数据存储**：Cube Core、MySQL 8.4、Elasticsearch、Milvus、Redis
- **前端工作台**：Vue 3、Vite、原生 SVG 图表（零外部图表库依赖）、Vitest

| 目录 / 文件 | 说明 |
|---|---|
| `src/` | 核心源码（`domain` 查询状态机、`application` 指标/权限/多步执行校验、`infrastructure/cube` Cube 适配与查询计划、`adapters` HTTP/SSE、Pi SDK 与 MCP 接口） |
| `cube/` | Cube 数据模型定义（`model/cubes/`）与 MySQL 在线 `EXPLAIN` 成本预检驱动（`cost-guard.cjs`） |
| `config/` | 中文指标语义目录配置与已对账的 Few-shot 示例库 |
| `skills/sales-query/` | 在线多步问数受控 Skill 规则说明 |
| `examples/sse-demo/` | **Vue 3 流式问数前端工作台**与本地无依赖 Mock 演示服务，详见 [演示页说明](./examples/sse-demo/README.md) |
| `db/` | MySQL 建表脚本、演示数据、按月缓存失效存储过程与 [索引性能测试记录](./db/SALES-PERFORMANCE.md) |
| `scripts/` | 服务启动、目录版本构建发布、ES/权限/多步查询核验与离线评测脚本 |
| `evaluation/` & `docs/` | 60 题冻结评测集、[直出 SQL 横向对照](./evaluation/TEXT2SQL.md)、[多步依赖与成本预检说明](./docs/dependent-sales.md)、[运行监控看板说明](./evaluation/operations.md) |
| `tests/` | 单元、权限、韧性、成本预检与回归测试套件 |

## 快速开始

### 方式一：零 Docker 快速体验（前端演示台 + 离线全链路核验）

无需启动数据库或配置大模型 API Key，克隆后即可直接查看前端交互并跑通核心校验逻辑：

```powershell
npm install --ignore-scripts

# 1. 运行零依赖离线核验（覆盖日期区间、口径澄清、越权拦截、多步计划与异常中断兜底）
node scripts/verify-resilience.mjs --offline --summary

# 2. 启动本地 Mock 流式服务，浏览器打开 http://127.0.0.1:3299/demo/ 体验 Vue 3 问数界面
node examples/sse-demo/mock/mock-server.mjs
```

### 方式二：启动完整本地服务（MySQL + Cube + 真实问数）

1. 启动 Docker Desktop，基于 [.env.example](./.env.example) 生成本地 `.env` 并填入 `DEEPSEEK_API_KEY`：

```powershell
node -e 'const fs=require("node:fs");const {randomBytes}=require("node:crypto");if(!fs.existsSync(".env")){const keys=["MYSQL_ADMIN_PASSWORD","MYSQL_READER_PASSWORD","CUBEJS_API_SECRET"];fs.writeFileSync(".env",["CUBE_PORT=4000","DEEPSEEK_API_KEY=",...keys.map(k=>k+"="+randomBytes(32).toString("hex"))].join("\n")+"\n",{flag:"wx"});}'
```

2. 拉起 MySQL 与 Cube 容器，导入销售演示数据并生成语义目录：

```powershell
docker compose --env-file .env -f deploy/compose.yaml up -d --wait
npm run sales:setup
docker compose --env-file .env -f deploy/compose.yaml restart cube
npm run catalog:sales
```

3. 选择任一入口启动问数：

```powershell
# 终端交互问数
npm run ask:sales

# 启动 HTTP/SSE 服务（监听 http://127.0.0.1:3200，前端页面同源挂载于 /demo/）
npm run serve

# 启动独立 MCP Server（监听 http://127.0.0.1:3210/mcp）
npm run serve:mcp
```

HTTP 与 MCP 的本地测试令牌、OIDC / OAuth 接入配置可参考 [.env.example](./.env.example) 与 [MySQL 存储及验收对齐说明](./evaluation/MYSQL-ALIGNMENT.md)。

## 测试与评测

```powershell
# TypeScript 主工程与 Vue 3 前端检查、单测及构建
npm run typecheck
npm run demo:typecheck
npm run demo:test
npm run demo:build

# 核心多步问数、成本预检、日期边界与评测运行器离线单测
node --test tests/subquestions.test.mjs tests/cost-guard.test.mjs tests/sales-analytics.test.mjs tests/date-range-boundaries.test.mjs tests/sales-evaluation.test.mjs
```

如需在真实数据库与模型环境下复跑 BIRD 口径对照评测（通用模型直出 SQL vs XiYan-7B 直出 vs 本方案）及异常回流流程，详见 [销售评测说明](./evaluation/README.md) 与 [本地核验边界文档](./docs/local-verification-and-resilience.md)。
