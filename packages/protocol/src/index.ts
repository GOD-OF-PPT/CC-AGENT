export * from './generated.js';

import {
  HARNESS_KINDS,
  PERMISSION_LEVELS,
  QUOTA_STATUSES,
  UNIFIED_EVENT_TYPES,
  WS_FRAME_TYPES,
  type HarnessKind,
  type PermissionLevel,
  type QuotaStatus,
  type UnifiedEventType,
  type WSFrame,
  type WSFrameType,
} from './generated.js';

export function isHarnessKind(v: unknown): v is HarnessKind {
  return typeof v === 'string' && (HARNESS_KINDS as readonly string[]).includes(v);
}

export function isPermissionLevel(v: unknown): v is PermissionLevel {
  return typeof v === 'string' && (PERMISSION_LEVELS as readonly string[]).includes(v);
}

export function isQuotaStatus(v: unknown): v is QuotaStatus {
  return typeof v === 'string' && (QUOTA_STATUSES as readonly string[]).includes(v);
}

export function isUnifiedEventType(v: unknown): v is UnifiedEventType {
  return typeof v === 'string' && (UNIFIED_EVENT_TYPES as readonly string[]).includes(v);
}

export function isWSFrameType(v: unknown): v is WSFrameType {
  return typeof v === 'string' && (WS_FRAME_TYPES as readonly string[]).includes(v);
}

export function createWSFrame<T = unknown>(
  type: WSFrameType,
  payload?: T,
  extra?: Partial<Pick<WSFrame, 'id' | 'seq' | 'ackSeq' | 'ts'>>,
): WSFrame {
  return {
    type,
    ts: extra?.ts ?? new Date().toISOString(),
    ...(extra?.id !== undefined ? { id: extra.id } : {}),
    ...(extra?.seq !== undefined ? { seq: extra.seq } : {}),
    ...(extra?.ackSeq !== undefined ? { ackSeq: extra.ackSeq } : {}),
    ...(payload !== undefined ? { payload } : {}),
  };
}
