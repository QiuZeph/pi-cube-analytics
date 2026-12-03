# 直接生成 SQL 对照

直接 SQL 和 Pi 使用相同的销售独立题集、业务时钟、身份区域和标准答案。对照组使用 DeepSeek API 生成 MySQL 8.4 查询。评测脚本自行启动随机命名的 MySQL 容器，载入销售种子数据，完成后停止容器。需要可用的 Docker daemon 和 DeepSeek API 凭据。

```powershell
node --env-file=.env scripts/evaluate-text2sql.mjs
```

模型接收字段说明和问句。程序只允许单条 SELECT 读取指定身份区域内的 `sales_data`，以只读角色执行，并设置 750 毫秒的查询超时。日期按上海当地时间解释，金额按精确小数比较。报告位于 `.pi-local/evaluation/text2sql-<runId>.json`。

EX 按列名、行序和规范化的值逐项对账。Soft F1 忽略列顺序及空值，用一对一贪心配对计算部分单元格匹配。R-VES 采用 BIRD 的分档奖励和平方根，每个 EX 正确回合采样五对 MySQL `EXPLAIN ANALYZE` 根节点耗时。查询错误计零，澄清与拒绝分别评估。Cube 评测记录的是应用端延迟。[BIRD R-VES 实现](https://github.com/bird-bench/mini_dev/blob/1c49a375e76c471e218564da3f4617513d33e371/evaluation/evaluation_ves.py)

在 MySQL 8.4.13 的一次真实 DeepSeek 运行中，EX 为 12/12、Soft F1 为 1.00、R-VES 为 88.63，计时覆盖全部 12 个查询回合。两次拒绝均通过。缺失时间的首轮澄清误判为缺指标，后续澄清通过。报告为 `text2sql-7d8d90ba-a2ae-4a33-93af-f42340c6c6fb.json`。

迁移前的 PostgreSQL 对照曾得到 EX 12/12、Soft F1 1.00、R-VES 73.36，越区和无指标拒绝通过，缺失时间的澄清未通过。相应的原版 Pi 三组执行匹配率为 11/12、12/12、12/12。历史报告为 `text2sql-657fec14-563d-41b3-8946-1168e1fb0451.json`。
