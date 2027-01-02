# 方案 A · 工作流与反馈浮窗验收

[工作流 1280](preview/workflow-1280.png) · [反馈 1280](preview/feedback-1280.png) · [工作流 375](preview/workflow-375.png) · [反馈历史 375](preview/history-375.png) · [工作流 320](preview/workflow-320.png) · [反馈 320](preview/feedback-320.png)

![工作流 A · 320](preview/workflow-320.png)
![反馈 A · 320](preview/feedback-320.png)

以上六张是仓库内浏览器截图原件。[验收数据](preview/acceptance.json)保留门禁计数、容器实测和图片哈希。[原始 A/B 图册](preview/original-ab.html)内嵌原图。以下完整报告和最终离线图册使用验收工作树的本地取证目录。

[离线原图（内嵌 PNG）](../../../../tmp/visual/A.html) · [工作流逐帧对照](../../../../tmp/visual/workflow-s5/index.html) · [反馈逐帧对照](../../../../tmp/visual/feedback-s5/index.html) · [S0–S1 行为基线](decomposition.md) · [S2–S3 选型与分批](skeleton.md)

## 精美一致

工作台保留四入口和独立关闭按钮，手机按两行排列。工作流页内三个分区保持同排，长任务聚焦状态、步骤与直接操作。升级说明、完整任务名和场景说明用原生详情展开。右侧反馈入口沿用现有居中单栏 A，复验提交、进度与回执和入口状态。

浏览器实拍图由本次 Codex 多模态会话直接抽查，含 1280、1024、375、320、浅色、深色、单色和窄容器。评分来自同一会话自评，未获得独立模型复核。原图及哈希见[图像清单](../../../../tmp/visual/A-images.json)。

| 维度（满分 5） | 得分及观察 |
| --- | --- |
| D1 布局 / D3 一致性 / D4 容器 / D8 细节 | 4 / 4.5 / 4.5 / 4。320px 下长分区名换两行，四入口和刷新键可读。图标位置与文字间距已检查。 |
| D2 层级 / D7 密度 | 4.5 / 4。默认展示运行状态和操作，长任务、轨迹与模板诊断可展开。超长场景标题在目录仍有省略。 |
| D5 状态 / D6 边界 | 4.5 / 4。错误和无项目有下一步。手机底部的执行方式与上下文需要滚动查看。 |
| F1 顺序 / F2 一致性 / F3 披露 / F4 状态 / F5 导航 | 4.5 / 4.5 / 4 / 4 / 4.5。主分区可键盘切换，模板确认守卫保留。 |

## 信息结构

| 审计指标 | 改动前 | A 落地 |
| --- | ---: | ---: |
| 工作流与四入口横溢出命中 | 1,248 | 0 |
| 密度命中 | 270 | 0 |
| 移动端热区不足 44px | 3,096 | 0 |
| 1280 经典浅色 · 压力记录字号种类 | 8 | 5 |
| 同场景边框嵌套最大层数 | 3 | 2 |
| 同场景主按钮个数 | 8 | 0 |
| 反馈本轮基线及完成版的门禁问题 | 0 | 0 |

每帧最多 1 个主按钮。无项目时突出新建项目。30 条压力记录含 16 条活跃记录，默认显示 20 条，展开其余 10 条后前排顺序稳定。24 个模板初显 12 条，展开后原有操作可达。控制清单比较按动作识别，重复行折叠会减少同时渲染的按钮实例。另用组件测试验证队尾暂停记录、展开与原任务跳转、第 24 个模板回到启动页和 IME 229。

名称和附件摘要保留省略。完整项目、任务、模板名和模型诊断可在相应详情核对。独立工作流夹具的超高 PNG 下方可能有空白，滚动位置证据另见[执行记录详情](../../../../tmp/visual/open-final/workflow-runs-stress-375.png)和[模板说明](../../../../tmp/visual/open-final/workflow-templates-stress-640.png)。

## 场景与边界

| 严格对照 | 夹具状态 | 原图 | 前后对照 | 硬指标失败 | 交互丢失 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 工作流 15 态及工作台四入口 | 19 | 456 | 456 | 0 | 0 |
| 反馈按钮、提交表单和历史回执 | 15 | 360 | 360 | 0 | 0 |

每个状态覆盖 1280×800、1024×800、375×812、320×568，以及宋韵、经典、单色的明暗组合。两组命令均退出 0，逐帧清单均有交互项。额外保存 4 帧工作流交互。另在 1280px 桌面视口中补测 320、375、640、760px 实宽容器，含展开记录和展开模板，24 次补测的实宽、横向偏移与密度见[测量值](../../../../tmp/visual/open-final/measurements.json)。

### 执行与复核

原始全量基线保存在本工作树的 tmp/visual/expanded-before 和 tmp/visual/feedback-before，方案冻结于 tmp/visual/candidates。生成基线必须使用改动前版本，执行对照前先构建当前夹具。保留完整报告 JSON、HTML、原 PNG 和 4 个交互帧。

~~~powershell
pnpm --filter @cc-agent/web run fixtures:build
node scripts/visual/capture.mjs --fixture workflow,workbench-secondary-tabs --themes all --reuse-build --compare-before tmp/visual/expanded-before --out tmp/visual/workflow-s5
node scripts/visual/capture.mjs --fixture feedback --themes all --reuse-build --compare-before tmp/visual/feedback-before --out tmp/visual/feedback-s5
~~~

校验记录：静态不变量 7/7、Web 类型检查与夹具构建通过。Web 14 个文件 164 项。Cloud 两组共 14 个文件 153 项。浏览器使用本地 Chromium 与模拟 API。独立模型复核、真实宿主机和线上业务写入未纳入这些计数。

~~~powershell
pnpm --filter @cc-agent/web exec vitest run src/features/quotas/SubscriptionQuotaDashboard.test.tsx src/lib/quotaDisplay.test.ts src/features/usage/UsageAnalyticsPage.test.tsx src/features/workbench/WatchdogAndScheduleUI.test.tsx src/features/workbench/LearnAndResidentFeedback.test.tsx src/features/workflows src/features/feedback src/features/workbench/InteractionBoundaries.test.tsx src/features/workbench/WebMobilePwaBoundaries.test.tsx src/features/workbench/composer/GoalHudPanel.test.tsx src/components/ui/StudioSelect.test.tsx src/lib/theme.test.tsx --maxWorkers=2 --minWorkers=1
pnpm --filter @cc-agent/cloud exec vitest run test/automation-watchdog.test.ts test/token-usage-analytics.test.ts test/self-optimization-transparency-and-backlog.test.ts test/feature-tree-multi-agent-pipeline.test.ts test/cross-session-acceptance.test.ts test/workflow-studio-boundaries.test.ts test/goal-mode-v2.test.ts test/subtask-live-delivery.test.ts test/mcp-cross-subscription-dispatch.test.ts test/mcp-host-boundary.test.ts --maxWorkers=2 --minWorkers=1
pnpm --filter @cc-agent/cloud exec vitest run test/subscription-quota-dashboard.test.ts test/codex-return-resilience.test.ts test/cross-harness-boundaries.test.ts test/learning-cleaning-pipeline.test.ts --maxWorkers=2 --minWorkers=1
~~~
