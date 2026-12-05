# 极简 SSE 问数演示页（`examples/sse-demo`）

> **重要声明：本目录下的 `mock/` 服务与 `mock/fixtures/*.sse` 全部为 mock 占位数据，非真实查询结果。**
> 连接本地 mock 服务时，页面右上角会自动显示醒目的 `MOCK` 徽标（基于响应头 `X-Mock: 1`）。

本演示页严格遵循接口契约 v1.1（向前兼容 v1.0），前端静态目录 `public/` 仅包含 `index.html`、`app.js`、`style.css` 三个原生文件（无构建步骤、无 npm 依赖、无外部图表库或 CDN、原生 SVG DOM 绘图、所有接口使用相对路径 `/api/...`），可直接由真实服务端 `GET /demo/*` 同源托管，或通过本地 mock 服务独立运行。

## 快速启动（无需 Docker）

在仓库根目录执行（需 Node.js 18+）：

```bash
node examples/sse-demo/mock/mock-server.mjs
```

启动后在浏览器访问：

- `http://127.0.0.1:3299/demo/`

可选环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址 |
| `PORT` | `3299` | 监听端口 |
| `MOCK_FRAME_DELAY_MS` | `220` | SSE 逐帧回放间隔（毫秒） |
| `MOCK_CANCEL_WINDOW_MS` | `300` | 取消后返回 HTTP `409` 的冷却窗口（毫秒） |

## 6+1 个 Mock 夹具触发说明

在输入框输入包含以下关键词的问题，即可复现对应 SSE 夹具（全部为 mock 占位数据）：

| 夹具文件 | 触发示例 / 关键词 | 验证要点 |
| --- | --- | --- |
| `result-single.sse` | `查询上月总销售额`（默认） | 单值结果、字符串金额原值展示、口径卡片、左闭右开时间区间、`requestId` 一键复制、`cubeQuery` 折叠区 |
| `result-table-truncated.sse` | `按商品查看上月销售额排行`（含 `商品`/`截断`/`明细`/`排行`） | 柱状图 `chartHint`（推荐视图 + `柱状图`/`折线图`/`表格` 切换）、`truncated: true` 顶部警示、`null` 显示为 `—`、`productLabel` 展示 |
| `result-trend-line.sse` | `按月查看销售额趋势`（含 `趋势`/`trend`/`按月`） | 折线图 `chartHint`（推荐视图、面积渐变填充、时间戳横轴格式化为 `YYYY-MM`、悬浮提示保留完整信息与原值字符串） |
| 动态折扣率示例 | `按区域查看 2026 年 10 月折扣率`（含 `折扣率`/`优惠率`/`discount`） | 柱状图 `chartHint`、`%` 单位原值展示、除零 `null` 值安全跳过/显示 `—` |
| `result-two-step.sse` | `找出销售额最高的区域并看其商品排名`（含 `两步` 或 `最高`+`区域`/`排名`） | `steps` 两步计划回执（区域定位 + 商品排名依赖关系） |
| `clarification-metric.sse` | `按月查看今年各月收入`（含 `澄清`/`收入`） | 渲染可点击澄清选项按钮；点击任一选项以其 `label` 续问并在第二轮返回月度折线图结果 |
| `error-timeout.sse` | `测试查询超时`（含 `超时`/`timeout`） | `QUERY_TIMEOUT` 错误条、调试灰字 `stage`/`cause`、`retryable: true` 触发「重试」按钮 |
| `degraded-progress.sse` | `测试降级回退`（含 `降级`/`degraded`/`回退`） | 时间线 `⚠ 已降级` 醒目标记与 `stage` 徽标，不中断流程并正常返回结果 |
| `result-legacy.sse` | `旧版兼容测试`（含 `旧版`/`legacy`/`兼容`） | 不含任何拟新增可选字段（无 `stage`/`degraded`/`cubeQuery`/`steps`/`productLabel`/`chartHint`），验证向前兼容与视图切换条、`cubeQuery` 自动隐藏 |

### 其他交互与异常路径验证

