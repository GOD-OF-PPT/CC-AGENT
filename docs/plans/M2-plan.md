# M2 详细技术实施计划（GitHub 深度集成与外部会话接管：S13–S15）

- **里程碑范围**：`S13`（外部历史会话一键接管）、`S14`（GitHub 仓库浏览、托管 Clone 与一键建 PR）、`S15`（GitHub Issue 转任务与 PR Review 评论修复闭环）
- **需求覆盖**：`FR-EXT-02`、`FR-EXT-03`（冲突防护）、`FR-GH-01`、`FR-GH-02`、`FR-GH-03`、`FR-GH-04`、`FR-GH-05`、`D32`
- **资源约束**：本机零 Docker、零本地 Playwright；所有 `gh` 交互支持 `CC_BIN_GH` 注入 Mock 测试，云端 `ci-basic.yml -f milestone=M2` 在 Ubuntu PostgreSQL 16 与 Windows Runner 验证。

---

## 1. 跨语言协议扩展（`packages/protocol` v0.3.0）

在 `packages/protocol/schemas/protocol.schema.json` 中新增以下 `WSFrameType` 与结构类型，并通过 `pnpm protocol:gen` 同步生成 TS 与 Go 类型：

### 新增 `WSFrameType`
- `external.check_lock`：Cloud → Host 检测外部会话是否仍处于桌面/终端活跃写入状态
- `gh.repos.list`：Cloud → Host 枚举当前主机已认证 `gh` CLI 可访问仓库
- `gh.repo.clone`：Cloud → Host 将 GitHub 仓库克隆到托管目录（Windows `E:/githome` / Mac `/Users/gordon/githome`）
- `gh.pr.create`：Cloud → Host 提交未暂存更改（可选）、推送任务分支并创建 Pull Request
- `gh.issues.list`：Cloud → Host 拉取指定项目 GitHub Issue 列表（含正文与评论）
- `gh.prs.list`：Cloud → Host 拉取指定项目开放 PR 列表
- `gh.pr.comments`：Cloud → Host 拉取指定 PR 的 review 与行内评论列表
- `gh.response`：Host → Cloud 关联 RPC 响应（复用 `GitResponsePayload` 结构：`{ ok, error?, data? }`）

### 新增 Payload Struct
- `ExternalCheckLockCommand` (`harness`, `externalId`, `cwd?`)
- `GhReposListCommand` (`limit?`)
- `GhRepoCloneCommand` (`nameWithOwner`, `cloneUrl`, `repoName`, `cloneRoot?`)
- `GhPrCreateCommand` (`worktreePath`, `branchName`, `baseBranch`, `title`, `body`, `commitMessage?`, `githubRepo?`)
- `GhIssuesListCommand` (`repoPath`, `githubRepo?`, `state?`, `limit?`)
- `GhPrsListCommand` (`repoPath`, `githubRepo?`, `state?`, `limit?`)
- `GhPrCommentsCommand` (`repoPath`, `githubRepo?`, `prNumber`)

---

## 2. Drizzle 数据库 Schema 演进（双驱动 `pg` + `PGlite`）

