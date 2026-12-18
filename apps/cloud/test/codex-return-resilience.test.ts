import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { isExhaustedRateLimitEventPayload } from '../src/context/ledger.js';
import {
  evaluateSwitchPreflight,
  isHarnessInternalBuiltinSkill,
  isHarnessInternalBuiltinSkillSlug,
} from '../src/context/preflight.js';
import { ContextService } from '../src/context/service.js';
import { createDb } from '../src/db/index.js';
import { externalSessions, hosts, projects, quotaStates, sessions, tasks } from '../src/db/schema.js';
import { createExternalSessionRoutes, ExternalSessionService } from '../src/external/routes.js';
import { HostHub } from '../src/hosts/hub.js';
import { PushService } from '../src/push/service.js';
import { isCodexResumeOrForkTimeoutError, SessionService } from '../src/sessions/service.js';
import { TaskService } from '../src/tasks/service.js';
import { WorkflowEngine } from '../src/workflows/engine.js';

describe('Codex return resilience: rate_limit telemetry, builtin skill stripping, thread/fork timeout fallback, and orphan fork dedup', () => {
  it('distinguishes benign Codex account/rateLimits/updated telemetry from genuine quota exhaustion', () => {
    // 1. Custom provider all-null rateLimits push -> NOT exhausted
    expect(
      isExhaustedRateLimitEventPayload({
        rateLimits: {
          credits: null,
          limitId: 'codex',
          primary: null,
          secondary: null,
          spendControlReached: null,
          rateLimitReachedType: null,
        },
      }),
    ).toBe(false);

    // 2. Healthy 2% usage telemetry -> NOT exhausted
    expect(
      isExhaustedRateLimitEventPayload({
        rateLimits: {
          limitId: 'codex',
          primary: { usedPercent: 2, windowDurationMins: 300 },
          secondary: { usedPercent: 12, windowDurationMins: 10080 },
        },
      }),
    ).toBe(false);

    // 3. willRetry: true transient error -> NOT exhausted
    expect(
      isExhaustedRateLimitEventPayload({
        message: 'Reconnecting... 2/5',
        willRetry: true,
      }),
    ).toBe(false);

    // 4. Exhausted 100% or rateLimitReachedType or explicit 429 error -> exhausted
    expect(
      isExhaustedRateLimitEventPayload({
        rateLimits: {
          limitId: 'codex',
          primary: { usedPercent: 100, windowDurationMins: 300 },
        },
      }),
    ).toBe(true);
    expect(
      isExhaustedRateLimitEventPayload({
        rateLimits: {
          limitId: 'codex',
          rateLimitReachedType: 'weekly',
        },
      }),
    ).toBe(true);
    expect(
      isExhaustedRateLimitEventPayload({
        message: 'HTTP 429 rate limit exceeded',
      }),
    ).toBe(true);
  });

  it('does NOT auto-switch a healthy running Codex session when benign account/rateLimits/updated arrives', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    try {
      const hub = new HostHub(dbHandle.db);
      const push = new PushService(dbHandle.db);
      const taskService = new TaskService(dbHandle.db, hub);
      const sessionService = new SessionService(dbHandle.db, hub);
      const contextService = new ContextService(dbHandle.db, hub, taskService, sessionService);
      const engine = new WorkflowEngine(dbHandle.db, hub, taskService, sessionService, contextService, push);

      const switchSpy = vi.spyOn(sessionService, 'switchExecutor');

      await dbHandle.db.insert(hosts).values({
        id: 'hst_rl_guard',
        name: 'WIN-TEST',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.16',
        tokenHash: 'hash',
        online: true,
        capabilitiesJson: ['capabilities.inspect'],
      });
      await dbHandle.db.insert(projects).values({
        id: 'prj_rl_guard',
        hostId: 'hst_rl_guard',
        name: 'demo',
        repoPath: 'E:\\githome\\demo',
      });
      await dbHandle.db.insert(tasks).values({
        id: 't_rl_guard',
        projectId: 'prj_rl_guard',
        hostId: 'hst_rl_guard',
        title: 'Codex active task',
        description: 'work',
        status: 'running',
        mode: 'main_dir',
        worktreePath: 'E:\\githome\\demo',
        harness: 'codex',
        model: 'gpt-6.1-sol',
        effort: 'xhigh',
        permissionLevel: 'full_auto',
        autoSwitchEnabled: true,
      });
      await dbHandle.db.insert(quotaStates).values({
        id: 'q_agy',
        hostId: 'hst_rl_guard',
        harness: 'antigravity',
        modelKey: 'antigravity-account',
        usedPercent: 10,
        status: 'normal',
        source: 'active_rpc',
      });

      await (engine as unknown as { handleHostEvent: (h: string, e: unknown) => Promise<void> }).handleHostEvent(
        'hst_rl_guard',
        {
          seq: 10,
          hostId: 'hst_rl_guard',
          taskId: 't_rl_guard',
          sessionId: 'ses_codex_1',
          eventType: 'rate_limit',
          payload: {
            rateLimits: {
              credits: null,
              limitId: 'codex',
              primary: null,
              secondary: null,
              spendControlReached: null,
              rateLimitReachedType: null,
            },
          },
        },
      );

      expect(switchSpy).not.toHaveBeenCalled();
    } finally {
      await dbHandle.close();
    }
  });

  it('filters Antigravity builtin skills and skips unused intermediate global MCPs when returning to origin codex', async () => {
    expect(isHarnessInternalBuiltinSkillSlug('agy-customizations')).toBe(true);
    expect(isHarnessInternalBuiltinSkillSlug('swarm_pane')).toBe(true);
    expect(isHarnessInternalBuiltinSkillSlug('tuilan-recall')).toBe(false);
    expect(
      isHarnessInternalBuiltinSkill({
        slug: 'custom-builtin',
        filePath: 'C:\\Users\\KSG\\.gemini\\antigravity\\builtin\\skills\\custom-builtin\\SKILL.md',
      }),
    ).toBe(true);

    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    try {
      const hub = new HostHub(dbHandle.db);
      await dbHandle.db.insert(hosts).values({
        id: 'hst_pf_clean',
        name: 'WIN-PF',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.16',
        tokenHash: 'hash',
        online: true,
        capabilitiesJson: ['capabilities.inspect'],
      });
      vi.spyOn(hub, 'hasHostCapability').mockReturnValue(true);
      vi.spyOn(hub, 'isHostOnline').mockReturnValue(true);
      vi.spyOn(hub, 'requestHost').mockResolvedValue({
        hostId: 'hst_pf_clean',
        worktreePath: 'E:\\githome\\tuilan-code-recall-poc',
        mcpServers: [
          {
            name: 'chrome-devtools',
            transport: 'stdio',
            configuredIn: ['antigravity', 'droid'],
            isProjectScoped: false,
            portable: true,
          },
          {
            name: 'wechat-devtools',
            transport: 'stdio',
            configuredIn: ['codex'],
            isProjectScoped: false,
            portable: true,
          },
        ],
        skills: [
          {
            slug: 'agy-customizations',
            trigger: '/agy-customizations',
            name: 'agy-customizations',
            description: 'builtin',
            source: 'global_skill',
            nativeHarnesses: ['antigravity'],
            filePath: 'C:\\Users\\KSG\\.gemini\\antigravity\\builtin\\skills\\agy-customizations\\SKILL.md',
            portable: true,
          },
          {
            slug: 'swarm_pane',
            trigger: '/swarm_pane',
            name: 'swarm_pane',
            description: 'builtin',
            source: 'global_skill',
            nativeHarnesses: ['antigravity'],
            portable: true,
          },
        ],
        plugins: [],
        ruleFiles: [],
      } as never);

      const res = await evaluateSwitchPreflight(dbHandle.db, hub, {
        hostId: 'hst_pf_clean',
        worktreePath: 'E:\\githome\\tuilan-code-recall-poc',
        sourceHarness: 'droid',
        returningToOriginHarness: true,
        targetHarness: 'codex',
        events: [],
        importedEvents: [],
      });

      expect(res.autoBridgeMcps).toEqual([]);
      expect(res.autoBridgeSkills).toEqual([]);
    } finally {
      await dbHandle.close();
    }
  });

  it('catches codex thread/fork timeout in startSessionForTask, cleans up orphan fork rollout, and succeeds via unlocked fallback', async () => {
    expect(
      isCodexResumeOrForkTimeoutError(
        'codex thread start/resume: timeout waiting for thread/fork: context deadline exceeded',
      ),
    ).toBe(true);

    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    try {
      const hub = new HostHub(dbHandle.db);
      const sessionService = new SessionService(dbHandle.db, hub);

      await dbHandle.db.insert(hosts).values({
        id: 'hst_fork_fb',
        name: 'WIN-FORK',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.16',
        tokenHash: 'hash',
        online: true,
        capabilitiesJson: [],
      });
      await dbHandle.db.insert(projects).values({
        id: 'prj_fork_fb',
        hostId: 'hst_fork_fb',
        name: 'tuilan-code-recall-poc',
        repoPath: 'E:\\githome\\tuilan-code-recall-poc',
      });
      await dbHandle.db.insert(tasks).values({
        id: 't_fork_fb',
        projectId: 'prj_fork_fb',
        hostId: 'hst_fork_fb',
        title: '推栏全量召回｜总控｜63 项',
        description: 'continue',
        status: 'failed',
        mode: 'main_dir',
        worktreePath: 'E:\\githome\\tuilan-code-recall-poc',
        harness: 'codex',
        originalHarness: 'codex',
        originExternalId: '01a21ba0-16ca-7270-9eb7-c0dd937e51be',
        model: 'gpt-6.1-sol',
        effort: 'xhigh',
        permissionLevel: 'full_auto',
      });
      await dbHandle.db.insert(externalSessions).values({
        id: 'ext_orphan_fork_1',
        hostId: 'hst_fork_fb',
        harness: 'codex',
        externalId: '01a288be-54d8-75c3-baba-b12b3d51827e',
        title: '推栏全量召回｜总控｜63 项',
        cwd: 'E:\\githome\\tuilan-code-recall-poc',
        updatedAtExt: new Date(),
        activeWriting: true,
        summaryJson: {},
      });

      const [taskRow] = await dbHandle.db.select().from(tasks).where(eq(tasks.id, 't_fork_fb'));
      const [projRow] = await dbHandle.db.select().from(projects).where(eq(projects.id, 'prj_fork_fb'));

      let callCount = 0;
      vi.spyOn(hub, 'requestHost').mockImplementation(async (_hostId, frame) => {
        if (frame.type === 'session.start') {
          callCount += 1;
          if (callCount === 1) {
            throw new Error(
              'codex thread start/resume: timeout waiting for thread/fork: context deadline exceeded',
            );
          }
          const payload = frame.payload as { resumeThreadId?: string; sessionId: string };
          expect(payload.resumeThreadId).toBeUndefined();
          return { sessionId: payload.sessionId, externalThreadId: 'codex-fresh-unlocked-1' };
        }
        return {};
      });

      const started = await sessionService.startSessionForTask(taskRow!, projRow!, {
        harness: 'codex',
        model: 'gpt-6.1-sol',
        effort: 'xhigh',
        initialPrompt: '继续推进',
        resumeThreadId: '01a21ba0-16ca-7270-9eb7-c0dd937e51be',
      });

      expect(callCount).toBe(2);
      expect(started.externalThreadId).toBe('codex-fresh-unlocked-1');

      const [orphanAfter] = await dbHandle.db
        .select()
        .from(externalSessions)
        .where(eq(externalSessions.id, 'ext_orphan_fork_1'));
      expect(orphanAfter?.activeWriting).toBe(false);
      expect((orphanAfter?.summaryJson as Record<string, unknown>)?.takenOverTaskId).toBe('t_fork_fb');

      // Also verify GET /api/external links unlinked same-title/same-cwd orphan Codex rollouts
      await dbHandle.db.insert(externalSessions).values({
        id: 'ext_orphan_fork_2',
        hostId: 'hst_fork_fb',
        harness: 'codex',
        externalId: '01a288be-fb67-7051-9980-2f35c514e9ba',
        title: '推栏全量召回｜总控｜63 项',
        cwd: 'E:\\githome\\tuilan-code-recall-poc',
        updatedAtExt: new Date(),
        activeWriting: true,
        summaryJson: {},
      });
      await dbHandle.db
        .update(sessions)
        .set({ status: 'released' })
        .where(eq(sessions.taskId, 't_fork_fb'));
      const taskService = new TaskService(dbHandle.db, hub);
      const extService = new ExternalSessionService(dbHandle.db, hub, taskService, sessionService);
      vi.spyOn(extService, 'isHostOnline').mockReturnValue(true);
      const extRouter = createExternalSessionRoutes(dbHandle.db, extService);
      const res = await extRouter.request('http://localhost/');
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items: Array<{ id: string; takenOverTaskId: string | null; activeWriting: boolean }>;
      };
      const orphan2 = body.items.find((i) => i.id === 'ext_orphan_fork_2');
      expect(orphan2?.takenOverTaskId).toBe('t_fork_fb');
      expect(orphan2?.activeWriting).toBe(false);
    } finally {
      await dbHandle.close();
    }
  });
});
