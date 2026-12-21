import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TaskDetailResponse, TaskItem } from './api';
import {
  extractHistoricalTurnTps,
  LiveModelTpsTracker,
  type ModelTpsSnapshot,
} from './modelTps';
import type { CloudWSClient } from './ws';

const STREAM_NOTIFY_THROTTLE_MS = 200;
const ACTIVE_TICK_INTERVAL_MS = 250;

export function useLiveModelTps(params: {
  ws: CloudWSClient | null;
  tasks: ReadonlyArray<TaskItem>;
  activeTask: TaskItem | null;
  detail: TaskDetailResponse | null;
  enabled?: boolean;
}): {
  sessionTpsByTaskId: Record<string, ModelTpsSnapshot>;
  activeSessionTps: ModelTpsSnapshot | null;
} {
  const { ws, tasks, activeTask, detail, enabled = true } = params;
  const trackerRef = useRef<LiveModelTpsTracker | null>(null);
  if (!trackerRef.current) {
    trackerRef.current = new LiveModelTpsTracker();
  }

  const tasksByIdRef = useRef<Map<string, TaskItem>>(new Map());
  const nextMap = new Map<string, TaskItem>();
  for (const t of tasks) {
    nextMap.set(t.id, t);
  }
  if (activeTask) {
    nextMap.set(activeTask.id, activeTask);
  }
  if (detail?.task) {
    nextMap.set(detail.task.id, detail.task);
  }
  tasksByIdRef.current = nextMap;

  const [version, setVersion] = useState(0);
  const lastNotifyAtRef = useRef(0);
  const throttleTimerRef = useRef<number | null>(null);

  const scheduleNotify = useCallback((immediate: boolean) => {
    const now = Date.now();
    if (immediate || now - lastNotifyAtRef.current >= STREAM_NOTIFY_THROTTLE_MS) {
      if (throttleTimerRef.current !== null) {
        window.clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      lastNotifyAtRef.current = now;
      setVersion((v) => v + 1);
      return;
    }
    if (throttleTimerRef.current === null) {
      const wait = Math.max(20, STREAM_NOTIFY_THROTTLE_MS - (now - lastNotifyAtRef.current));
      throttleTimerRef.current = window.setTimeout(() => {
        throttleTimerRef.current = null;
        lastNotifyAtRef.current = Date.now();
        setVersion((v) => v + 1);
      }, wait);
    }
  }, []);

  useEffect(
    () => () => {
      if (throttleTimerRef.current !== null) {
        window.clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
    },
    [],
  );

  // Keep tracker task metadata & running lifecycle synchronized across all known tasks
  useEffect(() => {
    if (!enabled) return;
    const tracker = trackerRef.current!;
    let changed = false;
    for (const task of tasksByIdRef.current.values()) {
      if (
        tracker.syncTaskMeta({
          taskId: task.id,
          harness: task.harness,
          model: task.model,
          channelId: task.channelId ?? null,
        })
      ) {
        changed = true;
      }
      if (task.status === 'running') {
        if (
          tracker.ensureRunningTurn({
            taskId: task.id,
            harness: task.harness,
            model: task.model,
            channelId: task.channelId ?? null,
            nowMs: Date.now(),
          })
        ) {
          changed = true;
        }
      } else {
        if (tracker.settleTurn(task.id, Date.now())) {
          changed = true;
        }
      }
    }
    if (changed) scheduleNotify(true);
  }, [enabled, tasks, activeTask, detail?.task, scheduleNotify]);

  // Subscribe globally to WS host.event & task.updated frames before wire coalescing runs
  useEffect(() => {
    if (!enabled || !ws) return;
    const tracker = trackerRef.current!;
    const unsub = ws.onFrame((frame) => {
      if (frame.type === 'task.updated' && frame.payload && typeof frame.payload === 'object') {
        const p = frame.payload as { taskId?: string; status?: string };
        if (p.taskId && p.status && p.status !== 'running') {
          const changed = tracker.settleTurn(p.taskId, Date.now());
          if (changed) scheduleNotify(true);
        }
        return;
      }
      if (frame.type !== 'host.event' || !frame.payload || typeof frame.payload !== 'object') {
        return;
      }
      const ev = frame.payload as {
        seq?: number;
        taskId?: string | null;
        eventType?: string;
        ts?: string;
        payload?: Record<string, unknown>;
      };
      if (!ev.taskId || !ev.eventType) return;
      const task = tasksByIdRef.current.get(ev.taskId);
      const localNowMs = Date.now();
      const rawTsStr = typeof ev.ts === 'string' ? ev.ts : typeof frame.ts === 'string' ? frame.ts : null;
      const parsedEvTs = rawTsStr ? Date.parse(rawTsStr) : Number.NaN;

      // Do NOT drop early WS frames for newly created tasks whose metadata has not yet arrived via HTTP!
      const changed = tracker.ingestEvent({
        taskId: ev.taskId,
        harness: task?.harness,
        model: task?.model,
        channelId: task ? (task.channelId ?? null) : undefined,
        eventType: ev.eventType,
        payload: ev.payload,
        seq: ev.seq,
        eventTsMs: Number.isFinite(parsedEvTs) ? parsedEvTs : undefined,
        nowMs: localNowMs,
      });
      if (!changed) return;

      const isLifecycle =
        ev.eventType === 'status' ||
        ev.eventType === 'error' ||
        ev.eventType === 'usage' ||
        ev.eventType === 'tool_call' ||
        ev.eventType === 'approval_request' ||
        (ev.eventType === 'message' && ev.payload?.role === 'user');
      scheduleNotify(isLifecycle);
    });
    return unsub;
  }, [enabled, ws, scheduleNotify]);

  // Run 250ms sliding-window tick whenever any task (active or background) is running
  const hasAnyRunningTask = useMemo(() => {
    if (!enabled) return false;
    if (activeTask?.status === 'running') return true;
    return tasks.some((t) => t.status === 'running');
  }, [enabled, activeTask?.status, tasks]);

  useEffect(() => {
    if (!enabled || !hasAnyRunningTask) return;
    const tracker = trackerRef.current!;
    const id = window.setInterval(() => {
      if (tracker.tickAllStreaming(Date.now())) {
        scheduleNotify(false);
      }
    }, ACTIVE_TICK_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [enabled, hasAnyRunningTask, scheduleNotify]);

  // Memoized historical turn fallback from persisted detail.events (works for both idle and mid-turn reload)
  const detailEvents =
    detail && activeTask && detail.task.id === activeTask.id ? detail.events : undefined;
  const detailEventsLen = detailEvents?.length ?? 0;
  const detailLastEventId =
    detailEventsLen > 0 ? (detailEvents![detailEventsLen - 1]?.id ?? '') : '';
  const historicalFallback = useMemo(() => {
    if (!enabled || !activeTask || !detailEvents || detailEvents.length === 0) {
      return null;
    }
    return extractHistoricalTurnTps(
      detailEvents,
      activeTask.harness,
      activeTask.model,
      activeTask.channelId ?? null,
      activeTask.id,
    );
  }, [
    enabled,
    activeTask?.id,
    activeTask?.harness,
    activeTask?.model,
    activeTask?.channelId,
    detailEventsLen,
    detailLastEventId,
  ]);

  const activeSessionTps = useMemo(() => {
    void version;
    if (!enabled || !activeTask) return null;
    return trackerRef.current!.resolveSessionSnapshot({
      taskId: activeTask.id,
      isRunning: activeTask.status === 'running',
      harness: activeTask.harness,
      model: activeTask.model,
      channelId: activeTask.channelId ?? null,
      historicalFallback,
    });
  }, [enabled, activeTask, historicalFallback, version]);

  const sessionTpsByTaskId = useMemo(() => {
    void version;
    if (!enabled) return {};
    const map = trackerRef.current!.getAllSessionSnapshots();
    if (activeTask && activeSessionTps) {
      map[activeTask.id] = activeSessionTps;
    }
    return map;
  }, [enabled, activeTask, activeSessionTps, version]);

  return { sessionTpsByTaskId, activeSessionTps };
}
