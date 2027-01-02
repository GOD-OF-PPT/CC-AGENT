import type { KeyboardEvent } from 'react';
import './secondary-tabs.css';

const labels = {
  automations: '定时自动化',
  workflows: '工作流',
  subscriptions: '订阅额度',
  usage: '用量统计',
};

export type SecondaryTab = keyof typeof labels;

// Moving focus across presets must never confirm a pending draft change.
export function navigateTabs(event: KeyboardEvent<HTMLElement>, activate = false) {
  if (event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(':scope > button[role="tab"]:enabled'));
  const current = tabs.findIndex(tab => tab === event.target);
  if (current < 0) return;
  let next: number;
  switch (event.key) {
    case 'Home': next = 0; break;
    case 'End': next = tabs.length - 1; break;
    case 'ArrowRight': next = (current + 1) % tabs.length; break;
    case 'ArrowLeft': next = (current + tabs.length - 1) % tabs.length; break;
    default: return;
  }
  event.preventDefault();
  if (next === current) return;
  tabs[next]!.focus();
  if (activate) tabs[next]!.click();
}

export function SecondaryTabs({ active, onSelect }: {
  active: SecondaryTab;
  onSelect: (tab: SecondaryTab) => void;
}) {
  return (
    <div className="v3-segmented cc-secondary-tabs" role="tablist" aria-label="工作台视图" onKeyDown={navigateTabs}>
      {(Object.keys(labels) as SecondaryTab[]).map((tab) => (
        <button key={tab} type="button" role="tab" aria-selected={active === tab}
          className={active === tab ? 'active' : ''} onClick={() => onSelect(tab)}>
          {labels[tab]}
        </button>
      ))}
    </div>
  );
}
