import { CheckIcon, ChevronRightIcon, CloseIcon, WifiOffIcon } from './icons';
import { Button } from './primitives';
import { useIsMobileTouch } from '../../lib/mobileTouch';

export interface HostStatusSnapshot {
  id: string;
  name: string;
  online: boolean;
  lastSeenAt?: string | null;
  stoppedAt?: string | null;
  revokedAt?: string | null;
}

export interface HostNotificationItem {
  id: string;
  hostId: string;
  hostName: string;
  kind: 'offline' | 'recovered';
  detectedAt: string;
  lastSeenAt?: string | null;
}

export interface ReconcileHostNotificationsResult {
  notifications: HostNotificationItem[];
  nextOnlineById: Map<string, boolean>;
  nextDismissedOfflineIds: Set<string>;
  recoveredIds: string[];
}

/**
 * Pure state transition helper that compares incoming host status snapshots against
 * previous online state and emits/updates right-side disconnect & recovery notifications:
 * - Initial load with a non-revoked offline host -> emits an offline notification once.
 * - Live `online: true -> false` transition -> clears any prior dismissal and emits offline notification.
 * - `online: false -> true` transition -> clears offline alert and emits a transient recovery notice.
 * - Revoked hosts -> cleared and never alert.
 */
export function reconcileHostNotifications(
  prevNotifications: readonly HostNotificationItem[],
  nextHosts: readonly HostStatusSnapshot[],
  prevOnlineById: ReadonlyMap<string, boolean>,
  dismissedOfflineIds: ReadonlySet<string>,
  nowIso = new Date().toISOString(),
): ReconcileHostNotificationsResult {
  const nextOnlineById = new Map<string, boolean>();
  const nextDismissedOfflineIds = new Set(dismissedOfflineIds);
  const byHostId = new Map<string, HostNotificationItem>();
  for (const item of prevNotifications) {
    byHostId.set(item.hostId, item);
  }
  const activeHostIds = new Set<string>();
  const recoveredIds: string[] = [];

  for (const host of nextHosts) {
    if (host.revokedAt) {
      byHostId.delete(host.id);
      nextDismissedOfflineIds.delete(host.id);
      continue;
    }

    if (!host.online && host.stoppedAt) {
      activeHostIds.add(host.id);
      nextOnlineById.set(host.id, false);
      byHostId.delete(host.id);
      nextDismissedOfflineIds.delete(host.id);
      continue;
    }

    activeHostIds.add(host.id);
    const prevOnline = prevOnlineById.get(host.id);
    nextOnlineById.set(host.id, host.online);

    if (!host.online) {
      const transitionedOffline = prevOnline === true;
      const initialOffline = prevOnline === undefined;
      if (transitionedOffline) {
        nextDismissedOfflineIds.delete(host.id);
      }
      if ((transitionedOffline || initialOffline) && !nextDismissedOfflineIds.has(host.id)) {
        const existing = byHostId.get(host.id);
        if (!existing || existing.kind !== 'offline' || transitionedOffline) {
          byHostId.set(host.id, {
            id: `host_offline_${host.id}_${nowIso}`,
            hostId: host.id,
            hostName: host.name,
            kind: 'offline',
            detectedAt: nowIso,
            lastSeenAt: host.lastSeenAt ?? null,
          });
        }
      } else {
        const existing = byHostId.get(host.id);
        if (existing && existing.kind === 'offline' && existing.hostName !== host.name) {
          byHostId.set(host.id, { ...existing, hostName: host.name });
        }
      }
    } else {
      nextDismissedOfflineIds.delete(host.id);
      const existing = byHostId.get(host.id);
      if (prevOnline === false) {
        const recId = `host_recovered_${host.id}_${nowIso}`;
        byHostId.set(host.id, {
          id: recId,
          hostId: host.id,
          hostName: host.name,
          kind: 'recovered',
          detectedAt: nowIso,
          lastSeenAt: host.lastSeenAt ?? null,
        });
        recoveredIds.push(recId);
      } else if (existing && existing.kind === 'offline') {
        byHostId.delete(host.id);
      }
    }
  }

  // Drop notifications for hosts removed from the active list
  for (const hostId of Array.from(byHostId.keys())) {
    if (!activeHostIds.has(hostId)) {
      byHostId.delete(hostId);
    }
  }

  return {
    notifications: Array.from(byHostId.values()),
    nextOnlineById,
    nextDismissedOfflineIds,
    recoveredIds,
  };
}

