# CC-AGENT M1 详细技术实施计划（单 Agent 深度控制：S05–S12）

- **阶段范围**：`M1`（切片 `S05`–`S12`）
- **基线依据**：[requirements.md](../requirements.md)（v1.5，D1–D39）、[spike-report.md](../spike-report.md)、[roadmap.md](../roadmap.md)、[CC-AGENT.html](../../design/CC-AGENT.html)
- **本机约束**：零 Docker（`PGlite` 本机轻量单测，真 PostgreSQL 16 与 Windows Runner 交由 `ci-basic.yml`），四大商业订阅 CLI 适配器同时支持真实二进制与环境变量注入 Mock CLI（`CC_BIN_CODEX`/`CC_BIN_CLAUDE`/`CC_BIN_DROID`/`CC_BIN_AGY`）以实现 100% 可复现 CI 闭环。

---

## 1. 文件清单与模块规划

```text
packages/protocol/schemas/protocol.schema.json   # 扩展 M1 枚举与 git.*/session.*/quota.*/external.* 帧
host/internal/
├── gitops/                                      # S05: worktree 创建/exclude/diff/只读文件/合并与清理
│   ├── worktree.go
│   ├── diff.go
│   └── worktree_test.go
├── rpc/stdio.go                                 # S06: 晋升自 spikes/internal/rpc（跨平台 PATH，零 64KB 限制）
├── policy/                                      # S07: 四档权限 + 高危分类器 + guard 硬拦截 + 白名单
│   ├── policy.go
│   └── policy_test.go
├── adapters/
│   ├── manager.go                               # S06: 统一 Adapter / SessionHandle / 附件落盘 / power.Inhibitor
│   ├── codex/codex.go                           # S06: codex app-server JSON-RPC + model/list + rateLimits + resume
│   ├── claude/claude.go                         # S09: claude stream-json + control_request/updatedInput + --resume
│   ├── acp/client.go                            # S10: D36 纯 Go ACP JSON-RPC 2.0 内核（零 Python）
│   ├── droid/droid.go                           # S10: droid exec --output-format acp + droid.list_models (跳过 custom:*)
│   └── antigravity/                             # S10: agy acp --stdio + D38 gemini4-carbon 别名归一化
│       ├── antigravity.go
│       └── normalize_test.go
└── scanner/                                     # S12: 四平台本地历史会话增量只读扫描 + activeWriting 隔离
    ├── scanner.go
    └── scanner_test.go

apps/cloud/src/
├── db/{schema.ts,index.ts}                      # 新增 12 张 M1 表（兼容 pg + PGlite）
├── hosts/hub.ts                                 # 新增 requestHost RPC 关联、断线重连自动派发离线队列
├── projects/routes.ts                           # S05: 项目登记、默认分支、项目级安全命令白名单
├── tasks/routes.ts                              # S05/S08: 任务 CRUD、离线队列重排/取消、Diff/文件/收尾/行内评论/MD 导出
├── sessions/service.ts                          # S06/S11: 会话启动/消息/中断/模型与权限切换/一键跨执行器 handoff
├── approvals/routes.ts                          # S07: 挂起审批状态机（绝不超时自动放行）
├── push/service.ts                              # S07: VAPID Web Push + DND 静默判断 + 深链路由
├── quotas/routes.ts                             # S11: 模型目录、opus-5.5 三家等价组、默认备选链、额度采集
└── external/routes.ts                           # S12: 外部只读会话同步与查询

apps/web/src/features/
├── workbench/WorkbenchPage.tsx                  # S08: 桌面三栏工作台（对齐 主工作台.png 深/浅）
├── review/DiffReviewView.tsx                    # S08: 统一/分栏 Diff、行内评论（桌面点击 + 移动 340ms 长按）、打包发回 agent
├── inbox/MobileInboxView.tsx                    # S08: iOS 收件箱（左右滑审批 >48px、分段切换、空状态）
├── approvals/ApprovalSheet.tsx                  # S07: 审批弹层与锁屏推送预览（对齐 审批弹层.png / iOS 锁屏通知.png）
├── tasks/NewTaskModal.tsx                       # S08: 新建任务向导（含按住语音输入 / Cmd+Enter）
└── quotas/QuotaPage.tsx                         # S11: 额度面板 + 备选链拖拽排序 + 额度耗尽一键切换弹层
```

---

## 2. 协议与数据库 Schema（M1 新增 12 表）

