import type { HarnessKind, PermissionLevel } from '@cc-agent/protocol';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  ApiError,
  tasksApi,
  teamsApi,
  apiFetch,
  usageApi,
  workflowsApi,
  type ExecutorFallbackItem,
  type HostItem,
  type ModelChannelItem,
  type ProjectItem,
  type QuotaStateItem,
  type RoleBindingItem,
  type StandardRole,
  type StoredHarnessCatalogItem,
  type SubscriptionQuotaCardItem,
  type TeamTemplateItem,
  type WorkflowItem,
  type WorkflowRunItem,
  type WorkflowStepDef,
} from '../../lib/api';
import { ConfirmModal, hasActiveConfirmArm, useConfirmArm, useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
import {
  AlertCircleIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  CloseIcon,
  CopyIcon,
  EditPenIcon,
  FolderIcon,
  GitForkIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  ServerIcon,
  SlidersIcon,
  StopSquareIcon,
  WorkflowIcon,
} from '../../components/ui/icons';
import {
  Badge,
  Banner,
  Button,
  Card,
  FieldHint,
  HarnessBadge,
  StatePanel,
  StudioSelect,
  type StudioSelectOption,
} from '../../components/ui/primitives';
import './workflow-studio.css';
import {
  WORKFLOW_RUN_PAGE_SIZE,
  sanitizeWorkflowRunHeadline,
  shortenWorkflowModelLabel,
  sortWorkflowRunsForDisplay,
  translateWorkflowStepVerdict,
  workflowArtifactBasename,
  workflowRunShortStatusLabel,
  workflowRunStatusBucket,
} from './workflowRunDiagnostics';
import {
  EFFORT_LABELS,
  formatModelOptionLabel,
  resolveChannelModels,
  resolveHarnessModels,
} from '../../lib/modelCatalog';
import {
  extractFactoryDualPools,
  formatQuotaCountdown,
  inferAntigravityPoolKeyForModel,
  isDroidCoreModel,
  selectAntigravityPoolQuotas,
  selectChannelQuotaDisplay,
  selectModelAwareHarnessQuota,
} from '../../lib/quotaDisplay';
import { formatShortcutForOs } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import { isTopmostModalContainer } from '../../lib/useModalFocus';
import { ROLE_META } from '../../lib/roleMeta';

const STANDALONE_HIGHER_OVERLAY_SELECTOR =
  '[aria-modal="true"], .v3-modal-backdrop, .v3-shortcuts-backdrop, .v3-jump-backdrop, .v3-approval-sheet-backdrop, .v3-confirm-modal-backdrop, .v3-takeover-backdrop, .v3-switch-preflight-backdrop, .v3-text-modal-backdrop, .cc-lightbox-backdrop, .cc-feedback-backdrop, .cc-feedback-lightbox, .cc-ap-backdrop, .v4-quota-info-sheet-backdrop, .v5-mobile-control-sheet, .v3-stash-popover.is-mobile-sheet, .v3-mobile-sheet-backdrop, .v3-model-sheet-backdrop';

function shouldYieldToOtherEscapeTrap(ownEl: HTMLElement | null): boolean {
  if (!ownEl || typeof document === 'undefined') return false;
  if (ownEl.querySelector('[data-escape-trap="true"]')) return true;
  const activeTrap =
    document.activeElement instanceof Element
      ? document.activeElement.closest('[data-escape-trap="true"]')
      : null;
  return Boolean(activeTrap && activeTrap !== ownEl && !ownEl.contains(activeTrap));
}

function hasVisibleWorkflowChildPopover(): boolean {
  if (typeof document === 'undefined') return false;
  return Array.from(
    document.querySelectorAll<HTMLElement>('.cc-studio-select-menu, .cc-disabled-touch-tip'),
  ).some((node) => {
    const st = window.getComputedStyle(node);
    return st.display !== 'none' && st.visibility !== 'hidden';
  });
}

function isWorkflowInlineTopmost(el: HTMLElement | null): boolean {
  if (!el || typeof document === 'undefined') return false;
  const ownLayer = el.closest('.v3-modal-backdrop, [aria-modal="true"]');
  if (ownLayer) {
    if (!isTopmostModalContainer(el)) return false;
    const foreignModals = Array.from(document.querySelectorAll<HTMLElement>('[aria-modal="true"]')).filter(
      (node) => {
        if (node === ownLayer || node.contains(el) || el.contains(node)) return false;
        const st = window.getComputedStyle(node);
        return st.display !== 'none' && st.visibility !== 'hidden';
      },
    );
    if (foreignModals.length > 0) {
      const ownZ = Number.parseInt(window.getComputedStyle(ownLayer).zIndex, 10) || 0;
      const hasHigher = foreignModals.some((m) => {
        const z = Number.parseInt(window.getComputedStyle(m).zIndex, 10) || 0;
        if (z > ownZ) return true;
        if (z === ownZ) {
          return Boolean(ownLayer.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING);
        }
        return false;
      });
      if (hasHigher) return false;
    }
    return true;
  }
  const openOverlays = Array.from(
    document.querySelectorAll<HTMLElement>(STANDALONE_HIGHER_OVERLAY_SELECTOR),
  ).filter((node) => {
    if (node.contains(el) || el.contains(node)) return false;
    const st = window.getComputedStyle(node);
    return st.display !== 'none' && st.visibility !== 'hidden';
  });
  return openOverlays.length === 0;
}

function normalizeFallbackForDiff(f: ExecutorFallbackItem) {
  const channelId = f.channelId?.trim() || null;
  const hostId = channelId ? null : (f.hostId?.trim() || null);
  return {
    hostId,
    harness: f.harness,
    channelId,
    model: (f.model ?? '').trim(),
    effort: f.effort || 'high',
  };
}

function serializeRolesForDiff(roles: readonly RoleBindingItem[]): string {
  return JSON.stringify(
    roles.map((r) => {
      const channelId = r.channelId?.trim() || null;
      const hostId = channelId ? null : (r.hostId?.trim() || null);
      return {
        role: r.role,
        label: (r.label ?? '').trim(),
        hostId,
        harness: r.harness,
        channelId,
        model: (r.model ?? '').trim(),
        effort: r.effort || 'high',
        permissionLevel: r.permissionLevel,
        fallbacks: (r.fallbacks ?? []).map(normalizeFallbackForDiff),
      };
    }),
  );
}

function serializeWorkflowDraft(name: string, desc: string, draftSteps: WorkflowStepDef[]): string {
  return JSON.stringify({
    name,
    desc,
    steps: draftSteps.map((s) => {
      const channelId = s.channelId?.trim() || null;
      const hostId = channelId ? null : (s.hostId?.trim() || null);
      return {
        name: s.name,
        role: s.role ?? '',
        hostId,
        harness: s.harness,
        channelId,
        model: (s.model ?? '').trim(),
        effort: s.effort || 'high',
        permissionLevel: s.permissionLevel,
        promptTemplate: s.promptTemplate,
        outputArtifact: s.outputArtifact ?? '',
        reviewGate: Boolean(s.reviewGate),
        loopBackToStep: typeof s.loopBackToStep === 'number' ? s.loopBackToStep : null,
        maxLoops: s.maxLoops ?? null,
        fallbacks: (s.fallbacks ?? []).map(normalizeFallbackForDiff),
      };
    }),
  });
}

const WORKFLOW_PERMISSION_LABELS: Record<string, string> = {
  read_only: '只读',
  approve_writes: '请求审查',
  approve_each: '逐项审批',
  auto_in_worktree: '自动',
  full_auto: '极速',
};

const WORKFLOW_PERMISSION_OPTIONS: StudioSelectOption[] = [
  { value: 'approve_writes', label: '请求审查' },
  { value: 'auto_in_worktree', label: '自动' },
  { value: 'full_auto', label: '极速' },
  { value: 'read_only', label: '只读' },
  { value: 'approve_each', label: '逐项审批' },
];

const WORKFLOW_RUN_STATUS_LABELS: Record<string, string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已终止',
  paused: '已暂停',
  queued: '排队中',
};

const REVIEW_REASONS: Record<string, string> = {
  INVALID_VERDICT: '缺少明确裁决',
  NEEDS_CHANGES: '需要修改',
  MAX_LOOPS_REACHED: '达到循环上限',
  SAFETY_LIMIT: '达到自动执行保护上限',
};

export function formatWorkflowRunStatusLabel(
  run: Pick<WorkflowRunItem, 'status' | 'steps'>,
): string {
  if (run.status !== 'paused') {
    if (run.status === 'completed' && run.steps?.some(step => step.verdict === 'MANUAL_PASS')) return '已完成人工放行';
    return WORKFLOW_RUN_STATUS_LABELS[run.status] ?? run.status;
  }
  const latestPaused = [...(run.steps ?? [])].reverse().find((s) => s.status === 'paused');
  if (latestPaused?.verdict && REVIEW_REASONS[latestPaused.verdict]) {
    return `待复核（${REVIEW_REASONS[latestPaused.verdict]}）`;
  }
  if (latestPaused?.verdict === 'EMPTY_OUTPUT') return '已暂停（步骤输出为空）';
  if (latestPaused?.verdict === 'ARTIFACT_WRITE_FAILED') return '已暂停（产物写入失败）';
  if (latestPaused?.verdict === 'SWITCH_FAILED') return '已暂停（切换失败）';
  if (latestPaused?.verdict === 'START_FAILED') return '已暂停（启动失败）';
  if (latestPaused?.verdict === 'QUOTA_EXHAUSTED') {
    return '已暂停（额度耗尽）';
  }
  if (latestPaused?.verdict === 'INTERRUPTED') {
    return '已暂停（连接中断）';
  }
  return '已暂停';
}

const BUILTIN_HARNESS_OPTIONS: Array<{ kind: HarnessKind; label: string }> = [
  { kind: 'claude', label: 'Claude Code' },
  { kind: 'codex', label: 'Codex' },
  { kind: 'droid', label: 'Factory Droid' },
  { kind: 'antigravity', label: 'Antigravity' },
  { kind: 'dsh', label: 'DeepSeek (dsh)' },
];

const HARNESS_SUBSCRIPTION_ORDER: HarnessKind[] = ['claude', 'codex', 'antigravity', 'droid', 'dsh'];

const HARNESS_SUBSCRIPTION_LABELS: Record<HarnessKind, string> = {
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  antigravity: 'Google Antigravity',
  droid: 'Factory Droid',
  dsh: 'DeepSeek (dsh)',
  pty: 'Terminal',
};

function formatHostOsShort(os?: string | null): string {
  const low = (os ?? '').trim().toLowerCase();
  if (low === 'windows' || low === 'win32') return 'Windows';
  if (low === 'darwin' || low === 'macos') return 'macOS';
  if (low === 'linux') return 'Linux';
  return '';
}

