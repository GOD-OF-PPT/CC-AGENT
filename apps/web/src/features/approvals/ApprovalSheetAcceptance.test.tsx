// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApprovalCard,
  ApprovalSheet,
  deriveAcceptanceReviewContext,
  type ApprovalItem,
} from './ApprovalSheet';

const NOW_ISO = '2026-12-30T08:00:00.000Z';
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function findButton(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(text),
  );
  expect(button, `button containing "${text}"`).toBeTruthy();
  return button as HTMLButtonElement;
}

describe('ApprovalSheet acceptance disposal & escalation structured presentation', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('separates acceptance_disposal copy from optimization_review and renders verdict, scope, rounds, parties, deploy command and evidence links', async () => {
    const onDecide = vi.fn(async () => {});
    const onClose = vi.fn();
    const onOpenFilePath = vi.fn();
    const approval: ApprovalItem = {
      id: 'apr_disp_1',
      taskId: 'task_impl',
      sessionId: 'ses_impl',
      hostId: 'hst_1',
      harness: 'codex',
      category: 'acceptance_disposal',
      title: '跨会话验收已通过 · 确认提交合并推送部署 (实现验收边界)',
      commandText: 'feat(cc-agent): 实现验收边界\nDeploy: ./scripts/deploy-prebuilt.sh',
      filePath: null,
      rawInputJson: {
        source: 'mcp.acceptance_disposal',
        contractId: 'hc_disp123',
        sourceTaskId: 'task_impl',
        reviewerTaskId: 'task_review',
        disposalAction: 'merge_push_deploy',
        commitMessage: 'feat(cc-agent): 实现验收边界',
        deployCommand: './scripts/deploy-prebuilt.sh',
        verdictSummary: '独立验收通过：边界与移动端均验证完成',
        roundNo: 2,
        maxRounds: 5,
        findings: [
          {
            file: 'apps/web/src/App.tsx',
            line: 42,
            severity: 'P1',
            detail: '已复核窄屏溢出修复',
          },
        ],
      },
      status: 'pending',
      decisionNote: null,
      requestedAt: NOW_ISO,
      resolvedAt: null,
    };

    await act(async () => {
      root.render(
        <ApprovalSheet
          approval={approval}
          onClose={onClose}
          onDecide={onDecide}
          onOpenFilePath={onOpenFilePath}
        />,
      );
    });

    // Heading & status badge must describe acceptance disposal, never self-optimization merge copy.
    expect(container.textContent).toContain('确认验收处置：提交、合并、推送并部署');
    expect(container.textContent).not.toContain('确认自优化合入提案');
    expect(container.textContent).toContain('待确认验收处置');
    expect(container.textContent).not.toContain('待确认合入');

    // Structured review panel renders verdict summary, rounds, parties, scope & deploy command.
    const panel = container.querySelector('section[aria-label="验收处置核对"]') as HTMLElement;
    expect(panel).toBeTruthy();
    expect(panel.textContent).toContain('验收轮次：第 2/5 轮');
    expect(panel.textContent).toContain('hc_disp123');
    expect(panel.textContent).toContain('task_impl');
    expect(panel.textContent).toContain('task_review');
    expect(panel.textContent).toContain('独立验收通过：边界与移动端均验证完成');
    expect(panel.textContent).toContain('merge_push_deploy');
    expect(panel.textContent).toContain('提交变更 → 合并目标分支 → 推送远端 → 执行部署命令');
    expect(panel.textContent).toContain('feat(cc-agent): 实现验收边界');
    expect(panel.textContent).toContain('./scripts/deploy-prebuilt.sh');
    expect(panel.textContent).toContain('已复核窄屏溢出修复');

    // Primary action explicitly states commit + merge + push + deploy.
    const primaryBtn = findButton(container, '批准并提交、合并、推送、部署');
    expect(primaryBtn.className).toContain('cc-btn-primary');
    expect(findButton(container, '驳回并取消处置')).toBeTruthy();
    expect(findButton(container, '附说明驳回')).toBeTruthy();

    // Reject note uses acceptance-disposal copy rather than optimizer blacklist wording.
    await act(async () => {
      findButton(container, '附说明驳回').click();
    });
    const noteInput = container.querySelector('input[aria-label="驳回原因"]') as HTMLInputElement;
    expect(noteInput).toBeTruthy();
    expect(noteInput.placeholder).toContain('取消本次验收处置');
    expect(noteInput.placeholder).not.toContain('黑名单');

    // Finding evidence entry opens file + line without submitting a decision.
    const evidenceBtn = container.querySelector(
      'button[aria-label="打开证据文件 apps/web/src/App.tsx 第 42 行"]',
    ) as HTMLButtonElement;
    expect(evidenceBtn).toBeTruthy();
    expect(evidenceBtn.textContent).toContain('apps/web/src/App.tsx:42');
    await act(async () => {
      evidenceBtn.click();
    });
    expect(onOpenFilePath).toHaveBeenCalledWith('apps/web/src/App.tsx', 42);
    expect(onDecide).not.toHaveBeenCalled();

    // Approving submits allow_once for the disposal approval.
    await act(async () => {
      primaryBtn.click();
    });
    expect(onDecide).toHaveBeenCalledWith('apr_disp_1', 'allow_once', undefined);
  });

  it('renders acceptance escalation as structured human arbitration with findings evidence, round and both tasks', async () => {
    const onDecide = vi.fn(async () => {});
    const onOpenFilePath = vi.fn();
    const approval: ApprovalItem = {
      id: 'apr_esc_1',
      taskId: 'task_impl_2',
      sessionId: 'ses_impl_2',
      hostId: 'hst_1',
      harness: 'claude',
      category: 'ask_human',
      title: '跨会话验收升级人工裁决 (Round 3/5)',
      commandText: '连续 3/5 轮未通过：核心流程存在回归风险，需人工裁决',
      filePath: null,
      rawInputJson: {
        source: 'mcp.acceptance_escalated',
        contractId: 'hc_esc456',
        sourceTaskId: 'task_impl_2',
        reviewerTaskId: 'task_review_2',
        roundNo: 3,
        maxRounds: 5,
        findings: [
          {
            file: 'apps/cloud/src/mcp/server.ts',
            line: 6697,
            severity: 'P0',
            detail: '升级审批未渲染结构化问题',
          },
          {
            file: 'apps/web/src/features/approvals/ApprovalSheet.tsx',
            line: 249,
            severity: 'P2',
            detail: '文案与自优化合入共用',
          },
          {
            file: 'apps/web/src/features/approvals/ApprovalSheet.tsx',
            detail: '缺少行号时应仍可显示文件证据',
          },
        ],
      },
      status: 'pending',
      decisionNote: null,
      requestedAt: NOW_ISO,
      resolvedAt: null,
    };

    await act(async () => {
      root.render(
        <ApprovalSheet
          approval={approval}
          onClose={vi.fn()}
          onDecide={onDecide}
          onOpenFilePath={onOpenFilePath}
        />,
      );
    });

    // Header, badge and actions reflect human arbitration, not generic high-risk approval.
    expect(container.textContent).toContain('人工裁决：跨会话验收升级（第 3/5 轮）');
    expect(container.textContent).toContain('待人工裁决');
    expect(container.textContent).not.toContain('确认高危操作');
    expect(container.textContent).not.toContain('确认自优化合入提案');
    expect(container.textContent).not.toContain('允许本次');
    expect(container.textContent).not.toContain('批准合入');
    expect(findButton(container, '批准继续推进')).toBeTruthy();
    expect(findButton(container, '驳回并取消')).toBeTruthy();
    expect(findButton(container, '附说明返工')).toBeTruthy();

    const panel = container.querySelector(
      'section[aria-label="跨会话验收人工裁决核对"]',
    ) as HTMLElement;
    expect(panel).toBeTruthy();
    expect(panel.textContent).toContain('验收轮次：第 3/5 轮');
    expect(panel.textContent).toContain('hc_esc456');
    expect(panel.textContent).toContain('task_impl_2');
    expect(panel.textContent).toContain('task_review_2');
    expect(panel.textContent).toContain('连续 3/5 轮未通过：核心流程存在回归风险，需人工裁决');
    expect(panel.textContent).toContain('逐项问题与文件行号证据（3）');
    expect(panel.textContent).toContain('P0');
    expect(panel.textContent).toContain('P2');
    expect(panel.textContent).toContain('升级审批未渲染结构化问题');
    expect(panel.textContent).toContain('文案与自优化合入共用');
    expect(panel.textContent).toContain('缺少行号时应仍可显示文件证据');

    // Clicking each finding opens the exact evidence location.
    const firstEvidence = container.querySelector(
      'button[aria-label="打开证据文件 apps/cloud/src/mcp/server.ts 第 6697 行"]',
    ) as HTMLButtonElement;
    expect(firstEvidence).toBeTruthy();
    expect(firstEvidence.textContent).toContain('apps/cloud/src/mcp/server.ts:6697');
    await act(async () => {
      firstEvidence.click();
    });
    expect(onOpenFilePath).toHaveBeenLastCalledWith('apps/cloud/src/mcp/server.ts', 6697);

    const noLineEvidence = container.querySelector(
      'button[aria-label="打开证据文件 apps/web/src/features/approvals/ApprovalSheet.tsx"]',
    ) as HTMLButtonElement;
    expect(noLineEvidence).toBeTruthy();
    await act(async () => {
      noLineEvidence.click();
    });
    expect(onOpenFilePath).toHaveBeenLastCalledWith(
      'apps/web/src/features/approvals/ApprovalSheet.tsx',
      undefined,
    );
    expect(onDecide).not.toHaveBeenCalled();

    // Reject-note input is tailored to human arbitration rework guidance.
    await act(async () => {
      findButton(container, '附说明返工').click();
    });
    const reworkInput = container.querySelector('input[aria-label="返工指示"]') as HTMLInputElement;
    expect(reworkInput).toBeTruthy();
    expect(reworkInput.placeholder).toContain('返工与纠偏指示');
    expect(reworkInput.placeholder).not.toContain('黑名单');
  });

  it('keeps optimization_review copy unchanged and renders non-clickable evidence when file navigation is unavailable', async () => {
    const optimizationApproval: ApprovalItem = {
      id: 'apr_opt_1',
      taskId: 'task_evo',
      sessionId: 'ses_opt',
      hostId: 'hst_1',
      harness: 'codex',
      category: 'optimization_review',
      title: '自优化合入待人工确认 · CC-AGENT (web-pwa-ux)',
      commandText: '沙箱分支：evo/cc-agent-review1',
      filePath: 'apps/web/src/App.tsx',
      rawInputJson: {
        source: 'project_optimizer.review_card',
        runId: 'por_1',
        touchedFiles: ['apps/web/src/App.tsx'],
      },
      status: 'pending',
      decisionNote: null,
      requestedAt: NOW_ISO,
      resolvedAt: null,
    };

    await act(async () => {
      root.render(<ApprovalSheet approval={optimizationApproval} onClose={vi.fn()} onDecide={vi.fn()} />);
    });

    expect(container.textContent).toContain('确认自优化合入提案');
    expect(container.textContent).toContain('待确认合入');
    expect(findButton(container, '批准合入')).toBeTruthy();
    expect(findButton(container, '驳回丢弃')).toBeTruthy();
    expect(findButton(container, '附说明驳回')).toBeTruthy();
    expect(container.querySelector('section[aria-label="验收处置核对"]')).toBeNull();

    // Escalation with parseable stringified rawInputJson keeps findings as static span when no opener is provided.
    const raw = JSON.stringify({
      source: 'mcp.acceptance_escalated',
      sourceTaskId: 'task_s',
      reviewerTaskId: 'task_r',
      roundNo: 1,
      maxRounds: 5,
      findings: [{ file: 'src/demo.ts', line: 9, severity: 'P1', detail: '字符串参数解析' }],
    });
    const parsedContext = deriveAcceptanceReviewContext({
      ...optimizationApproval,
      category: 'ask_human',
      rawInputJson: raw,
    });
    expect(parsedContext?.kind).toBe('escalation');
    expect(parsedContext?.findings).toEqual([
      { file: 'src/demo.ts', line: 9, severity: 'P1', detail: '字符串参数解析' },
    ]);

    await act(async () => {
      root.render(
        <ApprovalCard
          approval={{
            ...optimizationApproval,
            category: 'ask_human',
            title: '跨会话验收升级人工裁决 (Round 1/5)',
            commandText: '需人工裁决',
            filePath: null,
            rawInputJson: raw,
          }}
          onDecide={vi.fn()}
        />,
      );
    });
    const staticEvidence = container.querySelector('.cc-md-file-chip') as HTMLElement;
    expect(staticEvidence.tagName).toBe('SPAN');
    expect(staticEvidence.textContent).toContain('src/demo.ts:9');
    expect(container.querySelector('button[aria-label^="打开证据文件"]')).toBeNull();
  });
});
