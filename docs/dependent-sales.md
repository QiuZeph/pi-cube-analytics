# 依赖问数与成本预检

## 本地演示

新建的本地 Compose 演示库自动执行 005-attributes.sql 和 006-demo-attributes.sql。前者建立以商品 ID 为主键的属性表并授予只读账号查询权限，后者只填充本项目的合成商品。现有演示库需先执行这两个文件，重新创建 Cube 服务，再执行 npm run catalog:sales。使用远程语义目录时需按既有版本发布流程重建索引。真实商品应使用真实属性与目录枚举，不能使用演示映射。

运行以下两条只读检查。前者经过应用、Cube 和驱动，后者直接执行独立 SQL。检查时使用 2026 年 10 月的演示数据。

```powershell
node --env-file=.env scripts/verify-dependent.ts
Get-Content db/fixtures/check-dependent.sql -Encoding utf8 -Raw | docker compose --env-file .env -f deploy/compose.yaml exec -T mysql sh -c 'MYSQL_PWD=$MYSQL_PASSWORD mysql -uanalytics_reader --default-character-set=utf8mb4'
```

## 多步协议

Pi 的 cube_query 可以一次接收完整计划。例子查询销售额最高区域中净收入最高商品的月折扣率。

```json
{"plan":{"kind":"subquestions","time":{"month":"2026-10"},"steps":[
  {"id":"area","metric":"gross_revenue","groupBy":"region","direction":"desc"},
  {"id":"item","metric":"net_revenue","groupBy":"product","direction":"desc","dependsOn":"area"},
  {"id":"rate","metric":"discount_rate","groupBy":"order_date","granularity":"month","dependsOn":"item"}
]}}
```

每个中间步骤取前两行检测并列，只传递第一行的实体 ID。动态计划的并列结果、空值、权限变化和错误引用会停止执行。仅支持 2 至 3 步的线性依赖。普通查询支持 brand 和 category 分组与筛选。MCP 仍为单步结构化查询入口。未在真实问数模型上测计划生成成功率。

## 成本与追踪

Compose 默认 SALES_SCAN_BUDGET 为每条 SQL 1000000 预估行。限于受限销售身份的 MySQL 查询。执行前在同一个连接中做 EXPLAIN FORMAT=JSON，将嵌套循环的每次扫描估计按前缀产出估算累加。优化器估算不等同于实际扫描量。缓存命中不执行 SQL，驱动也不会生成新的预检事件。无效预算不允许启动受限驱动。没有真实扫描量硬中断或跨用户总量控制。

在一次性演示环境将预算改为 1、重新创建 Cube，设 CHECK_REJECTION=1 后执行验证脚本，确认返回缩小范围提示。勿直接改变共用实例预算。Cube 日志可按请求 ID 找到 Executing SQL 的指纹，再查同指纹的 sales_sql 事件。相同 SQL 的并发请求可能共用指纹，不能仅凭指纹确定单次调用。

监控脚本 scripts/monitor-sales.mjs 支持 --max-corrections 选项。单个 trace 中 cube_query 返回 INVALID_INPUT 后再次提交查询计一次重试，随后成功计为已修正轮。超过阈值输出告警并以非零退出码结束。统计的是工具参数重试，不反映 SQL 文本变化。