1. `projects`：`id`, `host_id`, `name`, `repo_path`, `default_branch`, `safe_commands_json`, `created_at`
2. `tasks`：`id`, `project_id`, `host_id`, `title`, `description`, `status`, `mode` (`worktree|main_dir`), `branch_name`, `worktree_path`, `base_branch`, `harness`, `model`, `effort`, `permission_level`, `queue_order`, `queued_offline`, `archived_at`, `created_at`, `updated_at`
3. `sessions`：`id`, `task_id`, `host_id`, `harness`, `model`, `effort`, `permission_level`, `external_thread_id`, `status`, `parent_session_id`, `handoff_summary`, `token_usage_json`, `started_at`, `ended_at`
4. `diff_comments`：`id`, `task_id`, `file_path`, `line_number`, `side`, `body`, `sent_to_agent`, `created_at`
5. `artifacts`：`id`, `task_id`, `session_id`, `kind`, `title`, `file_path`, `mime_type`, `content_text`, `meta_json`, `created_at`
6. `approvals`：`id`, `task_id`, `session_id`, `host_id`, `harness`, `rpc_request_id`, `category`, `title`, `command_text`, `file_path`, `raw_input_json`, `status`, `decision_note`, `requested_at`, `resolved_at`
7. `push_subscriptions`：`id`, `user_id`, `endpoint`, `p256dh`, `auth`, `user_agent`, `created_at`
8. `model_catalogs`：`id`, `host_id`, `harness`, `models_json`, `updated_at`（唯一 `(host_id, harness)`）
9. `model_groups`：`id`, `slug`, `name`, `kind` (`equivalence|fallback_chain`), `members_json`, `updated_at`
10. `quota_states`：`id`, `host_id`, `harness`, `model_key`, `used_percent`, `status`, `reset_at`, `source`, `detail_json`, `updated_at`（唯一 `(host_id, harness, model_key)`）
11. `executor_switches`：`id`, `task_id`, `from_session_id`, `to_session_id`, `from_harness`, `to_harness`, `reason`, `handoff_markdown`, `created_at`
12. `external_sessions`：`id`, `host_id`, `harness`, `external_id`, `title`, `cwd`, `updated_at_ext`, `active_writing`, `summary_json`, `synced_at`（唯一 `(host_id, harness, external_id)`）

---

## 3. 核心状态机与跨执行器切换链路

- **离线任务队列（S05）**：主机离线建单 → `tasks.status = 'queued'`, `queued_offline = true` → 支持重排与取消 → 主机重连 `host.hello` 握手后按 `queue_order` 自动创建 worktree 并派发首轮会话。
- **四档权限与审批挂起（S07）**：
  - 第 0 层：`guard.CheckCommand` 不可覆盖硬拦截（所有档位生效）；
  - 第 1 层：高危分类（破坏性删除、`git push`、联网安装、写 worktree 外路径、系统配置）；
  - 第 2 层：项目 `safe_commands_json` 白名单；
  - 第 3 层：`read_only` / `approve_writes` / `auto_in_worktree`（默认）/ `full_auto`。
  - 审批挂起绝不超时自动通过（`FR-PRM-05`），通过 `POST /api/approvals/:id/decide` 唤醒 Host 侧阻塞通道。
- **三家 `opus-5.5` 等价组与一键切换（S11，D37/D38）**：
  - 默认内置 `opus-5.5` 组（Claude `opus` ↔ Droid `claude-opus-5-5` ↔ Antigravity `claude-opus-5-5-high`）与默认备选链（Codex `gpt-6.2-sol` `xhigh` → Antigravity `gemini4-carbon`→`gemini-4-carbon-high` `high` → Droid `claude-opus-5-5` `high`）；
  - 切换流程：中断源会话 → 云端由持久化事件流与当前 diff 生成 `.agents/task/handoff.md` 写入同一 worktree（源耗尽也可零失败）→ 在同一 worktree 启动目标执行器并链接 `parent_session_id`。

---

## 4. UI 画板映射与微交互清单

| 画板 | 组件 | 关键交互 |
|---|---|---|
| `主工作台.png`（深/浅） | `WorkbenchPage.tsx` | 左栏主机/项目树、中栏流式对话/思考折叠/工具卡/内联审批、`Cmd+Enter` 发送、右栏可收起检查器 |
| `Diff 审查.png` / `Diff 文件列表.png` / `单文件 Diff.png` | `DiffReviewView.tsx` | 统一/分栏切换、行内评论（桌面按钮 + 移动 340ms 长按）、一键打包发回 agent、合并/丢弃 |
| `收件箱.png`（深/浅）/ `收件箱空状态.png` | `MobileInboxView.tsx` | 三分段切换、待审批卡左滑拒绝/右滑允许（>48px）、空状态卡片 |
| `审批弹层.png`（深/浅）/ `iOS 锁屏通知.png` | `ApprovalSheet.tsx` | 允许本次 / 拒绝 / 附说明拒绝、Web Push 深链直达 |
| `新建任务.png` | `NewTaskModal.tsx` | 主机/项目/执行器/权限选择、按住语音输入 |
| `额度面板.png` / `额度.png` / `额度耗尽切换.png` | `QuotaPage.tsx` | 主机维度进度条、三家等价组展示、HTML5 拖拽重排备选链、耗尽一键切换 |

---

## 5. M1 验收与测试矩阵

- **每切片（`S05`–`S12`）**：`pnpm protocol:check`、`pnpm typecheck`、`pnpm build`、`cd host && go build -o bin/cc-host ./cmd/cc-host && GOOS=windows GOARCH=amd64 go build -o bin/cc-host.exe ./cmd/cc-host`、脱敏扫描后立即 commit & push（`[skip ci]`）。
- **M1 收官本机与云端基本测试（`ci-basic.yml`）**：
  - Go 单测：`gitops`、`policy`、`acp`、`antigravity`（D38 别名归一化）、`scanner` + 原有 M0 五套测试在 Ubuntu 与 Windows 真机全部通过；
  - `apps/cloud/test/m1-e2e.test.ts`（同时覆盖本机 PGlite 与云端 PostgreSQL 16）：3 个并发隔离 worktree、离线排队→重连自动派发、四大 Mock CLI 适配器（Codex/Claude/Droid/Antigravity）真实协议流与挂起审批、行内 Diff 评论发回、worktree 合并清理、模拟 `opus-5.5` 限流耗尽一键切换生成 `.agents/task/handoff.md`、外部只读会话扫描。
