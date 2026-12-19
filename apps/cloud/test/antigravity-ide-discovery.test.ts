import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/index.js';
import { hostEvents, hosts, projects, tasks } from '../src/db/schema.js';
import {
  inspectTranscriptLiveState,
  parseExternalTranscript,
} from '../src/external/transcript.js';
import { HostHub } from '../src/hosts/hub.js';
import { SessionService } from '../src/sessions/service.js';

describe('Antigravity Desktop/IDE brain transcript.jsonl parsing & liveness', () => {
  it('parses USER_INPUT, PLANNER_RESPONSE (thinking + tool_calls + assistant reply), GENERIC tool results, cwd, and model/effort', () => {
    const raw = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-18T08:44:56Z',
        content:
          '<USER_REQUEST>\n帮我把当前 mac 上线到 cc-agent\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nActive Workspaces:\n- /Users/gordon/githome/CC-AGENT\n</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-18T08:44:58Z',
        model: 'gemini-4-carbon-high',
        thinking: 'Checking local LaunchAgent plist and host.json metadata.',
        tool_calls: [
          {
            name: 'run_command',
            args: { CommandLine: 'cc-host service status', toolSummary: 'Check service status' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-18T08:45:00Z',
        content: 'installed=true running=true PID=71922',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-18T08:45:01Z',
        content: 'Internal hidden system notice should not appear in timeline',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-18T08:45:05Z',
        model: 'gemini-4-carbon-high',
        content: '已将 MAC-DEV 上线到 cc-agent。',
      }),
    ].join('\n');

    const parsed = parseExternalTranscript('antigravity', raw);
    expect(parsed.inferredCwd).toBe('/Users/gordon/githome/CC-AGENT');
    expect(parsed.inferredTitle).toContain('帮我把当前 mac 上线到 cc-agent');
    expect(parsed.contextMeta.detectedModel).toBe('gemini-4-carbon');
    expect(parsed.contextMeta.detectedEffort).toBe('high');

    const roles = parsed.messages.map((m) => m.role);
    expect(roles).toEqual(['user', 'reasoning', 'tool', 'assistant']);
    expect(parsed.messages[0]?.text).toBe('帮我把当前 mac 上线到 cc-agent');
    expect(parsed.messages[1]?.text).toContain('LaunchAgent plist');
    expect(parsed.messages[2]?.toolMeta?.toolName).toBe('run_command');
    expect(parsed.messages[2]?.toolMeta?.outputPreview).toContain('PID=71922');
    expect(parsed.messages[3]?.text).toBe('已将 MAC-DEV 上线到 cc-agent。');

    // Completed final reply -> turnInProgress = false
    const settled = inspectTranscriptLiveState(
      'antigravity',
      raw,
      Date.parse('2026-12-18T08:46:00Z'),
    );
    expect(settled.hasDialogueMessages).toBe(true);
    expect(settled.turnInProgress).toBe(false);

    // Mid-turn with pending tool output -> turnInProgress = true
    const midTurnRaw = raw.split('\n').slice(0, 3).join('\n');
    const live = inspectTranscriptLiveState(
      'antigravity',
      midTurnRaw,
      Date.parse('2026-12-18T08:45:30Z'),
    );
    expect(live.hasDialogueMessages).toBe(true);
    expect(live.turnInProgress).toBe(true);
  });

  it('hydrates prior imported conversation context when Antigravity Desktop session/load fails with Session not found', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    const hub = new HostHub(db);
    const sessionService = new SessionService(db, hub);

    try {
      await db.insert(hosts).values({
        id: 'hst_mac_agy',
        name: 'MAC-DEV',
        os: 'darwin',
        arch: 'arm64',
        version: '0.4.18',
        tokenHash: 'hash',
        online: true,
      });
      await db.insert(projects).values({
        id: 'prj_mac_agy',
        hostId: 'hst_mac_agy',
        name: 'CC-AGENT',
        repoPath: '/Users/gordon/githome/CC-AGENT',
      });
      await db.insert(tasks).values({
        id: 't_agy_desktop',
        projectId: 'prj_mac_agy',
        hostId: 'hst_mac_agy',
        title: 'Chat History Scrolling Bug',
        description: '怎么又停了？',
        status: 'running',
        mode: 'main_dir',
        worktreePath: '/Users/gordon/githome/CC-AGENT',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        permissionLevel: 'auto_in_worktree',
        originKind: 'external_resumed',
        originExternalId: '151aac0f-f034-40f9-beff-69ede11f7a9e',
        sourceRefJson: {
          externalId: '151aac0f-f034-40f9-beff-69ede11f7a9e',
          sourceHarness: 'antigravity',
          importedMessages: [
            { role: 'user', text: '帮忙持续巡检 t-d1694dd2 并排查顶栏状态卡住' },
            { role: 'assistant', text: '[22:21 巡检正常] 总控 t-d1694dd2 仍在健康运行中。' },
          ],
        },
      });

      const [taskRow] = await db.select().from(tasks).where(eq(tasks.id, 't_agy_desktop')).limit(1);
      const [projRow] = await db.select().from(projects).where(eq(projects.id, 'prj_mac_agy')).limit(1);

      const startPayloads: Array<{ resumeThreadId?: string; initialPrompt?: string }> = [];
      vi.spyOn(hub, 'requestHost').mockImplementation(async (_hostId, frame) => {
        const p = frame.payload as { sessionId: string; resumeThreadId?: string; initialPrompt?: string };
        startPayloads.push({ resumeThreadId: p.resumeThreadId, initialPrompt: p.initialPrompt });
        if (p.resumeThreadId) {
          throw new Error('antigravity acp session/load: rpc error: {"code":-32004,"message":"Session not found"}');
        }
        return { sessionId: p.sessionId, externalThreadId: 'fresh-agy-cli-uuid' };
      });

      const ses = await sessionService.startSessionForTask(taskRow!, projRow!, {
        harness: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        resumeThreadId: '151aac0f-f034-40f9-beff-69ede11f7a9e',
        initialPrompt: '怎么又停了？',
      });

      expect(ses.externalThreadId).toBe('fresh-agy-cli-uuid');
      expect(startPayloads).toHaveLength(2);
      expect(startPayloads[0]?.resumeThreadId).toBe('151aac0f-f034-40f9-beff-69ede11f7a9e');
      expect(startPayloads[1]?.resumeThreadId).toBeUndefined();
      expect(startPayloads[1]?.initialPrompt).toContain('<prior_conversation>');
      expect(startPayloads[1]?.initialPrompt).toContain('原会话标题：Chat History Scrolling Bug');
      expect(startPayloads[1]?.initialPrompt).toContain('总控 t-d1694dd2 仍在健康运行中');
      expect(startPayloads[1]?.initialPrompt).toContain('<current_user_request>\n怎么又停了？\n</current_user_request>');

      // Timeline user bubble must stay clean (raw prompt only, no system hydration wrapper)
      const evs = await db.select().from(hostEvents).where(eq(hostEvents.taskId, 't_agy_desktop'));
      const userBubble = evs.find((e) => e.eventType === 'message');
      expect((userBubble?.payloadJson as { text?: string })?.text).toBe('怎么又停了？');
    } finally {
      sessionService.stop();
      await dbHandle.close();
    }
  });
});
