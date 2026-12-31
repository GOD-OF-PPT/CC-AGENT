# 右侧反馈浮窗 · S1 行为基线

## 1. 入口与来源

以 App.tsx 中的 FeedbackFloatingButton、FeedbackModal 和历史深链为准。App 根据待确认、未读、当前视图和覆盖层决定入口行为。工作台里的常驻会话快捷反馈不经过该浮窗。弹窗直属 tablist 只有提交反馈、优化进度与回执两项。两项共享样式和弹窗状态，达标清单中均未登记。

在 apps/cloud/src/learning/featureTree.ts 中按反馈、自优化、组件名及 features/feedback/ 反查，内置树没有反馈表单专卡。反馈角色、计划驳回和常驻学习属于不同流程。由 styles/theme.css 命中 S-5.3.1，由弹窗组件、确认控件和焦点行为关联 S-5.3.2。以下采用本检出中的实际字段，具体业务以 FeedbackModal.tsx 与 FeedbackFloatingButton.tsx 的分支为准。

| 树字段 | 复用范围与约束 |
| --- | --- |
| zeroStubControls | S-5.3.1 要求主题真实生效，S-5.3.2 要求关闭、二次确认、重试均有真实结果。沿用原触发器、确认和恢复操作。 |
| sevenStateMatrix | 两卡使用 UI 默认七态，见下表。反馈服务返回的入队、失败与正在送达分别取证。 |
| nonGoals | 保留焦点栈、6 主题定义和 SW 更新策略。反馈分类、执行策略、服务投递、主机任务、合入协议及数据留存规则均沿用原合同。 |
| testSuites | S-5.3.1 主题测试，S-5.3.2 选择器和交互边界测试。另按反馈 JSX 补充浮窗与边界两套用例。 |

## 2. 功能 → 区块 → 操作与结果

| 功能 | 区块 | 主流程与折返 |
| --- | --- | --- |
| Slice 0 | 悬浮入口 | 无消息或仅进行中打开提交，待确认或未读打开历史。保留数量优先级、未读点、提示互斥、上下拖动、位置限位与持久化、细指针双击复位、指针取消和遮挡退避。 |
| Slice 0 | 公共标题与双页签 | 关闭、遮罩、Esc、移动返回及关闭归焦。左右方向键与 Home/End 切页并归焦；历史静默刷新，保留总数、待确认优先于进行中、深链定位和切页滚动复位。 |
| Batch 1 | 类型与描述 | 问题修复及体验优化可点选、键盘切换。动态占位、草稿暂存、字数上限 10,000、两次确认清空、快捷键提交、空白拦截和错误回焦。 |
| Batch 1 | 附件 | 文件选择、拖入、粘贴、支持时截屏、预览放大、移除、加载失败与返回焦点。最多 4 张，每张 4 MB，总计 10 MB；失败项提示原因，保留成功项。截屏期间让出画面，清稿或换代后拒绝迟到结果。 |
| Batch 1 | 执行与发送 | 隔离流水线和常驻会话可切换；上下文预览和勾选决定实际载荷。取消、关闭、未保存附件确认、提交单飞、成功清稿转历史、失败原位恢复。 |
| Batch 2 | 状态与列表 | 全部、进行中、待确认、已结束，刷新、缓存失败与重试、空态跳转、自优化控制台、原会话、定位高亮、截图灯箱及坏图回退。 |
| Batch 2 | 详情与决策 | 阶段提示、摘要、文件、Diff 的加载/失败重试/截断跳转、二次确认合入、驳回说明保留与取消、按两种执行方式重试。每行操作互斥，独立反馈忙碌项。 |

## 3. 七态与场景映射

| 树状态 | 夹具与验证目标 |
| --- | --- |
| empty | empty、history-empty。空白禁提交，历史无项可返回提交。 |
| loading | submitting、history-loading。提交中禁重复，列表加载与表单忙碌分开。 |
| ready | ready、stress-submit。草稿、两类反馈、两种方式、可选上下文、4 张长名截图。 |
| streaming | fab-running、stress-history。运行计数与阶段状态随数据更新，输入保持。此处采集静态帧。 |
| offlineQueued | offline 模拟提交断网保稿，queued 为服务端已接收的排队回执。断网期间不显示虚构成功。 |
| errorRecoverable | recoverable、history-error。错误可关闭，保留正文并重新选图或重试读取。 |
| guardedDisabled | empty、submitting、stress-submit。空白、忙碌和截图达上限分别锁定对应操作。 |

压力数据由 fuzz.ts 生成 30 条长反馈，含六类结果、诊断、长标识、路径、Markdown、长项目名；提交页同时放入 4 张合成测试附件，走原文件输入与读图逻辑。fab、fab-empty、fab-running、fab-unread 检查四种入口。预览仅使用本地模拟响应，网络、截屏授权和真实任务交付需要单独验证。

## 4. 键盘、异常与恢复合同

| 触发 | 预期行为 |
| --- | --- |
| IME、快键、单选 | 合成输入或 229 让行；Ctrl/Cmd + Enter 仅在可提交时触发一次。Radio 方向键、Home/End、Tab roving 焦点及拖放区 Enter/空格沿用 JSX。 |
| 弹层返回 | 先处理灯箱、武装确认、驳回编辑与放弃确认。忙碌锁阻止误关；移动返回与 Esc 逐层退出，焦点归还原触发器。 |
| 异常与并发 | 保留草稿、附件、驳回说明及缓存回执；表单提交、截屏、刷新、处置分别单飞。关闭或清稿后旧异步响应不得复活过期数据。 |
| 视口与焦点 | 1280、1024、375、320，另测 640–760 受限宽度。安全区、软键盘、可见焦点、滚动末端、移动 44px 与长上下文换行。 |
| 视觉与主题 | 六主题、机器诊断按需查看、每视图一个主操作。保留用户输入原文。网格仅在指明的表单或列表生效。 |
| 回归与回退 | 按相同状态、主题、视口对照操作清单和截图。选型前修改限开发夹具和规格，选定后独立切片，单独记录跨批问题。 |

## 5. S5 目标用例

在 apps/web 内运行树节点指定的 Vitest 用例及反馈专测。

- S-5.3.1 · src/lib/theme.test.tsx
- S-5.3.2 · src/components/ui/StudioSelect.test.tsx、src/features/workbench/InteractionBoundaries.test.tsx
- 共享弹窗父节点 · src/features/workbench/WebMobilePwaBoundaries.test.tsx
- 浮窗专测 · src/features/feedback/FeedbackFloatingAndModal.test.tsx、src/features/feedback/FeedbackBoundaries.test.tsx

以全夹具 feedback 对比原始基线。候选夹具 feedback-a、feedback-b 只验证公共层和提交表单。进度列表、详情与处置由 Batch 2 单独选型并一并回归。
