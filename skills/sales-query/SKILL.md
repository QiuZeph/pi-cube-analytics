---
name: sales-query
description: Controlled sales analytics querying and multi-step planning via Pi cube_search, cube_ask, and cube_query tools. Use when answering sales metrics, dimension lookup, follow-ups, clarification, or dependent subquestion plans under strict catalog, permission, and budget rules.
allowed-tools: cube_search cube_ask cube_query
---

# 销售受控问数 Skill

仅通过当前会话开放的 `cube_search`、`cube_ask`、`cube_query` 完成问数。每次只调用一个工具，先检索或澄清，再执行查询；结果数值、口径与范围严格以工具实际返回为准。

## 1. 工具边界

- 仅调用 `cube_search`、`cube_ask`、`cube_query`；禁止输出或尝试执行任意 SQL、Shell 命令、文件读写或越权工具。
- 禁止编造目录外的指标、维度、区域、品牌、品类或商品 ID；未开放指标（如销量、利润）须先按原词 `cube_search` 确认，不得用销售额或净收入替代。
- 常用销售指标：`gross_revenue`（销售额/销售总额）、`net_revenue`（净收入）、`discount_rate`（折扣率，单位 `%`）。
- 常用维度：`region`（区域）、`product`（商品）、`order_date`（下单时间）、`brand`（品牌）、`category`（品类）。查询品牌、品类或商品取值时先用 `cube_search` 获取标准 ID；`brand` 与 `category` 可用于普通查询的分组和筛选，不可用于 `subquestions` 计划步骤。
- 普通查询新题用 `mode="new"`，追问用 `mode="followup"` 且只传变化字段，清空条件传 `null`。商品名称保留用户原话传 `product`（不得与 `productId` 同时提交）；已确认商品 ID 传 `productId`。

## 2. 合法计划与依赖

- 跨指标依赖或 2 至 3 步链式问数，调用一次 `cube_query` 提交 `{ "plan": { "kind": "subquestions", "time": ..., "steps": [...] } }`；同指标先选区域再查商品排名也可使用 `lowest_region_products` 或 `region_products`。
- `subquestions` 强制约束：
  - `steps` 仅允许 2 至 3 步，计划仅允许 `kind`、`time`、`steps`，每步仅允许 `id`、`metric`、`groupBy`、`direction`、`limit`、`granularity`、`dependsOn`，禁止未知字段；每步 `id` 唯一且匹配 `^[a-z][a-z0-9_]{0,23}$`。
  - 严格线性依赖：第 1 步不得设置 `dependsOn`；第 `i` 步 `dependsOn` 必须等于第 `i-1` 步的 `id`。禁止跳步、环依赖、重复 `id` 或伪造依赖。
  - 各步（含末步）不得重复前面步骤已使用过的 `groupBy`；若原问题显式限定了区域比较范围，第 1 步 `groupBy` 必须为 `region`。
  - 中间步骤 `groupBy` 仅允许 `region` 或 `product`，必须指定 `direction`（`asc` 或 `desc`），`limit` 省略或为 `1`。严禁模型手工填写前一步产出的区域或商品 ID。
  - 末步 `groupBy` 可为 `region`、`product`、`order_date` 或 `total`；当且仅当 `groupBy="order_date"` 时必须提供 `granularity`（`day`/`week`/`month`/`quarter`/`year`），其他 `groupBy` 不得提供 `granularity`；末步 `direction` 可选（`asc` 或 `desc`），`limit` 可省略（默认 `20`）或为 `1..100` 的整数。
  - 仅允许使用用户明确指出的指标；全计划共用同一 `time`，不得为模糊口径（如“收入”）擅自拼装多个指标。
  - 仅支持明确列出区域的比较范围（如“只在华东和华南里找…”），不支持排除或指代范围；更换时间重新选实体时必须重新提交完整计划，不得沿用旧结果。

## 3. 并列处理

- `subquestions` 的中间步骤由程序自动取前 2 行校验并列（`lowest_region_products` 与 `region_products` 不执行并列校验）。若第 1 名与第 2 名数值相同，程序返回 `CLARIFICATION_REQUIRED` 并中止后续步骤。
- 发生并列时如实告知用户并列实体与当前口径，请用户明确选择后再查，严禁自行挑一继续。

## 4. 权限边界

- 身份、指标标签（`accessTags`）、区域白名单（`regions`）及商品名称脱敏（`maskProductNames`）均由宿主环境与 Cube 安全上下文强制执行，不得在参数中传入、伪造或请求覆盖身份。
- 返回 `FORBIDDEN`（无权指标、无权区域、受限商品名称或执行中权限失效）时立即停止并说明受限原因，不得改查其他区域或近似指标绕过。

## 5. 预算与限额

- 销售查询时间跨度不超过 `366` 天，单步返回最多 `100` 行（`limit` 为 `1..100` 的整数，未指定时默认 `20`）。
- 单轮最多调用 `8` 次工具；单轮内仅允许执行 `1` 次查询/计划或最多 `2` 次纠错失败，重复提交相同检索或相同无效查询会触发 `TURN_LIMIT`。
- 销售单轮总时限为 `30` 秒（超时返回 `TIME_LIMIT`），单次 Cube HTTP 请求超时为 `10` 秒（超时返回 `QUERY_TIMEOUT`）。
- 销售模式受单轮 Token 预算 `ANALYTICS_TURN_TOKEN_BUDGET`（默认 `64000`）限制，超限触发 `TURN_LIMIT`。
- 当 Cube 服务端启用了扫描量预检（配置了 `SALES_SCAN_BUDGET` 或 `SALES_PLAN_SCAN_BUDGET`）时，会对 SQL 执行预计扫描行检查：单次查询上限为 `SALES_SCAN_BUDGET`（启用时默认 `1000000` 行，超限报错 `SALES_SCAN_BUDGET_EXCEEDED`），多步计划累计上限为 `SALES_PLAN_SCAN_BUDGET`（启用时默认 `2000000` 行，超限报错 `SALES_PLAN_BUDGET_EXCEEDED`）；两者均映射为 `INVALID_INPUT`，遇到时应引导用户缩短时间范围或增加筛选条件，不盲目重试。

## 6. 停止条件

- 遇到 `FORBIDDEN`、`TURN_LIMIT`、`TIME_LIMIT`、`QUERY_TIMEOUT`、`NO_REGION_RESULT`、`PLAN_SCOPE_UNSUPPORTED`、`UNKNOWN_METRIC` 或用户取消时，立即停止继续调用工具并简洁说明原因。
- 中间步骤返回空结果或无有效实体键时立即停止，不得编造实体或强行执行后续步骤。

## 7. 澄清规范

- 遇到以下情形先用 `cube_ask` 提交完整草稿（保留原问题的分组、筛选、时间、排序与 `limit`）并等待用户下一条消息：
  - 指标口径有歧义（如仅说“收入”，需在 `gross_revenue` 与 `net_revenue` 间确认）；
  - 缺少必填时间范围，或自然日期截止点是否包含当天不明确（`endInclusive` 与 `endExclusive` 互斥）；
  - 指定年份且指标同时支持自然年与财年但用户未指明；
  - 按 `order_date` 分组未指明粒度；
  - 区域或商品命中多个候选，或 `subquestions` 中间步骤出现第一名并列。
- 用户确认选项后调用 `cube_query` 恢复草稿继续执行；多次未确认则结束本题。
