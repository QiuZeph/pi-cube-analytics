# 数智分析系统

> 基于 Pi 与 Cube 的自然语言问数系统，面向销售和运营人员。

日常查数时，销售和运营人员可以直接提出业务问题，例如「每个客户的净收入是多少？」。系统识别要查的指标、分组和筛选条件，调用 Cube 按预先定义的口径查询 PostgreSQL，返回结果表格，并附上计算规则和统计范围。

比如，用户只说「收入」，系统会先确认是销售总额还是净收入。用户确认后，还可以接着问「只看张三呢？」。系统沿用上一轮的指标，只更新客户筛选条件。

## 开发进度

已完成第 0 阶段的 Pi 启动和本地工具调用验证。Cube 与 PostgreSQL 对账、指标搜索、需求澄清和多轮查询属于后续阶段。

项目启动器为 Pi 指定自己的配置目录 `.pi-local/` 和问数提示词。发布包依赖固定在 Pi 1.7.0，同版本的官方源码用于读代码和调试。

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
