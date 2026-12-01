# HTTPS 测试环境

测试环境在独立的 `pi-cube-pilot` Compose 项目运行。Caddy 接收 HTTPS 请求，`/api/sessions` 交给 Agent，`/mcp` 交给 MCP 服务。Agent 和 MCP 共用一个 Node.js 镜像，均以普通用户运行。PostgreSQL、Cube 和应用之间通过容器网络访问，宿主机只发布网关端口。

## 启动

在仓库根目录运行下列 PowerShell 命令。需要 Docker Desktop 和支持 `!override` 的 Docker Compose 2.24.4 或更新版本。若已有配置了 DeepSeek 的本地 `.env`，`pilot:env` 会生成独立的 `.env.pilot`，包含两组本地测试身份和各自的令牌。也可从 [配置模板](./pilot.env.example) 复制后手动填写。

```powershell
npm run pilot:env
docker build -f deploy/Dockerfile -t pi-cube-analytics:pilot .
$pilotCompose = @('--env-file', '.env.pilot', '-f', 'deploy/compose.yaml', '-f', 'deploy/compose.pilot.yaml')
docker compose @pilotCompose up -d --wait --wait-timeout 150
docker compose @pilotCompose ps --all
```

PostgreSQL 在首次初始化数据卷时导入销售样本。Cube 就绪后，`catalog-init` 生成并写入销售 Catalog，然后退出。Agent 和 MCP 用只读方式挂载该 Catalog。两个应用的健康检查依赖 Cube 就绪；Caddy 等两个应用健康后再启动。

## HTTPS 验收

默认地址为 `https://localhost:8443`。Caddy 用自己的测试 CA 签发证书。以下命令把公有根证书复制到本地，并让当前终端启动的 Node.js 进程信任它。

```powershell
New-Item -ItemType Directory -Path .pi-local -Force | Out-Null
docker compose @pilotCompose cp gateway:/data/caddy/pki/authorities/local/root.crt .pi-local/pilot-ca.crt
$env:NODE_EXTRA_CA_CERTS = (Resolve-Path .pi-local/pilot-ca.crt).Path
npm run verify:pilot
```

验收覆盖两个健康端点、匿名和不受信任来源的请求、MCP 工具发现、真实 DeepSeek 的 SSE 问数，以及华东和华南的区域隔离。报告保存在 `.pi-local/pilot-verification.json`。如需让测试网段的其他主机访问，在 `.env.pilot` 配置可解析的 `PILOT_DOMAIN`、测试主机的 `PILOT_BIND_ADDRESS` 和 `PILOT_PORT`，客户端使用相同域名并信任该环境的 CA。计划内的浏览器来源随域名和端口配置。 [Caddy 测试证书](https://caddyserver.com/docs/caddyfile/directives/tls#internal)

## 定位查询

```powershell
docker compose @pilotCompose logs --tail 40 catalog-init agent mcp gateway
$report = Get-Content .pi-local/pilot-verification.json -Raw | ConvertFrom-Json
$requestId = $report.checks[0].requestId
docker compose @pilotCompose exec -T agent grep -rFl -- $requestId /app/.pi-local/host
```

网关日志可以核对访问路径和状态码。Agent 的追踪文件可以按请求号找到查询条件和 Cube 调用记录。PostgreSQL 数据、Agent 追踪、Catalog 和测试 CA 都保存在 Compose 数据卷。

## 发布和回滚

每次发布用独立的镜像标签。发布前记录当前 Agent 和 MCP 的镜像 ID。要回滚时，将 `PILOT_IMAGE` 改回已通过验收的标签，再按同样的命令启动。

```powershell
$previous = 'pi-cube-analytics:pilot'
$release = git rev-parse --short HEAD
$env:PILOT_IMAGE = "pi-cube-analytics:$release"
docker build -f deploy/Dockerfile --build-arg "RELEASE=$release" -t $env:PILOT_IMAGE .
docker compose @pilotCompose up -d --wait --wait-timeout 150
npm run verify:pilot

$env:PILOT_IMAGE = $previous
docker compose @pilotCompose up -d --wait --wait-timeout 150
docker inspect --format '{{.Image}}' (docker compose @pilotCompose ps -q agent)
docker inspect --format '{{.Image}}' (docker compose @pilotCompose ps -q mcp)
npm run verify:pilot
```

这个步骤适用于与现有数据库结构兼容的应用镜像。切换会替换 Agent 和 MCP 容器，已有的 HTTP 问数会话需要重新创建。网关和数据卷会保留。仅需暂停环境时执行 `docker compose @pilotCompose stop`。
