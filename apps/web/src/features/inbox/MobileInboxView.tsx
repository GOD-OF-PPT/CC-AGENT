import type { ApprovalDecisionKind } from '@cc-agent/protocol';
import { useRef, useState } from 'react';
import type { TaskItem } from '../../lib/api';
import type { ApprovalItem } from '../approvals/ApprovalSheet';
import { Badge, Button, Card, HarnessBadge } from '../../components/ui/primitives';

interface MobileInboxViewProps {
  approvals: ApprovalItem[];
  tasks: TaskItem[];
  onDecideApproval: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
  onOpenApproval: (approval: ApprovalItem) => void;
  onOpenTask: (taskId: string) => void;
  onOpenPlan?: (taskId: string) => void;
}

type InboxGroup = 'approvals' | 'plans' | 'diffs';

export function MobileInboxView({
  approvals,
  tasks,
  onDecideApproval,
  onOpenApproval,
  onOpenTask,
  onOpenPlan,
}: MobileInboxViewProps) {
  const [group, setGroup] = useState<InboxGroup>('approvals');
  const [swipeDx, setSwipeDx] = useState<Record<string, number>>({});
  const touchStartRef = useRef<{ id: string; x: number; lastDx: number } | null>(null);

  const pendingApprovals = approvals.filter((a) => a.status === 'pending');
  const planTasks = tasks.filter((t) => t.status === 'plan_review');
  const diffTasks = tasks.filter((t) => t.status === 'review');

  function handleTouchStart(id: string, clientX: number) {
    touchStartRef.current = { id, x: clientX, lastDx: 0 };
  }

  function handleTouchMove(id: string, clientX: number) {
    if (!touchStartRef.current || touchStartRef.current.id !== id) return;
    const dx = Math.max(-110, Math.min(110, clientX - touchStartRef.current.x));
    touchStartRef.current.lastDx = dx;
    setSwipeDx((prev) => ({ ...prev, [id]: dx }));
  }

  function handleTouchEnd(id: string) {
    const dx =
      touchStartRef.current && touchStartRef.current.id === id
        ? touchStartRef.current.lastDx
        : (swipeDx[id] ?? 0);
    touchStartRef.current = null;
    setSwipeDx((prev) => ({ ...prev, [id]: 0 }));
    if (dx > 48) {
      void onDecideApproval(id, 'allow_once');
    } else if (dx < -48) {
      void onDecideApproval(id, 'deny');
    }
  }

  return (
    <div style={{ display: 'grid', gap: 14, maxWidth: 680 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 18, color: 'var(--ink)' }}>收件箱</h1>
          <p style={{ margin: '2px 0 0', fontSize: 12, color: 'var(--dim)' }}>
            高危审批卡片支持移动端右滑允许、左滑拒绝（&gt;48px）
          </p>
        </div>
        <Badge tone={pendingApprovals.length > 0 ? 'amber' : 'green'}>
          {pendingApprovals.length} 项待审批
        </Badge>
      </div>

      <div className="cc-segment" style={{ width: '100%' }}>
        <button
          type="button"
          className={group === 'approvals' ? 'active' : ''}
          style={{ flex: 1 }}
          onClick={() => setGroup('approvals')}
        >
          待审批 ({pendingApprovals.length})
        </button>
        <button
          type="button"
          className={group === 'plans' ? 'active' : ''}
          style={{ flex: 1 }}
          onClick={() => setGroup('plans')}
        >
          计划待确认 ({planTasks.length})
        </button>
        <button
          type="button"
          className={group === 'diffs' ? 'active' : ''}
          style={{ flex: 1 }}
          onClick={() => setGroup('diffs')}
        >
          待审 Diff ({diffTasks.length})
        </button>
      </div>

      {group === 'approvals' ? (
        pendingApprovals.length === 0 ? (
          <Card title="没有待审批请求">
            <p style={{ margin: 0, color: 'var(--dim)' }}>当前所有 Agent 均在安全边界内自主运行。</p>
          </Card>
        ) : (
          <div style={{ display: 'grid', gap: 10 }}>
            {pendingApprovals.map((ap) => {
              const dx = swipeDx[ap.id] ?? 0;
              return (
                <article
                  key={ap.id}
                  className="cc-card cc-inbox-card"
                  style={{
                    transform: dx ? `translateX(${dx}px)` : undefined,
                    borderColor: dx > 48 ? 'var(--green)' : dx < -48 ? 'var(--red)' : 'var(--amberline)',
                    transition: dx ? 'none' : 'transform 0.16s ease',
                  }}
                  onTouchStart={(e) => handleTouchStart(ap.id, e.touches[0].clientX)}
                  onTouchMove={(e) => handleTouchMove(ap.id, e.touches[0].clientX)}
                  onTouchEnd={() => handleTouchEnd(ap.id)}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <HarnessBadge kind={ap.harness} />
                      <strong style={{ color: 'var(--ink)' }}>{ap.title}</strong>
                    </div>
                    <Badge tone="amber">{ap.category}</Badge>
                  </div>
                  {(ap.commandText || ap.filePath) && (
                    <div className="cc-code-block" style={{ marginBottom: 10 }}>
                      {ap.commandText || ap.filePath}
                    </div>
                  )}
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'space-between', alignItems: 'center' }}>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <Button type="button" variant="primary" size="sm" onClick={() => onDecideApproval(ap.id, 'allow_once')}>
                        允许本次
                      </Button>
                      <Button type="button" variant="danger" size="sm" onClick={() => onDecideApproval(ap.id, 'deny')}>
                        拒绝
                      </Button>
                    </div>
                    <Button type="button" variant="ghost" size="sm" onClick={() => onOpenApproval(ap)}>
                      详情 / 附说明 →
                    </Button>
                  </div>
                </article>
              );
            })}
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, color: 'var(--quiet)', padding: '0 4px' }}>
              <span>← 左滑拒绝</span>
              <span>右滑允许本次 →</span>
            </div>
          </div>
        )
      ) : group === 'plans' ? (
        planTasks.length === 0 ? (
          <Card title="没有待确认计划">
            <p style={{ margin: 0, color: 'var(--dim)' }}>经理拆解多子任务计划后会在此提示确认。</p>
          </Card>
        ) : (
          <div style={{ display: 'grid', gap: 8 }}>
            {planTasks.map((t) => (
              <Card key={t.id} title={t.title} subtitle={`${t.id} · ${t.branchName || t.baseBranch}`}>
                <Button type="button" variant="primary" size="sm" onClick={() => (onOpenPlan ? onOpenPlan(t.id) : onOpenTask(t.id))}>
                  审批并派发计划 →
                </Button>
              </Card>
            ))}
          </div>
        )
      ) : diffTasks.length === 0 ? (
        <Card title="没有待审 Diff">
          <p style={{ margin: 0, color: 'var(--dim)' }}>Agent 提交变更后会出现在这里。</p>
        </Card>
      ) : (
        <div style={{ display: 'grid', gap: 8 }}>
          {diffTasks.map((t) => (
            <Card
              key={t.id}
              title={t.title}
              subtitle={`${t.id} · ${t.branchName || t.baseBranch}`}
              action={<HarnessBadge kind={t.harness} />}
            >
              <Button type="button" variant="primary" size="sm" onClick={() => onOpenTask(t.id)}>
                进入审查 →
              </Button>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
