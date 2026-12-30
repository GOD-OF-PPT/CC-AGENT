import type { FixtureInteraction } from '../registry';

export const workspaceInteractions: FixtureInteraction[] = [
  { id: 'run-hover', title: '主操作悬停', stateId: 'overview', action: 'hover', selector: '.cc-so-split-main' },
  { id: 'run-menu-keyboard', title: '键盘打开巡检菜单', stateId: 'overview', action: 'keydown', selector: '.cc-so-split-caret', key: 'ArrowDown' },
  { id: 'run-menu-touch', title: '触屏打开巡检菜单', stateId: 'overview', action: 'click', selector: '.cc-so-split-caret', viewport: '320' },
  { id: 'tab-keyboard', title: '方向键切换子视图', stateId: 'overview', action: 'keydown', selector: '[role="tab"][aria-selected="true"]', key: 'ArrowRight' },
  { id: 'finding-focus', title: '搜索焦点', stateId: 'explore', action: 'focus', selector: '[aria-label="搜索问题池条目"]' },
  { id: 'finding-select', title: '批量选择', stateId: 'explore', action: 'click', selector: '[data-testid="opt-finding-f-1"] .cc-so-check-hit', viewport: '375' },
  { id: 'review-arm', title: '批量丢弃二次确认', stateId: 'overview', action: 'click', selector: '[data-testid="batch-discard-pending-reviews-btn"]' },
  { id: 'reject-escape', title: 'Esc 关闭退回说明', stateId: 'reject', action: 'keydown', selector: '[data-testid="opt-reject-box-review-layout"] input', key: 'Escape' },
  { id: 'tree-domain', title: '功能树展开功能域', stateId: 'explore', action: 'click', selector: '[data-testid="feature-domain-ui"] button[aria-expanded]' },
  { id: 'pipeline-stage', title: '查看角色阶段回执', stateId: 'live', action: 'click', selector: '[data-testid="six-role-step-scanner"]' },
];
