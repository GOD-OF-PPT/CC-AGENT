import { useState } from 'react';
import { Badge, Banner, Button, FieldHint } from '../../../components/ui/primitives';
import type { FixtureModule } from '../registry';

const SAMPLE_FINDINGS = [
  {
    id: 'f-1',
    tone: 'alert' as const,
    sevLabel: '高优',
    title: '问题池顶部 5 行筛选与长按钮在 320px 窄屏挤压首屏阅读空间',
    node: 'ui.automations.self-opt',
    files: ['SelfOptTreeAndBacklog.tsx', 'self-optimize.css'],
    track: '预览确认',
  },
  {
    id: 'f-2',
    tone: 'ask' as const,
    sevLabel: '中优',
    title: '上下文顶栏并排 3 枚长句彩色徽章，淹没运行状态主焦点',
    node: 'ui.automations.context-bar',
    files: ['SelfOptimizeWorkspace.tsx'],
    track: '预览确认',
  },
  {
    id: 'f-3',
    tone: 'live' as const,
    sevLabel: '修复中',
    title: '验收卡支持展示 3 视口 Before / After 视觉对比与只增不减回执',
    node: 'ui.automations.inbox',
    files: ['SelfOptActionInbox.tsx'],
    track: '沙箱运行中',
  },
  {
    id: 'f-4',
    tone: 'soft' as const,
    sevLabel: '低优',
    title: '6 角色模型配置区表单说明统一收敛至 FieldHint 次级灰阶',
    node: 'ui.automations.policy',
    files: ['SelfOptPolicyAndModels.tsx'],
    track: '预览确认',
  },
];

function signalColor(tone: 'alert' | 'ask' | 'live' | 'soft'): string {
  if (tone === 'alert') return 'var(--signal-alert, var(--red))';
  if (tone === 'ask') return 'var(--signal-ask, var(--amber))';
  if (tone === 'live') return 'var(--signal-live, var(--accent))';
  return 'var(--signal-soft, var(--dim))';
}

function SharedCompactHeader() {
  return (
    <header
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        padding: '12px 16px',
        borderBottom: '1px solid var(--line)',
        background: 'var(--surface)',
      }}
    >
      <div style={{ minWidth: 0, display: 'grid', gap: 3 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 'var(--fs-title, 16px)', fontWeight: 600, color: 'var(--text-1, var(--ink))' }}>
            CC-AGENT 自优化工作台
          </strong>
          <span
            style={{
              fontSize: 'var(--fs-meta, 12px)',
              color: 'var(--signal-live, var(--accent))',
              fontWeight: 500,
            }}
          >
            ● 在线待命
          </span>
        </div>
        <div style={{ fontSize: 'var(--fs-meta, 12px)', color: 'var(--text-3, var(--dim))' }}>
          CC-AGENT (MacBook-Pro) · codex/gpt-6.2-sol · 每 6 小时巡检
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <Button type="button" size="sm" variant="default">
          常驻对话
        </Button>
        <Button type="button" size="sm" variant="primary">
          启动巡检
        </Button>
      </div>
    </header>
  );
}

function FindingSignalRow({
  item,
  selected,
  onSelect,
}: {
  item: (typeof SAMPLE_FINDINGS)[number];
  selected?: boolean;
  onSelect?: () => void;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect?.();
        }
      }}
      style={{
        display: 'grid',
        gridTemplateColumns: '16px minmax(0, 1fr)',
        gap: 8,
        padding: '10px 10px',
        borderRadius: 'var(--radius-row, 9px)',
        background: selected
          ? 'color-mix(in srgb, var(--accent) 8%, var(--raised))'
          : 'transparent',
        boxShadow: selected
          ? 'inset 0 0 0 1px color-mix(in srgb, var(--accent) 22%, transparent)'
          : 'none',
        cursor: 'pointer',
      }}
    >
      <span
        aria-hidden="true"
        style={{
          color: signalColor(item.tone),
          fontSize: 'var(--fs-body, 14px)',
          lineHeight: '21px',
          textAlign: 'center',
        }}
      >
        ●
      </span>
      <div style={{ minWidth: 0, display: 'grid', gap: 4 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'baseline',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <span
            style={{
              fontSize: 'var(--fs-body, 14px)',
              lineHeight: '21px',
              fontWeight: selected ? 500 : 400,
              color: selected ? 'var(--text-1, var(--ink))' : 'var(--text-2, var(--ink))',
            }}
          >
            {item.title}
          </span>
          {(item.tone === 'alert' || item.tone === 'live') && (
            <span
              style={{
                flex: 'none',
                fontSize: 'var(--fs-meta, 12px)',
                color: signalColor(item.tone),
                whiteSpace: 'nowrap',
              }}
            >
              {item.sevLabel}
            </span>
          )}
        </div>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 8,
            fontSize: 'var(--fs-meta, 12px)',
            color: 'var(--text-3, var(--dim))',
          }}
        >
          <span className="mono">{item.node}</span>
          <span>·</span>
          <span className="mono">{item.files.join(', ')}</span>
          <span>·</span>
          <span>{item.track}</span>
        </div>
      </div>
    </div>
  );
}

