import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/index.js';
import { externalSessions, hosts } from '../src/db/schema.js';
import {
  ExternalSessionService,
  isBinaryNonTextTranscriptPath,
} from '../src/external/routes.js';
import { HostHub } from '../src/hosts/hub.js';

describe('ExternalSessionService bandwidth guards & incremental scan', () => {
  it('classifies binary SQLite/protobuf stores cleanly while keeping JSONL/Zstd text readable', () => {
    expect(isBinaryNonTextTranscriptPath('/Users/gordon/.gemini/antigravity/conversations/abc.db')).toBe(true);
    expect(isBinaryNonTextTranscriptPath('/Users/gordon/.gemini/antigravity/conversations/abc.pb')).toBe(true);
    expect(isBinaryNonTextTranscriptPath('/Users/gordon/.gemini/antigravity/conversations/abc.db-wal')).toBe(true);
    expect(isBinaryNonTextTranscriptPath('/Users/gordon/.gemini/antigravity/conversations/abc.sqlite3')).toBe(true);
    expect(isBinaryNonTextTranscriptPath('/Users/gordon/.gemini/antigravity/brain/abc/.system_generated/logs/transcript.jsonl')).toBe(false);
    expect(isBinaryNonTextTranscriptPath('/Users/gordon/.dsh/sessions/p/s/session.jsonl.zstd')).toBe(false);
    expect(isBinaryNonTextTranscriptPath('/Users/gordon/.codex/sessions/2026/12/28/rollout.jsonl')).toBe(false);
    expect(isBinaryNonTextTranscriptPath(null)).toBe(false);
  });

  it('never issues external.read or git.worktree.read_file for .db/.pb files while still pruning empty <=440KB .db probes', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    const hub = new HostHub(db);
    const service = new ExternalSessionService(db, hub);

    try {
      await db.insert(hosts).values({
        id: 'hst_mac_bin',
        name: 'MAC-DEV',
        os: 'darwin',
        arch: 'amd64',
        version: '0.4.36',
        tokenHash: 'hash_bin',
        online: true,
      });

      vi.spyOn(hub, 'isHostOnline').mockReturnValue(true);
      vi.spyOn(hub, 'hasHostCapability').mockImplementation((_hid, cap) =>
        ['external.read', 'external.read_range', 'external.scan_meta'].includes(cap),
      );

      const seenRpcTypes: string[] = [];
      vi.spyOn(hub, 'requestHost').mockImplementation(async (_hid, frame) => {
        seenRpcTypes.push(frame.type);
        if (frame.type === 'external.scan') {
          return {
            fingerprint: 'fp-bin-1',
            items: [
              {
                harness: 'antigravity',
                externalId: 'real-sqlite-conv',
                title: 'Real Antigravity SQLite Chat',
                cwd: '/Users/gordon/githome/CC-AGENT',
                updatedAt: '2026-12-28T01:00:00Z',
                activeWriting: false,
                filePath: '/Users/gordon/.gemini/antigravity/conversations/real-sqlite-conv.db',
                fileSize: 4_500_000,
              },
              {
                harness: 'antigravity',
                externalId: 'legacy-pb-conv',
                title: 'Antigravity Conversation legacy-p',
                updatedAt: '2026-12-28T01:05:00Z',
                activeWriting: false,
                filePath: '/Users/gordon/.gemini/antigravity/conversations/legacy-pb-conv.pb',
                fileSize: 1_900_000,
              },
              {
                harness: 'antigravity',
                externalId: 'empty-probe-db',
                title: 'Antigravity Conversation empty-pr',
                updatedAt: '2026-12-28T01:02:00Z',
                activeWriting: false,
                filePath: '/Users/gordon/.gemini/antigravity/conversations/empty-probe-db.db',
                fileSize: 320_000,
              },
            ],
          };
        }
        throw new Error(`Unexpected RPC ${frame.type}`);
      });

      await service.discoverHostWorkspace('hst_mac_bin', { skipProjects: true });

      // Must issue ONLY external.scan, zero external.read and zero git.worktree.read_file
      expect(seenRpcTypes).toEqual(['external.scan']);

      const rows = await db
        .select()
        .from(externalSessions)
        .where(eq(externalSessions.hostId, 'hst_mac_bin'));
      const ids = rows.map((r) => r.externalId).sort();
      // Empty 320KB untitled .db probe was pruned using fileSize alone; real .db and .pb remain
      expect(ids).toEqual(['legacy-pb-conv', 'real-sqlite-conv']);

      // Opening preview on a binary .db session must also issue zero host RPCs
      const realRow = rows.find((r) => r.externalId === 'real-sqlite-conv')!;
      const preview = await service.getSessionPreview(realRow.id);
      expect(preview).not.toBeNull();
      expect(preview!.messages).toEqual([]);
      expect(seenRpcTypes).toEqual(['external.scan']);
    } finally {
      service.stop();
      await hub.closeAll();
      await dbHandle.close();
    }
  });

  it('uses ifNoneMatch fingerprint short-circuit and probes only when fileSize changes with skipHead=true', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    const hub = new HostHub(db);
    const service = new ExternalSessionService(db, hub);

    try {
      await db.insert(hosts).values({
        id: 'hst_mac_inc',
        name: 'MAC-DEV',
        os: 'darwin',
        arch: 'amd64',
        version: '0.4.36',
        tokenHash: 'hash_inc',
        online: true,
      });

      vi.spyOn(hub, 'isHostOnline').mockReturnValue(true);
      vi.spyOn(hub, 'hasHostCapability').mockImplementation((_hid, cap) =>
        ['external.read', 'external.read_range', 'external.scan_meta'].includes(cap),
      );

      let phase = 1;
      const scanPayloads: Array<Record<string, unknown>> = [];
      const readPayloads: Array<Record<string, unknown>> = [];

      const jsonlV1 = [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: 'codex-inc-1', cwd: '/Users/gordon/githome/CC-AGENT' },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-28T01:10:00Z',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'First prompt' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-28T01:10:05Z',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'First reply' }],
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-28T01:10:06Z',
          payload: { type: 'task_complete' },
        }),
      ].join('\n');

      const jsonlV2 =
        jsonlV1 +
        '\n' +
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-28T01:11:00Z',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Second reply after growth' }],
          },
        });

      vi.spyOn(hub, 'requestHost').mockImplementation(async (_hid, frame) => {
        if (frame.type === 'external.scan') {
          const p = (frame.payload ?? {}) as Record<string, unknown>;
          scanPayloads.push(p);
          if (phase === 1) {
            return {
              fingerprint: 'fp-v1',
              items: [
                {
                  harness: 'codex',
                  externalId: 'codex-inc-1',
                  title: 'Incremental Codex Thread',
                  cwd: '/Users/gordon/githome/CC-AGENT',
                  updatedAt: '2026-12-28T01:10:06Z',
                  activeWriting: false,
                  filePath: '/Users/gordon/.codex/sessions/2026/12/28/rollout-codex-inc-1.jsonl',
                  fileSize: jsonlV1.length,
                },
              ],
            };
          }
          if (phase === 2) {
            return { unchanged: true, fingerprint: 'fp-v1' };
          }
          return {
            fingerprint: 'fp-v2',
            items: [
              {
                harness: 'codex',
                externalId: 'codex-inc-1',
                title: 'Incremental Codex Thread',
                cwd: '/Users/gordon/githome/CC-AGENT',
                updatedAt: '2026-12-28T01:11:00Z',
                activeWriting: false,
                filePath: '/Users/gordon/.codex/sessions/2026/12/28/rollout-codex-inc-1.jsonl',
                fileSize: jsonlV2.length,
              },
            ],
          };
        }
        if (frame.type === 'external.read') {
          const p = (frame.payload ?? {}) as Record<string, unknown>;
          readPayloads.push(p);
          const content = phase < 3 ? jsonlV1 : jsonlV2;
          return {
            path: p.filePath,
            content,
            size: content.length,
            startOffset: 0,
            endOffset: content.length,
            hasMoreBefore: false,
            truncated: false,
          };
        }
        throw new Error(`Unexpected RPC ${frame.type}`);
      });

      // Phase 1: Initial discovery reads the new session once to populate preview cache
      await service.discoverHostWorkspace('hst_mac_inc', { skipProjects: true });
      expect(scanPayloads).toHaveLength(1);
      expect(scanPayloads[0]?.ifNoneMatch).toBeUndefined();
      expect(readPayloads).toHaveLength(1);
      expect(readPayloads[0]?.skipHead).toBeUndefined();

      // Phase 2: Unchanged scan sends ifNoneMatch='fp-v1', gets unchanged=true, issues ZERO external.read
      // and still reports accurate discoveredSessions count
      phase = 2;
      const phase2Res = await service.discoverHostWorkspace('hst_mac_inc', { skipProjects: true });
      expect(phase2Res.discoveredSessions).toBe(1);
      expect(scanPayloads).toHaveLength(2);
      expect(scanPayloads[1]?.ifNoneMatch).toBe('fp-v1');
      expect(readPayloads).toHaveLength(1);

      // Phase 3: File grows -> sends ifNoneMatch='fp-v1', gets new size -> triggers ONE lightweight skipHead tail read
      phase = 3;
      await service.discoverHostWorkspace('hst_mac_inc', { skipProjects: true });
      expect(scanPayloads).toHaveLength(3);
      expect(readPayloads).toHaveLength(2);
      expect(readPayloads[1]?.skipHead).toBe(true);
      expect(readPayloads[1]?.maxBytes).toBe(98_304);
    } finally {
      service.stop();
      await hub.closeAll();
      await dbHandle.close();
    }
  });

  it('backs off after external.read failure/timeout and retries immediately once fileSize changes', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    const hub = new HostHub(db);
    const service = new ExternalSessionService(db, hub);

    try {
      await db.insert(hosts).values({
        id: 'hst_mac_cd',
        name: 'MAC-DEV',
        os: 'darwin',
        arch: 'amd64',
        version: '0.4.36',
        tokenHash: 'hash_cd',
        online: true,
      });

      vi.spyOn(hub, 'isHostOnline').mockReturnValue(true);
      vi.spyOn(hub, 'hasHostCapability').mockImplementation((_hid, cap) =>
        ['external.read', 'external.read_range', 'external.scan_meta'].includes(cap),
      );

      let fileSize = 5000;
      let shouldTimeout = true;
      let readCalls = 0;

      vi.spyOn(hub, 'requestHost').mockImplementation(async (_hid, frame) => {
        if (frame.type === 'external.scan') {
          return {
            fingerprint: `fp-${fileSize}`,
            items: [
              {
                harness: 'claude',
                externalId: 'claude-timeout-1',
                title: 'Claude Session claude-t',
                cwd: '/Users/gordon/githome/CC-AGENT',
                updatedAt: '2026-12-28T01:20:00Z',
                activeWriting: false,
                filePath: '/Users/gordon/.claude/projects/demo/claude-timeout-1.jsonl',
                fileSize,
              },
            ],
          };
        }
        if (frame.type === 'external.read') {
          readCalls++;
          if (shouldTimeout) {
            throw new Error('Host RPC external.read timed out after 10000ms');
          }
          const body = JSON.stringify({
            type: 'user',
            message: { role: 'user', content: 'Recovered after file growth' },
          });
          return {
            path: '/Users/gordon/.claude/projects/demo/claude-timeout-1.jsonl',
            content: body,
            size: fileSize,
            startOffset: 0,
            endOffset: fileSize,
            hasMoreBefore: false,
            truncated: false,
          };
        }
        throw new Error(`Unexpected RPC ${frame.type} (must not fallback to git.worktree.read_file on timeout)`);
      });

      // Cycle 1: external.read times out -> must NOT fallback to git.worktree.read_file, records cooldown
      await service.discoverHostWorkspace('hst_mac_cd', { skipProjects: true });
      expect(readCalls).toBe(1);

      // Cycle 2: same fileSize -> still in cooldown -> 0 external.read calls!
      await service.discoverHostWorkspace('hst_mac_cd', { skipProjects: true });
      expect(readCalls).toBe(1);

      // Cycle 3: file grows -> cooldown cleared immediately -> retries and succeeds!
      fileSize = 6200;
      shouldTimeout = false;
      await service.discoverHostWorkspace('hst_mac_cd', { skipProjects: true });
      expect(readCalls).toBe(2);
    } finally {
      service.stop();
      await hub.closeAll();
      await dbHandle.close();
    }
  });
});
