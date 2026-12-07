# CC-AGENT 部署指南（海外 VPS + Windows/macOS 宿主机）

> 本文档覆盖 `M0` 基座的完整上线流程：海外 VPS（Docker Compose + PostgreSQL 16 + Caddy 自动 HTTPS）与本地高配 Windows PC / macOS 宿主机（`cc-host` 单二进制出站 WSS 连接）。

---

## 1. 海外 VPS 部署（Cloud 控制面）

### 1.1 前置要求
- 一台具备公网 IP 的 Linux VPS（如 2C2G+ Ubuntu/Debian）
- 已将域名（如 `cc.example.com`）解析至 VPS 公网 IP（或开启 Cloudflare 橙云代理，支持 WSS 100s 保活）
- 已安装 Docker Engine + Docker Compose v2 与 Node 22 + pnpm 10（或本地构建好 `dist/` 上传）

### 1.2 构建并启动服务
```bash
git clone https://github.com/GOD-OF-PPT/CC-AGENT.git
cd CC-AGENT

# 1. 构建 Cloud 与 Web PWA 产物
pnpm install --frozen-lockfile
pnpm build

# 2. 配置环境变量
cp deploy/.env.example deploy/.env
# 编辑 deploy/.env，务必修改 POSTGRES_PASSWORD / PUBLIC_ORIGIN / RP_ID / SESSION_SECRET

# 3. 启动 PostgreSQL 16 + Cloud + Caddy (自动签发 Let's Encrypt HTTPS)
cd deploy
docker compose up -d

# 4. 查看首次启动生成的单用户初始化令牌
docker compose logs cloud | grep BOOTSTRAP_TOKEN
```

### 1.3 首次登录与永久锁定注册
1. 浏览器访问 `https://<你的域名>`；
2. 输入日志中的 `BOOTSTRAP_TOKEN`，在验证器 App（1Password / Apple 密码 / Google Auth）录入 TOTP 密钥，并可选立即绑定当前设备 Passkey；
3. 输入 6 位动态码激活后，**务必离线保存 10 组一次性恢复码**；此时单用户注册入口已永久关闭。
4. （可选）可在 Cloudflare Zero Trust 为该域名开启 Access 前置保护，并在 `deploy/.env` 填写 `CF_ACCESS_AUD`。

---

## 2. 本地开发零 Docker 模式（Mac / 低配机）

`apps/cloud` 原生内置 `@electric-sql/pglite`（WASM 版真 PostgreSQL），**无需启动 Docker**：

```bash
# 终端 1：启动 Cloud（自动使用本地 ./.data/pglite）
pnpm dev:cloud

# 终端 2：启动 Web 前端开发服务器（自动代理 /api 与 /ws 到 127.0.0.1:8787）
pnpm dev:web
```

---

## 3. 宿主机配对与服务化安装（Windows PC / macOS）

### 3.1 编译或获取 `cc-host`
```bash
cd host
# macOS / Linux
go build -o bin/cc-host ./cmd/cc-host

# Windows 交叉编译
GOOS=windows GOARCH=amd64 go build -o bin/cc-host.exe ./cmd/cc-host
```

### 3.2 生成一次性配对码并配对
1. 打开 Web 控制台「设置与主机」→ 输入主机别名（如 `Win11-Workstation`）→ 点击「生成配对码」；
2. 在目标宿主机终端运行复制的命令：
   ```bash
   cc-host pair --cloud https://<你的域名> --code XXXX-XXXX --name "Win11-Workstation"
   ```
   设备令牌会以 `0600` 权限写入 `~/.cc-agent/host.json`。

### 3.3 自检与注册开机常驻服务
```bash
# 自检本地四大 CLI（codex / claude / droid / agy）、防关机拦截器与默认 clone 根目录
cc-host doctor

# Windows（以管理员身份运行 PowerShell，按 D39 以当前用户登录以继承 %USERPROFILE% 凭据与代理）
.\cc-host.exe service install --user ".\<你的Windows用户名>" --password "<登录密码>"

# macOS（注册 LaunchAgent 随登录自启）
./cc-host service install

# 或前台调试运行
./cc-host run
```

### 3.4 紧急吊销
若某台宿主机丢失或凭据疑似泄露，在 Web 控制台「设置与主机」点击对应主机的「吊销令牌」：Cloud 将在毫秒级断开其 WSS 长连接并发送 `4001` 吊销码，宿主机进程立即停止重连。
