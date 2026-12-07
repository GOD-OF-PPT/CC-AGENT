# CC-AGENT M0 详细技术实施计划（端到端骨架：S01–S04）

- **阶段范围**：`M0`（切片 `S01`–`S04`）
- **基线依据**：[requirements.md](../requirements.md)（v1.5，D1–D39）、[spike-report.md](../spike-report.md)、[roadmap.md](../roadmap.md)、[CC-AGENT.html](../../design/CC-AGENT.html)
- **本机红线**：Mac 零 Docker（`apps/cloud` 采用 `pg` + `@electric-sql/pglite` 双驱动），重型真 PostgreSQL 16 与 `windows-latest` 测试由 GitHub Actions `ci-basic.yml` 承担。

---

## 1. 目录与文件清单

```text
CC-AGENT/
├── .github/workflows/
│   ├── ci-basic.yml                 # workflow_dispatch：Ubuntu Postgres 16 + Windows 真机测试
│   └── ci-full.yml                  # workflow_dispatch：全量详尽 E2E + Playwright + Windows 骨架
├── deploy/
│   ├── docker-compose.yml           # VPS 生产编排（Postgres 16 + Cloud + Caddy）
│   ├── Caddyfile                    # 自动 HTTPS + WSS 代理
│   └── .env.example                 # 环境变量模板
├── packages/protocol/
│   ├── package.json
│   ├── schemas/protocol.schema.json # 跨语言唯一事实来源
│   ├── scripts/codegen.mjs          # 生成 generated.ts 与 host/internal/protocol/generated.go
│   └── src/{generated.ts,index.ts}
├── apps/cloud/
│   ├── package.json / tsconfig.json / vitest.config.ts
│   ├── src/
│   │   ├── db/{schema.ts,index.ts}  # Drizzle pg-core + pg/PGlite 双驱动 + ensureSchema
│   │   ├── auth/{totp.ts,passkey.ts,session.ts,middleware.ts,routes.ts}
│   │   ├── audit/{service.ts,routes.ts}
│   │   ├── hosts/{routes.ts,hub.ts} # 配对码、设备令牌、WSS /ws/host & /ws/client、seq 重放
│   │   ├── pty/{relay.ts}           # Client <-> Host PTY 双向路由
│   │   ├── app.ts / server.ts       # Hono HTTP + ws Upgrade + 静态 PWA 托管
│   └── test/m0-e2e.test.ts          # 真 cc-host 子进程 + PGlite/Postgres 16 端到端闭环
├── apps/web/
│   ├── package.json / tsconfig.json / vite.config.ts / index.html
│   ├── public/{manifest.webmanifest,sw.js,icon.svg}
│   └── src/
│       ├── styles/theme.css         # 移植 design/CC-AGENT.html 深/浅双主题 CSS Tokens
│       ├── lib/{api.ts,ws.ts}       # CSRF 自动注入 + 浏览器断线重连 WS
│       ├── components/ui/{primitives.tsx,icons.tsx}
│       ├── components/layout/{AppShell.tsx}
│       └── features/
│           ├── auth/LoginPage.tsx               # 对齐 登录.png（Passkey + TOTP + Bootstrap）
│           ├── settings/SettingsPage.tsx        # 对齐 设置.png（配对/吊销/clone目录/Passkey/DND/审计）
│           ├── terminal/TerminalView.tsx        # xterm.js + FitAddon + 移动端快捷键栏
│           └── pwa/AddToHomeScreenGuide.tsx     # 对齐 添加到主屏幕.png
└── host/
    ├── go.mod / go.sum
    ├── cmd/cc-host/main.go          # pair / run / service / doctor
    └── internal/
        ├── protocol/generated.go    # codegen 自动生成
        ├── config/config.go         # ~/.cc-agent/host.json（0600 权限）
        ├── redact/                  # 晋升自 spikes/internal/redact
        ├── guard/                   # 晋升自 spikes/internal/guard（26 用例硬拦截）
        ├── power/                   # 晋升自 spikes/internal/power（caffeinate / SetThreadExecutionState）
        ├── sysinfo/sysinfo.go       # OS/资源/四大 CLI 版本与凭据目录探测
        ├── transport/client.go      # gorilla/websocket + 30s Ping/10s Pong + seq ReplayBuffer
        ├── service/                 # Windows svc (Log On As .\<User>) & macOS launchd
        └── pty/                     # Unix creack/pty & Windows 原生 ConPTY + pty_test.go
```

---

## 2. 跨语言协议契约（`packages/protocol`）

