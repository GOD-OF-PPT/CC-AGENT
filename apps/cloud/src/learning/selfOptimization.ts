import { and, desc, eq } from 'drizzle-orm';
import type { AppDb } from '../db/index.js';
import { automationRuns, hostEvents, learningEpisodes, learningItems, sessions } from '../db/schema.js';
import { neutralizeEmbeddedSlashCommands } from './persona.js';
import type { ProjectFeatureTreeView } from './featureTree.js';
import type {
  ManagedProjectOptimizerSummary,
  ProjectOptimizationConfigView,
  ProjectOptimizationFindingsSummary,
  ProjectOptimizationFindingView,
  ProjectOptimizationRunView,
} from './projectOptimizer.js';
import type {
  LearningItemView,
  LearningSignalsSummary,
  ResidentEvolutionStatus,
} from './service.js';

export interface SelfEvolutionFoundationBridge {
  getResidentStatus(preferredProjectId?: string | null): Promise<ResidentEvolutionStatus>;
  listLearnings(filter?: {
    projectId?: string | null;
    scope?: 'global' | 'project' | 'all' | null;
    status?: 'proposed' | 'applied' | 'archived' | null;
  }): Promise<LearningItemView[]>;
  inspectLearningSignals(opts?: {
    projectId?: string | null;
    sinceHours?: number;
    limit?: number;
    auditCycleIndex?: number;
  }): Promise<LearningSignalsSummary>;
  getAuditDimensions(): ReadonlyArray<{
    index: number;
    slug: string;
    title: string;
    focusHint: string;
  }>;
}

export interface CcAgentSelfOptimizationStatus {
  provisioned: boolean;
  project: ResidentEvolutionStatus['project'];
  task: ResidentEvolutionStatus['task'];
  automation: ResidentEvolutionStatus['automation'];
  rotationChain?: ResidentEvolutionStatus['rotationChain'];
  recentRuns: Array<{
    id: string;
    status: string;
    note: string | null;
    triggeredAt: string;
  }>;
  nextAuditDimension: ResidentEvolutionStatus['nextAuditDimension'];
  auditDimensions: Array<{
    index: number;
    slug: string;
    title: string;
    focusHint: string;
    isNext: boolean;
  }>;
  projectLearningCounts: {
    applied: number;
    proposed: number;
    archived: number;
    total: number;
  };
  foundationDependency: {
    active: boolean;
    personaStyleCount: number;
    expressionDefectCount: number;
    defectGuardrailCount: number;
    portableSkillCount: number;
    totalFoundationCount: number;
    pendingCcAgentFrictionCount: number;
  };
  recentSignals: {
    errorCount: number;
    failedTaskCount: number;
    userCorrectionCount: number;
    boundaryOmissionCount: number;
    acceptanceRejectionCount: number;
  };
  latestResidentTurn?: {
    sessionId: string;
    status: string;
    harness: string;
    model: string;
    startedAt: string;
    endedAt: string | null;
    summaryExcerpt: string | null;
  } | null;
  projectConfig?: ProjectOptimizationConfigView | null;
  featureTree?: ProjectFeatureTreeView | null;
  optimizationRuns?: ProjectOptimizationRunView[];
  optimizationFindings?: ProjectOptimizationFindingView[];
  findingsSummary?: ProjectOptimizationFindingsSummary | null;
  managedProjects?: ManagedProjectOptimizerSummary[];
}

/**
 * System 2: CC-AGENT Self-Optimization System.
 *
 * Explicitly layered ON TOP OF System 1 (Self-Evolution Foundation):
 * - Consumes System 1's distilled personal style, human expression defect translations,
 *   proactive guardrails, and cleaned CC-AGENT friction episodes.
 * - Owns CC-AGENT's dedicated Resident Optimizer task (`t-evo-*`), independent optimizer
 *   model binding, 4-dimension rotating global architecture audits, `/feedback` routing,
 *   and CC-AGENT project-scoped rules/skills (`scope = 'project'`).
 */
export class CcAgentSelfOptimizationService {
  private readonly db: AppDb;
  private readonly foundation: SelfEvolutionFoundationBridge;

  constructor(deps: { db: AppDb; foundation: SelfEvolutionFoundationBridge }) {
    this.db = deps.db;
    this.foundation = deps.foundation;
  }

