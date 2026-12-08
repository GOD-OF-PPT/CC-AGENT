import type { ApprovalDecisionKind, HarnessKind } from '@cc-agent/protocol';
import { useState } from 'react';
import { ShieldIcon } from '../../components/ui/icons';
import { Badge, Button, HarnessBadge } from '../../components/ui/primitives';
import { QuestionCard } from '../workbench/timeline/StructuredCards';
import { extractQuestionsFromApproval } from '../workbench/timeline/structuredTools';

export interface ApprovalItem {
  id: string;
  taskId: string;
  sessionId: string;
  hostId: string;
  harness: HarnessKind;
  category: string;
  title: string;
  commandText: string | null;
  filePath: string | null;
  rawInputJson?: unknown;
  status: 'pending' | 'allowed' | 'denied';
  decisionNote: string | null;
  requestedAt: string;
  resolvedAt: string | null;
}

interface ApprovalCardProps {
  approval: ApprovalItem;
  onDecide: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
}

export function ApprovalCard({ approval, onDecide }: ApprovalCardProps) {
  const [showNote, setShowNote] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const questions = extractQuestionsFromApproval(approval.rawInputJson);

  if (questions && questions.length > 0) {
    return (
      <QuestionCard
        questions={questions}
        interactive={approval.status === 'pending'}
        resolvedNote={approval.decisionNote}
        onSubmitStructured={async (payload) => {
          await onDecide(approval.id, 'allow_once', JSON.stringify(payload));
        }}
        onSkip={async () => {
          await onDecide(approval.id, 'deny', '用户跳过提问');
        }}
      />
    );
  }

  async function act(decision: ApprovalDecisionKind) {
    setBusy(true);
    try {
      await onDecide(approval.id, decision, decision === 'deny_with_note' ? note.trim() : undefined);
      setShowNote(false);
      setNote('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <article
      style={{
        padding: 14,
        borderRadius: 10,
        border: '1px solid var(--amberline)',
        background: 'var(--amberwash)',
        display: 'grid',
        gap: 10,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ color: 'var(--amber)', display: 'inline-flex' }}>
            <ShieldIcon size={16} />
          </span>
          <strong style={{ color: 'var(--ink)' }}>{approval.title}</strong>
          <HarnessBadge kind={approval.harness} />
        </div>
        <Badge tone={approval.status === 'pending' ? 'amber' : approval.status === 'allowed' ? 'green' : 'red'}>
          {approval.status === 'pending' ? '待审批' : approval.status === 'allowed' ? '已允许' : '已拒绝'}
        </Badge>
      </div>

      {(approval.commandText || approval.filePath) && (
        <pre
          className="cc-code-block"
          style={{ margin: 0, whiteSpace: 'pre-wrap', overflowX: 'auto' }}
        >
          {approval.commandText || approval.filePath}
        </pre>
      )}

      {approval.status === 'pending' ? (
        <div style={{ display: 'grid', gap: 8 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button type="button" variant="primary" size="sm" disabled={busy} onClick={() => act('allow_once')}>
              允许本次
            </Button>
            <Button type="button" variant="danger" size="sm" disabled={busy} onClick={() => act('deny')}>
              拒绝
            </Button>
            <Button type="button" size="sm" disabled={busy} onClick={() => setShowNote((v) => !v)}>
              附说明拒绝
            </Button>
          </div>
          {showNote && (
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="cc-input"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="输入拒绝原因，将作为指令反馈给 Agent…"
              />
              <Button
                type="button"
                variant="danger"
                size="sm"
                disabled={busy || !note.trim()}
                onClick={() => act('deny_with_note')}
              >
                发送拒绝
              </Button>
            </div>
          )}
        </div>
      ) : (
        approval.decisionNote && (
          <div style={{ fontSize: 12, color: 'var(--dim)' }}>备注：{approval.decisionNote}</div>
        )
      )}
    </article>
  );
}

export function ApprovalSheet({
  approval,
  onClose,
  onDecide,
}: {
  approval: ApprovalItem | null;
  onClose: () => void;
  onDecide: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
}) {
  if (!approval) return null;
  return (
    <div
      role="dialog"
      aria-label="审批弹层"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 80,
        background: 'rgba(0,0,0,0.55)',
        display: 'flex',
        alignItems: 'flex-end',
        justifyContent: 'center',
        padding: 16,
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="cc-card"
        style={{
          width: '100%',
          maxWidth: 460,
          borderRadius: 16,
          padding: 18,
          display: 'grid',
          gap: 12,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <strong style={{ color: 'var(--ink)', fontSize: 15 }}>
            {approval.category === 'user_question' ? '回答 Agent 提问' : '确认高危操作'}
          </strong>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            关闭
          </Button>
        </div>
        <ApprovalCard
          approval={approval}
          onDecide={async (id, d, n) => {
            await onDecide(id, d, n);
            onClose();
          }}
        />
      </div>
    </div>
  );
}
