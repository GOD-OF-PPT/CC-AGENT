import type { ApprovalDecisionKind, HarnessKind, HostStatusEvent, ModelsReportPayload, PermissionLevel } from '@cc-agent/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppShell, type NavTab } from './components/layout/AppShell';
import { Button } from './components/ui/primitives';
import { ApprovalSheet, type ApprovalItem } from './features/approvals/ApprovalSheet';
import { AutomationsUsagePage } from './features/automations/AutomationsUsagePage';
import { LoginPage } from './features/auth/LoginPage';
import { KanbanBoardPage } from './features/board/KanbanBoardPage';
import { MobileInboxView } from './features/inbox/MobileInboxView';
import { PlanApprovalPage } from './features/plans/PlanApprovalPage';
import { AddToHomeScreenGuide } from './features/pwa/AddToHomeScreenGuide';
import { QuotaPage } from './features/quotas/QuotaPage';
import { DiffReviewView } from './features/review/DiffReviewView';
import { SettingsPage } from './features/settings/SettingsPage';
import { NewTaskModal } from './features/tasks/NewTaskModal';
import { TerminalView } from './features/terminal/TerminalView';
import { TaskTimelinePage } from './features/timeline/TaskTimelinePage';
import type { WorkbenchSelection } from './features/workbench/sessionGrouping';
import { WorkbenchPage } from './features/workbench/WorkbenchPage';
import { WorkflowPage } from './features/workflows/WorkflowPage';
import {
  ApiError,
  approvalsApi,
  authApi,
  externalApi,
  hostsApi,
  modelsApi,
  projectsApi,
  tasksApi,
  type AuthUser,
  type ExternalSessionItem,
  type HostItem,
  type ProjectItem,
  type StoredHarnessCatalogItem,
  type TaskDetailResponse,
  type TaskItem,
} from './lib/api';
import { CloudWSClient } from './lib/ws';