function ProposalAView() {
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [selectedId, setSelectedId] = useState('f-1');

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg)', color: 'var(--ink)' }}>
      <SharedCompactHeader />

      <div
        role="tablist"
        aria-label="自优化子视图"
        style={{
          display: 'flex',
          gap: 4,
          padding: '6px 16px',
          borderBottom: '1px solid var(--line)',
          overflowX: 'auto',
        }}
      >
        {[
          { id: 'overview', label: '概览与验收', count: 1 },
          { id: 'explore', label: '问题池与功能树', count: 4, active: true },
          { id: 'config', label: '调度与模型' },
          { id: 'learnings', label: '沉淀规则', count: 2 },
        ].map((t) => (
          <Button
            key={t.id}
            type="button"
            size="sm"
            variant={t.active ? 'default' : 'ghost'}
          >
            {t.label}
            {t.count ? ` (${t.count})` : ''}
          </Button>
        ))}
      </div>

      <div style={{ padding: 16, maxWidth: 960, margin: '0 auto', display: 'grid', gap: 14 }}>
        <Banner
          tone="info"
          action={
            <Button type="button" size="sm" variant="default">
              审阅验收卡
            </Button>
          }
        >
          1 张视觉重构验收卡已完成四重门禁验证，等待你确认合入。
        </Banner>

        {/* Delegation Strip: Zero double-border nesting, concise <= 8 char CTA */}
        <section
          style={{
            padding: '12px 14px',
            borderRadius: 'var(--radius-strip, 8px)',
            background: 'var(--well)',
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <div style={{ display: 'grid', gap: 2 }}>
            <strong style={{ fontSize: 'var(--fs-body, 14px)' }}>管家自动清池（并行 2 路）</strong>
            <FieldHint>单沙箱按文件互斥并发修复，每轮盲审测试后串行接力</FieldHint>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button type="button" size="sm" variant="ghost">
              并发档位
            </Button>
            <Button type="button" size="sm" variant="default">
              委托清池 (4)
            </Button>
          </div>
        </section>

        {/* H1/H2 Single Disclosure Filter Bar matching Session Sidebar */}
        <section style={{ display: 'grid', gap: 6 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '4px 6px',
              borderBottom: '1px solid var(--line)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-expanded={filtersOpen}
                onClick={() => setFiltersOpen((v) => !v)}
              >
                筛选与批量 {filtersOpen ? '▴' : '▾'}
              </Button>
              <span
                style={{
                  fontSize: 'var(--fs-num, 11.5px)',
                  color: 'var(--signal-alert, var(--red))',
                }}
              >
                高优 1
              </span>
            </div>
            <span
              style={{
                fontSize: 'var(--fs-num, 11.5px)',
                color: 'var(--text-3, var(--dim))',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              4 项待修
            </span>
          </div>

          {filtersOpen && (
            <div
              style={{
                padding: 12,
                borderRadius: 'var(--radius-strip, 8px)',
                background: 'var(--raised)',
                display: 'flex',
                flexWrap: 'wrap',
                gap: 8,
              }}
            >
              <Button type="button" size="sm" variant="default">
                仅界面与交互
              </Button>
              <Button type="button" size="sm" variant="ghost">
                去重压缩
              </Button>
              <Button type="button" size="sm" variant="ghost">
                试跑下一批
              </Button>
            </div>
          )}

          <div style={{ display: 'grid', gap: 2 }}>
            {SAMPLE_FINDINGS.map((f) => (
              <FindingSignalRow
                key={f.id}
                item={f}
                selected={selectedId === f.id}
                onSelect={() => setSelectedId(f.id)}
              />
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

function ProposalBView() {
  const [selectedNode, setSelectedNode] = useState('ui.automations');
  const [selectedFinding, setSelectedFinding] = useState('f-1');

  return (
    <div
      style={{
        minHeight: '100vh',
        background: 'var(--bg)',
        color: 'var(--ink)',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <SharedCompactHeader />

      <div
        style={{
          flex: 1,
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
          minHeight: 0,
        }}
      >
        {/* Left Master Rail: Feature Tree & Quick Triage Buckets */}
        <aside
          aria-label="功能树与分拣轨"
          style={{
            borderRight: '1px solid var(--line)',
            background: 'color-mix(in srgb, var(--rail) 54%, var(--bg))',
            padding: 12,
            display: 'grid',
            alignContent: 'start',
            gap: 10,
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              fontSize: 'var(--fs-meta, 12px)',
              color: 'var(--text-3, var(--dim))',
            }}
          >
            <span>分拣与功能域</span>
            <Badge>4 待修</Badge>
          </div>

          {[
            { key: 'inbox', label: '待确认验收卡', count: 1, tone: 'ask' as const },
            { key: 'ui.automations', label: '自动化与自优化界面', count: 4, tone: 'alert' as const },
            { key: 'ui.workbench', label: '主工作台与侧栏', count: 0, tone: 'soft' as const },
            { key: 'cloud.learning', label: '云端 6 角色流水线', count: 0, tone: 'soft' as const },
          ].map((n) => {
            const active = selectedNode === n.key;
            return (
              <button
                key={n.key}
                type="button"
                onClick={() => setSelectedNode(n.key)}
                style={{
                  minHeight: 'var(--hit-md, 36px)',
                  padding: '6px 10px',
                  borderRadius: 'var(--radius-strip, 8px)',
                  border: 0,
                  background: active
                    ? 'color-mix(in srgb, var(--accent) 12%, var(--raised))'
                    : 'transparent',
                  color: 'var(--ink)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  textAlign: 'start',
                  cursor: 'pointer',
                  fontSize: 'var(--fs-body, 14px)',
                  fontWeight: active ? 600 : 400,
                }}
              >
                <span style={{ color: signalColor(n.tone) }}>● {n.label}</span>
                <span
                  style={{
                    fontSize: 'var(--fs-num, 11.5px)',
                    color: 'var(--text-3, var(--dim))',
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  {n.count}
                </span>
              </button>
            );
          })}
        </aside>

        {/* Right Detail Stream */}
        <main style={{ padding: 16, display: 'grid', alignContent: 'start', gap: 12, gridColumn: 'span 2' }}>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 8,
              paddingBottom: 8,
              borderBottom: '1px solid var(--line)',
            }}
          >
            <div>
              <strong style={{ fontSize: 'var(--fs-title, 16px)' }}>自动化与自优化界面</strong>
              <div style={{ fontSize: 'var(--fs-meta, 12px)', color: 'var(--text-3, var(--dim))' }}>
                健康度 84 分 · 支持单节点触发视觉专项重塑
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <Button type="button" size="sm" variant="default">
                视觉优化
              </Button>
              <Button type="button" size="sm" variant="default">
                委托清池 (4)
              </Button>
            </div>
          </div>

          <div style={{ display: 'grid', gap: 2 }}>
            {SAMPLE_FINDINGS.map((f) => (
              <FindingSignalRow
                key={f.id}
                item={f}
                selected={selectedFinding === f.id}
                onSelect={() => setSelectedFinding(f.id)}
              />
            ))}
          </div>
        </main>
      </div>
    </div>
  );
}

export const fixture: FixtureModule = {
  fixtureId: 'self-optimize-ab',
  title: '第 1 步 A/B 备选设计稿 · CC-AGENT 自优化工作台',
  description:
    '遵循设计语言 v0（S1–S9、H1–H11）的两套实质差异方案：方案 A（四视图渐进披露演进版） vs 方案 B（双栏主从侧栏同构版）。',
  kind: 'ab-proposal',
  states: [
    {
      id: 'proposal-a-progressive',
      title: '方案 A · 四视图渐进披露版（零心智迁移 · 单一折叠筛选）',
      render: () => <ProposalAView />,
    },
    {
      id: 'proposal-b-master-detail',
      title: '方案 B · 双栏主从侧栏同构版（左功能树分拣轨 + 右信号列表）',
      render: () => <ProposalBView />,
    },
  ],
};

export default fixture;
