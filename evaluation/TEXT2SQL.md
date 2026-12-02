# 直接生成 SQL 对照

使用销售独立题集、相同业务时钟、身份区域和标准 SQL。对照组使用 DeepSeek API 生成 PostgreSQL 查询，提供字段、口径及返回格式说明。评测数据库为独立的 `pi-cube-cache-regression` Compose 项目，数据为项目销售样本。模型只接触字段说明和问句，程序仅允许对授权区域内的 `sales_data` 执行单条 SELECT，使用只读角色、只读事务和 SQL 超时。

```powershell
$env:CUBE_PORT = "4402"
docker compose --env-file .env -p pi-cube-cache-regression -f deploy/compose.yaml up -d --wait postgres
Get-Content -Raw db/fixtures/003-sales.sql | docker exec -i pi-cube-cache-regression-postgres-1 psql -U analytics_admin -d analytics -v ON_ERROR_STOP=1
node --env-file=.env scripts/evaluate-text2sql.mjs
```

EX 按列名、行顺序与规范化后的数据逐项对账。Soft F1 采用本项目的部分单元格匹配，忽略列顺序和空值，用一对一贪心配对计算匹配值。R-VES 使用 BIRD 固定版本的分档奖励和平方根聚合，每个正确用例在相同数据库上采样五对 PostgreSQL 执行耗时。错误查询得零，澄清与拒绝单独评估。Cube 在线评测保留应用端延迟，由于计时边界不同，不与 SQL 执行耗时直接比较。[BIRD R-VES 实现](https://github.com/bird-bench/mini_dev/blob/1c49a375e76c471e218564da3f4617513d33e371/evaluation/evaluation_ves.py)

本次直接生成 SQL 的结果为 EX 12/12、Soft F1 1.00、R-VES 73.36，计时覆盖 12 个可查询回合。越区和无指标拒绝均通过，缺失时间的澄清未通过。对照的原版 Pi 三组执行匹配率为 11/12、12/12、12/12。两次均为小样本运行。直接 SQL 本地报告为 `text2sql-657fec14-563d-41b3-8946-1168e1fb0451.json`。
