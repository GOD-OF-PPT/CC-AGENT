import type { ThreadQueueItemPayload, WSFrame } from '@cc-agent/protocol';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { AuthEnv } from '../src/auth/middleware.js';
import { createDb } from '../src/db/index.js';
import { hosts, projects, tasks } from '../src/db/schema.js';
import { HostHub } from '../src/hosts/hub.js';
import { SessionService } from '../src/sessions/service.js';
import { createTaskRoutes } from '../src/tasks/routes.js';
import { TaskService } from '../src/tasks/service.js';

interface QueueBroadcastPayload {
  taskId: string;
  revision: number;
  paused?: boolean;
  items: ThreadQueueItemPayload[];
}

function snapshotSignature(items: ThreadQueueItemPayload[]): string {
  return JSON.stringify(
    items.map((it) => ({
      id: it.id,
      position: it.position,
      prompt: it.prompt,
      status: it.status,
      chips: it.chips ?? [],
    })),
  );
}

async function createQueueTestHarness(suffix: string) {
  const dbHandle = await createDb('memory://');
  await dbHandle.ensureSchema();
  const hub = new HostHub(dbHandle.db);
  const broadcasts: QueueBroadcastPayload[] = [];
  vi.spyOn(hub, 'broadcastToClients').mockImplementation((frame: WSFrame) => {
    if (frame.type === 'thread.queue.updated' && frame.payload) {
      broadcasts.push(frame.payload as QueueBroadcastPayload);
    }
  });

  const sessionService = new SessionService(dbHandle.db, hub);
  const taskService = new TaskService(dbHandle.db, hub, sessionService);
  const hostId = `hst_qrev_${suffix}`;
  const projectId = `prj_qrev_${suffix}`;
  const taskId = `t_qrev_${suffix}`;

  await dbHandle.db.insert(hosts).values({
    id: hostId,
    name: `HOST-${suffix}`,
    os: 'darwin',
    arch: 'arm64',
    version: '0.4.21',
    tokenHash: 'hash',
    online: true,
    capabilitiesJson: ['session.steer'],
  });
  await dbHandle.db.insert(projects).values({
    id: projectId,
    hostId,
    name: 'cc-agent',
    repoPath: '/tmp/cc-agent',
  });
  await dbHandle.db.insert(tasks).values({
    id: taskId,
    projectId,
    hostId,
    title: `Queue revision sync ${suffix}`,
    description: 'queue revision contract test',
    status: 'running',
    mode: 'main_dir',
    worktreePath: '/tmp/cc-agent',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    permissionLevel: 'auto_in_worktree',
  });

  const app = new Hono<AuthEnv>();
  app.use('*', async (c, next) => {
    c.set('auth', {
      sessionId: 'ses_test',
      csrfToken: 'csrf_test',
      user: {
        id: 'u_test',
        username: 'gordon',
        displayName: 'Gordon',
        preferencesJson: {},
      },
    } as never);
    await next();
  });
  app.route('/api/tasks', createTaskRoutes(dbHandle.db, taskService, sessionService));

  async function reqJson<T>(path: string, init?: RequestInit): Promise<{ status: number; data: T }> {
    const res = await app.request(`http://localhost${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...(init?.headers ?? {}),
      },
    });
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

  return {
    dbHandle,
    hub,
    sessionService,
    taskId,
    broadcasts,
    reqJson,
    async close() {
      sessionService.stop();
      await dbHandle.close();
    },
  };
}

describe('Cloud monotonic queueRevision synchronization', () => {
  it('returns consistent revisions across detail, list, mutations, and WS broadcasts including initial empty and cleared empty snapshots', async () => {
    const ctx = await createQueueTestHarness('lifecycle');
    try {
      // Empty initial state: detail and list agree on queueRevision === 0 and items === []
      const initDetail = await ctx.reqJson<{
        queueItems: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}`);
      const initList = await ctx.reqJson<{
        items: ThreadQueueItemPayload[];
        paused: boolean;
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/queue`);

      expect(initDetail.status).toBe(200);
      expect(initList.status).toBe(200);
      expect(initDetail.data.queueItems).toEqual([]);
      expect(initDetail.data.queueRevision).toBe(0);
      expect(initList.data.items).toEqual([]);
      expect(initList.data.paused).toBe(false);
      expect(initList.data.queueRevision).toBe(0);

      // Enqueue #1 -> revision strictly increases, matches WS broadcast, detail, and list
      const enq1 = await ctx.reqJson<{
        queued: true;
        item: ThreadQueueItemPayload;
        items: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ prompt: '第一条排队消息', dispatchMode: 'queue' }),
      });
      expect(enq1.status).toBe(202);
      expect(enq1.data.queueRevision).toBeGreaterThan(0);
      expect(enq1.data.items).toHaveLength(1);

      const enq2 = await ctx.reqJson<{
        queued: true;
        item: ThreadQueueItemPayload;
        items: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ prompt: '第二条排队消息', dispatchMode: 'queue' }),
      });
      expect(enq2.status).toBe(202);
      expect(enq2.data.queueRevision).toBeGreaterThan(enq1.data.queueRevision);
      expect(enq2.data.items).toHaveLength(2);

      // Ready parity: detail, list, and latest WS broadcast match exact revision & items
      const [readyDetail, readyList] = await Promise.all([
        ctx.reqJson<{ queueItems: ThreadQueueItemPayload[]; queueRevision: number }>(
          `/api/tasks/${ctx.taskId}`,
        ),
        ctx.reqJson<{ items: ThreadQueueItemPayload[]; paused: boolean; queueRevision: number }>(
          `/api/tasks/${ctx.taskId}/queue`,
        ),
      ]);
      const latestWs = ctx.broadcasts[ctx.broadcasts.length - 1]!;
      expect(readyDetail.data.queueRevision).toBe(enq2.data.queueRevision);
      expect(readyList.data.queueRevision).toBe(enq2.data.queueRevision);
      expect(latestWs.revision).toBe(enq2.data.queueRevision);
      expect(snapshotSignature(readyDetail.data.queueItems)).toBe(snapshotSignature(enq2.data.items));
      expect(snapshotSignature(readyList.data.items)).toBe(snapshotSignature(enq2.data.items));
      expect(snapshotSignature(latestWs.items)).toBe(snapshotSignature(enq2.data.items));

      // Clear queue -> versioned empty snapshot across REST, WS, detail, and list
      const cleared = await ctx.reqJson<{
        items: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/queue`, { method: 'DELETE' });
      expect(cleared.status).toBe(200);
      expect(cleared.data.items).toEqual([]);
      expect(cleared.data.queueRevision).toBeGreaterThan(enq2.data.queueRevision);

      const wsAfterClear = ctx.broadcasts[ctx.broadcasts.length - 1]!;
      expect(wsAfterClear.revision).toBe(cleared.data.queueRevision);
      expect(wsAfterClear.items).toEqual([]);
      expect(wsAfterClear.paused).toBe(false);

      const [emptyDetail, emptyList] = await Promise.all([
        ctx.reqJson<{ queueItems: ThreadQueueItemPayload[]; queueRevision: number }>(
          `/api/tasks/${ctx.taskId}`,
        ),
        ctx.reqJson<{ items: ThreadQueueItemPayload[]; paused: boolean; queueRevision: number }>(
          `/api/tasks/${ctx.taskId}/queue`,
        ),
      ]);
      expect(emptyDetail.data.queueItems).toEqual([]);
      expect(emptyDetail.data.queueRevision).toBe(cleared.data.queueRevision);
      expect(emptyList.data.items).toEqual([]);
      expect(emptyList.data.queueRevision).toBe(cleared.data.queueRevision);
    } finally {
      await ctx.close();
    }
  });

  it('serializes burst mutations, concurrent reads, and reorder commits so revisions stay monotonic and same-revision content is identical', async () => {
    const ctx = await createQueueTestHarness('burst');
    try {
      const a = await ctx.sessionService.enqueueMessage(ctx.taskId, 'A');
      const b = await ctx.sessionService.enqueueMessage(ctx.taskId, 'B');
      const c = await ctx.sessionService.enqueueMessage(ctx.taskId, 'C');

      const observedByRevision = new Map<number, string>();
      const recordSnapshot = (rev: number, items: ThreadQueueItemPayload[]) => {
        // Positions of active user items must always be strictly unique and ordered (never mid-reorder corrupt)
        const positions = items.map((it) => it.position);
        expect(new Set(positions).size).toBe(positions.length);
        const sig = snapshotSignature(items);
        const prevSig = observedByRevision.get(rev);
        if (prevSig !== undefined) {
          expect(sig).toBe(prevSig);
        } else {
          observedByRevision.set(rev, sig);
        }
      };

      recordSnapshot(c.queueRevision, c.items);

      // 1) Reorder [C, A, B] alongside concurrent detail/list reads -> readers see either pre-reorder [A, B, C]
      //    at old revision or post-reorder [C, A, B] at new revision, never a half-reordered state
      const [reorderRes, preOrPostDetail, preOrPostList] = await Promise.all([
        ctx.reqJson<{ items: ThreadQueueItemPayload[]; queueRevision: number }>(
          `/api/tasks/${ctx.taskId}/queue/reorder`,
          { method: 'POST', body: JSON.stringify({ orderedIds: [c.item.id, a.item.id, b.item.id] }) },
        ),
        ctx.reqJson<{ queueItems: ThreadQueueItemPayload[]; queueRevision: number }>(
          `/api/tasks/${ctx.taskId}`,
        ),
        ctx.reqJson<{ items: ThreadQueueItemPayload[]; queueRevision: number }>(
          `/api/tasks/${ctx.taskId}/queue`,
        ),
      ]);
      expect(reorderRes.data.items.map((it) => it.id)).toEqual([c.item.id, a.item.id, b.item.id]);
      expect(reorderRes.data.items.map((it) => it.position)).toEqual([1, 2, 3]);
      recordSnapshot(reorderRes.data.queueRevision, reorderRes.data.items);
      recordSnapshot(preOrPostDetail.data.queueRevision, preOrPostDetail.data.queueItems);
      recordSnapshot(preOrPostList.data.queueRevision, preOrPostList.data.items);

      // 2) Fire overlapping burst mutations (update + enqueue + delete) alongside concurrent reads
      const [read1, updateRes, read2, enqDRes, read3, delBRes, read4] =
        await Promise.all([
          ctx.reqJson<{ queueItems: ThreadQueueItemPayload[]; queueRevision: number }>(
            `/api/tasks/${ctx.taskId}`,
          ),
          ctx.reqJson<{ items: ThreadQueueItemPayload[]; queueRevision: number }>(
            `/api/tasks/${ctx.taskId}/queue/${a.item.id}`,
            { method: 'PATCH', body: JSON.stringify({ prompt: 'A-edited' }) },
          ),
          ctx.reqJson<{ items: ThreadQueueItemPayload[]; queueRevision: number }>(
            `/api/tasks/${ctx.taskId}/queue`,
          ),
          ctx.reqJson<{ item: ThreadQueueItemPayload; items: ThreadQueueItemPayload[]; queueRevision: number }>(
            `/api/tasks/${ctx.taskId}/messages`,
            { method: 'POST', body: JSON.stringify({ prompt: 'D', dispatchMode: 'queue' }) },
          ),
          ctx.reqJson<{ queueItems: ThreadQueueItemPayload[]; queueRevision: number }>(
            `/api/tasks/${ctx.taskId}`,
          ),
          ctx.reqJson<{ items: ThreadQueueItemPayload[]; queueRevision: number }>(
            `/api/tasks/${ctx.taskId}/queue/${b.item.id}`,
            { method: 'DELETE' },
          ),
          ctx.reqJson<{ items: ThreadQueueItemPayload[]; queueRevision: number }>(
            `/api/tasks/${ctx.taskId}/queue`,
          ),
        ]);

      for (const frame of ctx.broadcasts) {
        recordSnapshot(frame.revision, frame.items);
      }
      // Every broadcast emitted on WS must be strictly monotonic
      for (let i = 1; i < ctx.broadcasts.length; i++) {
        expect(ctx.broadcasts[i]!.revision).toBeGreaterThan(ctx.broadcasts[i - 1]!.revision);
      }

      // Every concurrent REST read and mutation response agrees with same-revision content invariant
      recordSnapshot(read1.data.queueRevision, read1.data.queueItems);
      recordSnapshot(updateRes.data.queueRevision, updateRes.data.items);
      recordSnapshot(read2.data.queueRevision, read2.data.items);
      recordSnapshot(enqDRes.data.queueRevision, enqDRes.data.items);
      recordSnapshot(read3.data.queueRevision, read3.data.queueItems);
      recordSnapshot(delBRes.data.queueRevision, delBRes.data.items);
      recordSnapshot(read4.data.queueRevision, read4.data.items);

      // Final convergence check
      const finalSnap = await ctx.sessionService.getQueueSnapshot(ctx.taskId);
      const lastWs = ctx.broadcasts[ctx.broadcasts.length - 1]!;
      expect(finalSnap.queueRevision).toBe(lastWs.revision);
      expect(snapshotSignature(finalSnap.items)).toBe(snapshotSignature(lastWs.items));
      expect(finalSnap.items.map((it) => it.prompt)).toEqual(['C', 'A-edited', 'D']);
    } finally {
      await ctx.close();
    }
  });

  it('recovers monotonic queueRevision from persisted rows across a simulated Cloud restart without regressing', async () => {
    const ctx = await createQueueTestHarness('restart');
    try {
      const enq = await ctx.sessionService.enqueueMessage(ctx.taskId, 'before-restart');
      const cleared = await ctx.sessionService.clearUserQueueItems(ctx.taskId);
      expect(cleared.items).toEqual([]);
      expect(cleared.queueRevision).toBeGreaterThan(enq.queueRevision);

      // Simulate a fresh SessionService instance after Cloud process restart against the same DB
      const restartedService = new SessionService(ctx.dbHandle.db, ctx.hub);
      try {
        const snapAfterRestart = await restartedService.getQueueSnapshot(ctx.taskId);
        expect(snapAfterRestart.items).toEqual([]);
        expect(snapAfterRestart.queueRevision).toBe(cleared.queueRevision);

        const enqAfterRestart = await restartedService.enqueueMessage(ctx.taskId, 'after-restart');
        expect(enqAfterRestart.queueRevision).toBeGreaterThan(cleared.queueRevision);
        expect(enqAfterRestart.items).toHaveLength(1);
      } finally {
        restartedService.stop();
      }
    } finally {
      await ctx.close();
    }
  });

  it('guards content edits per item while preserving queue order and attachments', async () => {
    const ctx = await createQueueTestHarness('conditional-edit');
    try {
      const base = `/api/tasks/${ctx.taskId}`;
      const citation = { id: 'ref-1', kind: 'file', label: 'README', value: 'README.md' };
      const original = await ctx.reqJson<{ item: ThreadQueueItemPayload }>(`${base}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          prompt: 'Original',
          chips: [citation],
          attachments: [{ name: 'draft.txt', mimeType: 'text/plain', dataBase64: 'dGVzdA==' }],
          dispatchMode: 'queue',
        }),
      });
      const other = await ctx.reqJson<{ item: ThreadQueueItemPayload }>(`${base}/messages`, {
        method: 'POST', body: JSON.stringify({ prompt: 'Other', dispatchMode: 'queue' }),
      });
      const target = `${base}/queue/${original.data.item.id}`;
      const patch = (prompt: string) => ctx.reqJson<{
        item: ThreadQueueItemPayload | null;
        items: ThreadQueueItemPayload[];
        queueRevision: number;
        conflict?: string;
      }>(target, {
        method: 'PATCH',
        body: JSON.stringify({ prompt, chips: [], expectedContent: { prompt: 'Original', chips: [citation] } }),
      });

      await ctx.reqJson(`${base}/queue/reorder`, {
        method: 'POST',
        body: JSON.stringify({ orderedIds: [other.data.item.id, original.data.item.id] }),
      });
      const edits = await Promise.all([patch('First edit'), patch('Second edit')]);
      const saved = edits.find((response) => response.status === 200);
      const conflict = edits.find((response) => response.status === 409);
      expect(saved?.data.item).toMatchObject({ position: 2, attachmentCount: 1 });
      expect(saved?.data.item?.chips ?? []).toEqual([]);
      expect(conflict?.data.conflict).toBe('changed');
      expect(conflict?.data.queueRevision).toBe(saved?.data.queueRevision);
      expect(conflict?.data.items[1]?.prompt).toBe(saved?.data.item?.prompt);

      await ctx.reqJson(target, { method: 'DELETE' });
      const absent = await patch('Do not overwrite');
      expect(absent.status).toBe(409);
      expect(absent.data.conflict).toBe('left_queue');
      expect(absent.data.items.map((item) => item.id)).toEqual([other.data.item.id]);
    } finally {
      await ctx.close();
    }
  });

  it('advances queueRevision across update/delete/pause/resume mutations and holds steady on idempotent no-ops', async () => {
    const ctx = await createQueueTestHarness('mutations');
    try {
      const enqA = await ctx.reqJson<{
        item: ThreadQueueItemPayload;
        items: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ prompt: 'Alpha', dispatchMode: 'queue' }),
      });
      const enqB = await ctx.reqJson<{
        item: ThreadQueueItemPayload;
        items: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ prompt: 'Beta', dispatchMode: 'queue' }),
      });
      expect(enqA.status).toBe(202);
      expect(enqB.status).toBe(202);
      const revAfterB = enqB.data.queueRevision;
      expect(revAfterB).toBeGreaterThan(enqA.data.queueRevision);
      const itemA = enqA.data.item;
      const itemB = enqB.data.item;

      // PATCH update advances revision and emits a matching WS snapshot
      const updated = await ctx.reqJson<{
        item: ThreadQueueItemPayload | null;
        items: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/queue/${itemA.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ prompt: 'Alpha-edited' }),
      });
      expect(updated.status).toBe(200);
      expect(updated.data.queueRevision).toBeGreaterThan(revAfterB);
      expect(updated.data.item?.prompt).toBe('Alpha-edited');
      expect(updated.data.items.map((it) => it.prompt)).toEqual(['Alpha-edited', 'Beta']);
      const revAfterUpdate = updated.data.queueRevision;
      let lastWs = ctx.broadcasts[ctx.broadcasts.length - 1]!;
      expect(lastWs.revision).toBe(revAfterUpdate);
      expect(snapshotSignature(lastWs.items)).toBe(snapshotSignature(updated.data.items));

      // Idempotent no-ops do not bump revision or emit WS broadcasts
      const broadcastsBeforeNoop = ctx.broadcasts.length;
      const noopPatch = await ctx.reqJson<{
        item: null;
        items: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/queue/q_missing`, {
        method: 'PATCH',
        body: JSON.stringify({ prompt: 'ghost' }),
      });
      expect(noopPatch.status).toBe(200);
      expect(noopPatch.data.item).toBeNull();
      expect(noopPatch.data.queueRevision).toBe(revAfterUpdate);

      const noopDelete = await ctx.reqJson<{
        items: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/queue/q_missing`, { method: 'DELETE' });
      expect(noopDelete.status).toBe(200);
      expect(noopDelete.data.queueRevision).toBe(revAfterUpdate);

      const noopReorder = await ctx.reqJson<{
        items: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/queue/reorder`, {
        method: 'POST',
        body: JSON.stringify({ orderedIds: [itemA.id, itemB.id] }),
      });
      expect(noopReorder.status).toBe(200);
      expect(noopReorder.data.queueRevision).toBe(revAfterUpdate);
      expect(ctx.broadcasts.length).toBe(broadcastsBeforeNoop);

      // DELETE advances revision; deleting the same item again is a no-op
      const deletedB = await ctx.reqJson<{
        items: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/queue/${itemB.id}`, { method: 'DELETE' });
      expect(deletedB.status).toBe(200);
      expect(deletedB.data.queueRevision).toBeGreaterThan(revAfterUpdate);
      expect(deletedB.data.items.map((it) => it.prompt)).toEqual(['Alpha-edited']);
      const revAfterDelete = deletedB.data.queueRevision;
      lastWs = ctx.broadcasts[ctx.broadcasts.length - 1]!;
      expect(lastWs.revision).toBe(revAfterDelete);
      expect(snapshotSignature(lastWs.items)).toBe(snapshotSignature(deletedB.data.items));

      const broadcastsBeforeDupDelete = ctx.broadcasts.length;
      const dupDelete = await ctx.reqJson<{
        items: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/queue/${itemB.id}`, { method: 'DELETE' });
      expect(dupDelete.data.queueRevision).toBe(revAfterDelete);
      expect(ctx.broadcasts.length).toBe(broadcastsBeforeDupDelete);

      // Pause and resume advance revisions and keep detail/list/WS in parity
      await ctx.sessionService.pauseQueuedItems(ctx.taskId);
      const revAfterPause = ctx.broadcasts[ctx.broadcasts.length - 1]!.revision;
      expect(revAfterPause).toBeGreaterThan(revAfterDelete);
      expect(ctx.broadcasts[ctx.broadcasts.length - 1]!.paused).toBe(true);
      const pausedList = await ctx.reqJson<{
        items: ThreadQueueItemPayload[];
        paused: boolean;
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/queue`);
      expect(pausedList.data.paused).toBe(true);
      expect(pausedList.data.queueRevision).toBe(revAfterPause);
      expect(pausedList.data.items[0]?.status).toBe('paused');

      const resumed = await ctx.reqJson<{
        dispatched: boolean;
        items: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/queue/resume`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      expect(resumed.status).toBe(200);
      expect(resumed.data.dispatched).toBe(false);
      expect(resumed.data.queueRevision).toBeGreaterThan(revAfterPause);
      expect(resumed.data.items.map((it) => it.status)).toEqual(['queued']);
      const revAfterResume = resumed.data.queueRevision;
      lastWs = ctx.broadcasts[ctx.broadcasts.length - 1]!;
      expect(lastWs.revision).toBe(revAfterResume);
      expect(lastWs.paused).toBe(false);

      const broadcastsBeforeNoopResume = ctx.broadcasts.length;
      const noopResume = await ctx.reqJson<{
        dispatched: boolean;
        items: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/queue/resume`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      expect(noopResume.status).toBe(200);
      expect(noopResume.data.queueRevision).toBe(revAfterResume);
      expect(noopResume.data.items.map((it) => it.status)).toEqual(['queued']);
      expect(ctx.broadcasts.length).toBe(broadcastsBeforeNoopResume);

      const detail = await ctx.reqJson<{
        queueItems: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}`);
      expect(detail.data.queueItems.map((it) => it.prompt)).toEqual(['Alpha-edited']);
      expect(detail.data.queueRevision).toBe(revAfterResume);

      // Clear advances revision; clearing again is a no-op
      const cleared = await ctx.reqJson<{
        items: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/queue`, { method: 'DELETE' });
      expect(cleared.status).toBe(200);
      expect(cleared.data.items).toEqual([]);
      expect(cleared.data.queueRevision).toBeGreaterThan(revAfterResume);
      const revAfterClear = cleared.data.queueRevision;
      lastWs = ctx.broadcasts[ctx.broadcasts.length - 1]!;
      expect(lastWs.revision).toBe(revAfterClear);
      expect(lastWs.items).toEqual([]);

      const broadcastsBeforeDupClear = ctx.broadcasts.length;
      const dupClear = await ctx.reqJson<{
        items: ThreadQueueItemPayload[];
        queueRevision: number;
      }>(`/api/tasks/${ctx.taskId}/queue`, { method: 'DELETE' });
      expect(dupClear.data.queueRevision).toBe(revAfterClear);
      expect(dupClear.data.items).toEqual([]);
      expect(ctx.broadcasts.length).toBe(broadcastsBeforeDupClear);
    } finally {
      await ctx.close();
    }
  });
});
