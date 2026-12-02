# 销售问数运行监控与评估看板

## 运行指标与告警

```powershell
node scripts/monitor-sales.mjs
node scripts/monitor-sales.mjs --traces .pi-local/sales/traces.jsonl --since 2026-12-01T00:00:00Z --until 2026-12-02T00:00:00Z --max-p95-ms 10000 --min-success-rate 0.95
```

默认读取项目的 `.pi-local/sales/traces.jsonl` 和 `.pi-local/host` 下的 Pi 会话追踪，包含走同一问数入口的评估会话。可重复传入 `--traces` 以选定实际业务追踪，且支持配置到其他文件的 Pi 追踪。无显式窗口时汇总最近 24 小时，窗口含起始时刻，截止时刻不计入。以 `traceId` 去重，忽略并统计无法解析的行，可并入多实例文件。

成功率以结果和有效澄清为分子，以窗口内全部已追踪回合为分母。业务拒绝记作错误，取消和无法从追踪识别结果的回合单列。P95 按最近秩法统计整个回合耗时，包含失败与取消。空窗口的 P95 和成功率显示为 `null`。

报告包含 Cube 瞬时故障重试与继续等待次数、结果缓存的命中、未命中、缺数据批次旁路和读写故障，以及值检索快照与 Few-shot 关键词降级次数。旧追踪缺少部分事件，未配置 Redis 的查询也没有缓存事件。事件统计涵盖 Pi CLI 和由 Pi 执行的问数回合，直接 MCP 客户端请求不经过这一追踪。

默认 P95 大于 10 秒或成功率低于 95% 会生成告警并退出 1。可以由调度器定期执行脚本并采集标准输出的 JSON。告警的 `traceIds` 指向超时或非成功回合，可在原始 JSONL 中按 ID 查找，再用 `requestIds` 跟踪 Cube 请求。

## 评估看板

```powershell
node scripts/evaluation-dashboard.mjs .pi-local/evaluation/benchmark-实际运行号.json
```

此命令从 `npm run eval:sales` 生成的评估 JSON 渲染本地 HTML，可使用 `--output 路径.html` 指定新输出文件。打开 HTML 即可查看各对照组的汇总、各案例与回合、失败原因、权限异常、延迟、估算美元费用和 `traceId`。费用汇总只累加已报告估算值，并显示覆盖回合数。仅生成标准答案的运行会显示参考结果数量。

看板为单个静态文件，包含内部追踪 ID 和评估失败原因。使用受限目录保存它及相关评估报告。