  async getStatus(preferredProjectId?: string | null): Promise<CcAgentSelfOptimizationStatus> {
    const [resident, signals] = await Promise.all([
      this.foundation.getResidentStatus(preferredProjectId),
      this.foundation.inspectLearningSignals({
        projectId: preferredProjectId,
        sinceHours: 72,
        limit: 12,
      }),
    ]);

    const projectId = resident.project?.id ?? signals.projectId ?? null;
    const projectRows = projectId
      ? await this.db
          .select({ status: learningItems.status })
          .from(learningItems)
          .where(eq(learningItems.scopeKey, projectId))
      : [];

    let applied = 0;
    let proposed = 0;
    let archived = 0;
    for (const r of projectRows) {
      if (r.status === 'applied') applied++;
      else if (r.status === 'archived') archived++;
      else proposed++;
    }

    const recentRunsRaw = resident.automation?.id
      ? await this.db
          .select()
          .from(automationRuns)
          .where(eq(automationRuns.automationId, resident.automation.id))
          .orderBy(desc(automationRuns.triggeredAt))
          .limit(6)
      : [];

    const pendingCcAgentRows = projectId
      ? await this.db
          .select({ id: learningEpisodes.id })
          .from(learningEpisodes)
          .where(and(eq(learningEpisodes.projectId, projectId), eq(learningEpisodes.status, 'pending')))
      : [];
    const pendingCcAgentFrictionCount = pendingCcAgentRows.length;

    const dims = this.foundation.getAuditDimensions();
    const nextIdx = resident.nextAuditDimension.index;
    const latestResidentTurn = resident.task?.id
      ? await this.loadLatestResidentTurn(resident.task.id).catch(() => null)
      : null;

    return {
      provisioned: resident.provisioned,
      project: resident.project,
      task: resident.task,
      automation: resident.automation,
      rotationChain: resident.rotationChain,
      recentRuns: recentRunsRaw.map((r) => ({
        id: r.id,
        status: r.status,
        note: r.note ?? null,
        triggeredAt:
          r.triggeredAt instanceof Date ? r.triggeredAt.toISOString() : String(r.triggeredAt),
      })),
      nextAuditDimension: resident.nextAuditDimension,
      auditDimensions: dims.map((d) => ({
        ...d,
        isNext: d.index === nextIdx,
      })),
      projectLearningCounts: {
        applied,
        proposed,
        archived,
        total: projectRows.length,
      },
      foundationDependency: {
        active: resident.globalCounts.total > 0,
        personaStyleCount: resident.globalCounts.personaStyle,
        expressionDefectCount: resident.globalCounts.expressionDefect,
        defectGuardrailCount: resident.globalCounts.defectGuardrail,
        portableSkillCount: resident.globalCounts.portableSkill,
        totalFoundationCount: resident.globalCounts.total,
        pendingCcAgentFrictionCount,
      },
      recentSignals: {
        errorCount: signals.errorEvents.length,
        failedTaskCount: signals.failedTasks.length,
        userCorrectionCount: signals.userCorrectionSignals.length,
        boundaryOmissionCount: signals.boundaryOmissionSignals.length,
        acceptanceRejectionCount: signals.acceptanceRejections.length,
      },
      latestResidentTurn,
    };
  }

