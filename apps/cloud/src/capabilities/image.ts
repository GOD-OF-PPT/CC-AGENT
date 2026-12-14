import crypto from 'node:crypto';
import path from 'node:path';
import {
  createWSFrame,
  type AttachmentPayload,
  type HarnessKind,
  type SequencedEventEnvelope,
} from '@cc-agent/protocol';
import { and, eq } from 'drizzle-orm';
import { recordAudit } from '../audit/service.js';
import type { ContextService } from '../context/service.js';
import type { AppDb } from '../db/index.js';
import { artifacts, projects, tasks, type TaskRow } from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import type { SessionService } from '../sessions/service.js';

export class ImageCapabilityService {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private readonly sessionService: SessionService;
  private readonly contextService: ContextService;

  constructor(db: AppDb, hub: HostHub, sessionService: SessionService, contextService: ContextService) {
    this.db = db;
    this.hub = hub;
    this.sessionService = sessionService;
    this.contextService = contextService;
    this.hub.onHostEvent((hostId, env) => this.handleHostEvent(hostId, env));
  }

  private async handleHostEvent(_hostId: string, env: SequencedEventEnvelope): Promise<void> {
    if (env.eventType !== 'file_change' || !env.taskId) return;
    const p = (env.payload ?? {}) as Record<string, unknown>;
    if (p.artifactKind !== 'image') return;

    const relAssetPath = typeof p.relAssetPath === 'string' ? p.relAssetPath : '.agents/task/assets/design.png';
    const fileName = typeof p.fileName === 'string' ? p.fileName : path.basename(relAssetPath);
    const prompt = typeof p.prompt === 'string' ? p.prompt : '';
    const dataBase64 = typeof p.dataBase64 === 'string' ? p.dataBase64 : '';
    const mimeType = typeof p.mimeType === 'string' ? p.mimeType : 'image/png';

    const artId = `img_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await this.db.insert(artifacts).values({
      id: artId,
      taskId: env.taskId,
      sessionId: env.sessionId ?? null,
      kind: 'image',
      title: fileName,
      filePath: relAssetPath,
      mimeType,
      contentText: prompt || null,
      metaJson: {
        status: 'candidate',
        backend: 'codex-builtin',
        prompt,
        dataBase64,
        savedPath: typeof p.savedPath === 'string' ? p.savedPath : relAssetPath,
      },
    });

    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: env.taskId,
        artifactId: artId,
        artifactKind: 'image',
      }),
    );
  }

  private async assertBudget(task: TaskRow, requestedCount: number): Promise<void> {
    if (task.imageBudgetLimit === null || task.imageBudgetLimit === undefined) return; // D34: unlimited by default
    const existing = await this.db
      .select({ id: artifacts.id })
      .from(artifacts)
      .where(and(eq(artifacts.taskId, task.id), eq(artifacts.kind, 'image')));
    if (existing.length + requestedCount > task.imageBudgetLimit) {
      throw new Error(
        `已达到单任务生图预算上限 (${existing.length}/${task.imageBudgetLimit})，可在任务设置中调高或留空不限`,
      );
    }
  }

  /**
   * Generates UI design candidates via dedicated Codex Designer session built-in image_generation
   * (zero external API keys, FR-CAP-01..03, D27, D34).
   */
  async generateImage(
    task: TaskRow,
    opts: {
      prompt: string;
      refs?: string[];
      size?: string;
      n?: number;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ) {
    if (!task.worktreePath) throw new Error('Task worktree is not initialized');
    const count = Math.max(1, Math.min(opts.n ?? 1, 4));
    await this.assertBudget(task, count);

    const [proj] = await this.db.select().from(projects).where(eq(projects.id, task.projectId)).limit(1);
    if (!proj) throw new Error('Project not found');

    const size = opts.size?.trim() || '1024x1024';
    const refText = opts.refs?.length ? `\n参考图：${opts.refs.join(', ')}` : '';
    const designerPrompt = `[GENERATE_IMAGE] size=${size} count=${count}\n请使用 Codex 内置图像生成工具生成 ${count} 张设计稿并保存到 .agents/task/assets/：\n${opts.prompt}${refText}`;

    const session = await this.sessionService.startSessionForTask(task, proj, {
      harness: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'high',
      permissionLevel: 'auto_in_worktree',
      initialPrompt: designerPrompt,
    });

    await recordAudit(this.db, {
      actor: opts.actor,
      action: 'capability.image.generate',
      targetType: 'task',
      targetId: task.id,
      detail: { sessionId: session.id, size, count, backend: 'codex-builtin' },
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    return { ok: true, sessionId: session.id, backend: 'codex-builtin', size, count };
  }

  async editImage(
    task: TaskRow,
    opts: {
      imagePath: string;
      prompt: string;
      maskPath?: string;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ) {
    if (!task.worktreePath) throw new Error('Task worktree is not initialized');
    await this.assertBudget(task, 1);

    const [proj] = await this.db.select().from(projects).where(eq(projects.id, task.projectId)).limit(1);
    if (!proj) throw new Error('Project not found');

    const editPrompt = `[GENERATE_IMAGE] [EDIT_IMAGE] source=${opts.imagePath}${opts.maskPath ? ` mask=${opts.maskPath}` : ''}\n请基于原图执行编辑并输出新设计稿：\n${opts.prompt}`;
    const session = await this.sessionService.startSessionForTask(task, proj, {
      harness: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'high',
      permissionLevel: 'auto_in_worktree',
      initialPrompt: editPrompt,
    });

    await recordAudit(this.db, {
      actor: opts.actor,
      action: 'capability.image.edit',
      targetType: 'task',
      targetId: task.id,
      detail: { sessionId: session.id, imagePath: opts.imagePath },
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    return { ok: true, sessionId: session.id, backend: 'codex-builtin' };
  }

  async adoptArtifact(
    taskId: string,
    artifactId: string,
    actor: string,
    ip?: string,
    userAgent?: string,
  ) {
    const [art] = await this.db
      .select()
      .from(artifacts)
      .where(and(eq(artifacts.id, artifactId), eq(artifacts.taskId, taskId)))
      .limit(1);
    if (!art) throw new Error('Image artifact not found');

    const nextMeta = { ...(art.metaJson ?? {}), status: 'adopted', adoptedAt: new Date().toISOString() };
    await this.db.update(artifacts).set({ metaJson: nextMeta }).where(eq(artifacts.id, art.id));

    await recordAudit(this.db, {
      actor,
      action: 'artifact.image.adopted',
      targetType: 'artifact',
      targetId: art.id,
      detail: { taskId, filePath: art.filePath },
      ip,
      userAgent,
    });

    this.hub.broadcastToClients(
      createWSFrame('task.updated', { taskId, artifactId: art.id, adopted: true }),
    );
    return { ok: true, id: art.id, status: 'adopted', filePath: art.filePath };
  }

  /**
   * Passes an adopted design image to a downstream implementer harness as a multimodal input
   * (Antigravity/Droid ACP `image` content block, Codex `localImage`, Claude staged path — FR-CAP-04).
   */
  async dispatchImageToImplementer(
    task: TaskRow,
    artifactId: string,
    opts: {
      targetHarness?: HarnessKind;
      targetModel?: string;
      targetEffort?: string;
      prompt?: string;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ) {
    const [art] = await this.db
      .select()
      .from(artifacts)
      .where(and(eq(artifacts.id, artifactId), eq(artifacts.taskId, task.id)))
      .limit(1);
    if (!art || !art.filePath) throw new Error('Image artifact not found');

    const [proj] = await this.db.select().from(projects).where(eq(projects.id, task.projectId)).limit(1);
    if (!proj) throw new Error('Project not found');

    let dataBase64 = typeof (art.metaJson as Record<string, unknown>)?.dataBase64 === 'string'
      ? String((art.metaJson as Record<string, unknown>).dataBase64)
      : '';
    if (!dataBase64) {
      const readRes = await this.contextService.readTaskArtifact(task, art.filePath, true);
      if (!readRes.exists || !readRes.content) {
        throw new Error(`Artifact image not readable on host: ${art.filePath}`);
      }
      dataBase64 = readRes.content;
    }

    const attachment: AttachmentPayload = {
      name: path.basename(art.filePath),
      mimeType: art.mimeType || 'image/png',
      dataBase64,
    };

    const harness = opts.targetHarness ?? 'antigravity';
    const defaultModels: Record<HarnessKind, { model: string; effort: string }> = {
      codex: { model: 'gpt-6.2-sol', effort: 'xhigh' },
      claude: { model: 'opus', effort: 'high' },
      droid: { model: 'claude-opus-5-5', effort: 'high' },
      antigravity: { model: 'gemini4-carbon', effort: 'high' },
      dsh: { model: 'deepseek-official/deepseek-v4-flash', effort: 'high' },
      pty: { model: '', effort: '' },
    };

    const implPrompt =
      opts.prompt?.trim() ||
      `请参照附带的设计稿图片（${art.filePath}）在当前 worktree 中实现页面布局、视觉 Token 与交互细节，并补充测试。`;

    const session = await this.sessionService.startSessionForTask(task, proj, {
      harness,
      model: opts.targetModel?.trim() || defaultModels[harness].model,
      effort: opts.targetEffort?.trim() || defaultModels[harness].effort,
      permissionLevel: 'auto_in_worktree',
      initialPrompt: implPrompt,
      attachments: [attachment],
    });

    await recordAudit(this.db, {
      actor: opts.actor,
      action: 'capability.image.dispatched',
      targetType: 'task',
      targetId: task.id,
      detail: { artifactId: art.id, targetHarness: harness, sessionId: session.id },
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    return { ok: true, sessionId: session.id, harness, artifactId: art.id };
  }
}
