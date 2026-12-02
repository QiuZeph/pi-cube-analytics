# PostgreSQL 销售查询性能实验

在仓库根目录运行以下命令。需要 Node.js、可用的 Docker daemon 和 `postgres:17.7-alpine` 镜像（本机缺少时 Docker 会拉取）。

```powershell
node scripts/measure-sales-postgres.mjs > sales-postgres-performance.json
```

脚本创建随机命名的临时 PostgreSQL 容器，禁用容器网络，使用 tmpfs 保存数据库，并在退出前停止容器。它先装载真实销售 schema 和固定样本，以 `analytics_reader` 运行 [十月华东参考 SQL](../evaluation/october-east.sql) 并核对固定答案，再把种子订单和明细分别扩至 300,010 和 690,023 行。30,000 份副本分散在约十年内，保留地区、商品、每个订单的明细数及金额计算逻辑。华东十月条件命中 1,244 个订单，占 0.415%。索引 DDL 只应用到实验数据库。

每种配置先执行原查询取得结果，再预热一次并记录五次 `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`。报告包含各次执行耗时、耗时中位数对应的完整执行计划、计划根节点总成本、共享块访问量及两张事实表的扫描量。实验使用 PostgreSQL 17.7，关闭并行查询以便比较节点计数。扫描量按每个叶节点的实际返回行、过滤和重检剔除行之和乘以循环次数估算。多循环节点的每循环行数会舍入，覆盖扫描的行数表示索引元组，实际回表次数单列。计划成本使用 PostgreSQL 成本单位，实测时间使用毫秒。[PostgreSQL 17 执行计划说明](https://www.postgresql.org/docs/17/using-explain.html)

## 实测结果

| 索引配置 | 连接方式 | 订单访问行 | 明细访问行（约） | 共享块 | 计划总成本 | 中位耗时（ms） |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 仅主键 | Hash Join | 300,010 | 690,023 | 10,024 | 24,134.28 | 82.198 |
| 增加订单地区与日期覆盖索引 | Hash Join | 1,244 | 690,023 | 7,679 | 16,588.11 | 65.878 |
| 再加明细 `(order_id)` | Nested Loop | 1,244 | 2,488 | 4,997 | 15,534.16 | 4.359 |
| 再加明细覆盖索引 | Nested Loop | 1,244 | 2,488 | 3,758 | 4,988.36 | 4.241 |

四组结果逐字段一致，连接节点均输出 2,240 行。键盘销售总额为 446,700.00 元、净收入为 439,245.00 元，华东全部商品净收入为 750,744.00 元，键盘结果包含同一顺序的 746 条明细。

订单索引以地区等值过滤和日期范围过滤为键，包含连接所需的 `order_id`。只加该索引后，计划仍扫描 690,023 行明细。在另一轮实验中，普通明细索引建好后仍选择哈希连接与明细顺序扫描。覆盖明细列后，记录中的计划选择嵌套循环和两次 Index Only Scan，两侧回表数均为 0。相对基线，根节点成本减少约 79%，共享块访问量减少约 63%，中位执行时间从 82.198 ms 降至 4.241 ms。综合选择以下两个覆盖索引，普通明细索引仅作为对照。

```sql
CREATE INDEX sales_orders_region_date
  ON sales.orders (region_id, order_date) INCLUDE (order_id);
CREATE INDEX sales_order_items_order_cover
  ON sales.order_items (order_id)
  INCLUDE (item_id, product_id, quantity, unit_price, discount_amount);
```

这些数字来自单个低选择率查询以及刚完成 VACUUM 的静态样本。索引统计抽样、查询选择率、写入后的可见性和缓存会影响后续计划及耗时。覆盖列还会增加索引存储及写入成本。本实验的结论限于这条查询和该数据分布，部署配置未应用候选索引。

## Redis 冷热缓存对照

使用已有小销售样本和真实 Redis、Cube、PostgreSQL。配置 `ANALYTICS_REDIS_URL`，执行 `node --env-file=.env scripts/measure-sales-redis.mjs`。七对请求中每对先切换测试批次再冷查，随后重查。两次均返回 285 元。十四次请求产生七次 Cube 调用，本地中位耗时为冷查 13.505 ms、热查 1.966 ms。这里计的是缓存及 Cube 数据请求耗时。放大样本的执行计划实验单独计 PostgreSQL 内部耗时。