  private async loadLatestResidentTurn(taskId: string): Promise<{
    sessionId: string;
    status: string;
    harness: string;
    model: string;
    startedAt: string;
    endedAt: string | null;
    summaryExcerpt: string | null;
  } | null> {
    const [latestSession] = await this.db
      .select()
      .from(sessions)
      .where(eq(sessions.taskId, taskId))
      .orderBy(desc(sessions.startedAt))
      .limit(1);
    if (!latestSession) return null;

    const msgRows = await this.db
      .select({
        seq: hostEvents.seq,
        payloadJson: hostEvents.payloadJson,
      })
      .from(hostEvents)
      .where(
        and(
          eq(hostEvents.taskId, taskId),
          eq(hostEvents.sessionId, latestSession.id),
          eq(hostEvents.eventType, 'message'),
        ),
      )
      .orderBy(desc(hostEvents.seq))
      .limit(240);

    let summaryExcerpt: string | null = null;
    const extractExcerpt = (
      rows: Array<{ seq: number; payloadJson: unknown }>,
    ): string | null => {
      if (rows.length === 0) return null;
      const ordered = [...rows].reverse();
      let lastUserIdx = -1;
      for (let i = 0; i < ordered.length; i++) {
        const p =
          ordered[i]?.payloadJson && typeof ordered[i]?.payloadJson === 'object'
            ? (ordered[i]!.payloadJson as Record<string, unknown>)
            : null;
        if (p?.role === 'user') lastUserIdx = i;
      }
      const chunks: string[] = [];
      let prevWasDelta = false;
      for (let i = lastUserIdx + 1; i < ordered.length; i++) {
        const p =
          ordered[i]?.payloadJson && typeof ordered[i]?.payloadJson === 'object'
            ? (ordered[i]!.payloadJson as Record<string, unknown>)
            : null;
        if (!p || p.role !== 'assistant' || typeof p.text !== 'string' || !p.text) continue;
        const isDelta = Boolean(p.delta);
        if (chunks.length > 0 && !(isDelta && prevWasDelta)) {
          chunks.push('\n');
        }
        chunks.push(p.text);
        prevWasDelta = isDelta;
      }
      const raw = chunks.join('').trim();
      if (!raw) return null;
      const compact = raw
        .replace(/^#{1,6}\s*/gm, '')
        .replace(/\*\*/g, '')
        .replace(/\[([^\]]+)\]\(file:\/\/[^)]+\)/g, '$1')
        .replace(/\n{2,}/g, ' · ')
        .replace(/\n/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim();
      return compact.length > 260 ? `${compact.slice(0, 259)}…` : compact;
    };

    summaryExcerpt = extractExcerpt(msgRows);
    if (!summaryExcerpt && latestSession.status !== 'running') {
      const recentTaskMsgs = await this.db
        .select({
          seq: hostEvents.seq,
          payloadJson: hostEvents.payloadJson,
        })
        .from(hostEvents)
        .where(and(eq(hostEvents.taskId, taskId), eq(hostEvents.eventType, 'message')))
        .orderBy(desc(hostEvents.seq))
        .limit(240);
      summaryExcerpt = extractExcerpt(recentTaskMsgs);
    }

    return {
      sessionId: latestSession.id,
      status: latestSession.status,
      harness: latestSession.harness,
      model: latestSession.model,
      startedAt:
        latestSession.startedAt instanceof Date
          ? latestSession.startedAt.toISOString()
          : String(latestSession.startedAt),
      endedAt: latestSession.endedAt
        ? latestSession.endedAt instanceof Date
          ? latestSession.endedAt.toISOString()
          : String(latestSession.endedAt)
        : null,
      summaryExcerpt,
    };
  }

  /**
   * Builds a compact System-1 -> System-2 foundation context block so CC-AGENT's
   * self-optimization runs and `/feedback` diagnoses automatically inherit the user's
   * personal style, human expression intent-translation rules, and proactive guardrails.
   */
  async buildFoundationBriefMarkdown(): Promise<string> {
    const globalItems = await this.foundation.listLearnings({
      scope: 'global',
      status: 'applied',
    });
    if (globalItems.length === 0) return '';

    const styles = globalItems.filter((i) => i.category === 'persona_style').slice(0, 3);
    const exprs = globalItems.filter((i) => i.category === 'expression_defect').slice(0, 4);
    const guardrails = globalItems.filter((i) => i.category === 'defect_guardrail').slice(0, 3);

    const lines: string[] = [
      '### 底座驱动上下文（来自 System 1「自进化记忆底座」）',
    ];
    if (exprs.length > 0) {
      lines.push(
        '- **人类表达意图转译（解读用户简短反馈时务必遵守）**：',
        ...exprs.map(
          (e) =>
            `  - ${neutralizeEmbeddedSlashCommands(e.title)}：${neutralizeEmbeddedSlashCommands(e.fixSummary).slice(0, 120)}`,
        ),
      );
    }
    if (styles.length > 0) {
      lines.push(
        '- **个人开发风格与工艺标准**：',
        ...styles.map(
          (s) =>
            `  - ${neutralizeEmbeddedSlashCommands(s.title)}：${neutralizeEmbeddedSlashCommands(s.fixSummary).slice(0, 120)}`,
        ),
      );
    }
    if (guardrails.length > 0) {
      lines.push(
        '- **工程盲区主动纠偏护栏**：',
        ...guardrails.map(
          (g) =>
            `  - ${neutralizeEmbeddedSlashCommands(g.title)}：${neutralizeEmbeddedSlashCommands(g.fixSummary).slice(0, 120)}`,
        ),
      );
    }
    return lines.join('\n');
  }
}