- **恢复执行确认（`field: "query"`）**：输入 `恢复查询确认`，返回 `[{"id":"confirm","label":"确认执行"}]`，点击「确认执行」即可续问并返回结果。
- **取消与 409 自动重试**：
  1. 输入 `慢查询取消测试`（帧间隔放慢至 ≥800ms）并发送；
  2. 在流式执行期间点击「取消」，前端调用 `AbortController.abort()` 并显示「已取消」；
  3. 立即输入新问题发送，若命中服务端 ≤300ms 取消释放窗口返回 HTTP `409`，前端将在时间线提示并自动重试（最多 3 次，每次间隔 300ms），冷却结束后自动恢复成功。
- **流中断（无 `done`）**：输入 `模拟断流`，服务端发送一条进度后直接断开，页面显示「连接中断」并解锁输入，不会自动重发。
- **HTTP 401 认证引导**：输入 `模拟401`，丢弃本地 `sessionId` 并展开认证引导面板（支持 OIDC `/auth/login` 引导与仅存页面内存变量的本地 Bearer Token 调试头）。
- **HTTP 404 会话重建**：输入 `模拟404`，自动调用 `POST /api/sessions` 重建会话并提示「会话已重置，上下文已清空」。

## 运行自测脚本

```bash
node examples/sse-demo/mock/verify-mock.mjs
```

该脚本会在临时随机端口启动 `mock-server.mjs`，自动完成静态白名单/路径穿越/405 校验、6+1 夹具与澄清二轮回放校验、取消后 409 重试恢复校验、以及前端静态文件禁用词检查，执行完毕自动关闭服务进程。

## 真实服务联调记录

2026-12-04，验证提交 `1d4557d`（`m1-4-closure`）。

- 离线命令 `npm run typecheck`、`npm test`、`node examples/sse-demo/mock/verify-mock.mjs` 均退出 0，测试 128 通过、0 失败、8 跳过。
- 依次运行 `docker compose --env-file .env -f deploy/compose.yaml up -d --wait mysql`、`docker compose --env-file .env -f deploy/compose.yaml up -d --no-deps --wait cube`，再以本地临时 Bearer 身份运行 `node --env-file=.env scripts/serve.ts`。服务监听 `127.0.0.1:3201`，固定业务时间为 `2026-11-30T12:00:00Z`。通过 Node `node:http` 发起请求并读取 SSE。
- `GET /demo/`、`GET /demo/app.js`、`GET /demo/style.css` 均为 200，且无 `X-Mock` 响应头。原始路径 `GET /demo/../package.json` 返回 404，`POST /demo/` 返回 405。`GET /health` 返回 200 和 `{"status":"ready"}`。
- `POST /api/sessions` 无认证返回 401，携带 Bearer 返回 201 与 `sessionId`。删除会话返回 204，对已删除会话再次问数返回 404。
- 「2026年10月华东净收入是多少？」返回 `progress → progress → result → done`，`rows[0].net_revenue` 为 `"1536.00"` CNY，`requestId` 为 `13754f73-f0cb-4e38-a909-4c45ff05a16f`。
- 「2026年10月华南收入是多少？」返回 `progress → progress → clarification → done`，指标选项为「销售总额」和「净收入」。同会话提交选项标签「净收入」，返回 `progress → progress → result → done`，`rows[0].net_revenue` 为 `"1345.00"` CNY，`requestId` 为 `dc7851d0-d80f-4b0a-befa-9d80d1cfd37d`。
- 两次 `result` 均含 `rows`、`metric`、`scope`、`requestId`、`catalogVersion` 和 `cubeQuery`。`catalogVersion` 均为 `b1c8d8a8decaa401cf580e99055b83f28c5751ce6235722bdaa83542a8cf5726`。`cubeQuery` 的度量为 `sales_net.net_revenue`，地区分别为 `east` 和 `south`，时间范围为 `[2026-10-01, 2026-11-01)`（`Asia/Shanghai`）。
- 证据日志 `F:/code/练习/实习准备/docs/evidence/m1/e2e-demo/e2e-demo-2026-12-04T11-16-00-081Z.log`，SHA-256 `dc3efc2cf4c78fcc5bf49d42f1f577d833cad23e48bef77ae2820e12658e6f1e`。