function formatClock(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

const MAX_DESKTOP_HOST_NOTIFICATIONS = 3;

interface HostOfflineNotificationsProps {
  notifications: readonly HostNotificationItem[];
  onDismiss: (item: HostNotificationItem) => void;
  onOpenHostSettings: () => void;
}

export function HostOfflineNotifications({
  notifications,
  onDismiss,
  onOpenHostSettings,
}: HostOfflineNotificationsProps) {
  const isCompact = useIsMobileTouch(860);
  if (notifications.length === 0) return null;

  // On compact mobile screens, collapse multiple offline/recovery alerts into a single slim banner
  if (isCompact && notifications.length > 0) {
    const offlineItems = notifications.filter((n) => n.kind === 'offline');
    const primary = offlineItems[0] ?? notifications[0];
    const isOffline = offlineItems.length > 0;

    return (
      <div
        className="v3-host-notify-stack is-compact-banner"
        role="region"
        aria-label="远端主机状态通知"
      >
        <div
          className={`v3-host-notify-card v3-host-notify-compact ${isOffline ? 'is-offline' : 'is-recovered'}`}
          role={isOffline ? 'alert' : 'status'}
          aria-live={isOffline ? 'assertive' : 'polite'}
          aria-atomic="true"
          data-host-notify-kind={isOffline ? 'offline' : 'recovered'}
        >
          <div className="v3-host-notify-icon" aria-hidden="true">
            {isOffline ? <WifiOffIcon size={15} /> : <CheckIcon size={15} />}
          </div>
          {isOffline ? (
            <button
              type="button"
              className="v5-notify-compact-body"
              onClick={() => {
                if (primary) onDismiss(primary);
                onOpenHostSettings();
              }}
            >
              <span className="v5-notify-compact-copy">
                <strong className="v5-notify-compact-title">远端主机已掉线</strong>
                <span className="v5-notify-compact-host mono">
                  {offlineItems.length > 1
                    ? `${offlineItems.length} 台 · ${primary.hostName}…`
                    : primary.hostName}
                </span>
              </span>
              <ChevronRightIcon size={12} className="v5-notify-compact-chev" aria-hidden="true" />
            </button>
          ) : (
            <div className="v5-notify-compact-body is-static">
              <span className="v5-notify-compact-copy">
                <strong className="v5-notify-compact-title">远端主机已恢复</strong>
                <span className="v5-notify-compact-host mono">
                  {notifications.length > 1
                    ? `${notifications.length} 台 · ${primary.hostName}…`
                    : primary.hostName}
                </span>
              </span>
            </div>
          )}
          <button
            type="button"
            className="v3-modal-close-btn v3-host-notify-close"
            title="关闭通知"
            aria-label="关闭通知"
            onClick={() => {
              for (const item of notifications) onDismiss(item);
            }}
          >
            <CloseIcon size={14} />
          </button>
        </div>
      </div>
    );
  }

  const prioritized =
    notifications.length > MAX_DESKTOP_HOST_NOTIFICATIONS
      ? [
          ...notifications.filter((n) => n.kind === 'offline'),
          ...notifications.filter((n) => n.kind !== 'offline'),
        ]
      : notifications;
  const visibleItems = prioritized.slice(0, MAX_DESKTOP_HOST_NOTIFICATIONS);
  const hiddenItems = prioritized.slice(MAX_DESKTOP_HOST_NOTIFICATIONS);
  const hiddenOfflineCount = hiddenItems.filter((n) => n.kind === 'offline').length;

  return (
    <div
      className="v3-host-notify-stack"
      role="region"
      aria-label="远端主机状态通知"
    >
      {visibleItems.map((item) => {
        const isOffline = item.kind === 'offline';
        const timeStr = formatClock(item.detectedAt);
        return (
          <div
            key={item.id}
            className={`v3-host-notify-card ${isOffline ? 'is-offline' : 'is-recovered'}`}
            role={isOffline ? 'alert' : 'status'}
            aria-live={isOffline ? 'assertive' : 'polite'}
            aria-atomic="true"
            data-host-notify-kind={item.kind}
          >
            <div className="v3-host-notify-icon" aria-hidden="true">
              {isOffline ? <WifiOffIcon size={16} /> : <CheckIcon size={16} />}
            </div>
            <div className="v3-host-notify-body">
              <div className="v3-host-notify-head">
                <strong className="v3-host-notify-title">
                  {isOffline ? '远端主机已掉线' : '远端主机已恢复在线'}
                </strong>
                {timeStr && <span className="v3-host-notify-time mono">{timeStr}</span>}
              </div>
              <div className="v3-host-notify-desc mono">
                {isOffline ? `${item.hostName} · 等待自动重连` : `${item.hostName} · 已重新连接`}
              </div>
              {isOffline && (
                <div className="v3-host-notify-actions">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      onDismiss(item);
                      onOpenHostSettings();
                    }}
                  >
                    查看主机状态
                  </Button>
                </div>
              )}
            </div>
            <button
              type="button"
              className="v3-modal-close-btn v3-host-notify-close"
              title="关闭通知"
              aria-label="关闭通知"
              onClick={() => onDismiss(item)}
            >
              <CloseIcon size={14} />
            </button>
          </div>
        );
      })}
      {hiddenItems.length > 0 && (
        <div
          className="v3-host-notify-overflow"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          <span className="v3-host-notify-overflow-text">
            还有 {hiddenItems.length} 条主机通知
            {hiddenOfflineCount > 0 ? `（含 ${hiddenOfflineCount} 条离线）` : ''}
          </span>
          <div className="v3-host-notify-overflow-actions">
            <button
              type="button"
              className="cc-mini-btn"
              onClick={onOpenHostSettings}
            >
              查看全部
            </button>
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => {
                for (const item of notifications) onDismiss(item);
              }}
            >
              全部关闭
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