- 枚举：`HarnessKind`（`codex|claude|droid|antigravity|pty`）、`PermissionLevel`（`read_only|approve_writes|auto_in_worktree|full_auto`）、`QuotaStatus`（`normal|warning|exhausted|unknown`）、`UnifiedEventType`（`message|reasoning|tool_call|tool_result|approval_request|file_change|usage|rate_limit|error|status`）。
- 帧信封 `WSFrame`：`{ type, id?, seq?, ackSeq?, ts, payload }`。
- 核心消息类型：
  - `host.hello` / `cloud.welcome`（携带 `lastAckSeq` / `replayFromSeq`）；
  - `host.heartbeat`（CPU/内存/磁盘/活跃会话/防休眠态/CLI 清单）；
  - `host.event` / `cloud.ack`（单调 `seq` 写前缓冲与断点续传）；
  - `pty.open` / `pty.input` / `pty.resize` / `pty.close` / `pty.output`（UTF-8 Base64 传输）。

---

## 3. 数据库表结构（Drizzle `pg-core`，兼容 `pg` 与 `PGlite`）

1. `users`：`id`, `username`, `display_name`, `preferences_json`, `created_at`
2. `credentials`：`id`, `user_id`, `kind` (`passkey|totp|recovery_codes`), `label`, `credential_id`, `public_key`, `counter`, `transports_json`, `secret_enc`, `last_used_at`, `created_at`
3. `auth_sessions`：`id` (token hash), `user_id`, `csrf_token`, `user_agent`, `ip`, `expires_at`, `created_at`
4. `webauthn_challenges`：`id`, `challenge`, `purpose`, `user_id`, `expires_at`, `created_at`
5. `pairing_codes`：`id`, `code`, `label_hint`, `expires_at`, `used_at`, `created_at`
6. `hosts`：`id`, `name`, `os`, `arch`, `version`, `token_hash`, `online`, `last_seen_at`, `last_ack_seq`, `metrics_json`, `clis_json`, `clone_root`, `revoked_at`, `created_at`
7. `host_events`：`id`, `host_id`, `seq`, `session_id`, `task_id`, `event_type`, `payload_json`, `created_at`（联合唯一 `(host_id, seq)` 实现重放幂等去重）
8. `audit_logs`：`id`, `actor`, `action`, `target_type`, `target_id`, `detail_json`, `ip`, `user_agent`, `created_at`（严格只追加、无删除/更新接口）

---

## 4. UI 画板映射与交互对齐

| 画板 | 实现组件 | 核心要点 |
|---|---|---|
| `组件规范.png` | `theme.css` + `components/ui/*` | 深色 `#111318` 与 `.light` `#fbfcfe` 双主题、4 套 Harness 徽章、状态点、按钮与卡片 |
| `登录.png` | `LoginPage.tsx` | 首次启动 Bootstrap 引导（绑定 Passkey + TOTP + 10 恢复码）；日常 Passkey 主按钮 + TOTP 切换 |
| `设置.png` | `SettingsPage.tsx` | 一次性配对码生成与复制、已配对主机状态与吊销、Win/Mac 默认 clone 目录、Passkey 管理、DND 开关、只读审计日志 |
| `添加到主屏幕.png` | `AddToHomeScreenGuide.tsx` | iOS Safari 非 Standalone 检测与添加主屏幕 3 步引导 |
| `主工作台.png` 终端抽屉 | `AppShell.tsx` + `TerminalView.tsx` | 左栏主机在线切换、右栏/全屏 `xterm.js` 终端、移动端快捷控制键条 |

---

## 5. M0 验收与测试矩阵

- **每切片（`S01`–`S04`）**：`pnpm protocol:check`、`pnpm typecheck`、`pnpm build`、`cd host && go build ./cmd/cc-host && GOOS=windows GOARCH=amd64 go build -o bin/cc-host.exe ./cmd/cc-host`、脱敏扫描后立即 commit & push（`[skip ci]`）。
- **M0 收官本机轻量测试（零 Docker）**：`pnpm test`（PGlite 内存库 + 真 `cc-host` 子进程 `m0-e2e.test.ts`）+ `cd host && go test ./...`（含 `guard`、`power`、`redact`、`transport`、`pty`）。
- **M0 收官云端测试（`gh workflow run ci-basic.yml`）**：
  - `ubuntu-latest` + **PostgreSQL 16 service container** 跑通完整 `m0-e2e.test.ts` 与前端/Go 构建；
  - `windows-latest` 跑通 `cc-host.exe` 构建、Windows ConPTY `pty_test.go`、Windows `guard` 与 `SetThreadExecutionState` 单测。
