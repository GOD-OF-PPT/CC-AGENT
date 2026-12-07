# CC-AGENT 部署与高配机验收指南（海外 VPS + Windows/macOS 宿主机）

> 本文档覆盖 `M0–M4` 全量交付上线流程：海外 VPS 一键 Docker Compose 部署（PostgreSQL 16 + 多阶段构建 Cloud/PWA + Caddy 自动 HTTPS）、高配 Windows PC 一键实机验收脚本、以及本地零 Docker 轻量开发模式。

---

## 1. 海外 VPS 一键部署（Cloud 控制面）

### 1.1 前置要求
- 一台具备公网 IP 的 Linux VPS（推荐 2C2G+ Ubuntu / Debian）
- 已将域名（如 `cc.example.com`）解析至 VPS 公网 IP（或开启 Cloudflare 代理，WSS 30s Ping/Pong 保活兼容 100s 超时）
- 仅需安装 Docker Engine + Docker Compose v2（无需在 VPS 上手动安装 Node / pnpm，`deploy/Dockerfile` 自动多阶段编译）

### 1.2 一键部署脚本
```bash
git clone https://github.com/GOD-OF-PPT/CC-AGENT.git
cd CC-AGENT
chmod +x deploy/deploy-vps.sh

# 第 1 次运行：自动生成强随机密钥的 deploy/.env（权限 0600）
./deploy/deploy-vps.sh

# 编辑 deploy/.env，将 PUBLIC_ORIGIN 与 RP_ID 替换为你的实际域名
nano deploy/.env

# 第 2 次运行：多阶段构建镜像并拉起 PostgreSQL 16 + Cloud + Caddy HTTPS
./deploy/deploy-vps.sh
```

### 1.3 首次登录与永久锁定注册
1. 浏览器访问 `https://<你的域名>`；
2. 填入 `deploy/.env`（或 `docker compose logs cloud | grep BOOTSTRAP_TOKEN`）中的一次性初始化令牌；
3. 在验证器 App（1Password / Apple 密码 / Google Auth）录入 TOTP 密钥，并可选立即绑定当前设备 Passkey（Face ID / Touch ID）；
4. 输入 6 位动态码激活后，**务必离线保存 10 组一次性恢复码**；单用户注册入口将永久锁定；
5. （可选）在 Cloudflare Zero Trust 开启 Access 保护，并在 `deploy/.env` 填写 `CF_ACCESS_AUD`。

---

## 2. 高配 Windows PC 一键实机验收（`scripts/verify-on-highspec-pc.ps1`）

在高配 Windows 11 PC（已登录 `codex` / `claude` / `droid` / `agy` 订阅 CLI 与 `gh`）上，一键执行全量实机验证：

```powershell
# 1. 标准全量验收（协议校验 + 类型检查 + 全量构建 + Windows Go Host ConPTY/PowerShell防关机/防休眠/扫描器单测 + M0-M4 16 项 E2E）
.\scripts\verify-on-highspec-pc.ps1

# 2. 完整重型实机验收（真实 Docker PostgreSQL 16 容器 + Playwright Chromium UI/手势回归 + 四大真实订阅 CLI 探针）
.\scripts\verify-on-highspec-pc.ps1 -UseDockerPostgres -RunPlaywright -LiveSmoke
```

---

## 3. 本地低配 Mac 零 Docker 开发模式

`apps/cloud` 内置双驱动 Drizzle 层：当 `DATABASE_URL` 未配置或以 `pglite://` 开头时自动运行 `@electric-sql/pglite`（真 PostgreSQL Schema 与迁移，零 Docker）：

```bash
# 终端 1：启动 Cloud（默认使用 ./.data/pglite）
pnpm dev:cloud

# 终端 2：启动 Web PWA 开发服务器（自动代理 /api 与 /ws 到 127.0.0.1:8787）
pnpm dev:web
```

---

## 4. 宿主机配对、MCP Stdio 与服务化安装（Windows PC / macOS）

### 4.1 编译 `cc-host`
```bash
cd host
# macOS / Linux
go build -o bin/cc-host ./cmd/cc-host

# Windows 交叉编译
GOOS=windows GOARCH=amd64 go build -o bin/cc-host.exe ./cmd/cc-host
```

### 4.2 生成一次性配对码并配对
1. 打开 Web 控制台「设置与主机」→ 输入主机别名（如 `Win11-Workstation`）→ 点击「生成配对码」；
2. 在目标宿主机终端执行：
   ```bash
   cc-host pair --cloud https://<你的域名> --code XXXX-XXXX --name "Win11-Workstation"
   ```
   设备令牌会以 `0600` 权限写入 `~/.cc-agent/host.json`。

### 4.3 自检、服务化常驻与平台编排 MCP 桥接
```bash
# 自检本地四大 CLI（codex / claude / droid / agy）、防关机拦截器与默认 clone 根目录
cc-host doctor

# Windows（管理员 PowerShell，按 D39 指定当前用户以继承 %USERPROFILE% CLI 订阅凭据与代理）
.\cc-host.exe service install --user ".\<你的Windows用户名>" --password "<登录密码>"

# macOS（注册 LaunchAgent 随登录自启）
./cc-host service install

# 平台编排 MCP Stdio 桥接（供本地编排者 / 监督者 CLI 作为 MCP Server 调用，零入站端口）
cc-host mcp-stdio --config ~/.cc-agent/host.json --task <taskId>
```

### 4.4 紧急吊销
若某台宿主机丢失或凭据疑似泄露，在 Web 控制台「设置与主机」点击对应主机的「吊销令牌」：Cloud 将毫秒级断开其 WSS 长连接并发送 `4001` 吊销码，宿主机进程立即终止且不再重连。
