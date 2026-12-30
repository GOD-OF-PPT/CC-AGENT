// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ApprovalSheet, type ApprovalItem } from './ApprovalSheet';

const approval: ApprovalItem = {
  id: 'apr_acceptance',
  taskId: 'task_source',
  sessionId: 'ses_source',
  hostId: 'host_source',
  harness: 'codex',
  category: 'acceptance_disposal',
  title: '跨会话验收已通过 · 确认提交合并推送部署',
  commandText: null,
  filePath: null,
  status: 'pending',
  decisionNote: null,
  requestedAt: '2026-12-30T00:00:00Z',
  resolvedAt: null,
};

it('uses the stored disposal action and records rejection notes without optimization wording', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const decide = vi.fn().mockResolvedValue(undefined);
  const close = vi.fn();
  const button = (label: string) => Array.from(container.querySelectorAll('button'))
    .find((element) => element.textContent?.trim().startsWith(label));
  const render = (item: ApprovalItem) => act(() => root.render(
    <ApprovalSheet approval={item} onDecide={decide} onClose={close} />,
  ));

  try {
    render({ ...approval, rawInputJson: { disposalAction: 'merge_push_deploy', deployCommand: 'pnpm deploy' } });
    expect(container.textContent).toContain('确认验收处置');
    expect(container.textContent).toContain('提交变更 → 合并目标分支 → 推送远端 → 执行部署命令');
    expect(container.textContent).toContain('工作区成果保留');
    expect(container.textContent).not.toContain('驳回丢弃');
    await act(async () => button('批准并提交、合并、推送、部署')?.click());
    expect(decide).toHaveBeenCalledWith(approval.id, 'allow_once', undefined);

    render({ ...approval, id: 'apr_merge', rawInputJson: { disposalAction: 'merge' } });
    expect(button('批准并提交合并')).toBeTruthy();
    expect(container.textContent).not.toContain('执行部署命令');
    act(() => button('附说明驳回')?.click());
    const input = container.querySelector<HTMLInputElement>('input[aria-label="驳回原因"]')!;
    expect(input.placeholder).toContain('验收契约');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '等待新一轮验收');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('发送驳回')?.click());
    expect(decide).toHaveBeenCalledWith('apr_merge', 'deny_with_note', '等待新一轮验收');

    render({ ...approval, id: 'apr_optimizer', title: '自优化合入提案', category: 'optimization_review' });
    expect(button('驳回丢弃')).toBeTruthy();
    act(() => button('附说明驳回')?.click());
    expect(container.querySelector<HTMLInputElement>('input[aria-label="驳回原因"]')?.placeholder).toContain('黑名单');
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
