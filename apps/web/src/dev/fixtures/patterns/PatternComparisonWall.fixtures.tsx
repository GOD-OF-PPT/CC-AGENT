import { useState, type ReactNode } from 'react';
import { useConfirmArm } from '../../../components/ui/ConfirmArm';
import {
  Badge,
  Banner,
  Button,
  Card,
  FieldHint,
  StatePanel,
  StatusDot,
} from '../../../components/ui/primitives';
import type { FixtureModule } from '../registry';

function VariantBox({
  title,
  source,
  recommended = false,
  note,
  children,
}: {
  title: string;
  source: string;
  recommended?: boolean;
  note: string;
  children: ReactNode;
}) {
  return (
    <div
      style={{
        padding: 12,
        borderRadius: 'var(--radius-row, 9px)',
        background: 'var(--surface)',
        border: recommended ? '1px solid var(--accent)' : '1px solid var(--line)',
        display: 'grid',
        gap: 8,
      }}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
        }}
      >
        <strong style={{ fontSize: 'var(--fs-body, 14px)', color: 'var(--ink)' }}>{title}</strong>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {recommended && <Badge tone="green">标杆默认推荐</Badge>}
          <code style={{ fontSize: 'var(--fs-num, 11.5px)', color: 'var(--dim)' }}>{source}</code>
        </div>
      </div>
      <div
        style={{
          padding: 12,
          borderRadius: 'var(--radius-strip, 8px)',
          background: 'var(--bg)',
        }}
      >
        {children}
      </div>
      <div style={{ fontSize: 'var(--fs-meta, 12px)', color: 'var(--dim)' }}>{note}</div>
    </div>
  );
}

function ConfirmArmDemo() {
  const arm = useConfirmArm(3500);
  const [doneCount, setDoneCount] = useState(0);
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      <Button
        type="button"
        size="sm"
        variant={arm.armed ? 'danger' : 'default'}
        onClick={() => arm.trigger(() => setDoneCount((n) => n + 1))}
      >
        {arm.armed ? '确认清理 (6)？' : '清理已完成 (6)'}
      </Button>
      <span style={{ fontSize: 'var(--fs-meta, 12px)', color: 'var(--dim)' }}>
        3.5s 自动解除 · Esc 取消 · 已执行 {doneCount} 次
      </span>
    </div>
  );
}