在 `apps/cloud/src/db/schema.ts` 与 `apps/cloud/src/db/index.ts`（幂等 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`）扩展：
- **`projects` 表新增字段**：
  - `github_repo` (`text`)：如 `GOD-OF-PPT/CC-AGENT`，供 Issue/PR/Review 拉取定位远程仓库。
- **`tasks` 表新增字段**：
  - `source` (`text not null default 'manual'`)：`manual` | `external_takeover` | `github_issue` | `github_pr_review` | `workflow` | `cron` | `manager`
  - `source_ref_json` (`jsonb not null default '{}'`)：来源元数据（如 `{ externalId }`, `{ issueNumber, issueUrl }`, `{ prNumber, prUrl, commentIds }`）
  - `pr_url` (`text`)：任务创建的 PR 链接
  - `pr_number` (`integer`)：任务创建的 PR 编号

---

## 3. 切片明细与接口设计

### S13：外部历史会话一键接管（`FR-EXT-02`、`FR-EXT-03`）
- **Host (`host/internal/scanner/scanner.go`, `host/cmd/cc-host/main.go`)**：
  - 新增 `CheckActiveLock(harness, externalID)`：重新检查目标会话源文件修改时间（60 秒窗口内判定活跃）并返回 `{ activeWriting, reason, filePath }`，绝不强杀用户本地桌面终端进程。
  - 处理 `external.check_lock` 帧并返回关联 `external.report` RPC 响应。
- **Cloud (`apps/cloud/src/external/routes.ts`, `apps/cloud/src/server.ts`)**：
  - 注入 `SessionService` 到 `ExternalSessionService`。
  - 新增 `POST /api/external-sessions/:id/takeover`：
    1. 读取 `external_sessions` 并向目标在线主机发起 `external.check_lock`；
    2. 若检测到 `activeWriting=true` 且请求未带 `force: true`，返回 `409 Conflict`（`{ error, activeWriting: true, requireConfirm: true }`），提示用户先退出桌面端或明确确认接管；
    3. 自动匹配同主机、同 `cwd` 的已有 `projects` 记录（若无则自动登记该 `cwd` 为托管项目，默认分支 `main`）；
    4. 创建 `source='external_takeover'`、`mode='main_dir'` 的托管任务，直接调用 `sessionService.startSessionForTask(..., { resumeThreadId: ext.externalId, initialPrompt })`，底层自动调用：
       - Codex：`thread/resume`
       - Claude Code：`--resume <uuid>`
       - Factory Droid / Antigravity：ACP `session/load`
    5. 更新 `external_sessions.summaryJson`（记录 `takenOverTaskId`）并写入不可变审计日志 `external.session.taken_over`。
- **Web (`apps/web/src/components/layout/AppShell.tsx`, `apps/web/src/App.tsx`)**：
  - 外部会话卡片增加「接管」按钮；若处于「活跃写入」状态弹出二次防冲突确认提示；接管成功后自动跳转至工作台选中新托管任务继续对话。

### S14：GitHub 仓库浏览、托管 Clone 与一键建 PR（`FR-GH-01`–`FR-GH-03`）
- **Host (`host/internal/github/gh.go`, `host/internal/github/gh_test.go`)**：
  - 优先调用主机本地已登录 `gh` CLI（支持 `CC_BIN_GH` 环境变量覆盖用于自动化测试，兼容 `GH_TOKEN` / `GITHUB_TOKEN` Fine-grained PAT 备选，凭据永不上传控制面）。
  - 实现 `ListRepos`、`CloneRepo`（校验目标名防止路径穿越、自动创建 `cloneRoot` 目录，Windows 默认 `E:/githome`，Mac 默认 `/Users/gordon/githome`）、`CreatePR`（先对未提交修改执行 `git add -A && git commit`（如有变更）、`git push -u origin <branch>`，再 `gh pr create`，解析返回 PR URL 与编号）。
  - `host/internal/github/gh_test.go` 验证路径安全与输出解析。
- **Cloud (`apps/cloud/src/github/routes.ts`, `apps/cloud/src/projects/routes.ts`)**：
  - `GET /api/github/repos?hostId=...`：拉取主机可见 GitHub 仓库列表；
  - `POST /api/github/clone`：指令目标主机执行 `gh.repo.clone` 并自动登记为 `projects`（含 `githubRepo`），写入审计 `github.repo.cloned`；
  - `POST /api/tasks/:id/pr/draft`：综合任务标题/描述、近期 agent 回复与实时 `git diff` 变更文件列表，自动草拟规范 PR 标题与 Markdown 描述；
  - `POST /api/tasks/:id/pr`：执行推送与创建 PR，回写 `tasks.prUrl` / `tasks.prNumber`、登记 `artifact`（`kind: 'pr'`）并记录审计 `github.pr.created`。
- **Web (`apps/web/src/features/tasks/NewTaskModal.tsx`, `apps/web/src/features/diff/DiffReviewView.tsx`)**：
  - `NewTaskModal.tsx` 增加「从 GitHub 克隆」面板（浏览仓库、一键克隆到指定主机托管目录并选中项目）；
  - `DiffReviewView.tsx` 底部收尾操作条增加「推送并创建 PR」按钮与可编辑 PR 草稿弹窗，创建后展示可点击 PR 徽章链接。

### S15：GitHub Issue 转任务与 PR Review 评论修复闭环（`FR-GH-04`–`FR-GH-05`）
- **Host (`host/internal/github/gh.go`, `host/internal/gitops/worktree.go`)**：
  - 实现 `ListIssues`（拉取 Issue 编号、标题、正文、标签、评论与 URL）、`ListPRs`、`ListPRComments`（聚合 PR review body 与行内 `file:line` 评论）。
  - `gitops.CreateWorktree` 支持基于远端/已有 PR 分支切出工作树（当传入已有分支或 `origin/<branch>` 时平滑检出）。
- **Cloud (`apps/cloud/src/github/routes.ts`)**：
  - `GET /api/github/projects/:projectId/issues`
  - `POST /api/github/projects/:projectId/issues/:number/task`：一键携带 Issue 标题、正文与评论上下文创建 `source='github_issue'` 任务并自动派发（主机离线则入离线队列）；
  - `GET /api/github/projects/:projectId/prs`
  - `GET /api/github/projects/:projectId/prs/:number/comments`
  - `POST /api/github/projects/:projectId/prs/:number/fix-task`：勾选单条或全选 PR review 评论创建 `source='github_pr_review'` 修复任务，在对应 PR 分支工作树中驱动 agent 逐条修复并可回推更新。
- **Web (`apps/web/src/features/github/GitHubSourceModal.tsx`, `apps/web/src/features/tasks/NewTaskModal.tsx`)**：
  - 集成 Issue 浏览转任务与 PR Review 评论勾选创建修复任务界面（桌面与 iOS 单栏响应式自适应）。

---

## 4. M2 验收与测试清单

1. **Go 单元测试**：`host/internal/github/gh_test.go` + `host/internal/scanner/scanner_test.go`（含 `CheckActiveLock` 测试）。
2. **Cloud + Real Host M2 E2E 套件 (`apps/cloud/test/m2-e2e.test.ts` + `apps/cloud/test/fixtures/mock-gh.mjs`)**：
   - 外部会话接管：验证 `activeWriting=true` 的 Claude 会话默认返回 `409` 防冲突警告；带 `force: true` 或对非活跃 Codex / Droid / Antigravity 会话一键接管成功并调用原生 `thread/resume` / `--resume` / `session/load` 续聊；
   - GitHub 仓库列表与托管克隆：`GET /api/github/repos` → `POST /api/github/clone` 自动克隆至临时托管目录并登记为 `Project`（含 `githubRepo`）；
   - 一键草拟并创建 PR：`POST /api/tasks/:id/pr/draft` → `POST /api/tasks/:id/pr` 推送真实本地 bare remote 分支并创建 PR，落库 `prUrl`/`prNumber` 与 `artifact`；
   - Issue 转任务 & PR Review 评论修复：`GET /issues` → `POST /issues/42/task` 自动生成含 Issue 上下文的托管任务并执行；`GET /prs/7/comments` → `POST /prs/7/fix-task` 勾选 2 条评论创建修复任务并修改代码。
3. **云端 CI 门禁**：`gh workflow run ci-basic.yml -f milestone=M2` 在 `ubuntu-latest`（PostgreSQL 16）与 `windows-latest` 全绿。