export function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('cc_theme') : null;
    return saved === 'light' ? 'light' : 'dark';
  });
  const [loading, setLoading] = useState(true);
  const [bootstrapped, setBootstrapped] = useState(false);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [hosts, setHosts] = useState<HostItem[]>([]);
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [externalSessions, setExternalSessions] = useState<ExternalSessionItem[]>([]);
  const [modelCatalogs, setModelCatalogs] = useState<StoredHarnessCatalogItem[]>([]);
  const [modelsRefreshing, setModelsRefreshing] = useState(false);
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
  const [selection, setSelection] = useState<WorkbenchSelection>({ kind: 'new', projectId: null });
  const [taskDetail, setTaskDetail] = useState<TaskDetailResponse | null>(null);
  const [activeApproval, setActiveApproval] = useState<ApprovalItem | null>(null);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [newTaskDefaultProjectId, setNewTaskDefaultProjectId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsModalTab, setSettingsModalTab] = useState<'general' | 'pwa'>('general');
  const [syncing, setSyncing] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<TaskItem[]>([]);
  const [takeoverConflict, setTakeoverConflict] = useState<{
    ext: ExternalSessionItem;
    reason: string;
    opts?: {
      initialPrompt?: string;
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
      attachments?: Array<{ name: string; mimeType: string; dataBase64: string }>;
    };
  } | null>(null);
  const [takeoverBusy, setTakeoverBusy] = useState(false);
  const [activeTab, setActiveTab] = useState<NavTab>(() =>
    typeof window !== 'undefined' && window.innerWidth <= 860 ? 'inbox' : 'workbench',
  );
  const [wsConnected, setWsConnected] = useState(false);
  const wsRef = useRef<CloudWSClient | null>(null);
  const hasAutoSelectedRef = useRef(false);

  const selectedTaskId = selection.kind === 'task' ? selection.id : null;

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('cc_theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  // Global Cmd/Ctrl+K search & Esc modal close shortcut
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((v) => !v);
      } else if (e.key === 'Escape') {
        setSearchOpen(false);
        setSettingsOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const refreshWorkspace = useCallback(async () => {
    try {
      const [hRes, pRes, tRes, aRes, extRes, mRes] = await Promise.all([
        hostsApi.list(),
        projectsApi.list(),
        tasksApi.list(),
        approvalsApi.list(),
        externalApi.list(),
        modelsApi.list().catch(() => ({ items: [] as StoredHarnessCatalogItem[] })),
      ]);
      setHosts(hRes.items);
      setProjects(pRes.items);
      setTasks(tRes.items);
      setApprovals(aRes.items);
      setExternalSessions(extRes.items);
      setModelCatalogs(mRes.items);
      setSelectedHostId((prev) => {
        if (prev && hRes.items.some((h) => h.id === prev && !h.revokedAt)) return prev;
        return hRes.items.find((h) => h.online && !h.revokedAt)?.id ?? hRes.items[0]?.id ?? null;
      });

      // Smart first-load selection so the 3-column workbench is immediately alive
      if (!hasAutoSelectedRef.current) {
        if (tRes.items.length > 0) {
          hasAutoSelectedRef.current = true;
          setSelection({ kind: 'task', id: tRes.items[0].id });
        } else if (extRes.items.length > 0) {
          hasAutoSelectedRef.current = true;
          setSelection({ kind: 'external', id: extRes.items[0].id });
        } else if (pRes.items.length > 0) {
          setSelection((prev) =>
            prev.kind === 'new' && !prev.projectId
              ? { kind: 'new', projectId: pRes.items[0].id }
              : prev,
          );
        }
      }
    } catch {
      // ignore
    }
  }, []);

  const refreshTaskDetail = useCallback(async (id: string | null) => {
    if (!id) {
      setTaskDetail(null);
      return;
    }
    try {
      const d = await tasksApi.detail(id);
      setTaskDetail(d);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    authApi
      .status()
      .then((res) => {
        setBootstrapped(res.bootstrapped);
        setUser(res.user);
        if (res.user?.preferences?.theme) {
          setTheme(res.user.preferences.theme);
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!user) {
      wsRef.current?.disconnect();
      wsRef.current = null;
      return;
    }
    void refreshWorkspace();
    const ws = new CloudWSClient();
    wsRef.current = ws;
    const unsubStatus = ws.onStatus(setWsConnected);
    const unsubFrame = ws.onFrame((frame) => {
      if (frame.type === 'host.status' && frame.payload) {
        const ev = frame.payload as HostStatusEvent;
        setHosts((prev) =>
          prev.some((h) => h.id === ev.hostId)
            ? prev.map((h) =>
                h.id === ev.hostId
                  ? {
                      ...h,
                      online: ev.online,
                      lastSeenAt: ev.lastSeenAt ?? h.lastSeenAt,
                      version: ev.version ?? h.version,
                      capabilities: ev.capabilities ?? h.capabilities,
                      metrics: ev.metrics ?? h.metrics,
                      clis: ev.clis ?? h.clis,
                    }
                  : h,
              )
            : prev,
        );
      }
      if (frame.type === 'models.report' && frame.payload) {
        const rep = frame.payload as ModelsReportPayload;
        if (rep.hostId && Array.isArray(rep.catalogs)) {
          const nowIso = new Date().toISOString();
          setModelCatalogs((prev) => {
            const next = [...prev];
            for (const cat of rep.catalogs) {
              const item: StoredHarnessCatalogItem = {
                ...cat,
                hostId: rep.hostId!,
                updatedAt: nowIso,
              };
              const idx = next.findIndex(
                (x) => x.hostId === item.hostId && x.harness === item.harness,
              );
              if (idx >= 0) next[idx] = item;
              else next.push(item);
            }
            return next;
          });
        }
      }
      if (frame.type === 'task.updated' || frame.type === 'approval.updated' || frame.type === 'host.event') {
        void refreshWorkspace();
        if (selectedTaskId) void refreshTaskDetail(selectedTaskId);
      }
    });
    ws.connect();
    return () => {
      unsubStatus();
      unsubFrame();
      ws.disconnect();
    };
  }, [user, refreshWorkspace, refreshTaskDetail, selectedTaskId]);

  useEffect(() => {
    if (user && selectedTaskId) {
      void refreshTaskDetail(selectedTaskId);
    } else if (!selectedTaskId) {
      setTaskDetail(null);
    }
  }, [user, selectedTaskId, refreshTaskDetail]);

  // Deep-link support from Web Push notifications (/?task=...&approval=...)
  useEffect(() => {
    if (!user) return;
    const sp = new URLSearchParams(window.location.search);
    const tid = sp.get('task');
    const aid = sp.get('approval');
    if (tid) {
      hasAutoSelectedRef.current = true;
      setSelection({ kind: 'task', id: tid });
      setActiveTab('workbench');
    }
    if (aid) {
      const hit = approvals.find((a) => a.id === aid);
      if (hit) setActiveApproval(hit);
    }
  }, [user, approvals]);

  useEffect(() => {
    if (!searchOpen) return;
    const t = window.setTimeout(() => {
      tasksApi
        .list({ q: searchQuery.trim() || undefined })
        .then((res) => setSearchResults(res.items))
        .catch(() => {});
    }, 150);
    return () => window.clearTimeout(t);
  }, [searchOpen, searchQuery]);

  const handleRefreshModels = useCallback(
    async (hostId?: string | null, harness?: HarnessKind) => {
      setModelsRefreshing(true);
      try {
        const res = await modelsApi.refresh({
          ...(hostId ? { hostId } : {}),
          ...(harness ? { harness } : {}),
        });
        if (Array.isArray(res.items)) {
          setModelCatalogs((prev) => {
            if (!hostId) return res.items;
            const others = prev.filter((x) => x.hostId !== hostId);
            return [...others, ...res.items];
          });
        }
      } catch {
        // ignore
      } finally {
        setModelsRefreshing(false);
      }
    },
    [],
  );

  async function handleDiscoverWorkspace() {
    setSyncing(true);
    try {
      await projectsApi.discover();
      await refreshWorkspace();
    } catch {
      // ignore
    } finally {
      setSyncing(false);
    }
  }

  async function handleTakeoverExternal(
    ext: ExternalSessionItem,
    force = false,
    opts?: {
      initialPrompt?: string;
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
      attachments?: Array<{ name: string; mimeType: string; dataBase64: string }>;
    },
  ) {
    setTakeoverBusy(true);
    try {
      const res = await externalApi.takeover(ext.id, { force, ...(opts ?? {}) });
      setTakeoverConflict(null);
      hasAutoSelectedRef.current = true;
      setSelection({ kind: 'task', id: res.taskId });
      setActiveTab('workbench');
      await refreshWorkspace();
      await refreshTaskDetail(res.taskId);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setTakeoverConflict({ ext, reason: err.message, opts });
      } else {
        throw err;
      }
    } finally {
      setTakeoverBusy(false);
    }
  }

  async function handleDecideApproval(id: string, decision: ApprovalDecisionKind, note?: string) {
    await approvalsApi.decide(id, decision, note);
    await refreshWorkspace();
    if (selectedTaskId) await refreshTaskDetail(selectedTaskId);
  }

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    if (user) authApi.updatePreferences({ theme: next }).catch(() => {});
  }

  async function handleLogout() {
    await authApi.logout();
    setUser(null);
    setHosts([]);
    setTasks([]);
    hasAutoSelectedRef.current = false;
  }

  function openNewTaskModal(projectId?: string | null) {
    setNewTaskDefaultProjectId(projectId ?? null);
    setNewTaskOpen(true);
  }

  function selectTask(taskId: string) {
    hasAutoSelectedRef.current = true;
    setSelection({ kind: 'task', id: taskId });
  }

  if (loading) {
    return (
      <div className="cc-login-wrap">
        <div style={{ color: 'var(--dim)' }}>正在加载 CC-AGENT…</div>
      </div>
    );
  }

  if (!user) {
    return (
      <LoginPage
        bootstrapped={bootstrapped}
        theme={theme}
        onToggleTheme={toggleTheme}
        onAuthenticated={(u) => {
          setBootstrapped(true);
          setUser(u);
        }}
      />
    );
  }

  const pendingApprovalCount = approvals.filter((a) => a.status === 'pending').length;

  return (
    <>
      <AppShell
        user={user}
        theme={theme}
        wsConnected={wsConnected}
        hosts={hosts}
        projects={projects}
        tasks={tasks}
        externalSessions={externalSessions}
        pendingApprovalCount={pendingApprovalCount}
        selectedHostId={selectedHostId}
        selection={selection}
        activeTab={activeTab}
        syncing={syncing}
        onSelectTab={setActiveTab}
        onSelectHost={setSelectedHostId}
        onSelectSession={(next) => {
          hasAutoSelectedRef.current = true;
          setSelection(next);
        }}
        onFocusProject={(projectId) => {
          if (selection.kind === 'new') {
            setSelection({ kind: 'new', projectId });
          }
        }}
        onDiscoverProjects={() => {
          void handleDiscoverWorkspace();
        }}
        onProjectCreated={(p) => setProjects((prev) => [p, ...prev])}
        onOpenNewTask={() => openNewTaskModal(null)}
        onOpenSettings={() => {
          setSettingsModalTab('general');
          setSettingsOpen(true);
        }}
        onOpenSearch={() => setSearchOpen(true)}
        onToggleTheme={toggleTheme}
        onLogout={handleLogout}
      >
        {activeTab === 'inbox' ? (
          <MobileInboxView
            approvals={approvals}
            tasks={tasks}
            onDecideApproval={handleDecideApproval}
            onOpenApproval={setActiveApproval}
            onOpenTask={(tid) => {
              selectTask(tid);
              setActiveTab('workbench');
            }}
            onOpenPlan={(tid) => {
              selectTask(tid);
              setActiveTab('plan');
            }}
          />
        ) : activeTab === 'board' ? (
          <KanbanBoardPage
            hosts={hosts}
            projects={projects}
            tasks={tasks}
            onOpenTask={(tid) => {
              selectTask(tid);
              const t = tasks.find((x) => x.id === tid);
              setActiveTab(t?.status === 'plan_review' ? 'plan' : 'workbench');
            }}
            onOpenNewTask={() => openNewTaskModal(null)}
          />
        ) : activeTab === 'plan' && taskDetail ? (
          <PlanApprovalPage
            task={taskDetail.task}
            onBack={() => setActiveTab('workbench')}
            onOpenSubtask={(subId) => {
              selectTask(subId);
              setActiveTab('workbench');
            }}
            onPlanChanged={async () => {
              await refreshWorkspace();
              await refreshTaskDetail(selectedTaskId);
            }}
          />
        ) : activeTab === 'timeline' && taskDetail ? (
          <TaskTimelinePage
            task={taskDetail.task}
            onBack={() => setActiveTab('workbench')}
            onOpenSubtask={(subId) => {
              selectTask(subId);
              setActiveTab('workbench');
            }}
          />
        ) : activeTab === 'diff' && taskDetail ? (
          <DiffReviewView
            task={taskDetail.task}
            comments={taskDetail.comments}
            onRefresh={() => refreshTaskDetail(selectedTaskId)}
            onBack={() => setActiveTab('workbench')}
          />
        ) : activeTab === 'workflows' ? (
          <WorkflowPage
            projects={projects}
            onOpenTask={(tid) => {
              selectTask(tid);
              setActiveTab('workbench');
            }}
          />
        ) : activeTab === 'automations' ? (
          <AutomationsUsagePage
            projects={projects}
            onOpenTask={(tid) => {
              selectTask(tid);
              setActiveTab('workbench');
            }}
          />
        ) : activeTab === 'quotas' ? (
          <QuotaPage hosts={hosts} />
        ) : activeTab === 'terminal' ? (
          <TerminalView
            ws={wsRef.current}
            hosts={hosts}
            selectedHostId={selectedHostId}
            theme={theme}
            onSelectHost={setSelectedHostId}
          />
        ) : (
          <WorkbenchPage
            selection={selection}
            detail={taskDetail}
            hosts={hosts}
            projects={projects}
            tasks={tasks}
            externalSessions={externalSessions}
            modelCatalogs={modelCatalogs}
            modelsRefreshing={modelsRefreshing}
            selectedHostId={selectedHostId}
            ws={wsRef.current}
            theme={theme}
            onSelectHost={setSelectedHostId}
            onRefreshModels={handleRefreshModels}
            onSelectSession={(next) => {
              hasAutoSelectedRef.current = true;
              setSelection(next);
            }}
            onRefreshWorkspace={refreshWorkspace}
            onRefreshDetail={() => refreshTaskDetail(selectedTaskId)}
            onDecideApproval={handleDecideApproval}
            onTakeoverExternal={(ext, opts) => handleTakeoverExternal(ext, false, opts)}
            onTaskCreated={(t) => {
              setTasks((prev) => [t, ...prev]);
              selectTask(t.id);
              setActiveTab('workbench');
            }}
            onOpenDiffReview={() => setActiveTab('diff')}
            onOpenPlanApproval={() => setActiveTab('plan')}
            onOpenTimeline={() => setActiveTab('timeline')}
            onOpenNewTask={(pid) => openNewTaskModal(pid)}
          />
        )}
      </AppShell>

      {/* Independent Settings & Host Management Modal (no longer occupies left sidebar!) */}
      {settingsOpen && (
        <div
          role="dialog"
          aria-label="系统设置与宿主机管理"
          className="cc-modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSettingsOpen(false);
          }}
        >
          <div className="cc-modal-sheet">
            <div className="cc-modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <strong style={{ fontSize: 15, color: 'var(--ink)' }}>设置与宿主机管理</strong>
                <div className="cc-segment">
                  <button
                    type="button"
                    className={settingsModalTab === 'general' ? 'active' : ''}
                    onClick={() => setSettingsModalTab('general')}
                  >
                    主机 · 安全 · 偏好
                  </button>
                  <button
                    type="button"
                    className={settingsModalTab === 'pwa' ? 'active' : ''}
                    onClick={() => setSettingsModalTab('pwa')}
                  >
                    添加到主屏幕 (PWA)
                  </button>
                </div>
              </div>
              <Button type="button" size="sm" variant="ghost" onClick={() => setSettingsOpen(false)}>
                关闭 (Esc)
              </Button>
            </div>
            <div className="cc-modal-body">
              {settingsModalTab === 'general' ? (
                <SettingsPage
                  user={user}
                  hosts={hosts}
                  onRefreshHosts={refreshWorkspace}
                  onUserUpdated={setUser}
                />
              ) : (
                <AddToHomeScreenGuide />
              )}
            </div>
          </div>
        </div>
      )}

      <NewTaskModal
        open={newTaskOpen}
        hosts={hosts}
        projects={projects}
        modelCatalogs={modelCatalogs}
        modelsRefreshing={modelsRefreshing}
        onRefreshModels={handleRefreshModels}
        defaultHostId={selectedHostId}
        defaultProjectId={newTaskDefaultProjectId}
        onClose={() => {
          setNewTaskOpen(false);
          setNewTaskDefaultProjectId(null);
        }}
        onProjectCreated={(p) => setProjects((prev) => [p, ...prev])}
        onTaskCreated={(t) => {
          setTasks((prev) => [t, ...prev]);
          selectTask(t.id);
          setActiveTab('workbench');
        }}
      />

      <ApprovalSheet
        approval={activeApproval}
        onClose={() => setActiveApproval(null)}
        onDecide={handleDecideApproval}
      />

      {takeoverConflict && (
        <div
          role="dialog"
          aria-label="外部会话冲突警告"
          className="cc-modal-backdrop"
          style={{ zIndex: 95 }}
        >
          <div className="cc-card" style={{ width: '100%', maxWidth: 440, display: 'grid', gap: 12 }}>
            <strong style={{ color: 'var(--amber)' }}>检测到桌面/终端活跃会话</strong>
            <div style={{ fontSize: 13, color: 'var(--text)' }}>
              外部会话「{takeoverConflict.ext.title}」正在活跃写入中：{takeoverConflict.reason}
            </div>
            <div style={{ fontSize: 12, color: 'var(--dim)' }}>
              为避免与桌面端并发写入冲突，建议先退出本地 CLI 后再接管，或确认强制接管。
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <Button type="button" size="sm" onClick={() => setTakeoverConflict(null)}>
                取消
              </Button>
              <Button
                type="button"
                variant="danger"
                size="sm"
                disabled={takeoverBusy}
                onClick={() =>
                  void handleTakeoverExternal(
                    takeoverConflict.ext,
                    true,
                    takeoverConflict.opts,
                  )
                }
              >
                {takeoverBusy ? '接管中…' : '确认强制接管'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {searchOpen && (
        <div
          role="dialog"
          aria-label="全局任务搜索"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 85,
            background: 'rgba(0,0,0,0.55)',
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'center',
            paddingTop: 72,
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setSearchOpen(false);
          }}
        >
          <div className="cc-card" style={{ width: '100%', maxWidth: 520, display: 'grid', gap: 10 }}>
            <input
              autoFocus
              className="cc-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索任务标题、分支名或描述…"
            />
            <div style={{ maxHeight: 320, overflowY: 'auto', display: 'grid', gap: 4 }}>
              {searchResults.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className="cc-nav-item"
                  onClick={() => {
                    selectTask(t.id);
                    setActiveTab('workbench');
                    setSearchOpen(false);
                  }}
                >
                  <span style={{ flex: 1 }}>{t.title}</span>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>
                    {t.branchName || t.status}
                  </span>
                </button>
              ))}
              {searchResults.length === 0 && (
                <div style={{ padding: 12, color: 'var(--dim)', fontSize: 12 }}>无匹配任务</div>
              )}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <Button type="button" size="sm" onClick={() => setSearchOpen(false)}>
                关闭 (Esc)
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