export const fixture: FixtureModule = {
  fixtureId: 'design-language-v0',
  title: '设计语言 v0 · 模式对比墙与画廊 (Pattern Gallery)',
  description:
    '从 CC-AGENT 现有实现提取 6 类高频界面模式（以侧栏标杆为默认推荐），覆盖字号阶梯、语义信号色与受控原语。',
  kind: 'pattern-wall',
  states: [
    {
      id: 'tokens-and-typography',
      title: '1. 字号阶梯与语义信号色 (S1–S4)',
      render: () => (
        <div style={{ padding: 16, display: 'grid', gap: 14, maxWidth: 880 }}>
          <Card
            title="字号与三级灰阶基线"
            subtitle="以侧边会话列表实测为准：11.5 (数字) / 12 (元信息) / 14 (正文标题) / 16 (区块标题) / 20 (品牌标题)"
          >
            <div style={{ display: 'grid', gap: 8 }}>
              <div style={{ fontSize: 'var(--fs-display, 20px)', fontWeight: 700, color: 'var(--text-1, var(--ink))' }}>
                20px / 700 · 页面与品牌主标题 (--fs-display · --text-1)
              </div>
              <div style={{ fontSize: 'var(--fs-title, 16px)', fontWeight: 600, color: 'var(--text-1, var(--ink))' }}>
                16px / 600 · 项目分组头与区块标题 (--fs-title · --text-1)
              </div>
              <div style={{ fontSize: 'var(--fs-body, 14px)', fontWeight: 400, color: 'var(--text-2, var(--ink))' }}>
                14px / 400 · 会话列表标题与常规设置正文 (--fs-body · --text-2)
              </div>
              <div style={{ fontSize: 'var(--fs-meta, 12px)', fontWeight: 440, color: 'var(--text-3, var(--dim))' }}>
                12px / 440 · 次要元信息、分支名与说明文字 (--fs-meta · --text-3)
              </div>
              <div
                style={{
                  fontSize: 'var(--fs-num, 11.5px)',
                  fontVariantNumeric: 'tabular-nums',
                  color: 'var(--text-3, var(--dim))',
                }}
              >
                11.5px · 等宽数字时间戳与计数胶囊 23:45 · 128 项 (--fs-num)
              </div>
            </div>
          </Card>

          <Card
            title="降饱和语义信号色 (S2)"
            subtitle="仅给状态字形和待处理状态短词上色，行背景保持透明"
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16 }}>
              <span style={{ fontSize: 'var(--fs-meta, 12px)', color: 'var(--signal-ask, var(--amber))' }}>
                ● 待审批 / 计划待确认 (--signal-ask)
              </span>
              <span style={{ fontSize: 'var(--fs-meta, 12px)', color: 'var(--signal-alert, var(--red))' }}>
                ▲ 执行失败 / 宿主机离线 (--signal-alert)
              </span>
              <span style={{ fontSize: 'var(--fs-meta, 12px)', color: 'var(--signal-live, var(--accent))' }}>
                ◉ 运行中 / 流式生成 (--signal-live)
              </span>
              <span style={{ fontSize: 'var(--fs-meta, 12px)', color: 'var(--signal-soft, var(--dim))' }}>
                ○ 空闲 / 已结案 (--signal-soft)
              </span>
            </div>
          </Card>
        </div>
      ),
    },
    {
      id: 'wall-buttons-and-cta',
      title: '2. 对比墙 · 按钮与主次操作',
      render: () => (
        <div style={{ padding: 16, display: 'grid', gap: 12, maxWidth: 880 }}>
          <VariantBox
            title="变体 A：侧栏高对比主次配对 + 受控 Button（推荐）"
            source="primitives.tsx Button (442 处) + session-rail CTA"
            recommended
            note="每视图严格 <= 1 个实心主操作，其余操作降级为 default / ghost；文案控制在 <= 8 个汉字，长解释移入 FieldHint。"
          >
            <div style={{ display: 'grid', gap: 8 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                <Button type="button" variant="primary" size="sm">
                  新建会话
                </Button>
                <Button type="button" variant="default" size="sm">
                  新建项目
                </Button>
                <Button type="button" variant="ghost" size="sm">
                  重置筛选
                </Button>
                <Button type="button" variant="default" size="sm" loading loadingLabel="同步中…">
                  同步
                </Button>
              </div>
              <FieldHint>说明文字放在辅助提示中，不塞进按钮文案</FieldHint>
            </div>
          </VariantBox>

          <VariantBox
            title="变体 B：长句子按钮（反模式对照 · 待随迭代收敛）"
            source="SelfOptTreeAndBacklog 现状"
            note="按钮承载了 14+ 字的解释职责，在 320px/375px 移动端极易挤压折行。"
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <Button type="button" variant="primary" size="sm">
                一键委托管家处理全部待修 (42)
              </Button>
              <Button type="button" variant="default" size="sm">
                筛选全部卡住项 (3) →
              </Button>
            </div>
          </VariantBox>
        </div>
      ),
    },
    {
      id: 'wall-badges-and-signals',
      title: '3. 对比墙 · 徽章与状态指示',
      render: () => (
        <div style={{ padding: 16, display: 'grid', gap: 12, maxWidth: 880 }}>
          <VariantBox
            title="变体 A：侧栏信号字形 + 单一计数胶囊（推荐）"
            source="session-rail.css + Badge (272 处)"
            recommended
            note="已完成/常态不挂彩色标签；仅需介入状态显示降饱和信号短词，分组头仅保留 1 个等宽计数胶囊。"
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
              <StatusDot status="online" />
              <span style={{ fontSize: 'var(--fs-body, 14px)', color: 'var(--ink)' }}>CC-AGENT</span>
              <Badge>12</Badge>
              <span style={{ fontSize: 'var(--fs-meta, 12px)', color: 'var(--signal-ask, var(--amber))' }}>
                待审批
              </span>
            </div>
          </VariantBox>

          <VariantBox
            title="变体 B：多色胶囊并排堆砌（彩虹墙反模式 · 待收敛）"
            source="全站 115 种 chip/tag/pill 变体抽样"
            note="单行同时出现 4–5 个高饱和彩色胶囊会彻底淹没主标题。"
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              <Badge tone="red">高优</Badge>
              <Badge tone="purple">🎨 界面/交互</Badge>
              <Badge tone="purple">预览确认合入</Badge>
              <Badge tone="amber">沙箱修复中</Badge>
              <Badge tone="blue">第 2/4 轮</Badge>
            </div>
          </VariantBox>
        </div>
      ),
    },
    {
      id: 'wall-empty-and-headers',
      title: '4. 对比墙 · 空态面板、区块头与两步确认',
      render: () => (
        <div style={{ padding: 16, display: 'grid', gap: 12, maxWidth: 880 }}>
          <VariantBox
            title="空态与错误恢复标准原语：StatePanel + Banner"
            source="primitives.tsx StatePanel (44 处) / Banner (95 处)"
            recommended
            note="统一替代 25 种自写 *-empty 类名；错误态必须提供重试出口。"
          >
            <div style={{ display: 'grid', gap: 10 }}>
              <StatePanel
                variant="filtered-empty"
                compact
                title="当前筛选条件下暂无匹配会话"
                description="可放宽引擎或状态过滤条件后重试。"
                actionLabel="重置筛选"
                onAction={() => {}}
              />
              <Banner tone="amber" action={<Button size="sm" variant="default">重试连接</Button>}>
                宿主机当前离线，沙箱巡检将在重连后自动恢复。
              </Banner>
            </div>
          </VariantBox>

          <VariantBox
            title="区块头与两步内联确认：Card + useConfirmArm"
            source="Card (43 处) + ConfirmArm.tsx"
            recommended
            note="桌面与触屏统一采用两步内联确认处理中等风险清理操作，避免频繁弹窗打断。"
          >
            <Card
              title="已完成会话批量归档"
              subtitle="归档后移入底部默认折叠的「已结案」分组，随时可恢复"
            >
              <ConfirmArmDemo />
            </Card>
          </VariantBox>
        </div>
      ),
    },
  ],
};

export default fixture;
