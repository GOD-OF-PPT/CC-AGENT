import type { StandardRole } from './api';

export const ROLE_META: Record<
  StandardRole,
  { short: string; label: string; className: string; bg: string; fg: string }
> = {
  orchestrator: {
    short: '编',
    label: '编排者',
    className: 'cc-role-orchestrator',
    bg: 'var(--role-orchestrator-bg, rgba(168,85,247,0.16))',
    fg: 'var(--role-orchestrator-fg, var(--purple))',
  },
  designer: {
    short: '设',
    label: '设计者',
    className: 'cc-role-designer',
    bg: 'var(--role-designer-bg, rgba(219,39,119,0.14))',
    fg: 'var(--role-designer-fg, #db2777)',
  },
  implementer: {
    short: '实',
    label: '实施者',
    className: 'cc-role-implementer',
    bg: 'var(--role-implementer-bg, var(--bluewash))',
    fg: 'var(--role-implementer-fg, var(--blue))',
  },
  reviewer: {
    short: '审',
    label: '审查者',
    className: 'cc-role-reviewer',
    bg: 'var(--role-reviewer-bg, var(--greenwash))',
    fg: 'var(--role-reviewer-fg, var(--green))',
  },
  supervisor: {
    short: '监',
    label: '监督者',
    className: 'cc-role-supervisor',
    bg: 'var(--role-supervisor-bg, var(--amberwash))',
    fg: 'var(--role-supervisor-fg, var(--amber))',
  },
};