function canonicalRepoSlugForWorkflow(project: {
  name?: string | null;
  repoPath?: string | null;
}): string {
  const normalize = (raw: string) =>
    raw
      .trim()
      .replace(/\.git$/i, '')
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
      .replace(/^-+|-+$/g, '');
  const byName = normalize(project.name ?? '');
  if (byName) return byName;
  const cleanPath = (project.repoPath ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return normalize(cleanPath.slice(cleanPath.lastIndexOf('/') + 1));
}

function parseWorkflowSourceValue(
  raw: string,
  fallbackHostId: string | null,
):
  | { kind: 'channel'; channelId: string }
  | { kind: 'native'; hostId: string | null; harness: HarnessKind } {
  if (raw.startsWith('channel:')) {
    return { kind: 'channel', channelId: raw.slice('channel:'.length) };
  }
  if (raw.startsWith('host:')) {
    const marker = '::builtin:';
    const idx = raw.indexOf(marker);
    if (idx > 'host:'.length) {
      const parsedHostId = raw.slice('host:'.length, idx) || fallbackHostId;
      const parsedHarness = (raw.slice(idx + marker.length) || 'claude') as HarnessKind;
      return { kind: 'native', hostId: parsedHostId, harness: parsedHarness };
    }
  }
  return {
    kind: 'native',
    hostId: null,
    harness: (raw.replace(/^builtin:/, '') || 'claude') as HarnessKind,
  };
}

function formatSubscriptionCardQuotaSuffix(card: SubscriptionQuotaCardItem): string {
  const pools = Array.isArray(card.pools) ? card.pools : [];
  if (pools.length > 1) {
    const parts: string[] = [];
    for (const p of pools) {
      const remPct =
        p.window5h?.remainingPercent ??
        p.windowWeekly?.remainingPercent ??
        p.windowMonthly?.remainingPercent ??
        (typeof p.window5h?.usedPercent === 'number'
          ? Math.max(0, Math.round(100 - p.window5h.usedPercent))
          : typeof p.windowWeekly?.usedPercent === 'number'
            ? Math.max(0, Math.round(100 - p.windowWeekly.usedPercent))
            : null);
      const shortName =
        p.key === 'gemini-models'
          ? 'Gem'
          : p.key === 'claude-gpt-models'
            ? 'C·G'
            : p.key === 'standard'
              ? 'Std'
              : p.key === 'core'
                ? 'Core'
                : p.label.replace(/模型池$/, '');
      if (p.status === 'exhausted') {
        parts.push(`${shortName} 已耗尽`);
      } else if (typeof remPct === 'number' && Number.isFinite(remPct)) {
        parts.push(`${shortName} ${Math.round(remPct)}%`);
      }
    }
    if (parts.length > 0) return parts.join(' / ');
  }
  if (card.window5h?.status === 'exhausted' || card.windowWeekly?.status === 'exhausted') {
    return '已耗尽';
  }
  const rem =
    card.window5h?.remainingPercent ??
    card.windowWeekly?.remainingPercent ??
    (typeof card.window5h?.usedPercent === 'number'
      ? Math.max(0, Math.round(100 - card.window5h.usedPercent))
      : typeof card.windowWeekly?.usedPercent === 'number'
        ? Math.max(0, Math.round(100 - card.windowWeekly.usedPercent))
        : null);
  if (typeof rem === 'number' && Number.isFinite(rem)) {
    return `剩余 ${Math.round(rem)}%`;
  }
  return '';
}

const ROLE_OPTIONS: StudioSelectOption[] = [
  { value: '', label: '不绑定团队角色' },
  { value: 'orchestrator', label: '编排者 (orchestrator)' },
  { value: 'designer', label: '设计者 (designer)' },
  { value: 'implementer', label: '实施者 (implementer)' },
  { value: 'reviewer', label: '审查者 (reviewer)' },
  { value: 'supervisor', label: '监督者 (supervisor)' },
];

const MAX_LOOPS_OPTIONS: StudioSelectOption[] = [
  { value: '1', label: '最多 1 轮' },
  { value: '2', label: '最多 2 轮' },
  { value: '3', label: '最多 3 轮（推荐）' },
  { value: '5', label: '最多 5 轮' },
  { value: '10', label: '最多 10 轮' },
  { value: 'unlimited', label: '不限轮次（50 轮后暂停复核）' },
];

function loopEdgesLabel(steps: WorkflowStepDef[], index: number) {
  return steps.filter(step => typeof step.loopBackToStep === 'number').length === 1
    ? '选择审查修复循环上限' : `步骤 ${index + 1} 循环上限`;
}

function loopOptions(value?: number | null) {
  if (typeof value !== 'number' || MAX_LOOPS_OPTIONS.some(o => o.value === String(value))) return MAX_LOOPS_OPTIONS;
  return [...MAX_LOOPS_OPTIONS, { value: String(value), label: `最多 ${value} 轮` }];
}

export function remapWorkflowLoops(previous: WorkflowStepDef[], next: WorkflowStepDef[]) {
  return next.map((step, index) => {
    if (typeof step.loopBackToStep !== 'number') return step;
    const target = previous[step.loopBackToStep];
    const newIndex = target ? next.indexOf(target) : -1;
    return newIndex >= 0 && newIndex < index
      ? { ...step, loopBackToStep: newIndex }
      : { ...step, loopBackToStep: undefined, maxLoops: undefined };
  });
}

const PROMPT_VARIABLES = [
  { token: '{{task_title}}', label: '任务标题' },
  { token: '{{task_goal}}', label: '任务目标' },
  { token: '{{plan}}', label: '规划产物' },
  { token: '{{diff_summary}}', label: '变更 Diff' },
  { token: '{{review}}', label: '审查报告' },
];

const CUSTOM_MODEL_SENTINEL = '__custom__';

interface RecommendedFallbackTarget {
  harness: HarnessKind;
  channelId: string | null;
  model: string;
  effort: string;
  label: string;
}

interface StepQuotaState {
  status: 'healthy' | 'warning' | 'exhausted';
  exhausted: boolean;
  warning: boolean;
  autoSwitchAllowed: boolean;
  badgeText: string | null;
  reason: string | null;
  resetText: string | null;
}

interface StepReadinessIssue {
  severity: 'error' | 'warn' | 'info';
  kind: 'config' | 'quota';
  message: string;
  fixable: boolean;
  canFollowHost?: boolean;
  recommendedFallback?: RecommendedFallbackTarget | null;
  canEnableAutoSwitch?: boolean;
  switchProjectTarget?: { projectId: string; projectName: string; hostName: string } | null;
}

function findCrossHostSwitchProjectTarget(
  explicitHostId: string,
  stepHostName: string,
  selectedProject?: ProjectItem | null,
  realProjects?: readonly ProjectItem[],
): { projectId: string; projectName: string; hostName: string } | null {
  const list = realProjects ?? [];
  const curSlug = selectedProject ? canonicalRepoSlugForWorkflow(selectedProject) : '';
  const siblingProj =
    (curSlug
      ? list.find((p) => p.hostId === explicitHostId && canonicalRepoSlugForWorkflow(p) === curSlug)
      : undefined) ??
    list.find((p) => p.hostId === explicitHostId) ??
    null;
  return siblingProj
    ? { projectId: siblingProj.id, projectName: siblingProj.name, hostName: stepHostName }
    : null;
}

function isHarnessInstalledOnHost(host: HostItem | null, harness: string): boolean {
  if (!host || !Array.isArray(host.clis) || host.clis.length === 0) return true;
  const hit = host.clis.find((c) => c.kind.toLowerCase() === harness.toLowerCase());
  if (!hit) return true;
  return hit.installed !== false;
}

function resolveStepEffectiveHost(
  step: { hostId?: string | null; channelId?: string | null },
  targetHost: HostItem | null,
  hostById?: Map<string, HostItem>,
): HostItem | null {
  const cid = step.channelId?.trim() ? step.channelId.trim() : null;
  if (!cid && step.hostId?.trim() && hostById) {
    return hostById.get(step.hostId.trim()) ?? targetHost;
  }
  return targetHost;
}

function getStepConfigIssue(
  step: { hostId?: string | null; harness: HarnessKind; channelId?: string | null; model?: string },
  targetHost: HostItem | null,
  channelById: Map<string, ModelChannelItem>,
  hostCtx?: {
    hostById?: Map<string, HostItem>;
    hosts?: readonly HostItem[];
    templateOnly?: boolean;
    checkCrossHostProject?: boolean;
    selectedProject?: ProjectItem | null;
    realProjects?: readonly ProjectItem[];
  },
): StepReadinessIssue | null {
  const activeHosts = hostCtx?.hosts ?? [];
  const multiHostTemplate = Boolean(hostCtx?.templateOnly && activeHosts.length > 1);
  const cid = step.channelId?.trim() ? step.channelId.trim() : null;
  if (cid) {
    const ch = channelById.get(cid);
    if (!ch) {
      return { severity: 'error', kind: 'config', message: `自定义渠道 (${cid.slice(0, 8)}) 已删除`, fixable: true };
    }
    if (!ch.enabled) {
      return { severity: 'error', kind: 'config', message: `自定义渠道「${ch.name}」已停用`, fixable: true };
    }
    if (ch.wireProtocol !== 'factory_subscription' && !ch.hasApiKey) {
      return { severity: 'error', kind: 'config', message: `渠道「${ch.name}」未配置 API Key`, fixable: true };
    }
    if (
      !multiHostTemplate &&
      targetHost?.online &&
      Array.isArray(targetHost.capabilities) &&
      !targetHost.capabilities.includes('channels.custom')
    ) {
      return {
        severity: 'error',
        kind: 'config',
        message: `宿主机「${targetHost.name}」不支持自定义渠道（需升级 cc-host v0.4.0+）`,
        fixable: true,
      };
    }
    if (multiHostTemplate) {
      const anyInstalled = activeHosts.some((h) => isHarnessInstalledOnHost(h, ch.carrierHarness));
      if (!anyInstalled) {
        return {
          severity: 'error',
          kind: 'config',
          message: `所有已配对宿主机均未安装承载 CLI (${ch.carrierHarness.toUpperCase()})`,
          fixable: true,
        };
      }
    } else if (!isHarnessInstalledOnHost(targetHost, ch.carrierHarness)) {
      return {
        severity: 'error',
        kind: 'config',
        message: `宿主机未安装承载 CLI (${ch.carrierHarness.toUpperCase()})`,
        fixable: true,
      };
    }
    if (!step.model?.trim()) {
      return { severity: 'error', kind: 'config', message: `渠道「${ch.name}」尚未选择模型`, fixable: false };
    }
    return null;
  }

  const explicitHostId = step.hostId?.trim() || null;
  const effectiveHost = resolveStepEffectiveHost(step, targetHost, hostCtx?.hostById);

  if (multiHostTemplate && !explicitHostId) {
    const anyInstalled = activeHosts.some((h) => isHarnessInstalledOnHost(h, step.harness));
    if (!anyInstalled) {
      return {
        severity: 'error',
        kind: 'config',
        message: `所有已配对宿主机均未安装 ${step.harness.toUpperCase()} CLI`,
        fixable: true,
      };
    }
    return null;
  }

  if (!isHarnessInstalledOnHost(effectiveHost, step.harness)) {
    return {
      severity: 'error',
      kind: 'config',
      message: `宿主机「${effectiveHost?.name ?? '目标主机'}」未安装 ${step.harness.toUpperCase()} CLI`,
      fixable: true,
    };
  }

  if (
    hostCtx?.checkCrossHostProject &&
    explicitHostId &&
    targetHost &&
    explicitHostId !== targetHost.id
  ) {
    const stepHostName = effectiveHost?.name ?? explicitHostId;
    const switchTarget = findCrossHostSwitchProjectTarget(
      explicitHostId,
      stepHostName,
      hostCtx.selectedProject,
      hostCtx.realProjects,
    );
    if (!isHarnessInstalledOnHost(targetHost, step.harness)) {
      return {
        severity: 'error',
        kind: 'config',
        message: switchTarget
          ? `当前运行项目宿主机「${targetHost.name}」未安装 ${step.harness.toUpperCase()} CLI（所选订阅驻留于「${stepHostName}」）`
          : `当前运行项目宿主机「${targetHost.name}」未安装 ${step.harness.toUpperCase()} CLI（所选「${stepHostName}」尚未登记项目）`,
        fixable: true,
        switchProjectTarget: switchTarget,
      };
    }
  }
  return null;
}

function evaluateStepQuotaState(
  step: { hostId?: string | null; harness: HarnessKind; channelId?: string | null; model?: string },
  targetHost: HostItem | null,
  quotas: readonly QuotaStateItem[],
  channelById: Map<string, ModelChannelItem>,
  hostById?: Map<string, HostItem>,
): StepQuotaState {
  const effectiveHost = resolveStepEffectiveHost(step, targetHost, hostById);
  const hostId = effectiveHost?.id ?? null;
  const cid = step.channelId?.trim() ? step.channelId.trim() : null;
  if (cid) {
    const ch = channelById.get(cid);
    const chQuota = selectChannelQuotaDisplay(quotas, cid, hostId);
    if (ch?.wireProtocol === 'factory_subscription') {
      const fp = extractFactoryDualPools(chQuota?.quota ?? null, ch);
      if (fp) {
        const isCore = isDroidCoreModel(step.model);
        const pool = isCore ? fp.core : fp.standard;
        const poolLabel = isCore ? 'Droid Core 池' : 'Standard 池';
        const resetText = formatQuotaCountdown(pool.primaryResetAt) || null;
        if (pool.exhausted) {
          return {
            status: 'exhausted',
            exhausted: true,
            warning: false,
            autoSwitchAllowed: true,
            badgeText: `${poolLabel}已耗尽`,
            reason: `渠道「${ch.name}」的 ${poolLabel}额度已耗尽${resetText ? `（预计 ${resetText} 后重置）` : ''}`,
            resetText,
          };
        }
        if (pool.warning) {
          return {
            status: 'warning',
            exhausted: false,
            warning: true,
            autoSwitchAllowed: true,
            badgeText: `${poolLabel} 剩余 ${pool.effectiveRemainingPct}%`,
            reason: `渠道「${ch.name}」的 ${poolLabel}剩余 ${pool.effectiveRemainingPct}%`,
            resetText,
          };
        }
        return {
          status: 'healthy',
          exhausted: false,
          warning: false,
          autoSwitchAllowed: true,
          badgeText: `剩余 ${pool.effectiveRemainingPct}%`,
          reason: null,
          resetText,
        };
      }
    }

    const budgetPct = ch?.usageSummary?.budgetUsedPercent ?? null;
    const budgetExhausted =
      ch?.usageSummary?.status === 'exhausted' || (budgetPct !== null && budgetPct >= 100);
    const quotaExhausted = Boolean(chQuota?.exhausted);
    if (quotaExhausted || budgetExhausted) {
      const softOnly = !quotaExhausted || chQuota?.quota.source === 'soft_budget';
      const autoSwitchAllowed = softOnly ? ch?.budget?.autoSwitchOnExceed !== false : true;
      const resetText = chQuota?.resetText ?? null;
      return {
        status: 'exhausted',
        exhausted: true,
        warning: false,
        autoSwitchAllowed,
        badgeText: '已耗尽',
        reason: `渠道「${ch?.name ?? cid}」${softOnly && budgetExhausted ? '已达到预算上限' : '额度已耗尽'}${resetText ? `（预计 ${resetText} 后重置）` : ''}`,
        resetText,
      };
    }
    if (chQuota?.warning || ch?.usageSummary?.status === 'warning') {
      const remPct =
        budgetPct !== null ? Math.max(0, Math.round(100 - budgetPct)) : chQuota?.effectiveRemainingPct;
      return {
        status: 'warning',
        exhausted: false,
        warning: true,
        autoSwitchAllowed: true,
        badgeText: remPct != null ? `剩余 ${remPct}%` : '余量偏紧',
        reason: `渠道「${ch?.name ?? cid}」余量偏紧`,
        resetText: chQuota?.resetText ?? null,
      };
    }
    return {
      status: 'healthy',
      exhausted: false,
      warning: false,
      autoSwitchAllowed: true,
      badgeText: budgetPct !== null ? `剩余 ${Math.max(0, Math.round(100 - budgetPct))}%` : null,
      reason: null,
      resetText: null,
    };
  }

  const qDisp = selectModelAwareHarnessQuota(quotas, step.harness, step.model, hostId);
  if (!qDisp) {
    return {
      status: 'healthy',
      exhausted: false,
      warning: false,
      autoSwitchAllowed: true,
      badgeText: null,
      reason: null,
      resetText: null,
    };
  }
  const harnessLabel = BUILTIN_HARNESS_OPTIONS.find((b) => b.kind === step.harness)?.label ?? step.harness.toUpperCase();
  const agyPool =
    step.harness === 'antigravity' ? inferAntigravityPoolKeyForModel(step.model) : null;
  const poolSuffix =
    agyPool === 'claude-gpt-models'
      ? ' (Claude/GPT 池)'
      : agyPool === 'gemini-models'
        ? ' (Gemini 池)'
        : step.harness === 'droid'
          ? isDroidCoreModel(step.model)
            ? ' (Droid Core 池)'
            : ' (Standard 池)'
          : '';
  if (qDisp.exhausted) {
    return {
      status: 'exhausted',
      exhausted: true,
      warning: false,
      autoSwitchAllowed: true,
      badgeText: '已耗尽',
      reason: `${harnessLabel}${poolSuffix} 额度已耗尽${qDisp.resetText ? `（预计 ${qDisp.resetText} 后重置）` : ''}`,
      resetText: qDisp.resetText,
    };
  }
  if (qDisp.warning) {
    return {
      status: 'warning',
      exhausted: false,
      warning: true,
      autoSwitchAllowed: true,
      badgeText: qDisp.shortBadgeText || (qDisp.effectiveRemainingPct != null ? `剩余 ${qDisp.effectiveRemainingPct}%` : '偏紧'),
      reason: `${harnessLabel}${poolSuffix} 余量偏紧`,
      resetText: qDisp.resetText,
    };
  }
  return {
    status: 'healthy',
    exhausted: false,
    warning: false,
    autoSwitchAllowed: true,
    badgeText: qDisp.shortBadgeText || null,
    reason: null,
    resetText: qDisp.resetText,
  };
}

function pickRecommendedFallbackForStep(
  step: {
    harness: HarnessKind;
    channelId?: string | null;
    model?: string;
    role?: string;
    fallbacks?: ExecutorFallbackItem[];
  },
  targetHost: HostItem | null,
  modelCatalogs: StoredHarnessCatalogItem[],
  enabledChannels: ModelChannelItem[],
  channelById: Map<string, ModelChannelItem>,
  quotas: readonly QuotaStateItem[],
  rolesDraft: RoleBindingItem[],
): RecommendedFallbackTarget | null {
  const curCid = step.channelId?.trim() ? step.channelId.trim() : null;
  const isSamePoolTarget = (h: HarnessKind, cid: string | null, m: string): boolean => {
    if (h !== step.harness || cid !== curCid) return false;
    if (h === 'antigravity' && !cid) {
      return inferAntigravityPoolKeyForModel(m) === inferAntigravityPoolKeyForModel(step.model);
    }
    if (h === 'droid') {
      return isDroidCoreModel(m) === isDroidCoreModel(step.model);
    }
    return true;
  };
  const isHealthyCandidate = (h: HarnessKind, cid: string | null, m: string): boolean => {
    if (!m.trim()) return false;
    if (isSamePoolTarget(h, cid, m)) return false;
    if (getStepConfigIssue({ harness: h, channelId: cid, model: m }, targetHost, channelById)) {
      return false;
    }
    return !evaluateStepQuotaState({ harness: h, channelId: cid, model: m }, targetHost, quotas, channelById).exhausted;
  };
  const formatTargetLabel = (h: HarnessKind, cid: string | null, m: string): string => {
    const ch = cid ? channelById.get(cid) : null;
    const src = ch ? ch.name : (BUILTIN_HARNESS_OPTIONS.find((b) => b.kind === h)?.label ?? h);
    return `${src} / ${m}`;
  };

  const tryFallbackList = (list: readonly ExecutorFallbackItem[] | undefined): RecommendedFallbackTarget | null => {
    for (const fb of list ?? []) {
      const fbCid = fb.channelId?.trim() ? fb.channelId.trim() : null;
      const fbCh = fbCid ? channelById.get(fbCid) : null;
      const fbHarness = (fbCh?.carrierHarness ?? fb.harness) as HarnessKind;
      const cat = fbCh
        ? resolveChannelModels(fbCh, fb.model, modelCatalogs, targetHost?.id ?? null)
        : resolveHarnessModels(modelCatalogs, targetHost?.id ?? null, fbHarness, fb.model);
      const effs = cat.effortsForModel(fb.model);
      const eff = fb.effort && effs.includes(fb.effort) ? fb.effort : (cat.defaultEffort || effs[0] || 'high');
      if (isHealthyCandidate(fbHarness, fbCid, fb.model)) {
        return {
          harness: fbHarness,
          channelId: fbCid,
          model: fb.model,
          effort: eff,
          label: formatTargetLabel(fbHarness, fbCid, fb.model),
        };
      }
    }
    return null;
  };

  // 0. Explicit per-step configured fallbacks take highest priority
  const stepFbHit = tryFallbackList(step.fallbacks);
  if (stepFbHit) return stepFbHit;

  // 1. Team Role configured fallbacks
  if (step.role) {
    const rb = [...rolesDraft].reverse().find((r) => r.role === step.role);
    const roleFbHit = tryFallbackList(rb?.fallbacks);
    if (roleFbHit) return roleFbHit;
  }

  // 2. Sibling healthy pool on same executor (Factory Standard <-> Core, Antigravity Gemini <-> Claude/GPT)
  if (curCid) {
    const ch = channelById.get(curCid);
    if (ch?.wireProtocol === 'factory_subscription') {
      const cat = resolveChannelModels(ch, undefined, modelCatalogs, targetHost?.id ?? null);
      const sibling = cat.models.find((m) => isHealthyCandidate('droid', ch.id, m.id));
      if (sibling) {
        const effs = cat.effortsForModel(sibling.id);
        return {
          harness: 'droid',
          channelId: ch.id,
          model: sibling.id,
          effort: sibling.defaultEffort || effs[0] || 'high',
          label: formatTargetLabel('droid', ch.id, sibling.id),
        };
      }
    }
  } else if (step.harness === 'antigravity' || step.harness === 'droid') {
    const cat = resolveHarnessModels(modelCatalogs, targetHost?.id ?? null, step.harness);
    const sibling = cat.models.find((m) => isHealthyCandidate(step.harness, null, m.id));
    if (sibling) {
      const effs = cat.effortsForModel(sibling.id);
      return {
        harness: step.harness,
        channelId: null,
        model: sibling.id,
        effort: sibling.defaultEffort || effs[0] || 'high',
        label: formatTargetLabel(step.harness, null, sibling.id),
      };
    }
  }

  // 3. Healthy installed built-in CLIs
  const preferredOrder: HarnessKind[] = ['claude', 'codex', 'droid', 'antigravity', 'dsh'];
  for (const h of preferredOrder) {
    const cat = resolveHarnessModels(modelCatalogs, targetHost?.id ?? null, h);
    const m = cat.defaultModel;
    if (m && isHealthyCandidate(h, null, m)) {
      const effs = cat.effortsForModel(m);
      return {
        harness: h,
        channelId: null,
        model: m,
        effort: cat.defaultEffort && effs.includes(cat.defaultEffort) ? cat.defaultEffort : (effs[0] || 'high'),
        label: formatTargetLabel(h, null, m),
      };
    }
  }

  // 4. Healthy enabled custom channels
  for (const ch of enabledChannels) {
    const cat = resolveChannelModels(ch, undefined, modelCatalogs, targetHost?.id ?? null);
    const m = cat.defaultModel;
    if (m && isHealthyCandidate(ch.carrierHarness, ch.id, m)) {
      const effs = cat.effortsForModel(m);
      return {
        harness: ch.carrierHarness,
        channelId: ch.id,
        model: m,
        effort: cat.defaultEffort && effs.includes(cat.defaultEffort) ? cat.defaultEffort : (effs[0] || 'high'),
        label: formatTargetLabel(ch.carrierHarness, ch.id, m),
      };
    }
  }

  return null;
}

function getStepReadinessIssue(
  step: {
    hostId?: string | null;
    harness: HarnessKind;
    channelId?: string | null;
    model?: string;
    role?: string;
    fallbacks?: ExecutorFallbackItem[];
  },
  targetHost: HostItem | null,
  channelById: Map<string, ModelChannelItem>,
  opts?: {
    quotas?: readonly QuotaStateItem[];
    autoSwitch?: boolean;
    modelCatalogs?: StoredHarnessCatalogItem[];
    enabledChannels?: ModelChannelItem[];
    rolesDraft?: RoleBindingItem[];
    hostById?: Map<string, HostItem>;
    hosts?: readonly HostItem[];
    templateOnly?: boolean;
    checkCrossHostProject?: boolean;
    selectedProject?: ProjectItem | null;
    realProjects?: readonly ProjectItem[];
  },
): StepReadinessIssue | null {
  const cfgIssue = getStepConfigIssue(step, targetHost, channelById, {
    hostById: opts?.hostById,
    hosts: opts?.hosts,
    templateOnly: opts?.templateOnly,
    checkCrossHostProject: opts?.checkCrossHostProject,
    selectedProject: opts?.selectedProject,
    realProjects: opts?.realProjects,
  });
  if (cfgIssue) return cfgIssue;

  const cid = step.channelId?.trim() ? step.channelId.trim() : null;
  const explicitHostId = !cid && step.hostId?.trim() ? step.hostId.trim() : null;
  const activeHosts = opts?.hosts ?? [];
  const multiHostTemplate = Boolean(opts?.templateOnly && activeHosts.length > 1);
  const stepHost = explicitHostId ? (opts?.hostById?.get(explicitHostId) ?? null) : null;
  const stepHostName = stepHost?.name ?? explicitHostId ?? '';
  const isCrossHostInLaunch = Boolean(
    opts?.checkCrossHostProject && explicitHostId && targetHost && explicitHostId !== targetHost.id,
  );
  const switchTarget =
    isCrossHostInLaunch && explicitHostId
      ? findCrossHostSwitchProjectTarget(
          explicitHostId,
          stepHostName,
          opts?.selectedProject,
          opts?.realProjects,
        )
      : null;

  const quotas = opts?.quotas ?? [];
  // In pure multi-host template library mode with a portable built-in CLI (`hostId == null`),
  // only warn quota exhaustion if every host that has this CLI installed is exhausted.
  const evalStepForQuota = isCrossHostInLaunch ? { ...step, hostId: null } : step;
  const qState =
    multiHostTemplate && !cid && !explicitHostId
      ? (() => {
          const installedHosts = activeHosts.filter((h) => isHarnessInstalledOnHost(h, step.harness));
          const poolHosts = installedHosts.length > 0 ? installedHosts : activeHosts;
          const states = poolHosts.map((h) =>
            evaluateStepQuotaState({ ...step, hostId: null }, h, quotas, channelById, opts?.hostById),
          );
          if (states.length > 0 && states.every((st) => st.exhausted)) {
            return states[0]!;
          }
          return {
            status: 'healthy' as const,
            exhausted: false,
            warning: false,
            autoSwitchAllowed: true,
            badgeText: null,
            reason: null,
            resetText: null,
          };
        })()
      : evaluateStepQuotaState(evalStepForQuota, targetHost, quotas, channelById, opts?.hostById);

  if (!qState.exhausted) {
    if (isCrossHostInLaunch && targetHost) {
      const harnessLabel = HARNESS_SUBSCRIPTION_LABELS[step.harness] || step.harness.toUpperCase();
      return {
        severity: 'info',
        kind: 'config',
        message: switchTarget
          ? `当前参考了宿主机「${stepHostName}」的本机订阅；若直接在下方「${targetHost.name}」项目启动，将自动使用「${targetHost.name}」本机 ${harnessLabel} 额度（凭证不跨机转发）`
          : `当前参考了宿主机「${stepHostName}」的本机订阅；在「${targetHost.name}」项目启动时将自动适配为「${targetHost.name}」本机 ${harnessLabel}`,
        fixable: false,
        canFollowHost: true,
        switchProjectTarget: switchTarget,
      };
    }
    if (multiHostTemplate && explicitHostId) {
      return {
        severity: 'info',
        kind: 'config',
        message: `已指定参考宿主机「${stepHostName}」（在其他宿主机或项目上运行时将自动适配该机同名 CLI）`,
        fixable: false,
        canFollowHost: true,
      };
    }
    return null;
  }

  const recommendedFallback = pickRecommendedFallbackForStep(
    evalStepForQuota,
    targetHost,
    opts?.modelCatalogs ?? [],
    opts?.enabledChannels ?? [],
    channelById,
    quotas,
    opts?.rolesDraft ?? [],
  );
  const autoSwitch = opts?.autoSwitch ?? false;
  const crossHostPrefix =
    isCrossHostInLaunch && targetHost
      ? `当前运行宿主机「${targetHost.name}」上 `
      : '';

  if (!autoSwitch || !qState.autoSwitchAllowed) {
    return {
      severity: 'error',
      kind: 'quota',
      message: `${crossHostPrefix}${qState.reason}${!qState.autoSwitchAllowed ? '（该渠道已禁止超额自动切换）' : '（当前未开启自动切换）'}`,
      fixable: Boolean(recommendedFallback),
      canFollowHost: Boolean(explicitHostId),
      recommendedFallback,
      canEnableAutoSwitch: !autoSwitch && qState.autoSwitchAllowed && Boolean(recommendedFallback),
      switchProjectTarget: switchTarget,
    };
  }
  if (recommendedFallback) {
    return {
      severity: 'warn',
      kind: 'quota',
      message: `${crossHostPrefix}${qState.reason} · 执行到该步将自动降级至：${recommendedFallback.label}`,
      fixable: true,
      canFollowHost: Boolean(explicitHostId),
      recommendedFallback,
      switchProjectTarget: switchTarget,
    };
  }
  return {
    severity: 'error',
    kind: 'quota',
    message: `${crossHostPrefix}${qState.reason} · 首选与本机所有可用备选渠道额度均已耗尽`,
    fixable: false,
    canFollowHost: Boolean(explicitHostId),
    recommendedFallback: null,
    switchProjectTarget: switchTarget,
  };
}

function pickAvailableBuiltinTarget(
  targetHost: HostItem | null,
  modelCatalogs: StoredHarnessCatalogItem[],
  quotas: readonly QuotaStateItem[] = [],
  channelById: Map<string, ModelChannelItem> = new Map(),
): { harness: HarnessKind; channelId: null; model: string; effort: string } | null {
  const preferredOrder: HarnessKind[] = ['claude', 'codex', 'droid', 'antigravity', 'dsh'];
  const healthy = preferredOrder.find((h) => {
    if (!isHarnessInstalledOnHost(targetHost, h)) return false;
    const cat = resolveHarnessModels(modelCatalogs, targetHost?.id ?? null, h);
    return !evaluateStepQuotaState({ harness: h, channelId: null, model: cat.defaultModel }, targetHost, quotas, channelById).exhausted;
  });
  const chosen = healthy ?? preferredOrder.find((h) => isHarnessInstalledOnHost(targetHost, h));
  if (!chosen) return null;
  const cat = resolveHarnessModels(modelCatalogs, targetHost?.id ?? null, chosen);
  return {
    harness: chosen,
    channelId: null,
    model: cat.defaultModel,
    effort: cat.defaultEffort || 'high',
  };
}

function dedupeTeamRoles(roles: RoleBindingItem[]): RoleBindingItem[] {
  const byRole = new Map<StandardRole, RoleBindingItem>();
  for (const role of roles) {
    if (!role?.role) continue;
    // Last binding wins, matching Cloud TeamService.resolveTemplateRole.
    byRole.set(role.role as StandardRole, role);
  }
  return Array.from(byRole.values());
}

function buildEffectiveLaunchSteps(
  wf: WorkflowItem | null,
  useTeamBindings: boolean,
  teamRoles: RoleBindingItem[],
  modelCatalogs: StoredHarnessCatalogItem[],
  targetHostId: string | null,
  channelById: Map<string, ModelChannelItem>,
  opts?: { ignorePinned?: boolean },
): WorkflowStepDef[] {
  if (!wf) return [];
  const roleByKey = new Map(teamRoles.map((r) => [r.role, r]));
  return wf.steps.map((step) => {
    const isPinned = !opts?.ignorePinned && Boolean(step.pinnedExecutor);
    const roleBindForPermission =
      !isPinned && useTeamBindings && step.role ? roleByKey.get(step.role as StandardRole) : undefined;
    const roleBind =
      !isPinned && useTeamBindings && step.role && !step.channelId
        ? roleByKey.get(step.role as StandardRole)
        : undefined;
    const harness = (roleBind?.harness ?? step.harness) as HarnessKind;
    const channelId = roleBind ? (roleBind.channelId ?? null) : (step.channelId ?? null);
    const stepHostId = channelId
      ? null
      : roleBind
        ? (roleBind.hostId ?? null)
        : (step.hostId ?? null);
    const catalogHostId = stepHostId || targetHostId;
    const rawModel = roleBind?.model || step.model || '';
    const ch = channelId ? channelById.get(channelId) : undefined;
    const catalog = ch
      ? resolveChannelModels(ch, rawModel, modelCatalogs, catalogHostId)
      : resolveHarnessModels(modelCatalogs, catalogHostId, harness, rawModel);
    const model = rawModel || catalog.defaultModel;
    const supportedEfforts = catalog.effortsForModel(model);
    const rawEffort = roleBind?.effort || step.effort || catalog.defaultEffort || 'high';
    const effort = supportedEfforts.includes(rawEffort)
      ? rawEffort
      : (catalog.defaultEffort || supportedEfforts[0] || 'high');
    const inheritedFallbacks: ExecutorFallbackItem[] = isPinned
      ? (step.fallbacks ?? []).map((f) => ({ ...f }))
      : Array.isArray(step.fallbacks) && step.fallbacks.length > 0
        ? step.fallbacks.map((f) => ({ ...f }))
        : roleBind?.fallbacks && roleBind.fallbacks.length > 0
          ? roleBind.fallbacks.map((f) => ({ ...f }))
          : [];
    return {
      ...step,
      ...(stepHostId ? { hostId: stepHostId } : { hostId: null }),
      harness,
      channelId,
      model,
      effort,
      fallbacks: inheritedFallbacks,
      permissionLevel:
        roleBindForPermission?.permissionLevel ??
        step.permissionLevel ??
        roleBind?.permissionLevel ??
        'auto_in_worktree',
    };
  });
}

function formatDateTimeShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatDurationShort(startIso: string | null | undefined, endIso: string | null | undefined): string {
  if (!startIso) return '';
  const s = Date.parse(startIso);
  if (!Number.isFinite(s)) return '';
  const e = endIso ? Date.parse(endIso) : Date.now();
  const diffSec = Math.max(0, Math.round((e - s) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const rem = diffSec % 60;
  if (mins < 60) return `${mins}m${rem > 0 ? `${rem}s` : ''}`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h${mins % 60}m`;
}

interface TeamRoleDraftState {
  templateId: string;
  baseUpdatedAt: string;
  name: string;
  roles: RoleBindingItem[];
  conflict: 'updated' | 'deleted' | null;
}

interface TeamState {
  templates: TeamTemplateItem[];
  selectedId: string;
  draft: TeamRoleDraftState | null;
}

interface TeamDeleteConflict {
  templateId: string;
  activeTaskCount: number;
  activeTaskIds: string[];
}

type TeamFallbackDraft = ExecutorFallbackItem & { templateId: string; role: StandardRole; effort: string };

function reconcileTeams(state: TeamState, templates: TeamTemplateItem[]): TeamState {
  const current = templates.find((t) => t.id === (state.draft?.templateId ?? state.selectedId));
  if (state.draft) {
    const conflict = !current ? 'deleted' : current.updatedAt !== state.draft.baseUpdatedAt ? 'updated' : null;
    return { templates, selectedId: state.draft.templateId, draft: { ...state.draft, conflict } };
  }
  const selected = current ?? templates.find((t) => t.isDefault) ?? templates[0];
  return { templates, selectedId: selected?.id ?? '', draft: null };
}

type TeamAction = 'save' | 'create' | 'saveAs' | 'delete' | 'reload' | 'launch';
type LaunchStepEdit = Partial<Omit<RoleBindingItem, 'role' | 'label'> & Pick<WorkflowStepDef, 'promptTemplate' | 'maxLoops'>>;

function slugifyCustomName(prefix: string, name: string): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const rand = Math.random().toString(36).slice(2, 7);
  return `${prefix}-${ascii || 'custom'}-${rand}`;
}

interface ExecutorModelEffortPickerProps {
  hostId?: string | null;
  harness: HarnessKind;
  channelId?: string | null;
  model: string;
  effort: string;
  targetHost: HostItem | null;
  hosts?: HostItem[];
  subscriptionCards?: SubscriptionQuotaCardItem[];
  projectHostIdsForRepo?: ReadonlySet<string> | null;
  quotas?: QuotaStateItem[];
  modelCatalogs: StoredHarnessCatalogItem[];
  enabledChannels: ModelChannelItem[];
  channelById: Map<string, ModelChannelItem>;
  ariaPrefix: string;
  compact?: boolean;
  templateOnly?: boolean;
  onChange: (patch: {
    hostId?: string | null;
    harness?: HarnessKind;
    channelId?: string | null;
    model?: string;
    effort?: string;
  }) => void;
}

function ExecutorModelEffortPicker({
  hostId,
  harness,
  channelId,
  model,
  effort,
  targetHost,
  hosts = [],
  subscriptionCards = [],
  projectHostIdsForRepo = null,
  quotas = [],
  modelCatalogs,
  enabledChannels,
  channelById,
  ariaPrefix,
  compact = false,
  templateOnly = false,
  onChange,
}: ExecutorModelEffortPickerProps) {
  const [customModelOpen, setCustomModelOpen] = useState(false);
  const [customModelDraft, setCustomModelDraft] = useState(model);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const customModelRowRef = useRef<HTMLDivElement | null>(null);
  const restoreModelFocusRef = useRef(false);

  const explicitPinnedHostId = !channelId && hostId?.trim() ? hostId.trim() : null;
  const effectiveHostId = explicitPinnedHostId ?? targetHost?.id ?? null;
  const effectiveHost = useMemo(
    () =>
      effectiveHostId
        ? (hosts.find((h) => h.id === effectiveHostId) ??
            (targetHost?.id === effectiveHostId ? targetHost : null))
        : targetHost,
    [effectiveHostId, hosts, targetHost],
  );

  const selectedChannel = channelId ? channelById.get(channelId) ?? null : null;
  const resolvedCatalog = useMemo(
    () =>
      selectedChannel
        ? resolveChannelModels(selectedChannel, model, modelCatalogs, effectiveHostId)
        : resolveHarnessModels(modelCatalogs, effectiveHostId, harness, model),
    [selectedChannel, modelCatalogs, effectiveHostId, harness, model],
  );
  const supportedEfforts = useMemo(
    () => resolvedCatalog.effortsForModel(model),
    [resolvedCatalog, model],
  );

  const agyPools = useMemo(
    () => selectAntigravityPoolQuotas(quotas, effectiveHostId),
    [quotas, effectiveHostId],
  );

  const sourceSelectMeta = useMemo<{
    usePerHostNative: boolean;
    multiHost: boolean;
    options: StudioSelectOption[];
  }>(() => {
    const activeHosts: HostItem[] = [];
    const seenHostIds = new Set<string>();
    for (const h of hosts) {
      if (h.revokedAt || seenHostIds.has(h.id)) continue;
      seenHostIds.add(h.id);
      activeHosts.push(h);
    }
    if (targetHost && !targetHost.revokedAt && !seenHostIds.has(targetHost.id)) {
      seenHostIds.add(targetHost.id);
      activeHosts.push(targetHost);
    }

    const nativeCardByKey = new Map<string, SubscriptionQuotaCardItem>();
    const channelCardById = new Map<string, SubscriptionQuotaCardItem>();
    const cardHostNameById = new Map<string, string>();
    const allHostIdSet = new Set<string>(activeHosts.map((h) => h.id));

    for (const card of subscriptionCards) {
      if (card.channelId) {
        channelCardById.set(card.channelId, card);
      } else if (card.hostId) {
        allHostIdSet.add(card.hostId);
        nativeCardByKey.set(`${card.hostId}::${card.harness}`, card);
        if (card.hostName) cardHostNameById.set(card.hostId, card.hostName);
      }
    }
    if (effectiveHostId) allHostIdSet.add(effectiveHostId);

    const formatChannelOptionLabel = (
      ch: ModelChannelItem,
      isFactorySub: boolean,
    ): string => {
      const chQuota = selectChannelQuotaDisplay(quotas, ch.id, effectiveHostId);
      const card = channelCardById.get(ch.id);
      if (isFactorySub) {
        const prefix = `Factory Droid · ${ch.name}`;
        const fp = extractFactoryDualPools(chQuota?.quota ?? null, ch);
        if (fp) {
          if (fp.standard.exhausted && fp.core.exhausted) {
            return `${prefix} · 已耗尽`;
          }
          if (fp.standard.exhausted) {
            return `${prefix} · Std 已耗尽 / Core ${fp.core.effectiveRemainingPct}%`;
          }
          if (fp.core.exhausted) {
            return `${prefix} · Std ${fp.standard.effectiveRemainingPct}% / Core 已耗尽`;
          }
          return `${prefix} · Std ${fp.standard.effectiveRemainingPct}% / Core ${fp.core.effectiveRemainingPct}%`;
        }
        const cardSuffix = card ? formatSubscriptionCardQuotaSuffix(card) : '';
        if (cardSuffix) return `${prefix} · ${cardSuffix}`;
        if (chQuota?.exhausted) return `${prefix} · 已耗尽`;
        if (chQuota?.shortBadgeText) return `${prefix} · ${chQuota.shortBadgeText}`;
        return prefix;
      }

      const base = `${ch.name} (${ch.carrierHarness})`;
      const budgetPct = ch.usageSummary?.budgetUsedPercent ?? null;
      if (
        chQuota?.exhausted ||
        ch.usageSummary?.status === 'exhausted' ||
        (budgetPct !== null && budgetPct >= 100)
      ) {
        return `${base} · 已耗尽`;
      }
      if (budgetPct !== null) {
        return `${base} · 剩余 ${Math.max(0, Math.round(100 - budgetPct))}%`;
      }
      const cardSuffix = card ? formatSubscriptionCardQuotaSuffix(card) : '';
      if (cardSuffix) return `${base} · ${cardSuffix}`;
      if (chQuota?.shortBadgeText) return `${base} · ${chQuota.shortBadgeText}`;
      return base;
    };

    const factoryChannels = enabledChannels.filter(
      (ch) => ch.wireProtocol === 'factory_subscription',
    );
    const otherChannels = enabledChannels.filter(
      (ch) => ch.wireProtocol !== 'factory_subscription',
    );

    if (allHostIdSet.size === 0) {
      const opts: StudioSelectOption[] = BUILTIN_HARNESS_OPTIONS.map((item) => ({
        value: `builtin:${item.kind}`,
        label: HARNESS_SUBSCRIPTION_LABELS[item.kind] || item.label,
        group: '内置订阅 CLI',
      }));
      for (const ch of factoryChannels) {
        opts.push({
          value: `channel:${ch.id}`,
          label: formatChannelOptionLabel(ch, true),
          group: '跨主机共享订阅渠道',
        });
      }
      for (const ch of otherChannels) {
        opts.push({
          value: `channel:${ch.id}`,
          label: formatChannelOptionLabel(ch, false),
          group: '自定义模型渠道',
        });
      }
      if (channelId && !enabledChannels.some((c) => c.id === channelId)) {
        opts.push({
          value: `channel:${channelId}`,
          label: selectedChannel
            ? `${selectedChannel.name} · 已停用`
            : `已删除渠道 (${channelId.slice(0, 8)})`,
          group: '失效渠道',
        });
      }
      return { usePerHostNative: false, multiHost: false, options: opts };
    }

    const hostMap = new Map(activeHosts.map((h) => [h.id, h]));
    const orderedHostIds = Array.from(allHostIdSet).sort((a, b) => {
      const aTarget = a === targetHost?.id ? 1 : 0;
      const bTarget = b === targetHost?.id ? 1 : 0;
      if (aTarget !== bTarget) return bTarget - aTarget;
      const aEff = a === effectiveHostId ? 1 : 0;
      const bEff = b === effectiveHostId ? 1 : 0;
      if (aEff !== bEff) return bEff - aEff;
      const aOnline = hostMap.get(a)?.online ? 1 : 0;
      const bOnline = hostMap.get(b)?.online ? 1 : 0;
      if (aOnline !== bOnline) return bOnline - aOnline;
      const aName = hostMap.get(a)?.name || cardHostNameById.get(a) || a;
      const bName = hostMap.get(b)?.name || cardHostNameById.get(b) || b;
      return aName.localeCompare(bName);
    });

    const multiHost = orderedHostIds.length > 1;
    const opts: StudioSelectOption[] = [];

    const formatHostQuotaSuffixForHarness = (hid: string, kind: HarnessKind): string => {
      const card = nativeCardByKey.get(`${hid}::${kind}`);
      const hostAgyPools = kind === 'antigravity' ? selectAntigravityPoolQuotas(quotas, hid) : null;
      let quotaSuffix = '';
      if (kind === 'antigravity' && hostAgyPools && hostAgyPools.pools.length > 0) {
        const bothExhausted = hostAgyPools.pools.every((p) => p.exhausted);
        if (bothExhausted) {
          quotaSuffix = ' · 已耗尽';
        } else if (hostAgyPools.gemini?.exhausted) {
          quotaSuffix = ` · Gemini 已耗尽${hostAgyPools.claudeGpt?.effectiveRemainingPct != null ? ` / C·G ${hostAgyPools.claudeGpt.effectiveRemainingPct}%` : ''}`;
        } else if (hostAgyPools.claudeGpt?.exhausted) {
          quotaSuffix = ` · Claude/GPT 已耗尽${hostAgyPools.gemini?.effectiveRemainingPct != null ? ` / Gem ${hostAgyPools.gemini.effectiveRemainingPct}%` : ''}`;
        } else {
          const parts: string[] = [];
          if (hostAgyPools.gemini?.effectiveRemainingPct != null) {
            parts.push(`Gem ${hostAgyPools.gemini.effectiveRemainingPct}%`);
          }
          if (hostAgyPools.claudeGpt?.effectiveRemainingPct != null) {
            parts.push(`C/G ${hostAgyPools.claudeGpt.effectiveRemainingPct}%`);
          }
          if (parts.length > 0) quotaSuffix = ` · ${parts.join(' / ')}`;
        }
      } else if (card) {
        const cardQ = formatSubscriptionCardQuotaSuffix(card);
        if (cardQ) quotaSuffix = ` · ${cardQ}`;
      }
      if (!quotaSuffix) {
        const qDisp = selectModelAwareHarnessQuota(quotas, kind, undefined, hid);
        if (qDisp?.exhausted) {
          quotaSuffix = ` · 已耗尽${qDisp.resetText ? ` (${qDisp.resetText}重置)` : ''}`;
        } else if (qDisp?.shortBadgeText) {
          quotaSuffix = ` · ${qDisp.shortBadgeText}`;
        }
      }
      return quotaSuffix;
    };

    if (multiHost) {
      for (const kind of HARNESS_SUBSCRIPTION_ORDER) {
        const isCurrentPortable = !channelId && !explicitPinnedHostId && harness === kind;
        const anyAvailableAcrossHosts = orderedHostIds.some((hid) => {
          const hostObj = hostMap.get(hid) ?? null;
          if (nativeCardByKey.has(`${hid}::${kind}`)) return true;
          const cliEntry = hostObj?.clis?.find((c) => c.kind.toLowerCase() === kind);
          if (cliEntry) return cliEntry.installed !== false;
          const catEntry = modelCatalogs.find((c) => c.hostId === hid && c.harness === kind);
          if (catEntry) return catEntry.installed !== false;
          return !hostObj || !Array.isArray(hostObj.clis) || hostObj.clis.length === 0;
        });
        if (!anyAvailableAcrossHosts && !isCurrentPortable) continue;

        const title = HARNESS_SUBSCRIPTION_LABELS[kind] || kind;
        let contextSuffix = '';
        if (!templateOnly && targetHost) {
          if (!isHarnessInstalledOnHost(targetHost, kind)) {
            contextSuffix = `（当前 ${targetHost.name} 未安装）`;
          } else {
            const qText = formatHostQuotaSuffixForHarness(targetHost.id, kind).replace(/^\s*·\s*/, '');
            contextSuffix = qText
              ? `（当前 ${targetHost.name} · ${qText}）`
              : `（当前 ${targetHost.name}）`;
          }
        }
        opts.push({
          value: `builtin:${kind}`,
          label: `${title} · 自动跟随宿主机${contextSuffix}`,
          group: '通用内置 CLI（自动跟随运行宿主机）',
        });
      }
    }

    for (const hid of orderedHostIds) {
      const hostObj = hostMap.get(hid) ?? null;
      const hostName = hostObj?.name || cardHostNameById.get(hid) || hid;
      const osShort = formatHostOsShort(hostObj?.os);
      const groupLabel = `本机原生订阅 · ${hostName}${osShort ? ` (${osShort})` : ''}${hostObj && !hostObj.online ? ' · 离线' : ''}`;
      const missingRepoSuffix =
        multiHost &&
        !templateOnly &&
        hid !== targetHost?.id &&
        projectHostIdsForRepo &&
        projectHostIdsForRepo.size > 0 &&
        !projectHostIdsForRepo.has(hid)
          ? ' · 未登记同名仓'
          : '';

      for (const kind of HARNESS_SUBSCRIPTION_ORDER) {
        const card = nativeCardByKey.get(`${hid}::${kind}`);
        const hasRealQuota = quotas.some(
          (q) =>
            q.hostId === hid &&
            q.harness === kind &&
            !q.modelKey.startsWith('channel:') &&
            q.source !== 'passive_stats' &&
            q.source !== 'provider_meta',
        );
        const cliEntry = hostObj?.clis?.find((c) => c.kind.toLowerCase() === kind);
        const catEntry = modelCatalogs.find((c) => c.hostId === hid && c.harness === kind);
        const isCurrent =
          !channelId &&
          harness === kind &&
          (multiHost ? explicitPinnedHostId === hid : effectiveHostId === hid);
        const hasExplicitCliList = Boolean(hostObj && Array.isArray(hostObj.clis) && hostObj.clis.length > 0);
        const isInstalled = cliEntry
          ? cliEntry.installed !== false
          : catEntry
            ? catEntry.installed !== false
            : !hasExplicitCliList;

        if (!card && !hasRealQuota && !isCurrent && !isInstalled) {
          continue;
        }

        const title = HARNESS_SUBSCRIPTION_LABELS[kind] || kind;
        const hostPrefix = multiHost || subscriptionCards.length > 0 ? `${title} · ${hostName}` : title;
        const optionValue = multiHost ? `host:${hid}::builtin:${kind}` : `builtin:${kind}`;

        if (hostObj && !isHarnessInstalledOnHost(hostObj, kind)) {
          opts.push({
            value: optionValue,
            label: `${hostPrefix} · 未安装`,
            group: groupLabel,
          });
          continue;
        }

        const quotaSuffix = formatHostQuotaSuffixForHarness(hid, kind);

        const planTag =
          card &&
          card.planSource !== 'unconfigured' &&
          card.planLabel &&
          !card.planLabel.includes('待选') &&
          !card.planLabel.includes('直显')
            ? ` [${card.planLabel.split('(')[0]?.trim() || card.planLabel}]`
            : '';

        opts.push({
          value: optionValue,
          label: `${hostPrefix}${planTag}${quotaSuffix}${missingRepoSuffix}`,
          group: groupLabel,
        });
      }
    }

    for (const ch of factoryChannels) {
      opts.push({
        value: `channel:${ch.id}`,
        label: formatChannelOptionLabel(ch, true),
        group: '跨主机共享订阅渠道',
      });
    }

    for (const ch of otherChannels) {
      opts.push({
        value: `channel:${ch.id}`,
        label: formatChannelOptionLabel(ch, false),
        group: '自定义模型渠道',
      });
    }

    if (channelId && !enabledChannels.some((c) => c.id === channelId)) {
      opts.push({
        value: `channel:${channelId}`,
        label: selectedChannel
          ? `${selectedChannel.name} · 已停用`
          : `已删除渠道 (${channelId.slice(0, 8)})`,
        group: '失效渠道',
      });
    }

    const expectedVal = channelId
      ? `channel:${channelId}`
      : multiHost && explicitPinnedHostId
        ? `host:${explicitPinnedHostId}::builtin:${harness}`
        : `builtin:${harness}`;
    if (!opts.some((o) => o.value === expectedVal)) {
      const fbHostName = explicitPinnedHostId
        ? hostMap.get(explicitPinnedHostId)?.name || cardHostNameById.get(explicitPinnedHostId) || explicitPinnedHostId
        : null;
      opts.unshift({
        value: expectedVal,
        label: channelId
          ? `渠道 ${channelId}`
          : `${HARNESS_SUBSCRIPTION_LABELS[harness] || harness}${fbHostName ? ` · ${fbHostName}` : ' · 自动跟随宿主机'}`,
        group: channelId ? '自定义模型渠道' : '当前已选订阅',
      });
    }

    return { usePerHostNative: true, multiHost, options: opts };
  }, [
    hosts,
    targetHost,
    effectiveHostId,
    explicitPinnedHostId,
    templateOnly,
    subscriptionCards,
    enabledChannels,
    channelId,
    selectedChannel,
    quotas,
    modelCatalogs,
    harness,
    projectHostIdsForRepo,
  ]);

  const modelOptions = useMemo<StudioSelectOption[]>(() => {
    const chQuota = selectedChannel
      ? selectChannelQuotaDisplay(quotas, selectedChannel.id, effectiveHostId)
      : null;
    const chFactoryPools =
      selectedChannel?.wireProtocol === 'factory_subscription'
        ? extractFactoryDualPools(chQuota?.quota ?? null, selectedChannel)
        : null;

    const opts: StudioSelectOption[] = resolvedCatalog.models.map((m) => {
      let poolExhausted = false;
      if (chFactoryPools) {
        poolExhausted = isDroidCoreModel(m.id)
          ? chFactoryPools.core.exhausted
          : chFactoryPools.standard.exhausted;
      } else if (!selectedChannel && harness === 'antigravity') {
        const poolKey = inferAntigravityPoolKeyForModel(m.id);
        poolExhausted =
          poolKey === 'claude-gpt-models'
            ? Boolean(agyPools.claudeGpt?.exhausted)
            : poolKey === 'gemini-models'
              ? Boolean(agyPools.gemini?.exhausted)
              : false;
      } else if (!selectedChannel && harness === 'droid') {
        poolExhausted = Boolean(
          selectModelAwareHarnessQuota(quotas, 'droid', m.id, effectiveHostId)?.exhausted,
        );
      }
      const baseLabel = formatModelOptionLabel(m);
      return {
        value: m.id,
        label: poolExhausted ? `${baseLabel} [该模型池已耗尽]` : baseLabel,
        mono: true,
      };
    });
    opts.push({
      value: CUSTOM_MODEL_SENTINEL,
      label: '✎ 手动输入模型 ID…',
      group: '自定义',
    });
    return opts;
  }, [resolvedCatalog.models, selectedChannel, quotas, effectiveHostId, harness, agyPools]);

  const isSingleTierEffort = supportedEfforts.length === 1;
  const singleEffortValue = isSingleTierEffort ? supportedEfforts[0]! : null;
  const isNoReasoningModel = singleEffortValue === 'none' || singleEffortValue === 'off';

  const effortOptions = useMemo<StudioSelectOption[]>(() => {
    if (isSingleTierEffort && singleEffortValue) {
      const cleanLabel = (EFFORT_LABELS[singleEffortValue] ?? singleEffortValue).replace(/^推理 · /, '');
      return [
        {
          value: singleEffortValue,
          label: isNoReasoningModel ? '不支持推理调节' : `固定 · ${cleanLabel}`,
        },
      ];
    }
    const base = supportedEfforts.length > 0 ? supportedEfforts : ['low', 'medium', 'high'];
    const list = effort && !base.includes(effort) ? [effort, ...base] : base;
    return list.map((e) => ({
      value: e,
      label: EFFORT_LABELS[e] ?? e,
    }));
  }, [supportedEfforts, effort, isSingleTierEffort, singleEffortValue, isNoReasoningModel]);

  function handleSourceChange(raw: string) {
    setCustomModelOpen(false);
    const parsed = parseWorkflowSourceValue(raw, targetHost?.id ?? null);
    if (parsed.kind === 'channel') {
      const ch = channelById.get(parsed.channelId);
      if (!ch) return;
      const cat = resolveChannelModels(ch, undefined, modelCatalogs, targetHost?.id ?? null);
      const nextModel = cat.defaultModel || '';
      const effs = cat.effortsForModel(nextModel);
      const nextEffort = effs.includes(cat.defaultEffort) ? cat.defaultEffort : (effs[0] || 'high');
      onChange({
        ...(hostId ? { hostId: null } : {}),
        harness: ch.carrierHarness,
        channelId: ch.id,
        model: nextModel,
        effort: nextEffort,
      });
    } else {
      const nextH = parsed.harness;
      const nextPinnedHostId = sourceSelectMeta.multiHost ? parsed.hostId : null;
      const catalogHostId = nextPinnedHostId ?? targetHost?.id ?? null;
      const cat = resolveHarnessModels(modelCatalogs, catalogHostId, nextH);
      const nextModel = cat.defaultModel;
      const effs = cat.effortsForModel(nextModel);
      const nextEffort = effs.includes(cat.defaultEffort) ? cat.defaultEffort : (effs[0] || 'high');
      onChange({
        hostId: nextPinnedHostId,
        harness: nextH,
        channelId: null,
        model: nextModel,
        effort: nextEffort,
      });
    }
  }

  function handleModelChange(nextVal: string) {
    if (nextVal === CUSTOM_MODEL_SENTINEL) {
      setCustomModelDraft(model);
      setCustomModelOpen(true);
      return;
    }
    setCustomModelOpen(false);
    const effs = resolvedCatalog.effortsForModel(nextVal);
    const nextEffort = effs.includes(effort)
      ? effort
      : (resolvedCatalog.models.find((x) => x.id === nextVal)?.defaultEffort || effs[0] || 'high');
    onChange({ model: nextVal, effort: nextEffort });
  }

  function commitCustomModel() {
    const trimmed = customModelDraft.trim();
    if (trimmed) {
      const effs = resolvedCatalog.effortsForModel(trimmed);
      const nextEffort = effs.includes(effort) ? effort : (effs[0] || 'high');
      onChange({ model: trimmed, effort: nextEffort });
    }
    restoreModelFocusRef.current = true;
    setCustomModelOpen(false);
  }

  useEffect(() => {
    if (!customModelOpen && restoreModelFocusRef.current) {
      restoreModelFocusRef.current = false;
      const target = Array.from(
        pickerRef.current?.querySelectorAll<HTMLButtonElement>('button[aria-label]') ?? [],
      ).find((b) => b.getAttribute('aria-label') === `${ariaPrefix}模型`);
      target?.focus();
    }
  }, [customModelOpen, ariaPrefix]);

  useEffect(() => {
    if (!customModelOpen) return;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (hasActiveConfirmArm()) return;
      if (hasVisibleWorkflowChildPopover()) return;
      if (!isWorkflowInlineTopmost(customModelRowRef.current)) return;
      if (shouldYieldToOtherEscapeTrap(customModelRowRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      restoreModelFocusRef.current = true;
      setCustomModelOpen(false);
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, [customModelOpen]);

  const currentSourceValue = channelId
    ? `channel:${channelId}`
    : sourceSelectMeta.multiHost && explicitPinnedHostId
      ? `host:${explicitPinnedHostId}::builtin:${harness}`
      : `builtin:${harness}`;

  return (
    <div ref={pickerRef} className={`cc-wf-exec-picker${compact ? ' is-compact' : ''}`}>
      <StudioSelect
        ariaLabel={`${ariaPrefix}执行器或渠道`}
        value={currentSourceValue}
        searchPlaceholder="搜索主机、Antigravity、Codex、Droid 订阅或渠道…"
        onChange={handleSourceChange}
        options={sourceSelectMeta.options}
      />
      {customModelOpen ? (
        <div ref={customModelRowRef} className="cc-wf-custom-model-row" data-escape-trap="true">
          <input
            className="cc-input mono"
            aria-label={`${ariaPrefix}自定义模型 ID`}
            value={customModelDraft}
            autoFocus
            placeholder="输入完整模型 ID…"
            onChange={(e) => setCustomModelDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                commitCustomModel();
              } else if (
                e.key === 'Escape' &&
                !e.defaultPrevented &&
                !hasActiveConfirmArm() &&
                !hasVisibleWorkflowChildPopover() &&
                isWorkflowInlineTopmost(customModelRowRef.current) &&
                !shouldYieldToOtherEscapeTrap(customModelRowRef.current)
              ) {
                e.preventDefault();
                e.stopPropagation();
                restoreModelFocusRef.current = true;
                setCustomModelOpen(false);
              }
            }}
          />
          <Button type="button" size="sm" variant="primary" onClick={commitCustomModel}>
            确定
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              restoreModelFocusRef.current = true;
              setCustomModelOpen(false);
            }}
          >
            取消
          </Button>
        </div>
      ) : (
        <StudioSelect
          ariaLabel={`${ariaPrefix}模型`}
          mono
          value={model}
          placeholder="选择模型…"
          onChange={handleModelChange}
          options={modelOptions}
        />
      )}
      <StudioSelect
        ariaLabel={`${ariaPrefix}推理强度`}
        disabled={isSingleTierEffort}
        title={isNoReasoningModel ? '当前模型为非推理模型，不支持推理档位调节' : undefined}
        value={isSingleTierEffort && singleEffortValue ? singleEffortValue : (effort || 'high')}
        onChange={(nextEff) => onChange({ effort: nextEff })}
        options={effortOptions}
      />
    </div>
  );
}

interface StepFallbackChainEditorProps {
  primaryHostId?: string | null;
  primaryHarness: HarnessKind;
  primaryChannelId?: string | null;
  primaryModel: string;
  fallbacks: ExecutorFallbackItem[];
  targetHost: HostItem | null;
  hosts?: HostItem[];
  subscriptionCards?: SubscriptionQuotaCardItem[];
  projectHostIdsForRepo?: ReadonlySet<string> | null;
  quotas?: QuotaStateItem[];
  modelCatalogs: StoredHarnessCatalogItem[];
  enabledChannels: ModelChannelItem[];
  channelById: Map<string, ModelChannelItem>;
  ariaPrefix: string;
  templateOnly?: boolean;
  onChange: (nextFallbacks: ExecutorFallbackItem[]) => void;
  onError?: (msg: string) => void;
}

function StepFallbackChainEditor({
  primaryHostId = null,
  primaryHarness,
  primaryChannelId = null,
  primaryModel,
  fallbacks,
  targetHost,
  hosts = [],
  subscriptionCards = [],
  projectHostIdsForRepo = null,
  quotas = [],
  modelCatalogs,
  enabledChannels,
  channelById,
  ariaPrefix,
  templateOnly = false,
  onChange,
  onError,
}: StepFallbackChainEditorProps) {
  const [addingOpen, setAddingOpen] = useState(false);
  const [draft, setDraft] = useState<{
    hostId: string | null;
    harness: HarnessKind;
    channelId: string | null;
    model: string;
    effort: string;
  }>({ hostId: null, harness: 'codex', channelId: null, model: '', effort: 'high' });
  const adderRef = useRef<HTMLDivElement | null>(null);
  const addTriggerRef = useRef<HTMLButtonElement | null>(null);
  const hostByIdMap = useMemo(() => new Map(hosts.map((h) => [h.id, h])), [hosts]);

  useEffect(() => {
    if (!addingOpen) return;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (hasActiveConfirmArm()) return;
      if (hasVisibleWorkflowChildPopover()) return;
      if (!isWorkflowInlineTopmost(adderRef.current)) return;
      if (shouldYieldToOtherEscapeTrap(adderRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      setAddingOpen(false);
      addTriggerRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, [addingOpen]);

  const makeExecKey = (
    hId: string | null | undefined,
    h: string,
    cid: string | null | undefined,
    m: string,
  ): string => {
    const normCid = cid?.trim() || '';
    const normHost = normCid ? '' : (hId?.trim() || targetHost?.id || '');
    return `${normHost}::${h}::${normCid}::${m.trim().toLowerCase()}`;
  };

  function pickInitialDraft(): {
    hostId: string | null;
    harness: HarnessKind;
    channelId: string | null;
    model: string;
    effort: string;
  } {
    const usedKeys = new Set<string>([
      makeExecKey(primaryHostId, primaryHarness, primaryChannelId, primaryModel),
      ...fallbacks.map((f) => makeExecKey(f.hostId, f.harness, f.channelId, f.model)),
    ]);
    const hasFactorySub = enabledChannels.some((c) => c.wireProtocol === 'factory_subscription');
    const preferredOrder: HarnessKind[] = ['codex', 'claude', 'droid', 'antigravity', 'dsh'];
    for (const h of preferredOrder) {
      if (h === 'droid' && hasFactorySub) continue;
      if (!isHarnessInstalledOnHost(targetHost, h)) continue;
      const cat = resolveHarnessModels(modelCatalogs, targetHost?.id ?? null, h);
      const m = cat.defaultModel;
      const key = makeExecKey(null, h, null, m);
      if (
        m &&
        !usedKeys.has(key) &&
        !evaluateStepQuotaState({ harness: h, channelId: null, model: m }, targetHost, quotas, channelById, hostByIdMap).exhausted
      ) {
        return { hostId: null, harness: h, channelId: null, model: m, effort: cat.defaultEffort || 'high' };
      }
    }
    for (const ch of enabledChannels) {
      const cat = resolveChannelModels(ch, undefined, modelCatalogs, targetHost?.id ?? null);
      const m = cat.defaultModel;
      const key = makeExecKey(null, ch.carrierHarness, ch.id, m);
      if (
        m &&
        !usedKeys.has(key) &&
        !getStepConfigIssue({ harness: ch.carrierHarness, channelId: ch.id, model: m }, targetHost, channelById) &&
        !evaluateStepQuotaState({ harness: ch.carrierHarness, channelId: ch.id, model: m }, targetHost, quotas, channelById, hostByIdMap).exhausted
      ) {
        return {
          hostId: null,
          harness: ch.carrierHarness,
          channelId: ch.id,
          model: m,
          effort: cat.defaultEffort || 'high',
        };
      }
    }
    const fallbackH: HarnessKind = primaryHarness === 'codex' ? 'claude' : 'codex';
    const cat = resolveHarnessModels(modelCatalogs, targetHost?.id ?? null, fallbackH);
    return {
      hostId: null,
      harness: fallbackH,
      channelId: null,
      model: cat.defaultModel,
      effort: cat.defaultEffort || 'high',
    };
  }

  function toggleAdder() {
    if (addingOpen) {
      setAddingOpen(false);
      return;
    }
    setDraft(pickInitialDraft());
    setAddingOpen(true);
  }

  function handleCommit() {
    const trimmedModel = draft.model.trim();
    if (!trimmedModel) {
      onError?.('请先为备选模型选择一个具体模型');
      return;
    }
    if (fallbacks.length >= 6) {
      onError?.('单步最多配置 6 个备选模型');
      return;
    }
    const targetKey = makeExecKey(draft.hostId, draft.harness, draft.channelId, trimmedModel);
    const primaryKey = makeExecKey(primaryHostId, primaryHarness, primaryChannelId, primaryModel);
    if (targetKey === primaryKey) {
      onError?.('备选模型不能与当前步骤主模型完全相同');
      return;
    }
    if (fallbacks.some((f) => makeExecKey(f.hostId, f.harness, f.channelId, f.model) === targetKey)) {
      onError?.('该备选模型已存在于当前步骤降级链中');
      return;
    }
    onChange([
      ...fallbacks,
      {
        ...(draft.hostId && !draft.channelId ? { hostId: draft.hostId } : {}),
        harness: draft.harness,
        channelId: draft.channelId ?? null,
        model: trimmedModel,
        effort: draft.effort || 'high',
      },
    ]);
    setAddingOpen(false);
  }

  return (
    <div className="cc-wf-fallback-box">
      <div className="cc-wf-fallback-head">
        <span>
          {fallbacks.length > 0 ? `备选降级链 (${fallbacks.length})` : '备选模型 · 默认全局兜底'}
        </span>
        <button
          ref={addTriggerRef}
          type="button"
          className="cc-mini-btn"
          aria-label={`${ariaPrefix}添加备选模型`}
          onClick={toggleAdder}
        >
          {addingOpen ? '取消' : '+ 备选模型'}
        </button>
      </div>

      {fallbacks.length > 0 && (
        <div className="cc-wf-fallback-chips">
          {fallbacks.map((fb, fbIdx) => {
            const fbCh = fb.channelId ? channelById.get(fb.channelId) : null;
            const fbHost = !fbCh && fb.hostId ? hostByIdMap.get(fb.hostId) ?? null : null;
            const cfgIssue = getStepConfigIssue(
              { hostId: fb.hostId ?? null, harness: fb.harness, channelId: fb.channelId ?? null, model: fb.model },
              targetHost,
              channelById,
              { hostById: hostByIdMap, hosts, templateOnly },
            );
            const qState = !cfgIssue
              ? templateOnly && hosts.length > 1 && !fb.channelId && !fb.hostId
                ? (() => {
                    const installedHosts = hosts.filter((h) => isHarnessInstalledOnHost(h, fb.harness));
                    const poolHosts = installedHosts.length > 0 ? installedHosts : hosts;
                    const states = poolHosts.map((h) =>
                      evaluateStepQuotaState(
                        { hostId: null, harness: fb.harness, channelId: null, model: fb.model },
                        h,
                        quotas,
                        channelById,
                        hostByIdMap,
                      ),
                    );
                    return states.length > 0 && states.every((st) => st.exhausted) ? states[0]! : null;
                  })()
                : evaluateStepQuotaState(
                    { hostId: fb.hostId ?? null, harness: fb.harness, channelId: fb.channelId ?? null, model: fb.model },
                    targetHost,
                    quotas,
                    channelById,
                    hostByIdMap,
                  )
              : null;
            const statusTag = cfgIssue ? '不可用' : qState?.exhausted ? '已耗尽' : null;
            const fbSourceLabel = fbCh
              ? fbCh.name
              : fbHost
                ? `${fb.harness}@${fbHost.name}`
                : fb.harness;
            return (
              <span
                key={`${fb.hostId ?? ''}-${fb.harness}-${fb.channelId ?? ''}-${fb.model}-${fbIdx}`}
                className={`cc-wf-fallback-chip${statusTag ? ' is-unavailable' : ''}`}
                title={cfgIssue?.message ?? qState?.reason ?? `${fbSourceLabel} / ${fb.model}`}
              >
                <span className="mono">
                  #{fbIdx + 1} {fbSourceLabel} / {fb.model}
                </span>
                {statusTag && <span className="cc-wf-fallback-status">· {statusTag}</span>}
                <button
                  type="button"
                  className="cc-wf-fallback-del"
                  aria-label={`移除步骤备选 ${fb.model}`}
                  onClick={() => onChange(fallbacks.filter((_, j) => j !== fbIdx))}
                >
                  <CloseIcon size={10} />
                </button>
              </span>
            );
          })}
        </div>
      )}

      {addingOpen && (
        <div ref={adderRef} className="cc-wf-fallback-adder" data-escape-trap="true">
          <ExecutorModelEffortPicker
            hostId={draft.hostId}
            harness={draft.harness}
            channelId={draft.channelId}
            model={draft.model}
            effort={draft.effort}
            targetHost={targetHost}
            hosts={hosts}
            subscriptionCards={subscriptionCards}
            projectHostIdsForRepo={projectHostIdsForRepo}
            quotas={quotas}
            modelCatalogs={modelCatalogs}
            enabledChannels={enabledChannels}
            channelById={channelById}
            ariaPrefix={`${ariaPrefix}新增备选 `}
            compact
            templateOnly={templateOnly}
            onChange={(patch) =>
              setDraft((prev) => ({
                ...prev,
                ...patch,
                ...(patch.channelId ? { hostId: null } : {}),
              }))
            }
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <Button type="button" size="sm" variant="primary" onClick={handleCommit}>
              添加到此步备选
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

interface WorkflowPageProps {
  projects: ProjectItem[];
  hosts?: HostItem[];
  quotas?: QuotaStateItem[];
  modelCatalogs?: StoredHarnessCatalogItem[];
  modelChannels?: ModelChannelItem[];
  modelsRefreshing?: boolean;
  onRefreshModels?: (hostId?: string | null, harness?: HarnessKind) => Promise<void> | void;
  defaultProjectId?: string | null;
  onOpenAddProject?: (hostId?: string | null) => void;
  onWorkflowStarted?: (taskId: string, autoJump: boolean) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenTask: (taskId: string) => void;
}

export function WorkflowPage({
  projects,
  hosts = [],
  quotas = [],
  modelCatalogs = [],
  modelChannels = [],
  modelsRefreshing = false,
  onRefreshModels,
  defaultProjectId = null,
  onOpenAddProject,
  onWorkflowStarted,
  onDirtyChange,
  onOpenTask,
}: WorkflowPageProps) {
  const realProjects = useMemo(
    () => projects.filter((p) => !p.id.startsWith('proj_chat_')),
    [projects],
  );
  const activeHosts = useMemo(() => hosts.filter((h) => !h.revokedAt), [hosts]);
  const hostById = useMemo(() => new Map(hosts.map((h) => [h.id, h])), [hosts]);
  const enabledChannels = useMemo(() => modelChannels.filter((c) => c.enabled), [modelChannels]);
  const channelById = useMemo(() => new Map(modelChannels.map((c) => [c.id, c])), [modelChannels]);

  const pickInitialProjectId = (): string => {
    if (defaultProjectId && realProjects.some((p) => p.id === defaultProjectId)) {
      return defaultProjectId;
    }
    const onlineProj = realProjects.find((p) => hostById.get(p.hostId)?.online);
    return onlineProj?.id ?? realProjects[0]?.id ?? '';
  };

  // Top-level navigation
  const [activeView, setActiveView] = useState<'launch' | 'runs' | 'library'>('launch');
  const [librarySubtab, setLibrarySubtab] = useState<'teams' | 'workflows'>('teams');

  // Server data
  const [items, setItems] = useState<WorkflowItem[]>([]);
  const [runs, setRuns] = useState<WorkflowRunItem[]>([]);
  const [teamState, setTeamState] = useState<TeamState>({ templates: [], selectedId: '', draft: null });
  const { templates: teamTemplates, selectedId: selectedTeamId, draft: roleDraft } = teamState;
  const teamRevision = useRef(0);
  const [subscriptionCards, setSubscriptionCards] = useState<SubscriptionQuotaCardItem[]>([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  // Launchpad state
  const [launchMode, setLaunchMode] = useState<'pipeline' | 'orchestrator'>('pipeline');
  const [orchestratorBlueprintWfId, setOrchestratorBlueprintWfId] = useState<string>('__none__');
  const [selectedWfId, setSelectedWfId] = useState<string>('');
  const [useTeamBindings, setUseTeamBindings] = useState(true);
  const [stepEdits, setStepEdits] = useState<Record<number, LaunchStepEdit>>({});
  const [ignoreSavedPinned, setIgnoreSavedPinned] = useState(false);
  const stepsCustomized = ignoreSavedPinned || Object.keys(stepEdits).length > 0;
  const [savingStepOrch, setSavingStepOrch] = useState(false);
  const [resettingStepOrch, setResettingStepOrch] = useState(false);
  const [syncingStepsToTeam, setSyncingStepsToTeam] = useState(false);
  const [stepOrchSavedMsg, setStepOrchSavedMsg] = useState<string | null>(null);
  const [pendingScenarioWfId, setPendingScenarioWfId] = useState<string | null>(null);
  const [expandedStepIdx, setExpandedStepIdx] = useState<number | null>(null);
  const [projectId, setProjectId] = useState<string>(pickInitialProjectId);
  const [emptyLaunchHostId, setEmptyLaunchHostId] = useState<string | null>(null);
  const [isolationMode, setIsolationMode] = useState<'worktree' | 'main_dir'>('worktree');
  const [isolationTouched, setIsolationTouched] = useState(false);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [autoSwitch, setAutoSwitch] = useState(true);
  const [safeReturn, setSafeReturn] = useState(true);
  const [autoJumpOnStart, setAutoJumpOnStart] = useState(true);
  const [lastStartedTaskId, setLastStartedTaskId] = useState<string | null>(null);
  const [saveAsTeamOpen, setSaveAsTeamOpen] = useState(false);
  const [saveAsTeamName, setSaveAsTeamName] = useState('');
  const [pendingOrchTeamSwitch, setPendingOrchTeamSwitch] = useState<TeamTemplateItem | null>(null);
  const goalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const saveAsTeamCreatorRef = useRef<HTMLDivElement | null>(null);
  const saveAsTeamTriggerWrapRef = useRef<HTMLSpanElement | null>(null);
  const restoreSaveAsTeamFocusRef = useRef(false);
  const orchSwitchConfirmRef = useRef<HTMLDivElement | null>(null);
  const orchTeamSelectWrapRef = useRef<HTMLDivElement | null>(null);
  const scenarioSwitchConfirmRef = useRef<HTMLDivElement | null>(null);
  const scenarioGridRef = useRef<HTMLDivElement | null>(null);
  const workflowNavTabsRef = useRef<HTMLDivElement | null>(null);

  // Runs view state
  const [runFilter, setRunFilter] = useState<'all' | 'active' | 'completed' | 'ended_error'>('all');
  const [showAllRuns, setShowAllRuns] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [resumingRunId, setResumingRunId] = useState<string | null>(null);
  const runFilterTabsRef = useRef<HTMLDivElement | null>(null);

  // Team library editor state
  const teamLock = useRef(false);
  const [teamBusy, setTeamBusy] = useState(false);
  const [pendingAction, setPendingAction] = useState<TeamAction | null>(null);
  const [deletingTeamId, setDeletingTeamId] = useState<string | null>(null);
  const [deleteConflict, setDeleteConflict] = useState<TeamDeleteConflict | null>(null);
  const [pendingOpenTaskId, setPendingOpenTaskId] = useState<string | null>(null);
  const [teamSavedMsg, setTeamSavedMsg] = useState<string | null>(null);
  const [newTeamOpen, setNewTeamOpen] = useState(false);
  const [newTeamName, setNewTeamName] = useState('');
  const [fallbackDraft, setFallbackDraft] = useState<TeamFallbackDraft | null>(null);
  const newTeamCreatorRef = useRef<HTMLDivElement | null>(null);
  const newTeamTriggerWrapRef = useRef<HTMLSpanElement | null>(null);
  const roleFallbackAdderRef = useRef<HTMLDivElement | null>(null);
  const roleFallbackTriggerRefs = useRef<Partial<Record<StandardRole, HTMLButtonElement | null>>>({});

  // Custom workflow builder state
  const [wfEditorOpen, setWfEditorOpen] = useState(false);
  const [editingWfId, setEditingWfId] = useState<string | null>(null);
  const [selectedLibWfId, setSelectedLibWfId] = useState<string | null>(null);
  const [wfDraftName, setWfDraftName] = useState('');
  const librarySubtabsRef = useRef<HTMLDivElement | null>(null);
  const libraryTeamTabsRef = useRef<HTMLDivElement | null>(null);
  const [wfDraftDesc, setWfDraftDesc] = useState('');
  const [wfDraftSteps, setWfDraftSteps] = useState<WorkflowStepDef[]>([]);
  const [wfEditorInitialSnapshot, setWfEditorInitialSnapshot] = useState('');
  const [savingWf, setSavingWf] = useState(false);
  const [deletingWfId, setDeletingWfId] = useState<string | null>(null);

  // Feedback & confirmation arms
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const refreshSeqRef = useRef(0);
  const teamSwitchConfirm = useKeyedConfirmArm(3500);
  const cancelRunConfirm = useKeyedConfirmArm(3500);
  const deleteTeamConfirm = useKeyedConfirmArm(3500);
  const deleteWfConfirm = useKeyedConfirmArm(3500);
  const deleteStepConfirm = useKeyedConfirmArm(3500);
  const wfCancelConfirm = useConfirmArm(3500);
  const approveConfirm = useKeyedConfirmArm(3500);

  async function refresh(isInitial = false) {
    const seq = ++refreshSeqRef.current;
    const revision = ++teamRevision.current;
    if (isInitial) {
      setInitialLoading(true);
    } else {
      setRefreshing(true);
    }
    setError(null);
    setLoadFailed(false);
    try {
      const [wfRes, runRes, teamRes, subDashRes] = await Promise.all([
        workflowsApi.list(),
        workflowsApi.listRuns(),
        teamsApi.list(),
        usageApi.subscriptions().catch(() => null),
      ]);
      if (seq !== refreshSeqRef.current) return;
      setItems(wfRes.items);
      setRuns(runRes.items);
      if (subDashRes && Array.isArray(subDashRes.items)) {
        setSubscriptionCards(subDashRes.items);
      }
      if (revision === teamRevision.current) {
        setTeamState((prev) => reconcileTeams(prev, teamRes.items));
        setTeamSavedMsg(null);
      }
      setSelectedWfId((prev) =>
        prev && wfRes.items.some((w) => w.id === prev) ? prev : (wfRes.items[0]?.id ?? ''),
      );
    } catch (err) {
      if (seq !== refreshSeqRef.current) return;
      setLoadFailed(true);
      setError(formatUiError(err, '加载工作流失败'));
    } finally {
      if (seq === refreshSeqRef.current) {
        setInitialLoading(false);
        setRefreshing(false);
      }
    }
  }

  useEffect(() => {
    void refresh(true);
  }, []);

  useEffect(() => {
    if (projectId && realProjects.some((p) => p.id === projectId)) return;
    const next = pickInitialProjectId();
    if (next) setProjectId(next);
  }, [realProjects, defaultProjectId, projectId]);

  const activeWf = useMemo(
    () => items.find((w) => w.id === selectedWfId) ?? items[0] ?? null,
    [items, selectedWfId],
  );
  const launchPresetScope = useRef({ workflowId: activeWf?.id, teamId: selectedTeamId });
  launchPresetScope.current = { workflowId: activeWf?.id, teamId: selectedTeamId };
  const activeTeam = teamTemplates.find((t) => t.id === selectedTeamId);
  const activeDeleteConflict = activeTeam && deleteConflict?.templateId === activeTeam.id ? deleteConflict : null;
  const teamName = activeTeam?.name ?? roleDraft?.name;
  const rolesDraft = useMemo(
    () => dedupeTeamRoles(roleDraft?.roles ?? activeTeam?.roles ?? []),
    [roleDraft, activeTeam],
  );
  const isRolesDirty = roleDraft !== null;
  const activeFallbackDraft = fallbackDraft
    && activeTeam
    && fallbackDraft.templateId === activeTeam.id
    && activeTeam.roles.some((r) => r.role === fallbackDraft.role)
    && rolesDraft.some((r) => r.role === fallbackDraft.role)
    ? fallbackDraft
    : null;
  const addingFallbackRole = activeFallbackDraft?.role;
  const conflict = roleDraft?.conflict;
  const launchBlocked = teamBusy || refreshing || Boolean(conflict && (launchMode === 'orchestrator' || useTeamBindings));
  const pendingTeam = teamTemplates.find((t) => t.id === teamSwitchConfirm.armedKey);
  const teamOptions = teamTemplates.map((t) => ({
    value: t.id,
    label: `${t.name}${t.isDefault ? '（默认）' : ''}`,
  }));

  function onTeamNameKeyDown(
    e: ReactKeyboardEvent<HTMLInputElement>,
    submit: () => void,
    cancel: () => void,
    containerEl: HTMLElement | null,
  ) {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || (e.key !== 'Escape' && e.key !== 'Enter')) return;
    if (e.key === 'Escape') {
      if (hasActiveConfirmArm()) return;
      if (hasVisibleWorkflowChildPopover()) return;
      if (!isWorkflowInlineTopmost(containerEl)) return;
      if (shouldYieldToOtherEscapeTrap(containerEl)) return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (teamBusy) return;
    if (e.key === 'Escape') cancel();
    else submit();
  }

  const isWfDraftDirty = useMemo(() => {
    if (!wfEditorOpen) return false;
    return serializeWorkflowDraft(wfDraftName, wfDraftDesc, wfDraftSteps) !== wfEditorInitialSnapshot;
  }, [wfEditorOpen, wfDraftName, wfDraftDesc, wfDraftSteps, wfEditorInitialSnapshot]);

  const hasSavedPinnedSteps = useMemo(
    () => Boolean(activeWf?.steps.some((s) => s.pinnedExecutor)),
    [activeWf],
  );

  const hasUnsavedWorkflowChanges = stepsCustomized || isRolesDirty || isWfDraftDirty || Boolean(activeFallbackDraft);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useEffect(() => {
    onDirtyChangeRef.current?.(hasUnsavedWorkflowChanges);
  }, [hasUnsavedWorkflowChanges]);
  useEffect(() => {
    return () => {
      onDirtyChangeRef.current?.(false);
    };
  }, []);

  function requestOpenWorkflowTask(taskId: string) {
    if (teamLock.current) return;
    if (hasUnsavedWorkflowChanges || title.trim() || description.trim() || saveAsTeamOpen || newTeamOpen) {
      setPendingOpenTaskId(taskId);
    } else {
      onOpenTask(taskId);
    }
  }

  useEffect(() => {
    if (!stepsCustomized || activeView !== 'launch' || launchMode !== 'pipeline') {
      if (pendingScenarioWfId) setPendingScenarioWfId(null);
    }
  }, [stepsCustomized, activeView, launchMode, pendingScenarioWfId]);

  // Escape isolation for dirty scenario card switch inline confirmation
  useEffect(() => {
    if (!pendingScenarioWfId) return;
    const targetId = pendingScenarioWfId;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (hasActiveConfirmArm()) return;
      if (hasVisibleWorkflowChildPopover()) return;
      if (!isWorkflowInlineTopmost(scenarioSwitchConfirmRef.current)) return;
      if (shouldYieldToOtherEscapeTrap(scenarioSwitchConfirmRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      if (savingStepOrch) return;
      setPendingScenarioWfId(null);
      const btn = scenarioGridRef.current?.querySelector<HTMLButtonElement>(
        `button[data-wf-id="${targetId}"]`,
      );
      (btn ?? scenarioGridRef.current?.querySelector<HTMLButtonElement>('button.active'))?.focus();
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, [pendingScenarioWfId, savingStepOrch]);

  useEffect(() => {
    if (!isWfDraftDirty && wfCancelConfirm.armed) {
      wfCancelConfirm.disarm();
    }
  }, [isWfDraftDirty, wfCancelConfirm.armed, wfCancelConfirm.disarm]);

  useEffect(() => {
    if ((!isRolesDirty || activeView !== 'launch' || launchMode !== 'orchestrator') && pendingOrchTeamSwitch) {
      setPendingOrchTeamSwitch(null);
    }
  }, [isRolesDirty, activeView, launchMode, pendingOrchTeamSwitch]);

  useEffect(() => {
    if ((!stepsCustomized || activeView !== 'launch' || launchMode !== 'pipeline') && saveAsTeamOpen) {
      restoreSaveAsTeamFocusRef.current = false;
      setSaveAsTeamOpen(false);
    }
  }, [stepsCustomized, activeView, launchMode, saveAsTeamOpen]);

  useEffect(() => {
    if (!saveAsTeamOpen && restoreSaveAsTeamFocusRef.current) {
      restoreSaveAsTeamFocusRef.current = false;
      saveAsTeamTriggerWrapRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    }
  }, [saveAsTeamOpen]);

  // Escape isolation for saveAsTeam inline creator (busy Escape absorb + focus restore)
  useEffect(() => {
    if (!saveAsTeamOpen) return;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (hasActiveConfirmArm()) return;
      if (hasVisibleWorkflowChildPopover()) return;
      if (!isWorkflowInlineTopmost(saveAsTeamCreatorRef.current)) return;
      if (shouldYieldToOtherEscapeTrap(saveAsTeamCreatorRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      if (teamBusy) return;
      restoreSaveAsTeamFocusRef.current = true;
      setSaveAsTeamOpen(false);
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, [saveAsTeamOpen, teamBusy]);

  // Escape isolation for newTeam inline creator (busy Escape absorb + focus restore)
  useEffect(() => {
    if (!newTeamOpen) return;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (hasActiveConfirmArm()) return;
      if (hasVisibleWorkflowChildPopover()) return;
      if (!isWorkflowInlineTopmost(newTeamCreatorRef.current)) return;
      if (shouldYieldToOtherEscapeTrap(newTeamCreatorRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      if (teamBusy) return;
      setNewTeamOpen(false);
      newTeamTriggerWrapRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, [newTeamOpen, teamBusy]);

  // Escape isolation for Team Library role fallback adder (focus restore)
  useEffect(() => {
    if (fallbackDraft && !activeFallbackDraft) setFallbackDraft(null);
  }, [fallbackDraft, activeFallbackDraft]);

  useEffect(() => {
    if (!addingFallbackRole) return;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (hasActiveConfirmArm()) return;
      if (hasVisibleWorkflowChildPopover()) return;
      if (!isWorkflowInlineTopmost(roleFallbackAdderRef.current)) return;
      if (shouldYieldToOtherEscapeTrap(roleFallbackAdderRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      if (teamLock.current) return;
      setFallbackDraft(null);
      roleFallbackTriggerRefs.current[addingFallbackRole]?.focus();
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, [addingFallbackRole]);

  // Escape isolation for Orchestrator dirty team-preset switch inline confirmation
  useEffect(() => {
    if (!pendingOrchTeamSwitch) return;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (hasActiveConfirmArm()) return;
      if (hasVisibleWorkflowChildPopover()) return;
      if (!isWorkflowInlineTopmost(orchSwitchConfirmRef.current)) return;
      if (shouldYieldToOtherEscapeTrap(orchSwitchConfirmRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      if (teamBusy) return;
      setPendingOrchTeamSwitch(null);
      orchTeamSelectWrapRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, [pendingOrchTeamSwitch, teamBusy]);

  const selectedProject = useMemo(
    () => realProjects.find((p) => p.id === projectId) ?? realProjects[0] ?? null,
    [realProjects, projectId],
  );
  useEffect(() => {
    if (!emptyLaunchHostId) return;
    if (!activeHosts.some((h) => h.id === emptyLaunchHostId)) {
      setEmptyLaunchHostId(null);
      return;
    }
    const newlyAdded = realProjects.find((p) => p.hostId === emptyLaunchHostId);
    if (newlyAdded) {
      setEmptyLaunchHostId(null);
      setProjectId(newlyAdded.id);
    }
  }, [emptyLaunchHostId, activeHosts, realProjects]);
  const emptyLaunchHost = useMemo(
    () => (emptyLaunchHostId ? (activeHosts.find((h) => h.id === emptyLaunchHostId) ?? null) : null),
    [emptyLaunchHostId, activeHosts],
  );
  const projectHostIdsForRepo = useMemo<ReadonlySet<string> | null>(() => {
    if (!selectedProject) return null;
    const slug = canonicalRepoSlugForWorkflow(selectedProject);
    if (!slug) return null;
    const set = new Set<string>();
    for (const p of realProjects) {
      if (canonicalRepoSlugForWorkflow(p) === slug) {
        set.add(p.hostId);
      }
    }
    return set;
  }, [realProjects, selectedProject]);
  const targetHostId =
    emptyLaunchHostId ??
    selectedProject?.hostId ??
    hosts.find((h) => h.online && !h.revokedAt)?.id ??
    null;
  const targetHost = targetHostId ? (hostById.get(targetHostId) ?? null) : null;
  const sortedProjectOptions = useMemo<StudioSelectOption[]>(() => {
    const ordered = [...realProjects].sort((a, b) => {
      const aOnTarget = targetHostId && a.hostId === targetHostId ? 1 : 0;
      const bOnTarget = targetHostId && b.hostId === targetHostId ? 1 : 0;
      if (aOnTarget !== bOnTarget) return bOnTarget - aOnTarget;
      return 0;
    });
    return ordered.map((p) => {
      const h = hostById.get(p.hostId);
      const statusSuffix = h ? ` · ${h.name} (${h.online ? '在线' : '离线'})` : '';
      return { value: p.id, label: `${p.name}${statusSuffix}` };
    });
  }, [realProjects, targetHostId, hostById]);
  const hostOffline = Boolean(targetHost && !targetHost.online);
  const hostNeedsMcpUpgrade =
    Boolean(targetHost?.online) &&
    Array.isArray(targetHost?.capabilities) &&
    !targetHost!.capabilities!.includes('mcp.inject');

  const launchSteps = useMemo(
    () =>
      buildEffectiveLaunchSteps(
        activeWf,
        useTeamBindings,
        rolesDraft,
        modelCatalogs,
        targetHostId,
        channelById,
        { ignorePinned: ignoreSavedPinned },
      ).map((step, idx) => ({ ...step, ...stepEdits[idx] })),
    [activeWf, useTeamBindings, rolesDraft, modelCatalogs, targetHostId, channelById, ignoreSavedPinned, stepEdits],
  );

  // Sync default isolation mode & maxLoops when switching workflow template
  useEffect(() => {
    if (!activeWf) return;
    if (!isolationTouched) {
      const allReadOnly =
        activeWf.steps.length > 0 && activeWf.steps.every((s) => s.permissionLevel === 'read_only');
      setIsolationMode(allReadOnly ? 'main_dir' : 'worktree');
    }
  }, [activeWf?.id]);

  const hasLoopStep = useMemo(
    () => launchSteps.some((s) => typeof s.loopBackToStep === 'number'),
    [launchSteps],
  );
  const stepQuotaStates = useMemo(
    () => launchSteps.map((s) => evaluateStepQuotaState(s, targetHost, quotas, channelById, hostById)),
    [launchSteps, targetHost, quotas, channelById, hostById],
  );
  const stepIssues = useMemo(
    () =>
      launchSteps.map((s) =>
        getStepReadinessIssue(s, targetHost, channelById, {
          quotas,
          autoSwitch,
          modelCatalogs,
          enabledChannels,
          rolesDraft,
          hostById,
          hosts: activeHosts,
          checkCrossHostProject: true,
          selectedProject,
          realProjects,
        }),
      ),
    [
      launchSteps,
      targetHost,
      channelById,
      quotas,
      autoSwitch,
      modelCatalogs,
      enabledChannels,
      rolesDraft,
      hostById,
      activeHosts,
      selectedProject,
      realProjects,
    ],
  );
  const blockingStepIssues = useMemo(
    () =>
      stepIssues
        .map((issue, idx) => (issue?.severity === 'error' ? { idx, step: launchSteps[idx], issue } : null))
        .filter((x): x is { idx: number; step: WorkflowStepDef; issue: StepReadinessIssue } => Boolean(x)),
    [stepIssues, launchSteps],
  );
  const isLibraryView = activeView === 'library';
  const roleQuotaStates = useMemo(
    () =>
      rolesDraft.map((rb) =>
        isLibraryView && activeHosts.length > 1 && !rb.channelId && !rb.hostId
          ? {
              status: 'healthy' as const,
              exhausted: false,
              warning: false,
              autoSwitchAllowed: true,
              badgeText: null,
              reason: null,
              resetText: null,
            }
          : evaluateStepQuotaState(rb, targetHost, quotas, channelById, hostById),
      ),
    [rolesDraft, isLibraryView, activeHosts.length, targetHost, quotas, channelById, hostById],
  );
  const checkOrchCrossHost = activeView === 'launch' && launchMode === 'orchestrator';
  const roleIssues = useMemo(
    () =>
      rolesDraft.map((rb) =>
        getStepReadinessIssue(rb, targetHost, channelById, {
          quotas,
          autoSwitch,
          modelCatalogs,
          enabledChannels,
          rolesDraft,
          hostById,
          hosts: activeHosts,
          templateOnly: isLibraryView,
          checkCrossHostProject: checkOrchCrossHost && (rb.role === 'orchestrator' || isHarnessInstalledOnHost(targetHost, rb.harness)),
          selectedProject,
          realProjects,
        }),
      ),
    [
      rolesDraft,
      targetHost,
      channelById,
      quotas,
      autoSwitch,
      modelCatalogs,
      enabledChannels,
      hostById,
      activeHosts,
      isLibraryView,
      checkOrchCrossHost,
      selectedProject,
      realProjects,
    ],
  );
  const orchestratorRoleIdx = useMemo(() => {
    let idx = -1;
    rolesDraft.forEach((r, i) => {
      if (r.role === 'orchestrator') idx = i;
    });
    return idx >= 0 ? idx : 0;
  }, [rolesDraft]);
  const orchestratorIssue = rolesDraft.length > 0 ? (roleIssues[orchestratorRoleIdx] ?? null) : null;
  const activeRuns = useMemo(
    () => runs.filter((r) => r.status === 'running' || r.status === 'queued' || r.status === 'paused'),
    [runs],
  );

  function applySelectWorkflowForLaunch(wfId: string) {
    setSelectedWfId(wfId);
    setStepEdits({});
    setIgnoreSavedPinned(false);
    setStepOrchSavedMsg(null);
    setPendingScenarioWfId(null);
    setIsolationTouched(false);
    setExpandedStepIdx(null);
    setFormError(null);
  }

  function selectWorkflowForLaunch(wfId: string) {
    if (wfId === activeWf?.id) return;
    if (stepsCustomized) {
      setPendingScenarioWfId(wfId);
      return;
    }
    applySelectWorkflowForLaunch(wfId);
  }

  function updateLaunchStep(idx: number, patch: LaunchStepEdit) {
    setStepOrchSavedMsg(null);
    setFormError(null);
    const cur = launchSteps[idx];
    if (!cur) return;
    const changes = Object.fromEntries(
      Object.entries(patch).filter(([key, value]) => cur[key as keyof LaunchStepEdit] !== value),
    );
    if (Object.keys(changes).length) {
      setStepEdits((prev) => ({ ...prev, [idx]: { ...prev[idx], ...changes } }));
    }
  }

  function resetLaunchStepsToPreset() {
    if (teamLock.current) return;
    setStepEdits({});
    setIgnoreSavedPinned(false);
    setStepOrchSavedMsg(null);
    setPendingScenarioWfId(null);
    setExpandedStepIdx(null);
    setFormError(null);
  }

  function buildUpdatedTeamRolesFromLaunchSteps(baseRolesInput: readonly RoleBindingItem[]): RoleBindingItem[] {
    const editedIndices = new Set(Object.keys(stepEdits).map((k) => Number(k)));
    const baseRoles: RoleBindingItem[] = baseRolesInput.map((r) => ({
      ...r,
      fallbacks: [...(r.fallbacks ?? [])],
    }));
    return baseRoles.map((rb) => {
      const matchingIndices = launchSteps
        .map((s, idx) => (s.role === rb.role ? idx : -1))
        .filter((idx) => idx >= 0);
      if (matchingIndices.length === 0) return rb;
      const preferredIdx =
        [...matchingIndices].reverse().find((idx) => editedIndices.has(idx)) ??
        matchingIndices[0]!;
      const matchedStep = launchSteps[preferredIdx];
      if (!matchedStep) return rb;
      return {
        ...rb,
        ...(matchedStep.channelId
          ? { hostId: null }
          : matchedStep.hostId
            ? { hostId: matchedStep.hostId }
            : { hostId: null }),
        harness: matchedStep.harness,
        channelId: matchedStep.channelId ?? null,
        model: matchedStep.model,
        effort: matchedStep.effort || rb.effort || 'high',
        permissionLevel: matchedStep.permissionLevel || rb.permissionLevel,
        fallbacks: Array.isArray(matchedStep.fallbacks)
          ? matchedStep.fallbacks.map((f) => ({ ...f }))
          : [...(rb.fallbacks ?? [])],
      };
    });
  }

  function buildCleanPersistedLaunchSteps(): { steps: WorkflowStepDef[] | null; error: string | null } {
    if (launchSteps.length === 0) {
      return { steps: null, error: '当前流水线至少需要 1 个步骤' };
    }
    for (let i = 0; i < launchSteps.length; i++) {
      const s = launchSteps[i]!;
      if (!s.name.trim()) {
        return { steps: null, error: `步骤 ${String(i + 1).padStart(2, '0')} 缺少步骤名称` };
      }
      if (!s.promptTemplate.trim()) {
        return { steps: null, error: `步骤 ${String(i + 1).padStart(2, '0')}「${s.name}」缺少 Prompt 模板` };
      }
      if (s.channelId?.trim() && !s.model?.trim()) {
        return { steps: null, error: `步骤 ${String(i + 1).padStart(2, '0')}「${s.name}」尚未选择模型` };
      }
    }
    const cleanSteps: WorkflowStepDef[] = launchSteps.map((s) => ({
      name: s.name.trim(),
      ...(s.role ? { role: s.role } : {}),
      ...(!s.channelId?.trim() && s.hostId?.trim() ? { hostId: s.hostId.trim() } : {}),
      harness: s.harness,
      channelId: s.channelId?.trim() ? s.channelId.trim() : null,
      model: (s.model ?? '').trim(),
      effort: s.effort || 'high',
      permissionLevel: s.permissionLevel,
      promptTemplate: s.promptTemplate.trim(),
      ...(s.outputArtifact?.trim() ? { outputArtifact: s.outputArtifact.trim() } : {}),
      ...(s.reviewGate ? { reviewGate: true } : {}),
      ...(typeof s.loopBackToStep === 'number'
        ? { loopBackToStep: s.loopBackToStep, maxLoops: s.maxLoops === undefined ? 3 : s.maxLoops }
        : {}),
      fallbacks: Array.isArray(s.fallbacks) ? s.fallbacks.map((f) => ({ ...f })) : [],
      pinnedExecutor: true,
    }));
    return { steps: cleanSteps, error: null };
  }

  async function handleSaveLaunchStepOrchestration(afterSaveSwitchToWfId?: string) {
    if (!activeWf || savingStepOrch || teamLock.current) return;
    const { steps: cleanSteps, error: validationErr } = buildCleanPersistedLaunchSteps();
    if (validationErr || !cleanSteps) {
      setError(validationErr ?? '步骤配置校验未通过');
      return;
    }
    setSavingStepOrch(true);
    setError(null);
    setFormError(null);
    try {
      const updated = await workflowsApi.saveSteps(activeWf.id, { steps: cleanSteps });
      setItems((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
      setStepEdits({});
      setIgnoreSavedPinned(false);
      setPendingScenarioWfId(null);
      setStepOrchSavedMsg('已保存');
      setNotice(`已保存「${updated.name}」的步骤模型编排配置`);
      if (afterSaveSwitchToWfId && afterSaveSwitchToWfId !== updated.id) {
        applySelectWorkflowForLaunch(afterSaveSwitchToWfId);
      }
    } catch (err) {
      setError(formatUiError(err, '保存步骤模型编排失败'));
    } finally {
      setSavingStepOrch(false);
    }
  }

  async function handleResetSavedStepOrchestration() {
    if (!activeWf || resettingStepOrch || teamLock.current) return;
    setResettingStepOrch(true);
    setError(null);
    setFormError(null);
    try {
      const updated = await workflowsApi.resetSteps(activeWf.id);
      setItems((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
      setStepEdits({});
      setIgnoreSavedPinned(false);
      setStepOrchSavedMsg(null);
      setNotice(`已将「${updated.name}」恢复为模板默认绑定`);
    } catch (err) {
      setError(formatUiError(err, '恢复模板默认编排失败'));
    } finally {
      setResettingStepOrch(false);
    }
  }

  async function handleSyncStepsToActiveTeam() {
    if (!activeTeam || syncingStepsToTeam || teamLock.current || conflict) return;
    const updatedRoles = buildUpdatedTeamRolesFromLaunchSteps(rolesDraft);
    for (const rb of updatedRoles) {
      if (!rb.model?.trim()) {
        setError(`角色「${rb.label || rb.role}」尚未选择模型，无法同步到团队预设`);
        return;
      }
    }
    const roleExecByKey = new Map<string, string>();
    let hasRoleStepDivergence = false;
    for (const s of launchSteps) {
      if (!s.role) continue;
      const sig = `${s.hostId ?? ''}::${s.harness}::${s.channelId ?? ''}::${s.model}::${s.effort}`;
      const prev = roleExecByKey.get(s.role);
      if (prev !== undefined && prev !== sig) {
        hasRoleStepDivergence = true;
      } else {
        roleExecByKey.set(s.role, sig);
      }
    }
    setSyncingStepsToTeam(true);
    setError(null);
    setFormError(null);
    try {
      const updatedTeam = await teamsApi.update(activeTeam.id, {
        roles: updatedRoles,
        expectedUpdatedAt: roleDraft?.baseUpdatedAt ?? activeTeam.updatedAt,
      });
      teamRevision.current++;
      setTeamState((prev) => ({
        ...prev,
        templates: prev.templates.map((t) => (t.id === updatedTeam.id ? updatedTeam : t)),
        draft: null,
      }));
      if (activeWf && (hasRoleStepDivergence || hasSavedPinnedSteps)) {
        const { steps: cleanSteps } = buildCleanPersistedLaunchSteps();
        if (cleanSteps) {
          const updatedWf = await workflowsApi.saveSteps(activeWf.id, { steps: cleanSteps });
          setItems((prev) => prev.map((w) => (w.id === updatedWf.id ? updatedWf : w)));
        }
      }
      setUseTeamBindings(true);
      setStepEdits({});
      setIgnoreSavedPinned(false);
      setStepOrchSavedMsg('已同步');
      setNotice(`已将当前步骤角色配置同步保存至团队预设「${updatedTeam.name}」`);
    } catch (err) {
      setError(formatUiError(err, '同步至当前团队预设失败'));
    } finally {
      setSyncingStepsToTeam(false);
    }
  }

  useEffect(() => {
    const canSaveSteps =
      activeView === 'launch' && launchMode === 'pipeline' && stepsCustomized;
    const canSaveRoles =
      ((activeView === 'launch' && launchMode === 'orchestrator') ||
        (activeView === 'library' && librarySubtab === 'teams')) &&
      isRolesDirty;
    if (!canSaveSteps && !canSaveRoles) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (canSaveSteps && !savingStepOrch && !syncingStepsToTeam && !resettingStepOrch) {
          void handleSaveLaunchStepOrchestration();
        } else if (canSaveRoles && !teamBusy && !refreshing && !conflict) {
          void handleSaveTeamTemplate();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  function handleSelectLaunchHost(nextHostId: string) {
    setFormError(null);
    const curSlug = selectedProject ? canonicalRepoSlugForWorkflow(selectedProject) : '';
    const siblingProj =
      (curSlug
        ? realProjects.find(
            (p) => p.hostId === nextHostId && canonicalRepoSlugForWorkflow(p) === curSlug,
          )
        : undefined) ??
      realProjects.find((p) => p.hostId === nextHostId) ??
      null;
    if (siblingProj) {
      setEmptyLaunchHostId(null);
      setProjectId(siblingProj.id);
    } else {
      setEmptyLaunchHostId(nextHostId);
    }
  }

  function handleSwitchProjectForCrossHostTarget(target: {
    projectId: string;
    projectName: string;
    hostName: string;
  }) {
    setEmptyLaunchHostId(null);
    setProjectId(target.projectId);
    setFormError(null);
    setNotice(`已将目标项目切换至宿主机「${target.hostName}」上的「${target.projectName}」`);
  }

  function handleAutoFixStep(idx: number) {
    const issue = stepIssues[idx];
    if (issue?.recommendedFallback) {
      updateLaunchStep(idx, {
        hostId: null,
        harness: issue.recommendedFallback.harness,
        channelId: issue.recommendedFallback.channelId,
        model: issue.recommendedFallback.model,
        effort: issue.recommendedFallback.effort,
      });
      return;
    }
    const avail = pickAvailableBuiltinTarget(targetHost, modelCatalogs, quotas, channelById);
    if (!avail) {
      setFormError('当前宿主机未检测到已安装的可用 CLI，请切换目标项目或先在宿主机安装 CLI');
      return;
    }
    updateLaunchStep(idx, { ...avail, hostId: null });
  }

  function handleAutoFixRole(roleIdx: number) {
    const issue = roleIssues[roleIdx];
    if (issue?.recommendedFallback) {
      updateRoleField(roleIdx, {
        hostId: null,
        harness: issue.recommendedFallback.harness,
        channelId: issue.recommendedFallback.channelId,
        model: issue.recommendedFallback.model,
        effort: issue.recommendedFallback.effort,
      });
      return;
    }
    const avail = pickAvailableBuiltinTarget(targetHost, modelCatalogs, quotas, channelById);
    if (!avail) {
      const msg = '当前宿主机未检测到已安装的可用 CLI，请切换目标项目或先在宿主机安装 CLI';
      if (activeView !== 'launch') {
        setError(msg);
      } else {
        setFormError(msg);
      }
      return;
    }
    updateRoleField(roleIdx, { ...avail, hostId: null });
  }

  async function runTeamAction(action: TeamAction, failure: string, operation: () => Promise<void>) {
    if (teamLock.current || refreshing) return;
    teamLock.current = true;
    setTeamBusy(true);
    setError(null);
    setNotice(null);
    teamSwitchConfirm.disarm();
    deleteTeamConfirm.disarm();
    const timer = window.setTimeout(() => setPendingAction(action), 150);
    try {
      await operation();
    } catch (err) {
      const teamWrite = action === 'save' || (action === 'launch' && !!roleDraft);
      if (action !== 'delete' && err instanceof ApiError && (
        (teamWrite && err.status === 404) || err.message.startsWith('TEAM_TEMPLATE_NOT_FOUND')
      )) {
        teamRevision.current++;
        setTeamState((prev) => reconcileTeams(
          { ...prev, draft: roleDraft },
          prev.templates.filter((t) => t.id !== selectedTeamId),
        ));
        if (!roleDraft) setError('该团队已被删除，请重新选择团队。');
      } else if (err instanceof ApiError && err.status === 409 && err.message === 'TEAM_TEMPLATE_VERSION_CONFLICT') {
        const latest = (err.body as { latest?: TeamTemplateItem } | null)?.latest;
        if (!roleDraft) setError('团队配置已更新，请查看最新配置后重试。');
        teamRevision.current++;
        setTeamState((prev) => {
          if (latest?.id !== selectedTeamId) {
            return prev.draft ? { ...prev, draft: { ...prev.draft, conflict: 'updated' } } : prev;
          }
          return reconcileTeams(prev, prev.templates.map((t) => t.id === selectedTeamId ? latest : t));
        });
      } else {
        setError(formatUiError(err, failure));
      }
    } finally {
      window.clearTimeout(timer);
      setPendingAction(null);
      setTeamBusy(false);
      teamLock.current = false;
    }
  }

  async function persistTeamRoles(team: TeamTemplateItem, force = false) {
    const { roles: cleanRoles, error: validationErr } = buildCleanTeamRolesPayload(rolesDraft);
    if (validationErr || !cleanRoles) {
      throw new Error(validationErr ?? '角色配置校验未通过');
    }
    const templateId = roleDraft?.templateId ?? team.id;
    const expectedUpdatedAt = force ? team.updatedAt : roleDraft?.baseUpdatedAt ?? team.updatedAt;
    const updated = await teamsApi.update(templateId, { roles: cleanRoles, expectedUpdatedAt });
    const effectiveRoles =
      Array.isArray(updated?.roles) && updated.roles.length > 0 ? updated.roles : cleanRoles;
    const mergedUpdated: TeamTemplateItem = {
      ...team,
      ...updated,
      roles: effectiveRoles,
    };
    teamRevision.current++;
    setTeamState((prev) => ({
      ...prev,
      templates: prev.templates.map((t) => (t.id === templateId ? mergedUpdated : t)),
      draft: null,
    }));
    return mergedUpdated;
  }

  async function handleLaunchOrchestratorSession() {
    if (launchBlocked || !activeTeam) return;
    setFormError(null);
    setError(null);
    setNotice(null);
    setLastStartedTaskId(null);

    if (!selectedProject || emptyLaunchHost) {
      setFormError(
        emptyLaunchHost
          ? `宿主机「${emptyLaunchHost.name}」尚未登记目标代码仓，请先点击「+ 新建项目」登记仓库`
          : '暂无已登记项目，请先点击「+ 新建项目」登记目标代码仓',
      );
      return;
    }
    if (hostOffline && targetHost) {
      setFormError(`目标项目所属宿主机「${targetHost.name}」当前离线，请等待宿主机上线或切换在线项目`);
      return;
    }
    if (orchestratorIssue?.severity === 'error') {
      setFormError(`总控「编排者」角色当前不可用：${orchestratorIssue.message}`);
      return;
    }

    const orchRole = rolesDraft[orchestratorRoleIdx] ?? null;
    const effectiveOrch =
      orchestratorIssue?.severity === 'warn' && orchestratorIssue.recommendedFallback
        ? orchestratorIssue.recommendedFallback
        : orchRole
          ? {
              harness: orchRole.harness,
              channelId: orchRole.channelId ?? null,
              model: orchRole.model,
              effort: orchRole.effort || 'high',
            }
          : null;

    const trimmedDesc = description.trim();
    const hasInitialPrompt = trimmedDesc.length > 0;
    const derivedTitle =
      title.trim() ||
      (hasInitialPrompt
        ? trimmedDesc
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => l.length > 0)
            ?.slice(0, 64)
        : '') ||
      '总控编排会话';
    const blueprintWf =
      orchestratorBlueprintWfId !== '__none__'
        ? (items.find((w) => w.id === orchestratorBlueprintWfId) ?? null)
        : null;

    if (roleDraft) {
      const { error: roleValidationErr } = buildCleanTeamRolesPayload(rolesDraft);
      if (roleValidationErr) {
        setFormError(roleValidationErr);
        return;
      }
    }

    await runTeamAction('launch', '创建总控沟通会话失败', async () => {
      if (roleDraft) await persistTeamRoles(activeTeam);
      const created = await tasksApi.create({
        projectId: selectedProject.id,
        title: derivedTitle,
        description: trimmedDesc,
        mode: isolationMode,
        ...(effectiveOrch
          ? {
              harness: effectiveOrch.harness,
              channelId: effectiveOrch.channelId ?? null,
              model: effectiveOrch.model,
              effort: effectiveOrch.effort,
            }
          : {}),
        permissionLevel: orchRole?.permissionLevel ?? 'auto_in_worktree',
        teamTemplateId: roleDraft?.templateId ?? activeTeam.id,
        role: 'orchestrator',
        autoSwitchEnabled: autoSwitch,
        safeReturnEnabled: safeReturn,
        asyncStart: true,
        ...(blueprintWf
          ? {
              workflowBlueprint: {
                id: blueprintWf.id,
                name: blueprintWf.name,
                steps: blueprintWf.steps.map((s) => ({ name: s.name, role: s.role })),
              },
            }
          : {}),
      });
      setLastStartedTaskId(created.id);
      setTitle('');
      setDescription('');
      setNotice(
        hasInitialPrompt
          ? `已启动总控沟通会话「${created.title}」（${created.id}），总控正在分析并准备方案`
          : `已创建总控沟通会话「${created.title}」（${created.id}），可直接发送首条消息开始对齐方案`,
      );
      if (onWorkflowStarted) {
        onWorkflowStarted(created.id, hasInitialPrompt ? autoJumpOnStart : true);
      }
      await refresh();
    });
  }

  async function handleSaveStepsAsNewTeam() {
    if (!activeWf || teamLock.current || savingStepOrch || resettingStepOrch || syncingStepsToTeam) return;
    const trimmed = saveAsTeamName.trim();
    if (!trimmed) {
      setError('请填写新团队预设名称');
      return;
    }
    const roleEdits = new Map<string, Partial<RoleBindingItem>>();
    launchSteps.forEach((step, idx) => {
      const { promptTemplate, maxLoops, ...fields } = stepEdits[idx] ?? {};
      if (step.role && rolesDraft.some((rb) => rb.role === step.role) && Object.keys(fields).length > 0) {
        const nextFields = { ...fields };
        if (nextFields.channelId) nextFields.hostId = null;
        roleEdits.set(step.role, { ...roleEdits.get(step.role), ...nextFields });
      }
    });
    const updatedRoles = rolesDraft.map((rb) => ({ ...rb, ...roleEdits.get(rb.role) }));
    for (const rb of updatedRoles) {
      if (!rb.model?.trim()) {
        setError(`角色「${rb.label || rb.role}」尚未选择模型，无法另存为团队预设`);
        return;
      }
    }
    await runTeamAction('saveAs', '另存为团队预设失败', async () => {
      const { created, selectCreated } = await createTeam(
        trimmed, updatedRoles, `基于工作流「${activeWf.name}」微调保存`, activeWf.id,
      );
      if (!selectCreated) {
        setNotice(`已另存为团队预设「${created.name}」`);
        return;
      }
      restoreSaveAsTeamFocusRef.current = false;
      setSaveAsTeamOpen(false);
      setSaveAsTeamName('');
      setUseTeamBindings(true);
      setIgnoreSavedPinned(false);
      // Drop only overrides represented by the new preset and unchanged since submission.
      setStepEdits((current) => {
        const remaining: Record<number, LaunchStepEdit> = {};
        for (const [key, edit] of Object.entries(current)) {
          const idx = Number(key);
          const role = launchSteps[idx]?.role;
          const submitted = role ? roleEdits.get(role) : undefined;
          const fields = Object.entries(edit).filter(([field, value]) =>
            !submitted
            || !Object.hasOwn(submitted, field)
            || value !== submitted[field as keyof RoleBindingItem]
            || value !== stepEdits[idx]?.[field as keyof LaunchStepEdit],
          );
          if (fields.length) remaining[idx] = Object.fromEntries(fields);
        }
        return remaining;
      });
      setNotice(`已另存为团队预设「${created.name}」并设为当前套用预设`);
    });
  }

  async function handleRunWorkflow() {
    if (!activeWf || launchBlocked) return;
    setFormError(null);
    setError(null);
    setNotice(null);
    setLastStartedTaskId(null);

    if (!selectedProject || emptyLaunchHost) {
      setFormError(
        emptyLaunchHost
          ? `宿主机「${emptyLaunchHost.name}」尚未登记目标代码仓，请先点击「+ 新建项目」登记仓库`
          : '暂无已登记项目，请先点击「+ 新建项目」登记目标代码仓',
      );
      return;
    }
    if (hostOffline && targetHost) {
      setFormError(`目标项目所属宿主机「${targetHost.name}」当前离线，请等待宿主机上线或切换在线项目`);
      return;
    }
    if (blockingStepIssues.length > 0) {
      const first = blockingStepIssues[0]!;
      setFormError(`步骤 ${String(first.idx + 1).padStart(2, '0')}「${first.step.name}」不可用：${first.issue.message}`);
      return;
    }
    if (!description.trim() && !title.trim()) {
      setFormError('请填写任务目标后再启动工作流');
      goalTextareaRef.current?.focus();
      return;
    }

    const derivedTitle =
      title.trim() ||
      description
        .trim()
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0)
        ?.slice(0, 64) ||
      `${activeWf.name} 任务`;
    const derivedDesc = description.trim() || title.trim();
    const effectiveStepsPayload = launchSteps.map(step =>
      typeof step.loopBackToStep === 'number' && step.maxLoops === undefined
        ? { ...step, maxLoops: 3 }
        : step,
    );
    const loopEdges = effectiveStepsPayload.filter(step => typeof step.loopBackToStep === 'number');

    await runTeamAction('launch', '启动工作流失败', async () => {
      if (useTeamBindings && roleDraft) {
        // Pipeline steps are overrides. Check the source template without publishing the draft.
        const { items } = await teamsApi.list();
        const next = reconcileTeams(teamState, items);
        if (next.draft?.conflict) {
          setTeamState(next);
          return;
        }
      }
      const res = await workflowsApi.run(activeWf.id, {
        projectId: selectedProject.id,
        title: derivedTitle,
        description: derivedDesc,
        teamTemplateId: useTeamBindings && activeTeam ? activeTeam.id : null,
        mode: isolationMode,
        ...(loopEdges.length === 1 ? { maxLoops: loopEdges[0]!.maxLoops } : {}),
        stepsOverride: effectiveStepsPayload,
        autoSwitchEnabled: autoSwitch,
        safeReturnEnabled: safeReturn,
      });
      setLastStartedTaskId(res.taskId);
      setTitle('');
      setDescription('');
      setNotice(
        `已启动工作流「${activeWf.name}」（任务 ${res.taskId}，${isolationMode === 'main_dir' ? '当前目录原地执行' : 'Worktree 独立分支'}）`,
      );
      if (onWorkflowStarted) {
        onWorkflowStarted(res.taskId, autoJumpOnStart);
      }
      await refresh();
    });
  }

  async function handleCancelRun(runId: string) {
    setCancellingRunId(runId);
    setError(null);
    try {
      await workflowsApi.cancelRun(runId);
      setNotice(`已终止工作流运行 ${runId}`);
      await refresh();
    } catch (err) {
      setError(formatUiError(err, '终止工作流失败'));
    } finally {
      setCancellingRunId(null);
    }
  }

  async function handleResumeRun(runId: string) {
    setResumingRunId(runId);
    setError(null);
    try {
      const res = await workflowsApi.resumeRun(runId, { autoSwitchEnabled: true });
      setNotice(`已继续运行工作流 ${runId}（步骤 ${res.stepIndex + 1} · ${res.harness}/${res.model}）`);
      await refresh();
    } catch (err) {
      setError(formatUiError(err, '继续运行工作流失败'));
    } finally {
      setResumingRunId(null);
    }
  }

  function canRetryRun(run: WorkflowRunItem) {
    const attempt = run.steps?.[run.steps.length - 1];
    return attempt?.verdict !== 'SAFETY_LIMIT' && attempt?.verdict !== 'MAX_LOOPS_REACHED';
  }

  function reviewAction(run: WorkflowRunItem, emphasizePrimary = false) {
    const step = run.steps?.[run.steps.length - 1];
    if (run.status !== 'paused' || step?.status !== 'paused' || !step.verdict || !REVIEW_REASONS[step.verdict]) {
      return null;
    }
    const approve = async () => {
      setResumingRunId(run.id);
      setError(null);
      try {
        await apiFetch(`/api/workflows/runs/${encodeURIComponent(run.id)}/approve`, {
          method: 'POST', body: JSON.stringify({ stepRunId: step.id }),
        });
        setNotice(`已人工放行「${step.stepName}」，工作流已完成`);
        await refresh();
      } catch (err) {
        setError(formatUiError(err, '人工放行失败'));
        await refresh();
      } finally {
        setResumingRunId(null);
      }
    };
    return (
      <Button
        type="button"
        size="sm"
        variant={emphasizePrimary ? 'primary' : 'default'}
        loading={resumingRunId === run.id}
        onClick={() => approveConfirm.trigger(step.id, () => void approve())}
      >
        {approveConfirm.armedKey === step.id ? '确认放行并结束？' : '人工放行'}
      </Button>
    );
  }

  function handleRerunFromHistory(run: WorkflowRunItem) {
    setEmptyLaunchHostId(null);
    if (items.some((w) => w.id === run.workflowId)) {
      selectWorkflowForLaunch(run.workflowId);
    }
    if (run.projectId && realProjects.some((p) => p.id === run.projectId)) {
      setProjectId(run.projectId);
    }
    if (run.taskTitle) {
      setTitle(run.taskTitle);
      setDescription(run.taskTitle);
    }
    setActiveView('launch');
    setNotice('已回填历史任务上下文，可确认步骤模型后直接重新运行');
  }

  // Team Library handlers
  function applyTeamSelection(id: string) {
    setTeamState((prev) => ({ ...prev, selectedId: id, draft: null }));
    setTeamSavedMsg(null);
    setFallbackDraft(null);
    setPendingOrchTeamSwitch(null);
    teamSwitchConfirm.disarm();
    deleteTeamConfirm.disarm();
  }

  function handleSelectTeam(id: string) {
    if (teamLock.current) return;
    if (id === '__none__') {
      teamSwitchConfirm.disarm();
      setStepOrchSavedMsg(null);
      setPendingScenarioWfId(null);
      setUseTeamBindings(false);
      setStepEdits({});
      setIgnoreSavedPinned(hasSavedPinnedSteps);
      return;
    }
    const found = teamTemplates.find((t) => t.id === id);
    if (!found) return;
    if (activeView === 'launch' && launchMode === 'orchestrator') {
      if (id === selectedTeamId) return;
      if (roleDraft) {
        setPendingOrchTeamSwitch(found);
        return;
      }
      applyTeamSelection(id);
      return;
    }
    const select = () => {
      if (id !== selectedTeamId) applyTeamSelection(id);
      else teamSwitchConfirm.disarm();
      if (activeView === 'launch' && launchMode === 'pipeline') {
        setUseTeamBindings(true);
        setStepEdits({});
        setStepOrchSavedMsg(null);
        setPendingScenarioWfId(null);
        setIgnoreSavedPinned(hasSavedPinnedSteps);
      }
    };
    if (roleDraft && id !== selectedTeamId) teamSwitchConfirm.trigger(id, select);
    else select();
  }

  function updateRoleField(idx: number, patch: Partial<RoleBindingItem>) {
    if (teamLock.current || !rolesDraft[idx]) return;
    const roles = rolesDraft.map((r, i) => (i === idx ? { ...r, ...patch } : r));
    if (serializeRolesForDiff(roles) === serializeRolesForDiff(rolesDraft)) return;
    teamSwitchConfirm.disarm();
    setTeamSavedMsg(null);
    setTeamState((prev) => {
      if (prev.selectedId !== selectedTeamId) return prev;
      if (
        activeTeam &&
        !roleDraft?.conflict &&
        serializeRolesForDiff(roles) === serializeRolesForDiff(activeTeam.roles)
      ) {
        return { ...prev, draft: null };
      }
      if (prev.draft) return { ...prev, draft: { ...prev.draft, roles } };
      if (!activeTeam) return prev;
      return {
        ...prev,
        draft: {
          templateId: activeTeam.id,
          baseUpdatedAt: activeTeam.updatedAt,
          name: activeTeam.name,
          roles,
          conflict: null,
        },
      };
    });
  }

  function removeRoleFallback(roleIdx: number, fbIdx: number) {
    updateRoleField(roleIdx, {
      fallbacks: (rolesDraft[roleIdx].fallbacks ?? []).filter((_, j) => j !== fbIdx),
    });
  }

  function openAddRoleFallback(rb: RoleBindingItem) {
    if (teamLock.current || !activeTeam) return;
    const fallbackH: HarnessKind = rb.harness === 'codex' ? 'claude' : 'codex';
    const cat = resolveHarnessModels(modelCatalogs, targetHostId, fallbackH);
    setFallbackDraft({
      templateId: activeTeam.id,
      role: rb.role,
      hostId: null,
      harness: fallbackH,
      channelId: null,
      model: cat.defaultModel,
      effort: cat.defaultEffort || 'high',
    });
  }

  function commitAddRoleFallback(role: StandardRole) {
    const fallbackDraft = activeFallbackDraft;
    if (teamLock.current || fallbackDraft?.role !== role) return;
    const roleIdx = rolesDraft.findIndex((r) => r.role === role);
    const rb = rolesDraft[roleIdx];
    if (!rb) return;
    if (!fallbackDraft.model.trim()) {
      setError('请先为备选执行器选择模型');
      return;
    }
    const normKey = (
      hId: string | null | undefined,
      h: string,
      cid: string | null | undefined,
      m: string,
    ) => {
      const c = cid?.trim() || '';
      const ho = c ? '' : (hId?.trim() || targetHostId || '');
      return `${ho}::${h}::${c}::${m.trim().toLowerCase()}`;
    };
    const targetKey = normKey(
      fallbackDraft.hostId,
      fallbackDraft.harness,
      fallbackDraft.channelId,
      fallbackDraft.model,
    );
    const primaryKey = normKey(rb.hostId, rb.harness, rb.channelId, rb.model);
    if (targetKey === primaryKey) {
      setError('备选执行器不能与当前主执行器完全相同');
      return;
    }
    const dup = (rb.fallbacks ?? []).some(
      (f) => normKey(f.hostId, f.harness, f.channelId, f.model) === targetKey,
    );
    if (dup) {
      setError('该备选执行器已在降级链中');
      return;
    }
    setError(null);
    updateRoleField(roleIdx, {
      fallbacks: [
        ...(rb.fallbacks ?? []),
        {
          ...(fallbackDraft.hostId && !fallbackDraft.channelId
            ? { hostId: fallbackDraft.hostId }
            : {}),
          harness: fallbackDraft.harness,
          channelId: fallbackDraft.channelId ?? null,
          model: fallbackDraft.model.trim(),
          effort: fallbackDraft.effort || 'high',
        },
      ],
    });
    setFallbackDraft(null);
  }

  function buildCleanTeamRolesPayload(sourceRoles: readonly RoleBindingItem[]): {
    roles: RoleBindingItem[] | null;
    error: string | null;
  } {
    if (sourceRoles.length === 0) {
      return { roles: null, error: '团队预设至少需要包含 1 个角色配置' };
    }
    for (const r of sourceRoles) {
      const roleName = r.label || ROLE_META[r.role]?.label || r.role;
      if (!r.model?.trim()) {
        return { roles: null, error: `角色「${roleName}」尚未选择模型，请先选择模型后再保存` };
      }
    }
    const cleanRoles: RoleBindingItem[] = sourceRoles.map((r) => {
      const cid = r.channelId?.trim() || null;
      const hid = cid ? null : (r.hostId?.trim() || null);
      return {
        role: r.role,
        label: (r.label || ROLE_META[r.role]?.label || r.role).trim(),
        ...(hid ? { hostId: hid } : { hostId: null }),
        harness: r.harness,
        channelId: cid,
        model: r.model.trim(),
        effort: r.effort || 'high',
        permissionLevel: r.permissionLevel,
        fallbacks: (r.fallbacks ?? []).map((f) => {
          const fCid = f.channelId?.trim() || null;
          const fHid = fCid ? null : (f.hostId?.trim() || null);
          return {
            ...(fHid ? { hostId: fHid } : {}),
            harness: f.harness,
            channelId: fCid,
            model: f.model.trim(),
            effort: f.effort || 'high',
          };
        }),
      };
    });
    return { roles: cleanRoles, error: null };
  }

  async function handleSaveTeamTemplate(
    force = false,
    afterSaveSwitchToTeam?: TeamTemplateItem | null,
  ) {
    if (!activeTeam || (conflict && !force)) return;
    const { error: validationErr } = buildCleanTeamRolesPayload(rolesDraft);
    if (validationErr) {
      setError(validationErr);
      return;
    }
    setFormError(null);
    setTeamSavedMsg(null);
    await runTeamAction('save', '保存团队模板失败', async () => {
      const mergedUpdated = await persistTeamRoles(activeTeam, force);
      setPendingOrchTeamSwitch(null);
      setNotice(`已更新团队模板「${mergedUpdated.name}」的 5 角色执行器与降级链配置`);
      setTeamSavedMsg('已保存');
      if (afterSaveSwitchToTeam && afterSaveSwitchToTeam.id !== mergedUpdated.id) {
        applyTeamSelection(afterSaveSwitchToTeam.id);
      }
    });
  }

  async function createTeam(name: string, roles: RoleBindingItem[], description: string, sourceWorkflowId?: string) {
    const created = await teamsApi.create({ slug: slugifyCustomName('team', name), name, description, roles });
    const { workflowId, teamId } = launchPresetScope.current;
    const selectCreated = teamId === selectedTeamId && (!sourceWorkflowId || workflowId === sourceWorkflowId);
    teamRevision.current++;
    setTeamState((prev) => {
      const templates = [created, ...prev.templates.filter((t) => t.id !== created.id)];
      return selectCreated && prev.selectedId === selectedTeamId
        ? { templates, selectedId: created.id, draft: null }
        : { ...prev, templates };
    });
    if (selectCreated) setTeamSavedMsg(null);
    return { created, selectCreated };
  }

  async function handleCreateTeamTemplate(fromConflict = false) {
    const trimmed = fromConflict ? `${teamName?.slice(0, 115)} · 副本` : newTeamName.trim();
    if (!trimmed) {
      setError('请填写新团队模板名称');
      return;
    }
    await runTeamAction('create', '创建团队模板失败', async () => {
      const { created } = await createTeam(trimmed, rolesDraft, `基于「${teamName}」创建`);
      if (!fromConflict) {
        setNewTeamOpen(false);
        setNewTeamName('');
      }
      setNotice(`已新建团队模板「${created.name}」`);
    });
  }

  async function handleReloadTeam() {
    await runTeamAction('reload', '加载最新配置失败', async () => {
      const { items } = await teamsApi.list();
      teamRevision.current++;
      setTeamState((prev) => reconcileTeams({ ...prev, draft: null }, items));
      setFallbackDraft(null);
      setStepEdits({});
      setIgnoreSavedPinned(false);
    });
  }

  async function handleDeleteTeamTemplate(tpl: TeamTemplateItem) {
    if (syncingStepsToTeam) return;
    await runTeamAction('delete', '删除团队模板失败', async () => {
      setDeletingTeamId(tpl.id);
      try {
        let deletedHere = true;
        try {
          await teamsApi.delete(tpl.id);
        } catch (err) {
          if (err instanceof ApiError && err.status === 409 && err.message === 'TEAM_TEMPLATE_IN_USE') {
            const body = err.body as { activeTaskCount?: number; activeTaskIds?: unknown } | null;
            const ids = Array.isArray(body?.activeTaskIds) ? body.activeTaskIds : [];
            const activeTaskIds = [...new Set(ids.filter((id): id is string => typeof id === 'string' && !!id.trim()))];
            setDeleteConflict({
              templateId: tpl.id,
              activeTaskCount: body?.activeTaskCount ?? activeTaskIds.length,
              activeTaskIds,
            });
            return;
          }
          if (!(err instanceof ApiError && err.status === 404)) throw err;
          deletedHere = false;
        }
        teamRevision.current++;
        setTeamState((prev) => reconcileTeams(
          { ...prev, draft: deletedHere && prev.draft?.templateId === tpl.id ? null : prev.draft },
          prev.templates.filter((t) => t.id !== tpl.id),
        ));
        setDeleteConflict((prev) => prev?.templateId === tpl.id ? null : prev);
        setFallbackDraft((prev) => prev?.templateId === tpl.id ? null : prev);
        if (launchPresetScope.current.teamId === tpl.id) setTeamSavedMsg(null);
        if (deletedHere) setNotice(`已删除团队模板「${tpl.name}」`);
        else setError(`团队模板「${tpl.name}」已被删除。`);
      } finally {
        setDeletingTeamId(null);
      }
    });
  }

  // Custom Workflow Builder handlers
  function openWorkflowEditorFromTemplate(wf: WorkflowItem | null, asClone: boolean) {
    const cloningCurrentLaunchWf =
      asClone &&
      activeView === 'launch' &&
      launchMode === 'pipeline' &&
      Boolean(wf && activeWf && wf.id === activeWf.id && launchSteps.length > 0);
    setActiveView('library');
    setLibrarySubtab('workflows');
    setWfEditorOpen(true);
    wfCancelConfirm.disarm();
    deleteStepConfirm.disarm();
    let initName = '';
    let initDesc = '';
    let initSteps: WorkflowStepDef[] = [];
    if (wf && !asClone && !wf.isBuiltin) {
      setEditingWfId(wf.id);
      initName = wf.name;
      initDesc = wf.description;
      initSteps = wf.steps.map((s) => ({
        ...s,
        ...(Array.isArray(s.fallbacks) ? { fallbacks: s.fallbacks.map((f) => ({ ...f })) } : {}),
      }));
    } else if (wf) {
      setEditingWfId(null);
      initName = `${wf.name}（副本）`;
      initDesc = wf.description;
      const sourceSteps = cloningCurrentLaunchWf ? launchSteps : wf.steps;
      initSteps = sourceSteps.map((s) => ({
        ...s,
        ...(Array.isArray(s.fallbacks) ? { fallbacks: s.fallbacks.map((f) => ({ ...f })) } : {}),
      }));
    } else {
      const fallback = pickAvailableBuiltinTarget(targetHost, modelCatalogs) ?? {
        harness: 'claude' as HarnessKind,
        channelId: null,
        model: 'opus',
        effort: 'high',
      };
      setEditingWfId(null);
      initName = '';
      initDesc = '';
      initSteps = [
        {
          name: '分析规划',
          role: 'orchestrator',
          harness: fallback.harness,
          channelId: fallback.channelId,
          model: fallback.model,
          effort: fallback.effort,
          permissionLevel: 'read_only',
          promptTemplate: '请分析任务「{{task_title}}」并输出实施计划：\n\n{{task_goal}}',
          outputArtifact: 'plan.md',
        },
        {
          name: '实施验证',
          role: 'implementer',
          harness: fallback.harness,
          channelId: fallback.channelId,
          model: fallback.model,
          effort: fallback.effort,
          permissionLevel: 'auto_in_worktree',
          promptTemplate: '请按以下方案完成代码与测试：\n\n{{plan}}',
        },
      ];
    }
    setWfDraftName(initName);
    setWfDraftDesc(initDesc);
    setWfDraftSteps(initSteps);
    setWfEditorInitialSnapshot(serializeWorkflowDraft(initName, initDesc, initSteps));
  }

  function updateDraftStep(idx: number, patch: Partial<WorkflowStepDef>) {
    setWfDraftSteps((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  }

  function addDraftStep() {
    const fallback = pickAvailableBuiltinTarget(targetHost, modelCatalogs) ?? {
      harness: 'codex' as HarnessKind,
      channelId: null,
      model: 'gpt-6.2-sol',
      effort: 'high',
    };
    setWfDraftSteps((prev) => [
      ...prev,
      {
        name: `步骤 ${prev.length + 1}`,
        role: 'implementer',
        harness: fallback.harness,
        channelId: fallback.channelId,
        model: fallback.model,
        effort: fallback.effort,
        permissionLevel: 'auto_in_worktree',
        promptTemplate: '请基于上下文继续推进任务「{{task_title}}」：\n\n{{task_goal}}',
      },
    ]);
  }

  function applyDraftOrder(next: WorkflowStepDef[]) {
    const mapped = remapWorkflowLoops(wfDraftSteps, next);
    const cleared = mapped.find((step, i) =>
      step.loopBackToStep === undefined && next[i]?.loopBackToStep !== undefined,
    );
    if (cleared) setError(`「${cleared.name}」的回跳目标已删除或移到后面，请重新选择目标。`);
    setWfDraftSteps(mapped);
  }

  function moveDraftStep(idx: number, dir: -1 | 1) {
    const nextIdx = idx + dir;
    if (nextIdx < 0 || nextIdx >= wfDraftSteps.length) return;
    deleteStepConfirm.disarm();
    const next = [...wfDraftSteps];
    const [item] = next.splice(idx, 1);
    next.splice(nextIdx, 0, item!);
    applyDraftOrder(next);
  }

  function removeDraftStep(idx: number) {
    if (wfDraftSteps.length <= 1) return;
    deleteStepConfirm.disarm();
    applyDraftOrder(wfDraftSteps.filter((_, i) => i !== idx));
  }

  async function handleSaveCustomWorkflow() {
    const nameTrim = wfDraftName.trim();
    if (!nameTrim) {
      setError('请填写工作流名称');
      return;
    }
    if (wfDraftSteps.length === 0) {
      setError('工作流至少需要 1 个步骤');
      return;
    }
    for (let i = 0; i < wfDraftSteps.length; i++) {
      const s = wfDraftSteps[i]!;
      if (!s.name.trim()) {
        setError(`第 ${i + 1} 步缺少名称`);
        return;
      }
      if (!s.promptTemplate.trim()) {
        setError(`步骤「${s.name}」缺少 Prompt 模板`);
        return;
      }
      if (typeof s.loopBackToStep === 'number' && (s.loopBackToStep < 0 || s.loopBackToStep >= i)) {
        setError(`步骤「${s.name}」的回跳目标必须指向更早的步骤`);
        return;
      }
    }
    setSavingWf(true);
    setError(null);
    try {
      const cleanSteps: WorkflowStepDef[] = wfDraftSteps.map((s) => ({
        name: s.name.trim(),
        ...(s.role ? { role: s.role } : {}),
        ...(!s.channelId && s.hostId?.trim() ? { hostId: s.hostId.trim() } : {}),
        harness: s.harness,
        ...(s.channelId ? { channelId: s.channelId } : { channelId: null }),
        model: s.model.trim(),
        effort: s.effort || 'high',
        permissionLevel: s.permissionLevel,
        promptTemplate: s.promptTemplate.trim(),
        ...(s.outputArtifact?.trim() ? { outputArtifact: s.outputArtifact.trim() } : {}),
        ...(s.reviewGate ? { reviewGate: true } : {}),
        ...(typeof s.loopBackToStep === 'number'
          ? { loopBackToStep: s.loopBackToStep, maxLoops: s.maxLoops === undefined ? 3 : s.maxLoops }
          : {}),
        fallbacks: Array.isArray(s.fallbacks) ? s.fallbacks.map((f) => ({ ...f })) : [],
        pinnedExecutor: true,
      }));

      if (editingWfId) {
        const updated = await workflowsApi.update(editingWfId, {
          name: nameTrim,
          description: wfDraftDesc.trim(),
          steps: cleanSteps,
        });
        setNotice(`已保存自定义工作流「${updated.name}」`);
        setSelectedWfId(updated.id);
      } else {
        const created = await workflowsApi.create({
          slug: slugifyCustomName('wf', nameTrim),
          name: nameTrim,
          description: wfDraftDesc.trim(),
          steps: cleanSteps,
        });
        setNotice(`已创建自定义工作流「${created.name}」`);
        setSelectedWfId(created.id);
      }
      setWfEditorOpen(false);
      setEditingWfId(null);
      setStepEdits({});
      setIgnoreSavedPinned(false);
      await refresh();
    } catch (err) {
      setError(formatUiError(err, '保存工作流失败'));
    } finally {
      setSavingWf(false);
    }
  }

  async function handleDeleteCustomWorkflow(wf: WorkflowItem) {
    if (deletingWfId) return;
    setDeletingWfId(wf.id);
    setError(null);
    try {
      await workflowsApi.delete(wf.id);
      setNotice(`已删除自定义工作流「${wf.name}」`);
      if (selectedWfId === wf.id) {
        setSelectedWfId('');
        setStepEdits({});
        setIgnoreSavedPinned(false);
      }
      await refresh();
    } catch (err) {
      setError(formatUiError(err, '删除工作流失败'));
    } finally {
      setDeletingWfId(null);
    }
  }

  const filteredRuns = useMemo(() => {
    const base =
      runFilter === 'active'
        ? runs.filter((r) => r.status === 'running' || r.status === 'queued' || r.status === 'paused')
        : runFilter === 'completed'
          ? runs.filter((r) => r.status === 'completed')
          : runFilter === 'ended_error'
            ? runs.filter((r) => r.status === 'failed' || r.status === 'cancelled')
            : runs;
    return sortWorkflowRunsForDisplay(base);
  }, [runs, runFilter]);
  const visibleRuns = showAllRuns ? filteredRuns : filteredRuns.slice(0, WORKFLOW_RUN_PAGE_SIZE);
  const selectedRun = useMemo(
    () => filteredRuns.find((r) => r.id === selectedRunId) ?? filteredRuns[0] ?? null,
    [filteredRuns, selectedRunId],
  );
  const runningRunsCount = useMemo(
    () => runs.filter((r) => r.status === 'running' || r.status === 'queued').length,
    [runs],
  );
  const pausedRunsCount = useMemo(
    () => runs.filter((r) => r.status === 'paused').length,
    [runs],
  );
  const completedRunsCount = useMemo(
    () => runs.filter((r) => r.status === 'completed').length,
    [runs],
  );
  const endedErrorRunsCount = useMemo(
    () => runs.filter((r) => r.status === 'failed' || r.status === 'cancelled').length,
    [runs],
  );

  const handleRunFilterKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const buttons = runFilterTabsRef.current
      ? Array.from(runFilterTabsRef.current.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      : [];
    if (buttons.length === 0) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    e.preventDefault();
    const nextIdx =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? buttons.length - 1
          : (idx + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[nextIdx]?.focus();
    buttons[nextIdx]?.click();
  };

  const handleLibrarySubtabKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const buttons = librarySubtabsRef.current
      ? Array.from(librarySubtabsRef.current.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      : [];
    if (buttons.length === 0) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    e.preventDefault();
    const nextIdx =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? buttons.length - 1
          : (idx + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[nextIdx]?.focus();
    buttons[nextIdx]?.click();
  };

  const handleLibraryTeamTabKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    const buttons = libraryTeamTabsRef.current
      ? Array.from(
          libraryTeamTabsRef.current.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)'),
        )
      : [];
    if (buttons.length === 0) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    e.preventDefault();
    const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
    const nextIdx =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? buttons.length - 1
          : (idx + delta + buttons.length) % buttons.length;
    buttons[nextIdx]?.focus();
    buttons[nextIdx]?.click();
  };

  const handleWorkflowNavKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const buttons = workflowNavTabsRef.current
      ? Array.from(workflowNavTabsRef.current.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      : [];
    if (buttons.length === 0) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    e.preventDefault();
    const nextIdx =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? buttons.length - 1
          : (idx + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[nextIdx]?.focus();
    buttons[nextIdx]?.click();
  };

  const renderScenarioCard = (wf: WorkflowItem) => {
    if (!activeWf) return null;
    const selected = wf.id === activeWf.id;
    const wfHasLoop = wf.steps.some((s) => typeof s.loopBackToStep === 'number');
    const wfReadOnly = wf.steps.length > 0 && wf.steps.every((s) => s.permissionLevel === 'read_only');
    const wfPinned = wf.steps.some((s) => s.pinnedExecutor);
    return (
      <button
        key={wf.id}
        type="button"
        role="tab"
        data-wf-id={wf.id}
        aria-selected={selected}
        className={`cc-wf-scenario-card${selected ? ' active' : ''}`}
        onClick={() => selectWorkflowForLaunch(wf.id)}
      >
        <div className="cc-wf-scenario-head">
          <span className="cc-wf-scenario-name" title={wf.name}>
            {wf.name}
          </span>
          {wf.isBuiltin ? <Badge tone="purple">内置</Badge> : <Badge tone="default">自定义</Badge>}
        </div>
        <div className="cc-wf-scenario-meta">
          <span>{wf.steps.length} 步</span>
          {wfHasLoop && <span>· 审查修复循环</span>}
          {wfReadOnly && <span>· 纯只读原地</span>}
          {wfPinned && <span>· 已存编排</span>}
        </div>
      </button>
    );
  };

  return (
    <div className="cc-wf-shell cc-wfs-root">
      <ConfirmModal
        open={pendingOpenTaskId !== null}
        title="离开工作流并打开任务？"
        description="当前有未保存的工作流或团队草稿。打开任务将放弃这些修改。"
        confirmLabel="放弃草稿并打开任务"
        cancelLabel="继续编辑"
        busy={teamBusy}
        onCancel={() => setPendingOpenTaskId(null)}
        onConfirm={() => {
          if (!pendingOpenTaskId || teamLock.current) return;
          setPendingOpenTaskId(null);
          onOpenTask(pendingOpenTaskId);
        }}
      />
      {/* Top Studio Header & 3-View Navigation */}
      <div className="cc-wf-topbar">
        <div className="cc-wf-heading">
          <h1 className="cc-wf-title">多 Agent 工作流与总控编排</h1>
        </div>
        <div className="cc-wf-top-actions">
          <div
            ref={workflowNavTabsRef}
            className="v3-segmented"
            role="tablist"
            aria-label="工作流分区导航"
            onKeyDown={handleWorkflowNavKeyDown}
          >
            <button
              type="button"
              role="tab"
              tabIndex={activeView === 'launch' ? 0 : -1}
              aria-selected={activeView === 'launch'}
              className={activeView === 'launch' ? 'active' : ''}
              onClick={() => setActiveView('launch')}
            >
              <PlayIcon size={12} />
              <span>启动流水线</span>
            </button>
            <button
              type="button"
              role="tab"
              tabIndex={activeView === 'runs' ? 0 : -1}
              aria-selected={activeView === 'runs'}
              className={activeView === 'runs' ? 'active' : ''}
              onClick={() => setActiveView('runs')}
            >
              <ClockIcon size={12} />
              <span>
                执行记录 ({activeRuns.length > 0 ? `${activeRuns.length} 运行中 / ` : ''}
                {runs.length})
              </span>
            </button>
            <button
              type="button"
              role="tab"
              tabIndex={activeView === 'library' ? 0 : -1}
              aria-selected={activeView === 'library'}
              className={activeView === 'library' ? 'active' : ''}
              onClick={() => setActiveView('library')}
            >
              <SlidersIcon size={12} />
              <span>团队与流水线库{isRolesDirty ? ' · 未保存' : ''}</span>
            </button>
          </div>
          {onRefreshModels && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={modelsRefreshing}
              onClick={() => void onRefreshModels(targetHostId)}
              title="从宿主机刷新实时可选模型目录"
            >
              <RefreshIcon size={12} className={modelsRefreshing ? 'v3-spin-icon' : ''} />
              {modelsRefreshing ? '刷新模型…' : '刷新模型'}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            disabled={refreshing || initialLoading || teamBusy}
            onClick={() => void refresh()}
          >
            <RefreshIcon size={12} className={refreshing ? 'v3-spin-icon' : ''} />
            {refreshing ? '刷新中…' : '刷新列表'}
          </Button>
        </div>
      </div>

      {/* Global Alerts */}
      {activeDeleteConflict && activeTeam && (
        <Banner tone="amber" className="cc-wf-team-recovery">
          <strong>
            团队「{activeTeam.name}」仍有
            {activeDeleteConflict.activeTaskCount > 0 ? ` ${activeDeleteConflict.activeTaskCount} 个` : ''}未结束的任务，暂时无法删除。
            请先结束或归档相关任务，再重试删除。
          </strong>
          <div className="cc-wf-team-actions">
            {activeDeleteConflict.activeTaskIds.map((taskId) => (
              <Button key={taskId} type="button" size="sm" disabled={teamBusy}
                onClick={() => requestOpenWorkflowTask(taskId)}>
                打开任务 {taskId}
              </Button>
            ))}
            <Button type="button" size="sm" variant="danger" disabled={teamBusy || refreshing || syncingStepsToTeam}
              loading={deletingTeamId === activeTeam.id && pendingAction === 'delete'} loadingLabel="删除中…"
              onClick={() => void handleDeleteTeamTemplate(activeTeam)}>
              重试删除团队
            </Button>
          </div>
        </Banner>
      )}
      {conflict && (
        <Banner tone="amber" className="cc-wf-team-recovery">
          <strong>团队「{teamName}」已被{conflict === 'deleted' ? '删除' : '其他人更新'}，当前角色草稿已保留。</strong>
          <div className="cc-wf-team-actions">
            <Button size="sm" variant="primary" disabled={teamBusy} loading={pendingAction === 'create'}
              loadingLabel="另存中…" onClick={() => void handleCreateTeamTemplate(true)}>
              另存为新团队
            </Button>
            {conflict === 'updated' && activeTeam && (
              <Button size="sm" disabled={teamBusy} loading={pendingAction === 'save'}
                loadingLabel="保存中…" onClick={() => void handleSaveTeamTemplate(true)}>
                强制覆盖保存
              </Button>
            )}
            <Button size="sm" disabled={teamBusy} loading={pendingAction === 'reload'}
              loadingLabel="加载中…" onClick={() => void handleReloadTeam()}>
              {conflict === 'deleted' ? '放弃草稿并加载默认团队' : '加载最新配置并放弃草稿'}
            </Button>
          </div>
        </Banner>
      )}
      {activeView === 'launch' && launchMode === 'pipeline' && pendingTeam && roleDraft && (
        <Banner tone="amber" className="cc-wf-team-recovery">
          <div className="cc-wf-team-actions">
            <Button size="sm" variant="danger" onClick={() => handleSelectTeam(pendingTeam.id)}>
              确认放弃修改并切至 {pendingTeam.name}？
            </Button>
            <Button size="sm" onClick={teamSwitchConfirm.disarm}>取消</Button>
          </div>
        </Banner>
      )}
      {error && !(!activeWf && loadFailed) && (
        <Banner tone="error" onDismiss={() => setError(null)}>
          {error}
        </Banner>
      )}
      {notice && (
        <Banner
          tone="green"
          onDismiss={() => {
            setNotice(null);
            setLastStartedTaskId(null);
          }}
          action={
            lastStartedTaskId ? (
              <Button type="button" size="sm" variant="primary" disabled={teamBusy} onClick={() => requestOpenWorkflowTask(lastStartedTaskId)}>
                查看任务 →
              </Button>
            ) : undefined
          }
        >
          {notice}
        </Banner>
      )}
      {hostNeedsMcpUpgrade && targetHost && (
        <Banner tone="amber">
          宿主机「{targetHost.name}」当前版本（v{targetHost.version}）尚未启用{' '}
          <code className="mono">mcp.inject</code> 自动注入，升级至 <code className="mono">cc-host v0.4.1+</code>{' '}
          后所有 CLI（Claude / Codex / Droid / Antigravity）将自动挂载 <code className="mono">cc_agent</code> MCP 编排与只读监督工具。
        </Banner>
      )}

      {/* Pinned Active Run Live Strip (visible on Launch view when workflows are actively running) */}
      {activeView === 'launch' && activeRuns.length > 0 && (
        <div className="cc-wf-active-strip" role="status" aria-label="运行中的工作流">
          {activeRuns.slice(0, 2).map((r) => {
            const wfName = r.workflowName || items.find((w) => w.id === r.workflowId)?.name || '工作流';
            const total = r.totalSteps || items.find((w) => w.id === r.workflowId)?.steps.length || 0;
            const armed = cancelRunConfirm.armedKey === r.id;
            return (
              <div key={r.id} className="cc-wf-active-strip-row">
                <div className="cc-wf-active-strip-meta">
                  <Badge tone={r.status === 'paused' ? 'amber' : 'blue'}>
                    {formatWorkflowRunStatusLabel(r)}
                  </Badge>
                  <strong className="cc-wf-active-strip-title">{r.taskTitle || wfName}</strong>
                  <span className="cc-wf-active-strip-sub">
                    {wfName} · 步骤 {r.currentStepIndex + 1}
                    {total > 0 ? `/${total}` : ''}
                    {r.loopCount > 0 ? ` · 第 ${r.loopCount} 轮修复` : ''}
                  </span>
                </div>
                <div className="cc-wf-active-strip-actions">
                  {reviewAction(r)}
                  {r.status === 'paused' && canRetryRun(r) && (
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      loading={resumingRunId === r.id}
                      loadingLabel="恢复中…"
                      onClick={() => void handleResumeRun(r.id)}
                    >
                      <PlayIcon size={11} />
                      继续运行
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="ghost" disabled={teamBusy} onClick={() => requestOpenWorkflowTask(r.taskId)}>
                    查看会话 →
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="danger"
                    loading={cancellingRunId === r.id}
                    loadingLabel="终止中…"
                    onClick={() => cancelRunConfirm.trigger(r.id, () => void handleCancelRun(r.id))}
                  >
                    <StopSquareIcon size={11} />
                    {armed ? '再次点击确认终止' : '终止工作流'}
                  </Button>
                </div>
              </div>
            );
          })}
          {activeRuns.length > 2 && (
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => {
                setRunFilter('active');
                setActiveView('runs');
              }}
            >
              查看全部 {activeRuns.length} 个运行中工作流 →
            </button>
          )}
        </div>
      )}

      {/* Initial Loading / Error / Empty States */}
      {initialLoading ? (
        <StatePanel
          variant="loading"
          title="正在加载工作流与团队预设…"
          description="读取场景流水线、执行记录与 5 角色绑定…"
        />
      ) : !activeWf && loadFailed ? (
        <StatePanel
          variant="error"
          title="加载工作流模板失败"
          description={error || '网络异常或服务暂不可用，请重试。'}
          actionLabel="重试加载"
          onAction={() => void refresh(true)}
        />
      ) : !activeWf ? (
        <StatePanel
          variant="empty"
          title="暂无可用工作流模板"
          description="云端尚未初始化工作流模板，请点击右上角「刷新列表」或新建一条自定义流水线。"
          actionLabel="新建自定义流水线"
          onAction={() => openWorkflowEditorFromTemplate(null, false)}
        />
      ) : activeView === 'launch' ? (
        /* ==================== VIEW 1: LAUNCH STUDIO ==================== */
        <div className="cc-wf-launch-stack">
          {activeHosts.length > 1 && (
            <div className="cc-wf-host-context-bar" data-testid="workflow-launch-host-bar">
              <div className="cc-wf-host-context-main">
                <span className="cc-wf-host-context-label">
                  <ServerIcon size={12} />
                  <span>本次运行落盘</span>
                </span>
                <div className="cc-new-harness-pills" role="group" aria-label="选择工作流运行落盘宿主机">
                  {activeHosts.map((h) => {
                    const active = targetHostId === h.id;
                    const osShort = formatHostOsShort(h.os);
                    return (
                      <button
                        key={h.id}
                        type="button"
                        className={`cc-new-harness-pill ${active ? 'active' : ''}`}
                        aria-pressed={active}
                        title={`${h.name} (${h.os}/${h.arch}) · ${h.online ? '在线' : '离线'}`}
                        onClick={() => handleSelectLaunchHost(h.id)}
                      >
                        <span className={`cc-dot ${h.online ? 'online' : 'offline'}`} />
                        <span>{h.name}</span>
                        {osShort && <span className="cc-new-host-os mono">{osShort}</span>}
                      </button>
                    );
                  })}
                </div>
                {emptyLaunchHost ? (
                  <span className="cc-wf-host-context-proj">
                    <span>该主机尚未登记项目</span>
                    {onOpenAddProject && (
                      <button
                        type="button"
                        className="cc-mini-btn"
                        onClick={() => onOpenAddProject(emptyLaunchHost.id)}
                      >
                        <PlusIcon size={11} />
                        <span>在 {emptyLaunchHost.name} 新建项目</span>
                      </button>
                    )}
                  </span>
                ) : selectedProject ? (
                  <span className="cc-wf-host-context-proj">
                    <FolderIcon size={11} />
                    <span>当前项目：</span>
                    <strong>{selectedProject.name}</strong>
                  </span>
                ) : null}
              </div>
              <span className="cc-wf-host-context-note">
                保存的步骤/角色模型全局通用，跨宿主机与项目自动复用
              </span>
            </div>
          )}

          {/* Plan B Split Launch Workbench: Left Sticky Launchpad + Right Wide Orchestration Stream */}
          <div className="cc-wfs-b-shell">
            <aside className="cc-wfs-b-launch" aria-label="任务起飞台">
              <div className="cc-wfs-launch-head">
                <h2 className="cc-wfs-launch-title">任务起飞台</h2>
                <p className="cc-wfs-launch-sub">选定模式与目标即可立即起飞，右侧同步微调模型编排</p>
              </div>

              {/* Mode Switcher: Pipeline vs Interactive Orchestrator Chat */}
              <div className="cc-wf-mode-switch" role="tablist" aria-label="选择多 Agent 协作模式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={launchMode === 'pipeline'}
                  className={`cc-wf-mode-card${launchMode === 'pipeline' ? ' active' : ''}`}
                  onClick={() => {
                    setLaunchMode('pipeline');
                    setFormError(null);
                  }}
                >
                  <div className="cc-wf-mode-head">
                    <span className="cc-wf-mode-title">全自动按步流水线</span>
                    <Badge tone="purple">无人值守</Badge>
                  </div>
                  <span className="cc-wf-mode-desc">
                    一次性下达任务目标，按「规划 → 实现 → 独立盲审 → 修复」固定工序自动接力跑完
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={launchMode === 'orchestrator'}
                  className={`cc-wf-mode-card${launchMode === 'orchestrator' ? ' active' : ''}`}
                  onClick={() => {
                    setLaunchMode('orchestrator');
                    setFormError(null);
                  }}
                >
                  <div className="cc-wf-mode-head">
                    <span className="cc-wf-mode-title">总控沟通会话（5 角色先聊再派单）</span>
                    <Badge tone="blue">对话统筹</Badge>
                  </div>
                  <span className="cc-wf-mode-desc">
                    生成「编排者」总控主会话，可留空直接进入对话框多轮沟通对齐方案，审批计划后再按 5 角色派单协同
                  </span>
                </button>
              </div>

              <div className="cc-wf-context-grid">
                <div className="cc-field">
                  <div className="cc-wf-label-row">
                    <span className="cc-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <FolderIcon size={12} />
                      <span>目标项目</span>
                    </span>
                    {onOpenAddProject && (
                      <button
                        type="button"
                        className="cc-mini-btn"
                        onClick={() => onOpenAddProject(targetHostId)}
                      >
                        <PlusIcon size={11} />
                        <span>新建项目</span>
                      </button>
                    )}
                  </div>
                  <StudioSelect
                    ariaLabel="选择目标项目"
                    value={emptyLaunchHost ? '' : (selectedProject?.id ?? '')}
                    onChange={(pid) => {
                      setEmptyLaunchHostId(null);
                      setProjectId(pid);
                      setFormError(null);
                    }}
                    placeholder={
                      emptyLaunchHost
                        ? `宿主机「${emptyLaunchHost.name}」暂无已登记项目`
                        : '暂无已登记项目（请先新建项目）'
                    }
                    options={sortedProjectOptions}
                  />
                </div>

                <div className="cc-field">
                  <span className="cc-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <GitForkIcon size={12} />
                    <span>执行隔离模式</span>
                  </span>
                  <StudioSelect
                    ariaLabel="选择执行隔离模式"
                    value={isolationMode}
                    onChange={(v) => {
                      setIsolationTouched(true);
                      setIsolationMode(v as 'worktree' | 'main_dir');
                    }}
                    options={[
                      { value: 'worktree', label: 'Worktree 独立分支（推荐，不污染主目录）' },
                      { value: 'main_dir', label: '当前目录原地执行（适合只读审查 / 非 Git 目录）' },
                    ]}
                  />
                </div>

                {launchMode === 'pipeline' &&
                  launchSteps.map(
                    (step, index) =>
                      typeof step.loopBackToStep === 'number' && (
                        <div key={index} className="cc-field" style={{ minWidth: 0 }}>
                          <span className="cc-label">
                            步骤 {index + 1} · {step.name} 循环上限
                          </span>
                          <StudioSelect
                            ariaLabel={loopEdgesLabel(launchSteps, index)}
                            value={step.maxLoops === null ? 'unlimited' : String(step.maxLoops ?? 3)}
                            onChange={(value) =>
                              updateLaunchStep(index, {
                                maxLoops: value === 'unlimited' ? null : Number(value),
                              })
                            }
                            options={loopOptions(step.maxLoops)}
                          />
                        </div>
                      ),
                  )}
              </div>

              {realProjects.length === 0 ? (
                <Banner
                  tone="amber"
                  action={
                    onOpenAddProject ? (
                      <Button type="button" size="sm" variant="default" onClick={() => onOpenAddProject(targetHostId)}>
                        + 新建项目
                      </Button>
                    ) : undefined
                  }
                >
                  {launchMode === 'orchestrator'
                    ? '当前尚无已登记的真实项目目录，请先登记至少一个项目后再创建总控编排会话。'
                    : '当前尚无已登记的真实项目目录（已自动排除临时自由对话工作区），请先登记至少一个项目后再启动多步工作流。'}
                </Banner>
              ) : emptyLaunchHost ? (
                <Banner
                  tone="amber"
                  action={
                    onOpenAddProject ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        onClick={() => onOpenAddProject(emptyLaunchHost.id)}
                      >
                        + 在 {emptyLaunchHost.name} 新建项目
                      </Button>
                    ) : undefined
                  }
                >
                  宿主机「{emptyLaunchHost.name}」尚未登记代码仓库，请先在该宿主机新建项目，或在上方切换其他已登记项目。
                </Banner>
              ) : null}

              {hostOffline && targetHost && (
                <Banner tone="error">
                  {launchMode === 'orchestrator'
                    ? `项目「${selectedProject?.name}」所属宿主机「${targetHost.name}」当前离线，请等待宿主机上线或切换在线宿主机上的项目。`
                    : `项目「${selectedProject?.name}」所属宿主机「${targetHost.name}」当前离线。为防止产生无法推进的僵尸工作流，请等待宿主机重连或切换至在线宿主机上的项目。`}
                </Banner>
              )}

              {launchMode === 'orchestrator' ? (
                <>
                  <label className="cc-field">
                    <span className="cc-label cc-wf-label-row">
                      <span>首条沟通指令（选填 · 留空则直接进入空白总控会话开聊）</span>
                      <span className="v3-kbd-only" style={{ color: 'var(--text-3)' }}>
                        {formatShortcutForOs('⌘⏎')} 快捷进入
                      </span>
                    </span>
                    <textarea
                      ref={goalTextareaRef}
                      className="cc-input"
                      aria-label="总控会话首条指令"
                      readOnly={teamBusy}
                      style={{ minHeight: 74, padding: 10, resize: 'vertical' }}
                      value={description}
                      onChange={(e) => {
                        setDescription(e.target.value);
                        if (formError) setFormError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !launchBlocked) {
                          e.preventDefault();
                          void handleLaunchOrchestratorSession();
                        }
                      }}
                      placeholder="可直接留空点击下方按钮进入总控对话窗口边聊边定；也可先写下初步需求，进入会话后总控将立即开始分析并提交拆解计划…"
                    />
                  </label>

                  <label className="cc-field">
                    <span className="cc-label">会话标题（选填 · 留空将在发送首条消息时自动命名）</span>
                    <input
                      className="cc-input"
                      aria-label="总控会话标题"
                      readOnly={teamBusy}
                      value={title}
                      onChange={(e) => {
                        setTitle(e.target.value);
                        if (formError) setFormError(null);
                      }}
                      placeholder="例如：支付模块架构升级总控"
                    />
                  </label>
                </>
              ) : (
                <>
                  <label className="cc-field">
                    <span className="cc-label cc-wf-label-row">
                      <span>
                        任务目标（必填 · 将注入 <code className="mono">{'{{task_goal}}'}</code>）
                      </span>
                      <span className="v3-kbd-only" style={{ color: 'var(--text-3)' }}>
                        {formatShortcutForOs('⌘⏎')} 快捷启动
                      </span>
                    </span>
                    <textarea
                      ref={goalTextareaRef}
                      className="cc-input"
                      aria-label="工作流任务目标"
                      readOnly={teamBusy}
                      style={{ minHeight: 76, padding: 10, resize: 'vertical' }}
                      value={description}
                      onChange={(e) => {
                        setDescription(e.target.value);
                        if (formError) setFormError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !launchBlocked) {
                          e.preventDefault();
                          void handleRunWorkflow();
                        }
                      }}
                      placeholder="详细描述需求背景、验收标准、需要关注的边界或限制条件…"
                    />
                  </label>

                  <label className="cc-field">
                    <span className="cc-label">任务标题（选填 · 留空自动提取任务目标首行）</span>
                    <input
                      className="cc-input"
                      aria-label="工作流任务标题"
                      readOnly={teamBusy}
                      value={title}
                      onChange={(e) => {
                        setTitle(e.target.value);
                        if (formError) setFormError(null);
                      }}
                      placeholder="例如：重构通知中心分页并补充边界单元测试"
                    />
                  </label>
                </>
              )}

              {formError && <FieldHint tone="error">{formError}</FieldHint>}

              <div className="cc-wf-launch-footer">
                <div className="cc-wf-policy-checks">
                  <label className="cc-wf-check-label">
                    <input type="checkbox" checked={autoSwitch} onChange={(e) => setAutoSwitch(e.target.checked)} />
                    <span>限流/故障自动切换执行器</span>
                  </label>
                  <label className="cc-wf-check-label">
                    <input type="checkbox" checked={safeReturn} onChange={(e) => setSafeReturn(e.target.checked)} />
                    <span>额度恢复后安全点切回</span>
                  </label>
                  {(launchMode === 'pipeline' || description.trim().length > 0) && (
                    <label className="cc-wf-check-label">
                      <input
                        type="checkbox"
                        checked={autoJumpOnStart}
                        onChange={(e) => setAutoJumpOnStart(e.target.checked)}
                      />
                      <span>启动后立即进入会话</span>
                    </label>
                  )}
                </div>

                <div className="cc-wf-launch-cta">
                  {launchMode === 'orchestrator' ? (
                    <>
                      {orchestratorIssue?.severity === 'error' && (
                        <span className="cc-wf-blocker-hint" role="alert">
                          总控「编排者」当前不可用，请切换备选或开启自动切换
                        </span>
                      )}
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        loading={pendingAction === 'launch'}
                        loadingLabel="正在创建…"
                        disabled={
                          launchBlocked ||
                          !activeTeam ||
                          realProjects.length === 0 ||
                          Boolean(emptyLaunchHost) ||
                          hostOffline ||
                          orchestratorIssue?.severity === 'error'
                        }
                        onClick={() => void handleLaunchOrchestratorSession()}
                      >
                        <PlayIcon size={12} />
                        {description.trim().length > 0 ? '启动总控沟通会话 →' : '创建并进入总控会话 →'}
                      </Button>
                    </>
                  ) : (
                    <>
                      {blockingStepIssues.length > 0 && (
                        <span className="cc-wf-blocker-hint" role="alert">
                          有 {blockingStepIssues.length} 个步骤存在渠道不可用或额度耗尽，请切换备选或开启自动切换
                        </span>
                      )}
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        loading={pendingAction === 'launch'}
                        loadingLabel="正在启动…"
                        disabled={
                          launchBlocked ||
                          realProjects.length === 0 ||
                          Boolean(emptyLaunchHost) ||
                          hostOffline ||
                          blockingStepIssues.length > 0
                        }
                        onClick={() => void handleRunWorkflow()}
                      >
                        <PlayIcon size={12} />
                        运行此工作流
                      </Button>
                    </>
                  )}
                </div>
              </div>
            </aside>

            <div className="cc-wfs-b-orch">
              {launchMode === 'orchestrator' ? (
            <>
              {/* Orchestrator Layer 1: Team Preset & Optional Workflow Blueprint */}
              <Card
                title="1. 选择 5 角色团队预设与参考工序"
                subtitle="总控「编排者」将直接与你对话，并按下方 5 角色分工调用 submit_plan / dispatch 统筹派单。"
                action={
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    {isRolesDirty && !conflict ? (
                      <>
                        <Badge tone="amber">已微调分工</Badge>
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          disabled={teamBusy || refreshing}
                          loading={pendingAction === 'save'}
                          loadingLabel="保存中…"
                          onClick={() => void handleSaveTeamTemplate()}
                        >
                          保存回团队模板
                        </Button>
                      </>
                    ) : teamSavedMsg ? (
                      <span style={{ fontSize: 12, color: 'var(--green)' }} role="status">
                        {teamSavedMsg}
                      </span>
                    ) : null}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setLibrarySubtab('teams');
                        setActiveView('library');
                      }}
                    >
                      管理团队预设库 →
                    </Button>
                  </div>
                }
              >
                <div className="cc-wf-context-grid">
                  <div ref={orchTeamSelectWrapRef} className="cc-field">
                    <span className="cc-label">5 角色团队预设</span>
                    <StudioSelect
                      ariaLabel="选择总控团队预设"
                      value={selectedTeamId}
                      placeholder={teamName ?? '暂无团队预设'}
                      disabled={teamBusy || !teamTemplates.length}
                      onChange={handleSelectTeam}
                      options={teamOptions}
                    />
                  </div>
                  <div className="cc-field">
                    <span className="cc-label">参考流水线工序（选填）</span>
                    <StudioSelect
                      ariaLabel="选择参考流水线工序"
                      value={orchestratorBlueprintWfId}
                      onChange={setOrchestratorBlueprintWfId}
                      options={[
                        { value: '__none__', label: '不限定固定工序（由总控与你沟通后自由拆解）' },
                        ...items.map((w) => ({
                          value: w.id,
                          label: `参考工序：${w.name} (${w.steps.length} 步)`,
                        })),
                      ]}
                    />
                  </div>
                </div>
                {pendingOrchTeamSwitch && (
                  <div
                    ref={orchSwitchConfirmRef}
                    className="cc-wf-orch-switch-confirm"
                    role="alert"
                    data-escape-trap="true"
                  >
                    <div className="cc-wf-step-alert-msg">
                      <AlertCircleIcon size={13} style={{ flexShrink: 0 }} />
                      <span>
                        当前 5 角色分工有未保存微调，切换至「{pendingOrchTeamSwitch.name}」前是否先保存？
                      </span>
                    </div>
                    <div className="cc-wf-step-alert-actions">
                      {!conflict && activeTeam && (
                        <Button
                          type="button"
                          size="sm"
                          variant="primary"
                          disabled={teamBusy || refreshing}
                          loading={pendingAction === 'save'}
                          loadingLabel="保存中…"
                          onClick={() => void handleSaveTeamTemplate(false, pendingOrchTeamSwitch)}
                        >
                          保存并切换
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="danger"
                        disabled={teamBusy}
                        onClick={() => {
                          const target = pendingOrchTeamSwitch;
                          setPendingOrchTeamSwitch(null);
                          applyTeamSelection(target.id);
                        }}
                      >
                        放弃微调并切换
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={teamBusy}
                        onClick={() => {
                          setPendingOrchTeamSwitch(null);
                          orchTeamSelectWrapRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
                        }}
                      >
                        取消
                      </Button>
                    </div>
                  </div>
                )}
              </Card>

              {/* Orchestrator Layer 2: 5-Role Model & Fallback Assignment */}
              <Card
                title="2. 总控与 5 角色分工配置（所见即所用）"
                subtitle="「编排者」即你将直接对话的总控主会话；其余角色供总控通过 MCP 按需派单，可直接点击右侧按钮持久化保存（支持 ⌘S / Ctrl+S）。"
                action={
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    {isRolesDirty ? (
                      <Badge tone="amber">未保存修改</Badge>
                    ) : teamSavedMsg ? (
                      <span style={{ fontSize: 12, color: 'var(--green)' }} role="status">
                        {teamSavedMsg}
                      </span>
                    ) : null}
                    {isRolesDirty && !conflict && activeTeam && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={teamBusy}
                        onClick={() => applyTeamSelection(activeTeam.id)}
                      >
                        放弃修改
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      loading={pendingAction === 'save'}
                      loadingLabel="保存中…"
                      disabled={!isRolesDirty || teamBusy || refreshing || Boolean(conflict)}
                      onClick={() => void handleSaveTeamTemplate()}
                      title={`将当前 5 角色订阅、模型与降级链保存至团队预设「${teamName ?? '默认编码团队'}」（${formatShortcutForOs('⌘S')}）`}
                    >
                      <CheckIcon size={12} />
                      保存 5 角色配置
                    </Button>
                  </div>
                }
              >
                <div className="cc-wf-team-grid" inert={teamBusy}>
                  {rolesDraft
                    .map((rb, origIdx) => ({ rb, origIdx }))
                    .sort((a, b) => (a.rb.role === 'orchestrator' ? -1 : b.rb.role === 'orchestrator' ? 1 : a.origIdx - b.origIdx))
                    .map(({ rb, origIdx }) => {
                      const meta = ROLE_META[rb.role];
                      const rIssue = roleIssues[origIdx];
                      const rQuota = roleQuotaStates[origIdx];
                      const isOrch = rb.role === 'orchestrator';
                      const roleCh = rb.channelId ? channelById.get(rb.channelId) ?? null : null;
                      const roleHost = !roleCh
                        ? (rb.hostId ? hostById.get(rb.hostId) ?? null : targetHost)
                        : null;
                      return (
                        <div
                          key={`${selectedTeamId}:${rb.role}`}
                          data-testid={`orchestrator-role-card-${rb.role}`}
                          className={`cc-wf-role-card${
                            rIssue?.severity === 'error'
                              ? ' is-error'
                              : rIssue?.severity === 'warn'
                                ? ' is-warn'
                                : ''
                          }`}
                        >
                          <div className="cc-wf-role-card-head">
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
                              <span
                                className={`cc-role-avatar ${meta.className}`}
                                aria-label={meta.label}
                                title={meta.label}
                              >
                                {meta.short}
                              </span>
                              <strong style={{ fontSize: 14, color: 'var(--ink)' }}>{rb.label || meta.label}</strong>
                              {isOrch && <Badge tone="blue">总控主会话</Badge>}
                              <HarnessBadge kind={rb.harness} />
                              {roleCh && <Badge tone="purple">{roleCh.name}</Badge>}
                              {!roleCh && rb.hostId && roleHost ? (
                                <Badge tone="blue">{roleHost.name}</Badge>
                              ) : !roleCh && activeHosts.length > 1 ? (
                                <Badge tone="default">自动跟随宿主机</Badge>
                              ) : null}
                              {rQuota?.exhausted ? (
                                <Badge tone="red">{rQuota.badgeText || '已耗尽'}</Badge>
                              ) : rQuota?.warning ? (
                                <Badge tone="amber">{rQuota.badgeText || '余量偏紧'}</Badge>
                              ) : rQuota?.badgeText ? (
                                <Badge tone="default">{rQuota.badgeText}</Badge>
                              ) : null}
                            </div>
                            <div style={{ minWidth: 120 }}>
                              <StudioSelect
                                ariaLabel={`总控配置 ${rb.label || meta.label} 权限级别`}
                                variant="inline"
                                value={rb.permissionLevel}
                                onChange={(v) => updateRoleField(origIdx, { permissionLevel: v as PermissionLevel })}
                                options={WORKFLOW_PERMISSION_OPTIONS}
                              />
                            </div>
                          </div>

                          <ExecutorModelEffortPicker
                            hostId={rb.hostId ?? null}
                            harness={rb.harness}
                            channelId={rb.channelId ?? null}
                            model={rb.model}
                            effort={rb.effort}
                            targetHost={targetHost}
                            hosts={activeHosts}
                            subscriptionCards={subscriptionCards}
                            projectHostIdsForRepo={projectHostIdsForRepo}
                            quotas={quotas}
                            modelCatalogs={modelCatalogs}
                            enabledChannels={enabledChannels}
                            channelById={channelById}
                            ariaPrefix={`总控角色 ${rb.label || meta.label} `}
                            compact
                            onChange={(patch) => updateRoleField(origIdx, patch)}
                          />

                          {rIssue && (
                            <div
                              className={`cc-wf-step-alert${
                                rIssue.severity === 'error'
                                  ? ' is-error'
                                  : rIssue.severity === 'info'
                                    ? ' is-info'
                                    : ''
                              }`}
                              role={rIssue.severity === 'error' ? 'alert' : 'status'}
                            >
                              <div className="cc-wf-step-alert-msg">
                                <AlertCircleIcon size={13} style={{ flexShrink: 0 }} />
                                <span>{rIssue.message}</span>
                              </div>
                              {(rIssue.fixable ||
                                rIssue.canFollowHost ||
                                rIssue.canEnableAutoSwitch ||
                                rIssue.switchProjectTarget) && (
                                <div className="cc-wf-step-alert-actions">
                                  {rIssue.switchProjectTarget && (
                                    <button
                                      type="button"
                                      className="cc-mini-btn"
                                      onClick={() =>
                                        handleSwitchProjectForCrossHostTarget(rIssue.switchProjectTarget!)
                                      }
                                    >
                                      切换项目至 {rIssue.switchProjectTarget.hostName}（{rIssue.switchProjectTarget.projectName}）
                                    </button>
                                  )}
                                  {rIssue.canFollowHost && (
                                    <button
                                      type="button"
                                      className="cc-mini-btn"
                                      onClick={() => updateRoleField(origIdx, { hostId: null })}
                                    >
                                      改为自动跟随宿主机
                                    </button>
                                  )}
                                  {rIssue.kind === 'quota' && rIssue.recommendedFallback ? (
                                    <button
                                      type="button"
                                      className="cc-mini-btn"
                                      onClick={() => handleAutoFixRole(origIdx)}
                                    >
                                      {rIssue.severity === 'warn'
                                        ? '直接改为该备选'
                                        : `切换至备选 (${rIssue.recommendedFallback.label})`}
                                    </button>
                                  ) : rIssue.fixable ? (
                                    <button
                                      type="button"
                                      className="cc-mini-btn"
                                      onClick={() => handleAutoFixRole(origIdx)}
                                    >
                                      一键替换为可用 CLI
                                    </button>
                                  ) : null}
                                  {rIssue.canEnableAutoSwitch && (
                                    <button
                                      type="button"
                                      className="cc-mini-btn"
                                      onClick={() => setAutoSwitch(true)}
                                    >
                                      开启自动切换
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          )}

                          <StepFallbackChainEditor
                            primaryHostId={rb.hostId ?? null}
                            primaryHarness={rb.harness}
                            primaryChannelId={rb.channelId ?? null}
                            primaryModel={rb.model}
                            fallbacks={rb.fallbacks ?? []}
                            targetHost={targetHost}
                            hosts={activeHosts}
                            subscriptionCards={subscriptionCards}
                            projectHostIdsForRepo={projectHostIdsForRepo}
                            quotas={quotas}
                            modelCatalogs={modelCatalogs}
                            enabledChannels={enabledChannels}
                            channelById={channelById}
                            ariaPrefix={`总控角色 ${rb.label || meta.label} `}
                            onChange={(nextFallbacks) => updateRoleField(origIdx, { fallbacks: nextFallbacks })}
                            onError={(msg) => setFormError(msg)}
                          />
                        </div>
                      );
                    })}
                </div>
              </Card>
            </>
          ) : (
            <>
              {/* Layer 1: Scenario Pipeline Selector + Quick Team Preset */}
              <Card
            title="1. 选择场景流水线与团队预设"
            subtitle={activeWf.description || '选择最契合当前研发任务的流水线，并在下方步骤卡中直接微调每一步模型。'}
            action={
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => openWorkflowEditorFromTemplate(activeWf, true)}
                >
                  <CopyIcon size={12} />
                  复制改编
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  onClick={() => openWorkflowEditorFromTemplate(null, false)}
                >
                  <PlusIcon size={12} />
                  自定义流水线
                </Button>
              </div>
            }
          >
            <div ref={scenarioGridRef} role="tablist" aria-label="切换工作流场景模板">
              <div className="cc-wf-scenario-grid">
                {items.slice(0, 6).map((wf) => renderScenarioCard(wf))}
              </div>
              {items.length > 6 && (
                <details
                  className="cc-wfs-more-scenarios"
                  open={items.findIndex((w) => w.id === activeWf.id) >= 6 || undefined}
                >
                  <summary className="cc-wfs-more-summary">
                    <span>显示其余 {items.length - 6} 个场景模板</span>
                  </summary>
                  <div className="cc-wf-scenario-grid">
                    {items.slice(6).map((wf) => renderScenarioCard(wf))}
                  </div>
                </details>
              )}
            </div>

            {pendingScenarioWfId && (
              <div
                ref={scenarioSwitchConfirmRef}
                data-testid="workflow-scenario-switch-confirm"
                className="cc-wf-orch-switch-confirm"
                role="alert"
                data-escape-trap="true"
              >
                <div className="cc-wf-step-alert-msg">
                  <AlertCircleIcon size={13} style={{ flexShrink: 0 }} />
                  <span>
                    当前流水线有未保存的步骤模型编排修改，切换至「
                    {items.find((w) => w.id === pendingScenarioWfId)?.name ?? '其他流水线'}
                    」前是否先保存？
                  </span>
                </div>
                <div className="cc-wf-step-alert-actions">
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    loading={savingStepOrch}
                    loadingLabel="保存中…"
                    disabled={teamBusy}
                    onClick={() => void handleSaveLaunchStepOrchestration(pendingScenarioWfId)}
                  >
                    保存并切换
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="danger"
                    disabled={savingStepOrch}
                    onClick={() => applySelectWorkflowForLaunch(pendingScenarioWfId)}
                  >
                    放弃修改并切换
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={savingStepOrch}
                    onClick={() => {
                      const targetId = pendingScenarioWfId;
                      setPendingScenarioWfId(null);
                      const btn = scenarioGridRef.current?.querySelector<HTMLButtonElement>(
                        `button[data-wf-id="${targetId}"]`,
                      );
                      (btn ?? scenarioGridRef.current?.querySelector<HTMLButtonElement>('button.active'))?.focus();
                    }}
                  >
                    继续编辑
                  </Button>
                </div>
              </div>
            )}

            <div className="cc-wf-preset-bar">
              <div className="cc-wf-preset-left">
                <span className="cc-wf-preset-label">批量套用团队预设</span>
                <div className="cc-wf-preset-select-wrap" style={{ minWidth: 0 }}>
                  <StudioSelect
                    ariaLabel="选择团队预设"
                    value={useTeamBindings && selectedTeamId ? selectedTeamId : '__none__'}
                    placeholder={teamName}
                    disabled={teamBusy}
                    onChange={handleSelectTeam}
                    options={[
                      ...teamOptions.map((t) => ({ ...t, label: `套用：${t.label}` })),
                      { value: '__none__', label: '不套用预设（按流水线步骤默认）' },
                    ]}
                  />
                </div>
              </div>
              <div className="cc-wf-preset-right">
                {stepsCustomized && (
                  <>
                    <Badge tone="amber">已单步微调</Badge>
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      loading={savingStepOrch}
                      loadingLabel="保存中…"
                      disabled={savingStepOrch || syncingStepsToTeam || resettingStepOrch}
                      onClick={() => void handleSaveLaunchStepOrchestration()}
                    >
                      保存步骤编排
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={savingStepOrch || syncingStepsToTeam}
                      onClick={resetLaunchStepsToPreset}
                    >
                      恢复预设
                    </Button>
                    {!saveAsTeamOpen && (
                      <span ref={saveAsTeamTriggerWrapRef} style={{ display: 'contents' }}>
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          disabled={savingStepOrch || resettingStepOrch || syncingStepsToTeam || teamBusy}
                          onClick={() => {
                            setSaveAsTeamName(`${teamName ?? '编码团队'} · 自定义`);
                            setSaveAsTeamOpen(true);
                          }}
                        >
                          另存为团队预设
                        </Button>
                      </span>
                    )}
                  </>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setLibrarySubtab('teams');
                    setActiveView('library');
                  }}
                >
                  管理 5 角色与降级链 →
                </Button>
              </div>
            </div>

            {saveAsTeamOpen && (
              <div
                ref={saveAsTeamCreatorRef}
                className="cc-wf-inline-creator"
                data-escape-trap="true"
              >
                <input
                  className="cc-input"
                  aria-label="新团队预设名称"
                  autoFocus
                  readOnly={teamBusy}
                  value={saveAsTeamName}
                  onKeyDownCapture={(e) =>
                    onTeamNameKeyDown(
                      e,
                      () => void handleSaveStepsAsNewTeam(),
                      () => {
                        restoreSaveAsTeamFocusRef.current = true;
                        setSaveAsTeamOpen(false);
                      },
                      saveAsTeamCreatorRef.current,
                    )
                  }
                  placeholder="例如：Codex 主力 + DeepSeek 审查队"
                  onChange={(e) => setSaveAsTeamName(e.target.value)}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  disabled={teamBusy || refreshing || savingStepOrch || resettingStepOrch || syncingStepsToTeam}
                  loading={pendingAction === 'saveAs'}
                  loadingLabel="保存中…"
                  onClick={() => void handleSaveStepsAsNewTeam()}
                >
                  保存新预设
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={teamBusy}
                  onClick={() => {
                    restoreSaveAsTeamFocusRef.current = true;
                    setSaveAsTeamOpen(false);
                  }}
                >
                  取消
                </Button>
              </div>
            )}
          </Card>

          {/* Layer 2: Interactive Per-Step Model Selection Pipeline */}
          <Card
            title="2. 步骤模型编排（所见即所跑）"
            subtitle="每一张步骤卡均可直接切换 CLI / 自定义渠道、实时模型、推理强度与备选降级链；修改后点击「保存步骤编排」即可持久化至当前流水线。"
            action={
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                {stepsCustomized ? (
                  <Badge tone="amber">待保存编排</Badge>
                ) : stepOrchSavedMsg ? (
                  <span style={{ fontSize: 12, color: 'var(--green)' }} role="status">
                    {stepOrchSavedMsg}
                  </span>
                ) : hasSavedPinnedSteps ? (
                  <Badge tone="green">已保存独立编排</Badge>
                ) : null}
                {hasSavedPinnedSteps && !stepsCustomized && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    loading={resettingStepOrch}
                    loadingLabel="恢复中…"
                    disabled={teamBusy || savingStepOrch || resettingStepOrch}
                    onClick={() => void handleResetSavedStepOrchestration()}
                  >
                    恢复模板默认
                  </Button>
                )}
                {stepsCustomized && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={teamBusy || savingStepOrch || syncingStepsToTeam}
                    onClick={resetLaunchStepsToPreset}
                  >
                    放弃修改
                  </Button>
                )}
                {stepsCustomized && useTeamBindings && activeTeam && (
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    loading={syncingStepsToTeam}
                    loadingLabel="同步中…"
                    disabled={teamBusy || savingStepOrch || syncingStepsToTeam || resettingStepOrch}
                    onClick={() => void handleSyncStepsToActiveTeam()}
                  >
                    同步到当前团队
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  loading={savingStepOrch}
                  loadingLabel="保存中…"
                  disabled={!stepsCustomized || teamBusy || savingStepOrch || syncingStepsToTeam || resettingStepOrch}
                  onClick={() => void handleSaveLaunchStepOrchestration()}
                >
                  <CheckIcon size={12} />
                  保存步骤编排
                </Button>
              </div>
            }
          >
            <div className="cc-wf-steps-grid">
              {launchSteps.map((step, idx) => {
                const issue = stepIssues[idx];
                const qState = stepQuotaStates[idx];
                const roleMeta = step.role ? ROLE_META[step.role as StandardRole] : null;
                const effCh = step.channelId ? channelById.get(step.channelId) : null;
                const stepHost = !effCh ? resolveStepEffectiveHost(step, targetHost, hostById) : null;
                const isExpanded = expandedStepIdx === idx;
                return (
                  <div
                    key={`${step.name}-${idx}`}
                    data-testid={`workflow-step-${idx}`}
                    className={`cc-wf-step-editor-card${
                      issue?.severity === 'error'
                        ? ' is-error'
                        : issue?.severity === 'warn'
                          ? ' is-warn'
                          : ''
                    }`}
                  >
                    <div className="cc-wf-step-card-top">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <span className="cc-wf-step-num mono">{String(idx + 1).padStart(2, '0')}</span>
                        <strong className="cc-wf-step-name">{step.name}</strong>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                        {step.reviewGate && <Badge tone="blue">审查门禁</Badge>}
                        {typeof step.loopBackToStep === 'number' && (
                          <Badge tone="amber">↺ 回到 {String(step.loopBackToStep + 1).padStart(2, '0')}</Badge>
                        )}
                        <button
                          type="button"
                          className="cc-mini-btn"
                          aria-expanded={isExpanded}
                          onClick={() => setExpandedStepIdx(isExpanded ? null : idx)}
                        >
                          {isExpanded ? '收起' : '高级'}
                        </button>
                      </div>
                    </div>

                    <div className="cc-wf-step-badges">
                      <HarnessBadge kind={step.harness} />
                      {effCh && <Badge tone="purple">{effCh.name}</Badge>}
                      {!effCh && step.hostId && stepHost ? (
                        <Badge tone="blue">{stepHost.name}</Badge>
                      ) : !effCh && activeHosts.length > 1 ? (
                        <Badge tone="default">自动跟随宿主机</Badge>
                      ) : null}
                      {qState?.exhausted ? (
                        <Badge tone="red">{qState.badgeText || '已耗尽'}</Badge>
                      ) : qState?.warning ? (
                        <Badge tone="amber">{qState.badgeText || '余量偏紧'}</Badge>
                      ) : qState?.badgeText ? (
                        <Badge tone="default">{qState.badgeText}</Badge>
                      ) : null}
                      {roleMeta && <span className="cc-wf-role-chip">{roleMeta.label}</span>}
                      <span className="cc-wf-perm-chip">
                        {WORKFLOW_PERMISSION_LABELS[step.permissionLevel] ?? step.permissionLevel}
                      </span>
                    </div>

                    <ExecutorModelEffortPicker
                      hostId={step.hostId ?? null}
                      harness={step.harness}
                      channelId={step.channelId ?? null}
                      model={step.model}
                      effort={step.effort}
                      targetHost={targetHost}
                      hosts={activeHosts}
                      subscriptionCards={subscriptionCards}
                      projectHostIdsForRepo={projectHostIdsForRepo}
                      quotas={quotas}
                      modelCatalogs={modelCatalogs}
                      enabledChannels={enabledChannels}
                      channelById={channelById}
                      ariaPrefix={`步骤 ${idx + 1} ${step.name} `}
                      compact
                      onChange={(patch) => updateLaunchStep(idx, patch)}
                    />

                    {issue && (
                      <div
                        className={`cc-wf-step-alert${
                          issue.severity === 'error'
                            ? ' is-error'
                            : issue.severity === 'info'
                              ? ' is-info'
                              : ''
                        }`}
                        role={issue.severity === 'error' ? 'alert' : 'status'}
                      >
                        <div className="cc-wf-step-alert-msg">
                          <AlertCircleIcon size={13} style={{ flexShrink: 0 }} />
                          <span>{issue.message}</span>
                        </div>
                        {(issue.fixable ||
                          issue.canFollowHost ||
                          issue.canEnableAutoSwitch ||
                          issue.switchProjectTarget) && (
                          <div className="cc-wf-step-alert-actions">
                            {issue.switchProjectTarget && (
                              <button
                                type="button"
                                className="cc-mini-btn"
                                onClick={() =>
                                  handleSwitchProjectForCrossHostTarget(issue.switchProjectTarget!)
                                }
                              >
                                切换项目至 {issue.switchProjectTarget.hostName}（{issue.switchProjectTarget.projectName}）
                              </button>
                            )}
                            {issue.canFollowHost && (
                              <button
                                type="button"
                                className="cc-mini-btn"
                                onClick={() => updateLaunchStep(idx, { hostId: null })}
                              >
                                改为自动跟随宿主机
                              </button>
                            )}
                            {issue.kind === 'quota' && issue.recommendedFallback ? (
                              <button
                                type="button"
                                className="cc-mini-btn"
                                onClick={() => handleAutoFixStep(idx)}
                              >
                                {issue.severity === 'warn'
                                  ? '直接改为该备选'
                                  : `切换至备选 (${issue.recommendedFallback.label})`}
                              </button>
                            ) : issue.fixable ? (
                              <button
                                type="button"
                                className="cc-mini-btn"
                                onClick={() => handleAutoFixStep(idx)}
                              >
                                一键替换为可用 CLI
                              </button>
                            ) : null}
                            {issue.canEnableAutoSwitch && (
                              <button
                                type="button"
                                className="cc-mini-btn"
                                onClick={() => setAutoSwitch(true)}
                              >
                                开启自动切换
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    <StepFallbackChainEditor
                      primaryHostId={step.hostId ?? null}
                      primaryHarness={step.harness}
                      primaryChannelId={step.channelId ?? null}
                      primaryModel={step.model}
                      fallbacks={step.fallbacks ?? []}
                      targetHost={targetHost}
                      hosts={activeHosts}
                      subscriptionCards={subscriptionCards}
                      projectHostIdsForRepo={projectHostIdsForRepo}
                      quotas={quotas}
                      modelCatalogs={modelCatalogs}
                      enabledChannels={enabledChannels}
                      channelById={channelById}
                      ariaPrefix={`步骤 ${idx + 1} ${step.name} `}
                      onChange={(nextFallbacks) => updateLaunchStep(idx, { fallbacks: nextFallbacks })}
                      onError={(msg) => setFormError(msg)}
                    />

                    <div className="cc-wf-step-foot-note">
                      {step.outputArtifact
                        ? `产物：.agents/task/${step.outputArtifact}`
                        : typeof step.loopBackToStep === 'number'
                          ? `未通过则循环至步骤 ${String(step.loopBackToStep + 1).padStart(2, '0')}`
                          : '承接上一步产物继续推进'}
                    </div>

                    {isExpanded && (
                      <div className="cc-wf-step-advanced">
                        <div className="cc-field">
                          <span className="cc-label">单步权限级别</span>
                          <StudioSelect
                            ariaLabel={`步骤 ${idx + 1} 权限级别`}
                            value={step.permissionLevel}
                            onChange={(v) => updateLaunchStep(idx, { permissionLevel: v as PermissionLevel })}
                            options={WORKFLOW_PERMISSION_OPTIONS}
                          />
                        </div>
                        <label className="cc-field">
                          <span className="cc-label">步骤 Prompt 模板</span>
                          <textarea
                            className="cc-input mono"
                            aria-label={`步骤 ${idx + 1} ${step.name} Prompt 模板`}
                            style={{ minHeight: 72, fontSize: 11.5, padding: 8, resize: 'vertical' }}
                            value={step.promptTemplate}
                            onChange={(e) => updateLaunchStep(idx, { promptTemplate: e.target.value })}
                          />
                        </label>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {hasLoopStep && (
              <div className="cc-wf-loop-hint">
                ↺ 审查门禁命中 <code className="mono">VERDICT: PASS</code> 自动结束；超过设定循环上限仍未通过时，将自动停止并交由人工复核（避免无限烧钱）。
              </div>
            )}
          </Card>
            </>
          )}
            </div>
          </div>
        </div>
      ) : activeView === 'runs' ? (
        /* ==================== VIEW 2: EXECUTION HISTORY & LIVE MONITOR (PLAN B MASTER-DETAIL) ==================== */
        <div className="cc-wfs-runs-shell">
          <div className="cc-wfs-runs-toolbar">
            <div
              ref={runFilterTabsRef}
              className="v3-segmented cc-wfs-runs-filter-tabs"
              role="tablist"
              aria-label="筛选执行记录状态"
              onKeyDown={handleRunFilterKeyDown}
            >
              {(
                [
                  ['all', `全部 (${runs.length})`],
                  ['active', `进行中/暂停 (${activeRuns.length})`],
                  ['completed', '已完成'],
                  ['ended_error', '失败/终止'],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  tabIndex={runFilter === k ? 0 : -1}
                  aria-selected={runFilter === k}
                  className={runFilter === k ? 'active' : ''}
                  onClick={() => {
                    setRunFilter(k);
                    setShowAllRuns(false);
                  }}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <div className="cc-wfs-runs-kpis" aria-label="执行记录统计摘要">
              <span className="cc-wfs-runs-kpi">
                运行中 <strong className="cc-wfs-runs-kpi-val is-live">{runningRunsCount}</strong>
              </span>
              <span className="cc-wfs-runs-kpi">
                待处理 <strong className="cc-wfs-runs-kpi-val is-ask">{pausedRunsCount}</strong>
              </span>
              <span className="cc-wfs-runs-kpi">
                已完成 <strong className="cc-wfs-runs-kpi-val">{completedRunsCount}</strong>
              </span>
              <span className="cc-wfs-runs-kpi">
                异常 <strong className="cc-wfs-runs-kpi-val is-alert">{endedErrorRunsCount}</strong>
              </span>
            </div>
          </div>

          {filteredRuns.length === 0 ? (
            <StatePanel
              compact
              variant="empty"
              title={runs.length === 0 ? '尚未运行过工作流' : '当前筛选下无执行记录'}
              description={
                runs.length === 0
                  ? '切回「启动流水线」选择场景模板与每步模型即可发起首次多 Agent 协作任务。'
                  : '可切换其他状态筛选查看历史记录。'
              }
              actionLabel={runs.length === 0 ? '去启动工作流' : '查看全部记录'}
              onAction={runs.length === 0 ? () => setActiveView('launch') : () => setRunFilter('all')}
            />
          ) : (() => {
            const cur = selectedRun ?? filteredRuns[0]!;
            const curWfName =
              cur.workflowName || items.find((w) => w.id === cur.workflowId)?.name || '工作流';
            const curProjName = cur.projectId
              ? projects.find((p) => p.id === cur.projectId)?.name ?? null
              : null;
            const curTotalSteps =
              cur.totalSteps || items.find((w) => w.id === cur.workflowId)?.steps.length || 0;
            const curIsActive =
              cur.status === 'running' || cur.status === 'queued' || cur.status === 'paused';
            const curArmedCancel = cancelRunConfirm.armedKey === cur.id;
            const curSteps = cur.steps ?? [];
            const curStatusTone =
              cur.status === 'completed'
                ? 'green'
                : cur.status === 'failed'
                  ? 'red'
                  : cur.status === 'cancelled' || cur.status === 'paused'
                    ? 'amber'
                    : 'blue';
            const curBucket = workflowRunStatusBucket(cur.status);
            const {
              headline: curHeadline,
              hasRawDiagnostic: curHasRawDiag,
              diagnosticSummary: curDiagSummary,
              rawText: curRawText,
            } = sanitizeWorkflowRunHeadline(cur.taskTitle, curWfName);
            const curReviewBtn = reviewAction(cur, true);
            const curCanRetry = cur.status === 'paused' && canRetryRun(cur);
            const isSettledCur = !curIsActive;
            const shownSteps =
              isSettledCur && curSteps.length > 4 ? curSteps.slice(-3) : curSteps;
            const earlierSteps =
              isSettledCur && curSteps.length > 4 ? curSteps.slice(0, -3) : [];

            const renderStepTimeline = (stepsToRender: typeof curSteps) => (
              <div className="cc-wfs-runs-timeline">
                {stepsToRender.map((sr, sIdx) => {
                  const v = translateWorkflowStepVerdict(sr.verdict);
                  const stepBucket = workflowRunStatusBucket(sr.status);
                  return (
                    <div key={sr.id} className="cc-wfs-runs-tl-step">
                      <span className={`cc-wfs-runs-tl-marker is-${stepBucket}`} aria-hidden="true">
                        {sr.status === 'completed' ? (
                          <CheckIcon size={11} />
                        ) : sr.status === 'failed' || sr.status === 'cancelled' ? (
                          <CloseIcon size={11} />
                        ) : (
                          sIdx + 1
                        )}
                      </span>
                      <div className="cc-wfs-runs-tl-body">
                        <div className="cc-wfs-runs-tl-top">
                          <span className="cc-wfs-runs-tl-name">
                            {sr.stepName}
                            {sr.iteration > 1 ? ` · 第 ${sr.iteration} 轮` : ''}
                          </span>
                          {v && (
                            <span className={`cc-wfs-runs-verdict is-${v.tone}`}>{v.label}</span>
                          )}
                        </div>
                        <div className="cc-wfs-runs-tl-meta">
                          <span
                            className="cc-wfs-runs-tl-model"
                            title={`${sr.harness} / ${sr.model || sr.harness}`}
                          >
                            {sr.harness} · {shortenWorkflowModelLabel(sr.model || sr.harness)}
                          </span>
                          <span>耗时 {formatDurationShort(sr.startedAt, sr.endedAt)}</span>
                          {sr.outputArtifactPath && (
                            <span
                              className="cc-wfs-runs-tl-artifact"
                              title={sr.outputArtifactPath}
                            >
                              产物 {workflowArtifactBasename(sr.outputArtifactPath)}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            );

            return (
              <div className="cc-wfs-runs-split">
                <aside className="cc-wfs-runs-rail" aria-label="执行记录列表">
                  <div className="cc-wfs-runs-rail-head">
                    <span>共 {filteredRuns.length} 条记录</span>
                    <span>点选切换详情</span>
                  </div>
                  <div className="cc-wfs-runs-rail-list">
                    {visibleRuns.map((r) => {
                      const rWfName =
                        r.workflowName || items.find((w) => w.id === r.workflowId)?.name || '工作流';
                      const rTotal =
                        r.totalSteps || items.find((w) => w.id === r.workflowId)?.steps.length || 0;
                      const { headline: rTitle } = sanitizeWorkflowRunHeadline(r.taskTitle, rWfName);
                      const bucket = workflowRunStatusBucket(r.status);
                      const isSelected = r.id === cur.id;
                      return (
                        <button
                          key={r.id}
                          type="button"
                          className={`cc-wfs-runs-item${isSelected ? ' is-selected' : ''}`}
                          aria-current={isSelected ? 'true' : undefined}
                          aria-label={`${rTitle} · ${workflowRunShortStatusLabel(r.status)}`}
                          onClick={() => setSelectedRunId(r.id)}
                        >
                          <div className="cc-wfs-runs-item-top">
                            <span className={`cc-wfs-runs-dot is-${bucket}`} aria-hidden="true" />
                            <span className="cc-wfs-runs-item-title">{rTitle}</span>
                            <span className={`cc-wfs-runs-item-status is-${bucket}`}>
                              {workflowRunShortStatusLabel(r.status)}
                            </span>
                          </div>
                          <div className="cc-wfs-runs-item-sub">
                            <span className="cc-wfs-runs-item-wf">{rWfName}</span>
                            <span className="cc-wfs-runs-item-step">
                              {r.currentStepIndex + 1}
                              {rTotal > 0 ? `/${rTotal}` : ''} · {formatDurationShort(r.startedAt, r.endedAt)}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                  {filteredRuns.length > WORKFLOW_RUN_PAGE_SIZE && (
                    <div className="cc-wfs-runs-pager">
                      <span>
                        {visibleRuns.length}/{filteredRuns.length}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setShowAllRuns((v) => !v)}
                      >
                        {showAllRuns
                          ? `仅展示最近 ${WORKFLOW_RUN_PAGE_SIZE} 条`
                          : `展开其余 ${filteredRuns.length - WORKFLOW_RUN_PAGE_SIZE} 条执行记录`}
                      </Button>
                    </div>
                  )}
                </aside>

                <section
                  className="cc-wfs-runs-inspector cc-wf-run-card"
                  aria-label="执行记录步骤轨迹检视器"
                >
                  <div className="cc-wfs-runs-ins-head">
                    <div className="cc-wfs-runs-ins-badges">
                      <Badge tone={curStatusTone}>{formatWorkflowRunStatusLabel(cur)}</Badge>
                      {curProjName && <Badge tone="default">{curProjName}</Badge>}
                    </div>
                    <h3 className="cc-wfs-runs-ins-title cc-wf-run-task-title">{curHeadline}</h3>
                    <div className="cc-wfs-runs-meta">
                      <span className="cc-wfs-runs-meta-wf">{curWfName}</span>
                      <span>
                        步骤 {cur.currentStepIndex + 1}
                        {curTotalSteps > 0 ? `/${curTotalSteps}` : ''}
                      </span>
                      <span>修复循环 {cur.loopCount} 次</span>
                      <span>开始 {formatDateTimeShort(cur.startedAt)}</span>
                      <span>耗时 {formatDurationShort(cur.startedAt, cur.endedAt)}</span>
                    </div>
                    <div className="cc-wfs-runs-ins-actions cc-wf-run-actions">
                      {curReviewBtn}
                      {curCanRetry && (
                        <Button
                          type="button"
                          size="sm"
                          variant={curReviewBtn ? 'default' : 'primary'}
                          loading={resumingRunId === cur.id}
                          loadingLabel="恢复中…"
                          onClick={() => void handleResumeRun(cur.id)}
                        >
                          <PlayIcon size={11} />
                          继续运行
                        </Button>
                      )}
                      {curIsActive && (
                        <Button
                          type="button"
                          size="sm"
                          variant="danger"
                          loading={cancellingRunId === cur.id}
                          loadingLabel="终止中…"
                          onClick={() =>
                            cancelRunConfirm.trigger(cur.id, () => void handleCancelRun(cur.id))
                          }
                        >
                          <StopSquareIcon size={11} />
                          {curArmedCancel ? '确认终止？' : '终止工作流'}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => handleRerunFromHistory(cur)}
                      >
                        套用重跑
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        disabled={teamBusy}
                        onClick={() => requestOpenWorkflowTask(cur.taskId)}
                      >
                        查看任务 →
                      </Button>
                    </div>
                  </div>

                  {(curHasRawDiag || cur.status === 'paused' || cur.status === 'failed') && (
                    <div className={`cc-wfs-runs-notice is-${curBucket}`}>
                      <div>
                        {curDiagSummary
                          ? curDiagSummary
                          : cur.status === 'paused'
                            ? '当前步骤已暂停，可直接点击上方恢复或人工放行，或前往任务会话检查完整上下文。'
                            : '执行未能通过全部门禁，可核对下方失败步骤后点击「套用重跑」复用配置。'}
                      </div>
                      <details className="cc-wfs-runs-details">
                        <summary className="cc-wfs-runs-details-summary">
                          查看运行 ID 与原始诊断
                        </summary>
                        <div className="cc-wfs-runs-details-body" data-visual-diagnostic="true">
                          <pre className="cc-wfs-runs-raw-diag">
                            运行 ID: {cur.id}
                            {curHasRawDiag ? `\n原始标题/诊断: ${curRawText}` : ''}
                          </pre>
                        </div>
                      </details>
                    </div>
                  )}

                  <div className="cc-wfs-runs-tl-head">
                    <h4 className="cc-wfs-runs-tl-title">步骤执行轨迹 ({curSteps.length} 步)</h4>
                    {!curHasRawDiag && cur.status !== 'paused' && cur.status !== 'failed' && (
                      <details className="cc-wfs-runs-details">
                        <summary className="cc-wfs-runs-details-summary">运行 ID</summary>
                        <div className="cc-wfs-runs-details-body" data-visual-diagnostic="true">
                          <pre className="cc-wfs-runs-raw-diag">运行 ID: {cur.id}</pre>
                        </div>
                      </details>
                    )}
                  </div>

                  {earlierSteps.length > 0 && (
                    <details className="cc-wfs-runs-details">
                      <summary className="cc-wfs-runs-details-summary">
                        展开更早的 {earlierSteps.length} 步历史轨迹
                      </summary>
                      <div className="cc-wfs-runs-details-body">
                        {renderStepTimeline(earlierSteps)}
                      </div>
                    </details>
                  )}

                  {shownSteps.length > 0 ? (
                    renderStepTimeline(shownSteps)
                  ) : (
                    <div className="cc-wfs-runs-meta">当前暂无步骤明细记录。</div>
                  )}
                </section>
              </div>
            );
          })()}
        </div>
      ) : (
        /* ==================== VIEW 3: TEAM PRESETS & CUSTOM WORKFLOW LIBRARY (PLAN B MASTER-DETAIL) ==================== */
        <div className="cc-wfs-lib-shell">
          <div className="cc-wfs-lib-subbar">
            <div
              ref={librarySubtabsRef}
              className="v3-segmented cc-wfs-lib-subtabs"
              role="tablist"
              aria-label="预设库子分区"
              onKeyDown={handleLibrarySubtabKeyDown}
            >
              <button
                type="button"
                role="tab"
                tabIndex={librarySubtab === 'teams' ? 0 : -1}
                aria-selected={librarySubtab === 'teams'}
                className={librarySubtab === 'teams' ? 'active' : ''}
                onClick={() => setLibrarySubtab('teams')}
              >
                5 角色团队预设 ({teamTemplates.length})
              </button>
              <button
                type="button"
                role="tab"
                tabIndex={librarySubtab === 'workflows' ? 0 : -1}
                aria-selected={librarySubtab === 'workflows'}
                className={librarySubtab === 'workflows' ? 'active' : ''}
                onClick={() => setLibrarySubtab('workflows')}
              >
                流水线模板库 ({items.length})
              </button>
            </div>
            <span className="cc-wfs-lib-subbar-meta">
              {librarySubtab === 'teams'
                ? '修改角色配置后跨主机与项目全局复用'
                : '内置模板不可删可复制改编，自定义步骤最多 12 步'}
            </span>
          </div>

          {librarySubtab === 'teams' && teamName ? (() => {
            const LIB_RAIL_LIMIT = 12;
            const visibleTeams = teamTemplates.slice(0, LIB_RAIL_LIMIT);
            const foldedTeams = teamTemplates.slice(LIB_RAIL_LIMIT);
            const selectedTeamIdx = teamTemplates.findIndex((t) => t.id === selectedTeamId);
            const hasInlinePrimaryForm = newTeamOpen || Boolean(addingFallbackRole);

            const renderTeamRailItem = (tpl: TeamTemplateItem) => {
              const armed = teamSwitchConfirm.armedKey === tpl.id;
              const isSelected = tpl.id === selectedTeamId;
              const label = armed ? `确认放弃修改并切至 ${tpl.name}？` : tpl.name;
              const uniqHarnesses = Array.from(new Set(tpl.roles.map((r) => r.harness)));
              return (
                <button
                  key={tpl.id}
                  type="button"
                  role="tab"
                  tabIndex={isSelected ? 0 : -1}
                  aria-selected={isSelected}
                  aria-label={label}
                  className={`cc-wfs-lib-item${isSelected ? ' is-selected' : ''}`}
                  disabled={teamBusy}
                  onClick={() => handleSelectTeam(tpl.id)}
                >
                  <div className="cc-wfs-lib-item-top">
                    <span className="cc-wfs-lib-item-title">{label}</span>
                    <span className="cc-wfs-lib-item-tag">{tpl.isDefault ? '默认' : '自定义'}</span>
                  </div>
                  <span className="cc-wfs-lib-item-sub">
                    {tpl.roles.length} 角色 · {uniqHarnesses.join(' / ')}
                  </span>
                </button>
              );
            };

            return (
              <div className="cc-wfs-lib-split">
                <aside className="cc-wfs-lib-rail" aria-label="团队预设目录">
                  <div className="cc-wfs-lib-rail-head">
                    <span>共 {teamTemplates.length} 个团队预设</span>
                    <span ref={newTeamTriggerWrapRef} style={{ display: 'contents' }}>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={teamBusy}
                        onClick={() => {
                          setNewTeamName(`${teamName.slice(0, 115)} · 副本`);
                          setNewTeamOpen((v) => !v);
                        }}
                      >
                        <PlusIcon size={12} />
                        新建团队
                      </Button>
                    </span>
                  </div>
                  <div
                    ref={libraryTeamTabsRef}
                    className="cc-wfs-lib-rail-list"
                    role="tablist"
                    aria-label="选择团队模板"
                    onKeyDown={handleLibraryTeamTabKeyDown}
                  >
                    {visibleTeams.map(renderTeamRailItem)}
                    {foldedTeams.length > 0 && (
                      <details className="cc-wfs-lib-more" open={selectedTeamIdx >= LIB_RAIL_LIMIT}>
                        <summary className="cc-wfs-lib-more-summary">
                          展开其余 {foldedTeams.length} 个团队预设
                        </summary>
                        <div className="cc-wfs-lib-more-body">
                          {foldedTeams.map(renderTeamRailItem)}
                        </div>
                      </details>
                    )}
                  </div>
                </aside>

                <section className="cc-wfs-lib-panel cc-wfs-lib-canvas" aria-label="5 角色团队配置画布">
                  <div className="cc-wfs-lib-panel-head">
                    <div className="cc-wfs-lib-panel-title-wrap">
                      <h3 className="cc-wfs-lib-panel-title">5 角色团队预设 · {teamName}</h3>
                      <p className="cc-wfs-lib-panel-sub">
                        为编排 / 设计 / 实施 / 审查 / 监督角色配置默认执行器、模型、推理强度、权限及可视化备选降级链。
                      </p>
                    </div>
                    <div className="cc-wfs-lib-panel-actions">
                      {isRolesDirty && <Badge tone="amber">未保存修改</Badge>}
                      {teamSavedMsg && !isRolesDirty && (
                        <span className="cc-wfs-lib-saved-msg">{teamSavedMsg}</span>
                      )}
                      {activeTeam && !activeTeam.isDefault && !conflict && (
                        <Button
                          type="button"
                          size="sm"
                          variant="danger"
                          disabled={teamBusy || refreshing || syncingStepsToTeam}
                          loading={deletingTeamId === activeTeam.id && pendingAction === 'delete'}
                          loadingLabel="删除中…"
                          onClick={() =>
                            deleteTeamConfirm.trigger(activeTeam.id, () => void handleDeleteTeamTemplate(activeTeam))
                          }
                        >
                          {deleteTeamConfirm.armedKey === activeTeam.id ? '确认删除？' : '删除团队'}
                        </Button>
                      )}
                      {isRolesDirty && !conflict && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={teamBusy}
                          onClick={() => applyTeamSelection(selectedTeamId)}
                        >
                          重置
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant={isRolesDirty && !hasInlinePrimaryForm ? 'primary' : 'default'}
                        loading={pendingAction === 'save'}
                        loadingLabel="保存中…"
                        disabled={teamBusy || refreshing || !!conflict}
                        onClick={() => void handleSaveTeamTemplate()}
                      >
                        保存角色绑定
                      </Button>
                    </div>
                  </div>

                  {newTeamOpen && (
                    <div
                      ref={newTeamCreatorRef}
                      className="cc-wf-inline-creator"
                      data-escape-trap="true"
                    >
                      <input
                        className="cc-input"
                        aria-label="新建团队模板名称"
                        autoFocus
                        readOnly={teamBusy}
                        value={newTeamName}
                        onKeyDownCapture={(e) =>
                          onTeamNameKeyDown(
                            e,
                            () => void handleCreateTeamTemplate(),
                            () => {
                              setNewTeamOpen(false);
                              newTeamTriggerWrapRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
                            },
                            newTeamCreatorRef.current,
                          )
                        }
                        placeholder="例如：夜间 BYOK 省钱团队"
                        onChange={(e) => setNewTeamName(e.target.value)}
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        disabled={teamBusy || refreshing}
                        loading={pendingAction === 'create'}
                        loadingLabel="创建中…"
                        onClick={() => void handleCreateTeamTemplate()}
                      >
                        创建并切换
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={teamBusy}
                        onClick={() => {
                          setNewTeamOpen(false);
                          newTeamTriggerWrapRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
                        }}
                      >
                        取消
                      </Button>
                    </div>
                  )}

                  <div className="cc-wf-team-grid cc-wfs-lib-role-list" inert={teamBusy}>
                    {rolesDraft.map((rb, idx) => {
                      const meta = ROLE_META[rb.role];
                      const fallbackDraft = addingFallbackRole === rb.role ? activeFallbackDraft : null;
                      const roleIssue = roleIssues[idx];
                      const rQuota = roleQuotaStates[idx];
                      const fallbacks = rb.fallbacks ?? [];
                      const roleCh = rb.channelId ? channelById.get(rb.channelId) ?? null : null;
                      const roleHost = !roleCh
                        ? (rb.hostId ? hostById.get(rb.hostId) ?? null : targetHost)
                        : null;
                      return (
                        <div
                          key={`${selectedTeamId}:${rb.role}`}
                          data-testid={`team-role-card-${rb.role}`}
                          className={`cc-wf-role-card${
                            roleIssue?.severity === 'error'
                              ? ' is-error'
                              : roleIssue?.severity === 'warn'
                                ? ' is-warn'
                                : ''
                          }`}
                        >
                          <div className="cc-wf-role-card-head">
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
                              <span
                                className={`cc-role-avatar ${meta.className}`}
                                aria-label={meta.label}
                                title={meta.label}
                              >
                                {meta.short}
                              </span>
                              <strong className="cc-wfs-lib-role-name">{rb.label || meta.label}</strong>
                              <HarnessBadge kind={rb.harness} />
                              {roleCh && <Badge tone="purple">{roleCh.name}</Badge>}
                              {!roleCh && rb.hostId && roleHost ? (
                                <Badge tone="blue">{roleHost.name}</Badge>
                              ) : !roleCh && activeHosts.length > 1 ? (
                                <Badge tone="default">自动跟随宿主机</Badge>
                              ) : null}
                              {rQuota?.exhausted ? (
                                <Badge tone="red">{rQuota.badgeText || '已耗尽'}</Badge>
                              ) : rQuota?.warning ? (
                                <Badge tone="amber">{rQuota.badgeText || '余量偏紧'}</Badge>
                              ) : rQuota?.badgeText ? (
                                <Badge tone="default">{rQuota.badgeText}</Badge>
                              ) : null}
                            </div>
                            <div style={{ minWidth: 122 }}>
                              <StudioSelect
                                ariaLabel={`${rb.label || meta.label} 权限级别`}
                                variant="inline"
                                value={rb.permissionLevel}
                                onChange={(v) => updateRoleField(idx, { permissionLevel: v as PermissionLevel })}
                                options={WORKFLOW_PERMISSION_OPTIONS}
                              />
                            </div>
                          </div>

                          <ExecutorModelEffortPicker
                            hostId={rb.hostId ?? null}
                            harness={rb.harness}
                            channelId={rb.channelId ?? null}
                            model={rb.model}
                            effort={rb.effort}
                            targetHost={targetHost}
                            hosts={activeHosts}
                            subscriptionCards={subscriptionCards}
                            projectHostIdsForRepo={projectHostIdsForRepo}
                            quotas={quotas}
                            modelCatalogs={modelCatalogs}
                            enabledChannels={enabledChannels}
                            channelById={channelById}
                            ariaPrefix={`${rb.label || meta.label} `}
                            compact
                            templateOnly
                            onChange={(patch) => updateRoleField(idx, patch)}
                          />

                          {roleIssue && (
                            <div
                              className={`cc-wf-step-alert${
                                roleIssue.severity === 'error'
                                  ? ' is-error'
                                  : roleIssue.severity === 'info'
                                    ? ' is-info'
                                    : ''
                              }`}
                              role={roleIssue.severity === 'error' ? 'alert' : 'status'}
                            >
                              <div className="cc-wf-step-alert-msg">
                                <AlertCircleIcon size={13} style={{ flexShrink: 0 }} />
                                <span>{roleIssue.message}</span>
                              </div>
                              {(roleIssue.fixable || roleIssue.canFollowHost || roleIssue.canEnableAutoSwitch) && (
                                <div className="cc-wf-step-alert-actions">
                                  {roleIssue.canFollowHost && (
                                    <button
                                      type="button"
                                      className="cc-mini-btn"
                                      onClick={() => updateRoleField(idx, { hostId: null })}
                                    >
                                      改为自动跟随宿主机
                                    </button>
                                  )}
                                  {roleIssue.kind === 'quota' && roleIssue.recommendedFallback ? (
                                    <button
                                      type="button"
                                      className="cc-mini-btn"
                                      onClick={() => handleAutoFixRole(idx)}
                                    >
                                      {roleIssue.severity === 'warn'
                                        ? '直接改为该备选'
                                        : `切换至备选 (${roleIssue.recommendedFallback.label})`}
                                    </button>
                                  ) : roleIssue.fixable ? (
                                    <button
                                      type="button"
                                      className="cc-mini-btn"
                                      onClick={() => handleAutoFixRole(idx)}
                                    >
                                      一键替换为可用 CLI
                                    </button>
                                  ) : null}
                                  {roleIssue.canEnableAutoSwitch && (
                                    <button
                                      type="button"
                                      className="cc-mini-btn"
                                      onClick={() => setAutoSwitch(true)}
                                    >
                                      开启自动切换
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          )}

                          <div className="cc-wf-fallback-box">
                            <div className="cc-wf-fallback-head">
                              <span>备选降级链 ({fallbacks.length})</span>
                              <button
                                ref={(el) => {
                                  roleFallbackTriggerRefs.current[rb.role] = el;
                                }}
                                type="button"
                                className="cc-mini-btn"
                                disabled={!activeTeam?.roles.some((r) => r.role === rb.role)}
                                onClick={() =>
                                  fallbackDraft ? setFallbackDraft(null) : openAddRoleFallback(rb)
                                }
                              >
                                {fallbackDraft ? '取消' : '+ 添加备选'}
                              </button>
                            </div>

                            {fallbacks.length === 0 ? (
                              <div className="cc-wfs-lib-fb-empty">
                                未单独指定，限流时沿用全局等效/兜底模型组
                              </div>
                            ) : (
                              <div className="cc-wf-fallback-chips">
                                {fallbacks.map((fb, fbIdx) => {
                                  const fbCh = fb.channelId ? channelById.get(fb.channelId) : null;
                                  const fbHost = !fbCh && fb.hostId ? hostById.get(fb.hostId) ?? null : null;
                                  const fbLabel = fbCh
                                    ? fbCh.name
                                    : fbHost
                                      ? `${fb.harness}@${fbHost.name}`
                                      : fb.harness;
                                  return (
                                    <span key={`${fb.hostId ?? ''}-${fb.harness}-${fb.channelId ?? ''}-${fb.model}-${fbIdx}`} className="cc-wf-fallback-chip">
                                      <span className="mono">
                                        #{fbIdx + 1} {fbLabel} / {fb.model}
                                      </span>
                                      <button
                                        type="button"
                                        className="cc-wf-fallback-del"
                                        aria-label={`移除备选 ${fb.model}`}
                                        onClick={() => removeRoleFallback(idx, fbIdx)}
                                      >
                                        <CloseIcon size={10} />
                                      </button>
                                    </span>
                                  );
                                })}
                              </div>
                            )}

                            {fallbackDraft && (
                              <div
                                ref={roleFallbackAdderRef}
                                className="cc-wf-fallback-adder"
                                data-escape-trap="true"
                              >
                                <ExecutorModelEffortPicker
                                  hostId={fallbackDraft.hostId}
                                  harness={fallbackDraft.harness}
                                  channelId={fallbackDraft.channelId}
                                  model={fallbackDraft.model}
                                  effort={fallbackDraft.effort}
                                  targetHost={targetHost}
                                  hosts={activeHosts}
                                  subscriptionCards={subscriptionCards}
                                  quotas={quotas}
                                  modelCatalogs={modelCatalogs}
                                  enabledChannels={enabledChannels}
                                  channelById={channelById}
                                  ariaPrefix={`${rb.label || meta.label} 新增备选 `}
                                  compact
                                  templateOnly
                                  onChange={(patch) =>
                                    setFallbackDraft((prev) =>
                                      prev?.templateId === fallbackDraft.templateId && prev.role === rb.role
                                        ? { ...prev, ...patch, ...(patch.channelId ? { hostId: null } : {}) }
                                        : prev,
                                    )
                                  }
                                />
                                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant={newTeamOpen ? 'default' : 'primary'}
                                    onClick={() => commitAddRoleFallback(rb.role)}
                                  >
                                    添加到降级链
                                  </Button>
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              </div>
            );
          })() : librarySubtab === 'teams' ? (
            <StatePanel variant="empty" title="暂无团队预设" actionLabel="刷新列表" onAction={() => void refresh()} />
          ) : (() => {
            /* Custom Workflow Library + Step Builder (Plan B Master-Detail) */
            const WF_RAIL_LIMIT = 12;
            const selectedLibWf = items.find((w) => w.id === selectedLibWfId) ?? items[0] ?? null;
            const selectedWfIdx = selectedLibWf ? items.findIndex((w) => w.id === selectedLibWf.id) : -1;
            const visibleLibWfs = items.slice(0, WF_RAIL_LIMIT);
            const foldedLibWfs = items.slice(WF_RAIL_LIMIT);
            const customWfs = items.filter((w) => !w.isBuiltin);
            const permLabelMap = new Map(WORKFLOW_PERMISSION_OPTIONS.map((o) => [o.value, o.label]));

            const renderWfRailItem = (wf: WorkflowItem) => {
              const isSelected = !wfEditorOpen && selectedLibWf?.id === wf.id;
              const hasLoop = wf.steps.some((s) => typeof s.loopBackToStep === 'number');
              return (
                <button
                  key={wf.id}
                  type="button"
                  className={`cc-wfs-lib-item${isSelected ? ' is-selected' : ''}`}
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => {
                    setSelectedLibWfId(wf.id);
                    if (wfEditorOpen && !isWfDraftDirty) {
                      setWfEditorOpen(false);
                      setEditingWfId(null);
                    }
                  }}
                >
                  <div className="cc-wfs-lib-item-top">
                    <span className="cc-wfs-lib-item-title">{wf.name}</span>
                    <span className="cc-wfs-lib-item-tag">{wf.isBuiltin ? '内置' : '自定义'}</span>
                  </div>
                  <span className="cc-wfs-lib-item-sub">
                    {wf.steps.length} 步{hasLoop ? ' · 审查修复循环' : ' · 顺序推进'}
                  </span>
                </button>
              );
            };

            const renderWfActionButtons = (wf: WorkflowItem, primaryLaunch: boolean) => {
              const armed = deleteWfConfirm.armedKey === wf.id;
              const hasRunsFlag = Boolean(('hasRuns' in wf && wf.hasRuns) || runs.some((r) => r.workflowId === wf.id));
              return (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant={primaryLaunch ? 'primary' : 'default'}
                    onClick={() => {
                      selectWorkflowForLaunch(wf.id);
                      setActiveView('launch');
                    }}
                  >
                    去启动
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => openWorkflowEditorFromTemplate(wf, true)}
                  >
                    <CopyIcon size={12} />
                    复制改编
                  </Button>
                  {!wf.isBuiltin && (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => openWorkflowEditorFromTemplate(wf, false)}
                      >
                        <EditPenIcon size={12} />
                        编辑
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="danger"
                        loading={deletingWfId === wf.id}
                        loadingLabel="删除中…"
                        disabled={Boolean(deletingWfId) || hasRunsFlag}
                        onClick={() =>
                          deleteWfConfirm.trigger(wf.id, () => void handleDeleteCustomWorkflow(wf))
                        }
                      >
                        {hasRunsFlag ? '已有运行记录' : armed ? '确认删除？' : '删除'}
                      </Button>
                    </>
                  )}
                </>
              );
            };

            if (items.length === 0 && !wfEditorOpen) {
              return (
                <StatePanel
                  variant="empty"
                  title="暂无工作流模板"
                  description="创建首条自定义多步流水线，自由编排步骤、角色、模型与审查循环上限。"
                  actionLabel="新建自定义流水线"
                  onAction={() => openWorkflowEditorFromTemplate(null, false)}
                />
              );
            }

            return (
              <div className="cc-wfs-lib-split">
                <aside className="cc-wfs-lib-rail" aria-label="流水线模板目录">
                  <div className="cc-wfs-lib-rail-head">
                    <span>共 {items.length} 条模板</span>
                    <Button
                      type="button"
                      size="sm"
                      variant={wfEditorOpen ? 'default' : 'ghost'}
                      onClick={() => openWorkflowEditorFromTemplate(null, false)}
                    >
                      <PlusIcon size={12} />
                      新建自定义流水线
                    </Button>
                  </div>
                  <div className="cc-wfs-lib-rail-list">
                    {visibleLibWfs.map(renderWfRailItem)}
                    {foldedLibWfs.length > 0 && (
                      <details className="cc-wfs-lib-more" open={selectedWfIdx >= WF_RAIL_LIMIT}>
                        <summary className="cc-wfs-lib-more-summary">
                          展开其余 {foldedLibWfs.length} 条模板
                        </summary>
                        <div className="cc-wfs-lib-more-body">
                          {foldedLibWfs.map(renderWfRailItem)}
                        </div>
                      </details>
                    )}
                    {(wfEditorOpen || (selectedLibWf?.isBuiltin && customWfs.length > 0)) && (
                      <details className="cc-wfs-lib-more">
                        <summary className="cc-wfs-lib-more-summary">
                          快捷管理模板 ({customWfs.length > 0 ? `${customWfs.length} 条自定义` : `${items.length} 条`})
                        </summary>
                        <div className="cc-wfs-lib-more-body">
                          {(customWfs.length > 0 ? customWfs.slice(0, 6) : items.slice(0, 2)).map((wf) => (
                            <div key={`quick-${wf.id}`} className="cc-wfs-lib-quick-row">
                              <span className="cc-wfs-lib-quick-name" title={wf.name}>
                                {wf.name}
                              </span>
                              <div className="cc-wfs-lib-panel-actions">
                                {renderWfActionButtons(wf, false)}
                              </div>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}
                  </div>
                </aside>

                <div className="cc-wfs-lib-canvas">
                  {wfEditorOpen ? (
                    <section className="cc-wfs-lib-panel" aria-label={editingWfId ? '编辑自定义流水线' : '新建自定义流水线'}>
                      <div className="cc-wfs-lib-panel-head">
                        <div className="cc-wfs-lib-panel-title-wrap">
                          <h3 className="cc-wfs-lib-panel-title">
                            {editingWfId ? '编辑自定义流水线' : '新建自定义流水线'}
                          </h3>
                          <p className="cc-wfs-lib-panel-sub">
                            支持顺序步骤、审查门禁（VERDICT: PASS）与回跳修复循环；循环目标只能指向更早步骤以防止拓扑死环。
                          </p>
                        </div>
                        <div className="cc-wfs-lib-panel-actions">
                          <Button
                            type="button"
                            size="sm"
                            variant={wfCancelConfirm.armed ? 'danger' : 'ghost'}
                            disabled={savingWf}
                            onClick={() => {
                              const closeBuilder = () => {
                                setWfEditorOpen(false);
                                setEditingWfId(null);
                                deleteStepConfirm.disarm();
                                wfCancelConfirm.disarm();
                              };
                              if (isWfDraftDirty) {
                                wfCancelConfirm.trigger(closeBuilder);
                              } else {
                                closeBuilder();
                              }
                            }}
                          >
                            {wfCancelConfirm.armed ? '确认放弃修改？' : '取消'}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="primary"
                            loading={savingWf}
                            loadingLabel="保存中…"
                            onClick={() => void handleSaveCustomWorkflow()}
                          >
                            {editingWfId ? '保存修改' : '创建流水线'}
                          </Button>
                        </div>
                      </div>

                      <div className="cc-wf-launch-grid">
                        <label className="cc-field">
                          <span className="cc-label">流水线名称（必填）</span>
                          <input
                            className="cc-input"
                            aria-label="自定义流水线名称"
                            value={wfDraftName}
                            onChange={(e) => setWfDraftName(e.target.value)}
                            placeholder="例如：API 设计 → 实现 → 安全审查"
                          />
                        </label>
                        <label className="cc-field">
                          <span className="cc-label">场景说明</span>
                          <input
                            className="cc-input"
                            aria-label="自定义流水线说明"
                            value={wfDraftDesc}
                            onChange={(e) => setWfDraftDesc(e.target.value)}
                            placeholder="简述该流水线适用场景与产出…"
                          />
                        </label>
                      </div>

                      <div style={{ display: 'grid', gap: 10 }}>
                        {wfDraftSteps.map((s, idx) => {
                          const earlierLoopOptions: StudioSelectOption[] = [
                            { value: 'none', label: '不回跳（顺序推进）' },
                            ...wfDraftSteps.slice(0, idx).map((prevStep, pIdx) => ({
                              value: String(pIdx),
                              label: `回跳至步骤 ${String(pIdx + 1).padStart(2, '0')} (${prevStep.name || '未命名'})`,
                            })),
                          ];
                          return (
                            <div key={`draft-step-${idx}`} className="cc-wf-builder-step">
                              <div className="cc-wf-builder-step-head">
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: '1 1 180px' }}>
                                  <span className="cc-wfs-lib-step-num">{String(idx + 1).padStart(2, '0')}</span>
                                  <input
                                    className="cc-input"
                                    aria-label={`步骤 ${idx + 1} 名称`}
                                    value={s.name}
                                    placeholder="步骤名称，如 规划 / 实现 / 审查"
                                    onChange={(e) => updateDraftStep(idx, { name: e.target.value })}
                                  />
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                  <button
                                    type="button"
                                    className="cc-mini-btn"
                                    disabled={idx === 0}
                                    aria-label={`上移步骤 ${idx + 1}`}
                                    onClick={() => moveDraftStep(idx, -1)}
                                  >
                                    <ChevronUpIcon size={12} />
                                  </button>
                                  <button
                                    type="button"
                                    className="cc-mini-btn"
                                    disabled={idx === wfDraftSteps.length - 1}
                                    aria-label={`下移步骤 ${idx + 1}`}
                                    onClick={() => moveDraftStep(idx, 1)}
                                  >
                                    <ChevronDownIcon size={12} />
                                  </button>
                                  <button
                                    type="button"
                                    className={`cc-mini-btn${deleteStepConfirm.armedKey === String(idx) ? ' v3-inline-confirm-danger' : ''}`}
                                    disabled={wfDraftSteps.length <= 1}
                                    aria-label={
                                      deleteStepConfirm.armedKey === String(idx)
                                        ? `确认删除步骤 ${idx + 1}`
                                        : `删除步骤 ${idx + 1}`
                                    }
                                    onClick={() =>
                                      deleteStepConfirm.trigger(String(idx), () => removeDraftStep(idx))
                                    }
                                  >
                                    {deleteStepConfirm.armedKey === String(idx) ? (
                                      '确认删除？'
                                    ) : (
                                      <CloseIcon size={12} />
                                    )}
                                  </button>
                                </div>
                              </div>

                              <div className="cc-wf-builder-row">
                                <div className="cc-field">
                                  <span className="cc-label">默认执行器 / 模型 / 推理强度</span>
                                  <ExecutorModelEffortPicker
                                    hostId={s.hostId ?? null}
                                    harness={s.harness}
                                    channelId={s.channelId ?? null}
                                    model={s.model}
                                    effort={s.effort}
                                    targetHost={targetHost}
                                    hosts={activeHosts}
                                    subscriptionCards={subscriptionCards}
                                    quotas={quotas}
                                    modelCatalogs={modelCatalogs}
                                    enabledChannels={enabledChannels}
                                    channelById={channelById}
                                    ariaPrefix={`模板步骤 ${idx + 1} `}
                                    compact
                                    templateOnly
                                    onChange={(patch) => updateDraftStep(idx, patch)}
                                  />
                                  <StepFallbackChainEditor
                                    primaryHostId={s.hostId ?? null}
                                    primaryHarness={s.harness}
                                    primaryChannelId={s.channelId ?? null}
                                    primaryModel={s.model}
                                    fallbacks={s.fallbacks ?? []}
                                    targetHost={targetHost}
                                    hosts={activeHosts}
                                    subscriptionCards={subscriptionCards}
                                    quotas={quotas}
                                    modelCatalogs={modelCatalogs}
                                    enabledChannels={enabledChannels}
                                    channelById={channelById}
                                    ariaPrefix={`模板步骤 ${idx + 1} `}
                                    templateOnly
                                    onChange={(nextFallbacks) => updateDraftStep(idx, { fallbacks: nextFallbacks })}
                                    onError={(msg) => setError(msg)}
                                  />
                                </div>
                                <div className="cc-wf-builder-meta-grid">
                                  <div className="cc-field">
                                    <span className="cc-label">绑定团队角色</span>
                                    <StudioSelect
                                      ariaLabel={`模板步骤 ${idx + 1} 绑定角色`}
                                      value={s.role ?? ''}
                                      onChange={(v) => updateDraftStep(idx, { role: v || undefined })}
                                      options={ROLE_OPTIONS}
                                    />
                                  </div>
                                  <div className="cc-field">
                                    <span className="cc-label">权限级别</span>
                                    <StudioSelect
                                      ariaLabel={`模板步骤 ${idx + 1} 权限级别`}
                                      value={s.permissionLevel}
                                      onChange={(v) => updateDraftStep(idx, { permissionLevel: v as PermissionLevel })}
                                      options={WORKFLOW_PERMISSION_OPTIONS}
                                    />
                                  </div>
                                  <label className="cc-field">
                                    <span className="cc-label">输出产物（选填）</span>
                                    <input
                                      className="cc-input mono"
                                      value={s.outputArtifact ?? ''}
                                      placeholder="如 plan.md / review.md"
                                      onChange={(e) =>
                                        updateDraftStep(idx, { outputArtifact: e.target.value || undefined })
                                      }
                                    />
                                  </label>
                                  <div className="cc-field">
                                    <span className="cc-label">循环回跳目标</span>
                                    <StudioSelect
                                      ariaLabel={`模板步骤 ${idx + 1} 回跳目标`}
                                      value={typeof s.loopBackToStep === 'number' ? String(s.loopBackToStep) : 'none'}
                                      onChange={(v) =>
                                        updateDraftStep(
                                          idx,
                                          v === 'none'
                                            ? { loopBackToStep: undefined, maxLoops: undefined }
                                            : { loopBackToStep: Number(v), maxLoops: s.maxLoops === undefined ? 3 : s.maxLoops },
                                        )
                                      }
                                      options={earlierLoopOptions}
                                    />
                                  </div>
                                  {typeof s.loopBackToStep === 'number' && (
                                    <div className="cc-field">
                                      <span className="cc-label">默认循环上限</span>
                                      <StudioSelect
                                        ariaLabel={`模板步骤 ${idx + 1} 循环上限`}
                                        value={s.maxLoops === null ? 'unlimited' : String(s.maxLoops ?? 3)}
                                        onChange={(v) =>
                                          updateDraftStep(idx, {
                                            maxLoops: v === 'unlimited' ? null : Number(v),
                                          })
                                        }
                                        options={loopOptions(s.maxLoops)}
                                      />
                                    </div>
                                  )}
                                  <label className="cc-wf-check-label" style={{ alignSelf: 'end', paddingBottom: 6 }}>
                                    <input
                                      type="checkbox"
                                      checked={Boolean(s.reviewGate)}
                                      onChange={(e) => updateDraftStep(idx, { reviewGate: e.target.checked })}
                                    />
                                    <span>设为审查门禁（VERDICT: PASS）</span>
                                  </label>
                                </div>
                              </div>

                              <div className="cc-field">
                                <div className="cc-wf-label-row">
                                  <span className="cc-label">Prompt 模板（必填）</span>
                                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                                    {PROMPT_VARIABLES.map((v) => (
                                      <button
                                        key={v.token}
                                        type="button"
                                        className="cc-mini-btn mono"
                                        title={`插入 ${v.label}`}
                                        onClick={() =>
                                          updateDraftStep(idx, {
                                            promptTemplate: `${s.promptTemplate}${s.promptTemplate ? '\n' : ''}${v.token}`,
                                          })
                                        }
                                      >
                                        + {v.token}
                                      </button>
                                    ))}
                                  </div>
                                </div>
                                <textarea
                                  className="cc-input mono"
                                  aria-label={`模板步骤 ${idx + 1} Prompt 模板`}
                                  style={{ minHeight: 74, padding: 8, fontSize: 12, resize: 'vertical' }}
                                  value={s.promptTemplate}
                                  onChange={(e) => updateDraftStep(idx, { promptTemplate: e.target.value })}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      <div className="cc-wfs-lib-builder-foot">
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          disabled={wfDraftSteps.length >= 12}
                          onClick={addDraftStep}
                        >
                          <PlusIcon size={12} />
                          添加步骤 ({wfDraftSteps.length}/12)
                        </Button>
                        <span className="cc-wfs-lib-subbar-meta">
                          编辑完成后点击右上角主按钮保存
                        </span>
                      </div>
                    </section>
                  ) : selectedLibWf ? (
                    <section className="cc-wfs-lib-panel" aria-label="流水线模板详情检视">
                      <div className="cc-wfs-lib-panel-head">
                        <div className="cc-wfs-lib-panel-title-wrap">
                          <div className="cc-wfs-lib-panel-title-row">
                            <WorkflowIcon size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                            <h3 className="cc-wfs-lib-panel-title">{selectedLibWf.name}</h3>
                            {selectedLibWf.isBuiltin ? (
                              <Badge tone="purple">内置模板</Badge>
                            ) : (
                              <Badge>自定义</Badge>
                            )}
                          </div>
                          {selectedLibWf.description && (
                            <p className="cc-wfs-lib-panel-sub">{selectedLibWf.description}</p>
                          )}
                        </div>
                        <div className="cc-wfs-lib-panel-actions">
                          {renderWfActionButtons(selectedLibWf, true)}
                        </div>
                      </div>

                      <div className="cc-wfs-lib-step-list">
                        {selectedLibWf.steps.map((s, idx) => (
                          <div key={`lib-pv-${selectedLibWf.id}-${idx}`} className="cc-wfs-lib-step-row">
                            <span className="cc-wfs-lib-step-num">{String(idx + 1).padStart(2, '0')}</span>
                            <div className="cc-wfs-lib-step-body">
                              <div className="cc-wfs-lib-step-top">
                                <span className="cc-wfs-lib-step-name">{s.name}</span>
                                {s.reviewGate && <Badge tone="amber">审查门禁</Badge>}
                              </div>
                              <div className="cc-wfs-lib-step-meta">
                                <span className="mono" title={`${s.harness} / ${s.model}`}>
                                  {s.harness} · {shortenWorkflowModelLabel(s.model)}
                                </span>
                                <span>{permLabelMap.get(s.permissionLevel) ?? s.permissionLevel}</span>
                                {typeof s.loopBackToStep === 'number' && (
                                  <span>
                                    回跳步骤 {String(s.loopBackToStep + 1).padStart(2, '0')}（上限 {s.maxLoops ?? 3} 轮）
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>
                  ) : null}
                </div>
              </div>
            );
          })()}
        </div>
      )}
    </div>
  );
}
