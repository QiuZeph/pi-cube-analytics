# 销售运营看板接入样例

页面把月份和区域交给 Node.js 服务。服务根据当前账号的授权，用独立的服务端令牌调用试点环境的 HTTPS `/mcp`。调用参数固定为销售总额、按区域分组和页面选择的月份或区域。浏览器只收到结果、显示口径和请求号。

## 启动和验证

先按 [测试部署说明](../../deploy/README.pilot.md) 启动试点环境并复制 Caddy 测试 CA。从项目根目录执行下面的命令。

```powershell
$env:NODE_EXTRA_CA_CERTS = (Resolve-Path .pi-local/pilot-ca.crt).Path
npm run serve:dashboard
```

打开 `http://127.0.0.1:3220/`。用 `.env.pilot` 中 `ANALYTICS_HTTP_LOCAL_USERS` 的 `subject` 和 `token` 登录。默认生成的账号是 `pilot-agent-east` 和 `pilot-agent-south`，切换账号可使用新的隐私窗口。示例服务只监听本机。它根据区域范围匹配 `ANALYTICS_MCP_LOCAL_USERS` 中对应的独立令牌，要求每个范围只有一个匹配项。

在同样配置了 CA 的终端运行 `npm run verify:dashboard`。脚本用不同账号查询 2026 年 10 月，与试点 Pi 以及本地销售样本的独立 PostgreSQL SQL 对账，并检查空月份和跨区请求。验收需要本地销售样本环境和 HTTPS 试点环境同时运行。

接到实际 BI 时，保留服务端 MCP 调用、区域校验和结果映射，用宿主系统的登录身份与授权目录替换这里的本地测试账号。
