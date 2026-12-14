import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { FileTextIcon, FolderIcon } from '../../components/ui/icons';
import { Banner, Badge, Button, HarnessBadge, StatusDot } from '../../components/ui/primitives';
import {
  externalApi,
  isScratchChatProject,
  projectsApi,
  type ExternalPreviewMessage,
  type ExternalSessionItem,
  type ExternalSessionPreviewResponse,
  type HostItem,
  type ProjectFileEntry,
  type ProjectItem,
  type TaskItem,
} from '../../lib/api';

function normalizeComparePath(raw: string | null | undefined): string {
  if (!raw) return '';
  let s = raw.trim().replace(/\\/g, '/');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  if (/^[a-zA-Z]:/.test(s)) s = s.toLowerCase();
  return s;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function pathBelongsToProject(sessionCwd: string | null | undefined, projectPath: string): boolean {
  const cwdNorm = normalizeComparePath(sessionCwd);
  const projNorm = normalizeComparePath(projectPath);
  if (!cwdNorm || !projNorm) return false;
  return cwdNorm === projNorm || cwdNorm.startsWith(`${projNorm}/`);
}

// ================= Host Workspace Explorer =================

interface HostExplorerViewProps {
  host: HostItem | null;
  projects: ProjectItem[];
  tasks: TaskItem[];
  externalSessions: ExternalSessionItem[];
  onRefreshWorkspace: () => Promise<void>;
  onOpenProject: (projectId: string) => void;
  onOpenExternal: (externalId: string) => void;
  onOpenTask: (taskId: string) => void;
  onTakeoverExternal: (ext: ExternalSessionItem) => void;
  onOpenTerminal: () => void;
  onOpenNewTask: (projectId?: string | null) => void;
}

export function HostExplorerView({
  host,
  projects,
  tasks,
  externalSessions,
  onRefreshWorkspace,
  onOpenProject,
  onOpenExternal,
  onOpenTask,
  onTakeoverExternal,
  onOpenTerminal,
  onOpenNewTask,
}: HostExplorerViewProps) {
  const [scanning, setScanning] = useState(false);
  const [scanNotice, setScanNotice] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [showRegister, setShowRegister] = useState(false);
  const [regName, setRegName] = useState('');
  const [regPath, setRegPath] = useState('');
  const [regBusy, setRegBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [harnessFilter, setHarnessFilter] = useState<string>('all');

  const hostProjects = useMemo(
    () => (host ? projects.filter((p) => p.hostId === host.id && !isScratchChatProject(p)) : []),
    [host, projects],
  );
  const hostTasks = useMemo(
    () => (host ? tasks.filter((t) => t.hostId === host.id) : []),
    [host, tasks],
  );
  const hostExternals = useMemo(
    () => (host ? externalSessions.filter((e) => e.hostId === host.id) : []),
    [host, externalSessions],
  );

  const filteredProjects = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return hostProjects;
    return hostProjects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.repoPath.toLowerCase().includes(q),
    );
  }, [hostProjects, query]);

  const filteredExternals = useMemo(() => {
    const q = query.trim().toLowerCase();
    return hostExternals.filter((ext) => {
      if (harnessFilter !== 'all' && ext.harness !== harnessFilter) return false;
      if (!q) return true;
      return `${ext.title} ${ext.cwd ?? ''} ${ext.externalId}`.toLowerCase().includes(q);
    });
  }, [hostExternals, harnessFilter, query]);

  if (!host) {
    return (
      <div className="cc-card" style={{ maxWidth: 680 }}>
        <h2 className="cc-card-title">未选择宿主机</h2>
        <p className="cc-card-subtitle" style={{ marginTop: 6 }}>
          请从左侧「宿主机」列表选择一台已配对主机，或前往「设置与主机」生成配对码。
        </p>
      </div>
    );
  }

  async function handleDiscover() {
    if (!host) return;
    setScanning(true);
    setScanError(null);
    setScanNotice(null);
    try {
      const res = await projectsApi.discover(host.id);
      await onRefreshWorkspace();
      setScanNotice(
        `扫描完成：发现 ${res.projectsDiscovered} 个新项目，同步 ${res.totalDiscovered} 条本机 CLI 历史会话。`,
      );
    } catch (err) {
      setScanError(err instanceof Error ? err.message : '扫描宿主机工作区失败');
    } finally {
      setScanning(false);
    }
  }

  async function handleRegisterProject(e: FormEvent) {
    e.preventDefault();
    if (!host || !regName.trim() || !regPath.trim()) return;
    setRegBusy(true);
    setScanError(null);
    try {
      const created = await projectsApi.create({
        hostId: host.id,
        name: regName.trim(),
        repoPath: regPath.trim(),
      });
      await onRefreshWorkspace();
      setRegName('');
      setRegPath('');
      setShowRegister(false);
      onOpenProject(created.id);
    } catch (err) {
      setScanError(err instanceof Error ? err.message : '手动登记项目失败');
    } finally {
      setRegBusy(false);
    }
  }

  const installedClis = (host.clis ?? []).filter((c) => c.installed);

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16 }}>
      {/* Host Header Card */}
      <div className="cc-card" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <StatusDot status={host.online ? 'online' : 'offline'} />
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <h2 className="cc-card-title" style={{ margin: 0 }}>{host.name}</h2>
                <Badge tone={host.online ? 'green' : 'default'}>
                  {host.online ? '在线' : '离线'}
                </Badge>
                <span className="mono" style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                  {host.os}/{host.arch} · v{host.version}
                </span>
              </div>
              <div className="mono" style={{ fontSize: 12, color: 'var(--dim)', marginTop: 2, overflowWrap: 'anywhere' }}>
                托管根目录：{host.cloneRoot || '未设置（可在设置与主机中配置）'}
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={!host.online || scanning}
              onClick={() => void handleDiscover()}
            >
              {scanning ? '正在扫描…' : '扫描本地项目与历史会话'}
            </Button>
            <Button type="button" size="sm" onClick={() => setShowRegister((v) => !v)}>
              + 手动登记目录
            </Button>
            <Button type="button" size="sm" onClick={onOpenTerminal} disabled={!host.online}>
              远程终端 (PTY)
            </Button>
            <Button type="button" size="sm" onClick={() => onOpenNewTask(null)}>
              + 新建任务
            </Button>
          </div>
        </div>

        {/* Detected CLIs */}
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 12, color: 'var(--dim)' }}>已检测 CLI：</span>
          {installedClis.length === 0 ? (
            <span style={{ fontSize: 12, color: 'var(--quiet)' }}>暂无已安装 CLI</span>
          ) : (
            installedClis.map((cli) => (
              <span
                key={cli.kind}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '3px 8px',
                  borderRadius: 6,
                  background: 'var(--well)',
                  border: '1px solid var(--hair)',
                  fontSize: 11.5,
                }}
              >
                <HarnessBadge kind={cli.kind} />
                <span className="mono" style={{ color: 'var(--dim)' }}>
                  {cli.version || 'installed'}
                </span>
                {cli.credentialPresent && <Badge tone="green">已登录</Badge>}
              </span>
            ))
          )}
        </div>

        {scanNotice && <Banner tone="info">{scanNotice}</Banner>}
        {scanError && <Banner tone="error">{scanError}</Banner>}

        {showRegister && (
          <form
            onSubmit={handleRegisterProject}
            style={{
              padding: 12,
              borderRadius: 8,
              background: 'var(--well)',
              border: '1px solid var(--hair)',
              display: 'grid',
              gap: 10,
            }}
          >
            <strong style={{ fontSize: 12.5, color: 'var(--ink)' }}>手动登记宿主机本地目录</strong>
            <div className="cc-explorer-add-grid">
              <input
                className="cc-input"
                required
                value={regName}
                onChange={(e) => setRegName(e.target.value)}
                placeholder="项目名称（如 CC-AGENT）"
              />
              <input
                className="cc-input mono"
                required
                value={regPath}
                onChange={(e) => setRegPath(e.target.value)}
                placeholder={host.cloneRoot ? `${host.cloneRoot}/my-project` : 'E:/githome/my-project'}
              />
              <Button type="submit" variant="primary" size="sm" disabled={regBusy}>
                {regBusy ? '登记中…' : '确认登记'}
              </Button>
            </div>
          </form>
        )}
      </div>

      {/* Filter Bar */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <input
          className="cc-input"
          style={{ width: '100%', maxWidth: 320 }}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="筛选项目名称、路径或外部会话标题…"
        />
        <span style={{ fontSize: 12, color: 'var(--dim)' }}>
          共 {hostProjects.length} 个项目 · {hostTasks.length} 个云端任务 · {hostExternals.length} 条本地 CLI 会话
        </span>
      </div>

      {/* Local Projects Grid */}
      <section style={{ display: 'grid', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
          <h3 style={{ margin: 0, fontSize: 14, color: 'var(--ink)' }}>
            本地项目工作区 ({filteredProjects.length})
          </h3>
          <span style={{ fontSize: 12, color: 'var(--dim)' }}>点击项目卡片可预览实时目录、代码文件与历史会话</span>
        </div>

        {filteredProjects.length === 0 ? (
          <div className="cc-card" style={{ color: 'var(--dim)', fontSize: 13 }}>
            暂未发现本地项目。点击上方「扫描本地项目与历史会话」自动扫描{' '}
            <span className="mono">{host.cloneRoot || '托管目录'}</span>，或点击「+ 手动登记目录」。
          </div>
        ) : (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(min(260px, 100%), 1fr))',
              gap: 12,
            }}
          >
            {filteredProjects.map((proj) => {
              const pTasks = hostTasks.filter((t) => t.projectId === proj.id);
              const pExts = hostExternals.filter((ext) => pathBelongsToProject(ext.cwd, proj.repoPath));
              return (
                <div
                  key={proj.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => onOpenProject(proj.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onOpenProject(proj.id);
                    }
                  }}
                  className="cc-card"
                  style={{
                    cursor: 'pointer',
                    display: 'grid',
                    gap: 8,
                    transition: 'border-color 0.15s ease, background 0.15s ease',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <strong style={{ color: 'var(--ink)', fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {proj.name}
                    </strong>
                    <Badge tone="blue">进入预览 →</Badge>
                  </div>
                  <div
                    className="mono"
                    title={proj.repoPath}
                    style={{
                      fontSize: 11.5,
                      color: 'var(--dim)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {proj.repoPath}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginTop: 2 }}>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <Badge tone="default">任务 {pTasks.length}</Badge>
                      <Badge tone="default">CLI 会话 {pExts.length}</Badge>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenNewTask(proj.id);
                      }}
                    >
                      + 新建任务
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* External CLI Sessions List */}
      <section style={{ display: 'grid', gap: 10 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <h3 style={{ margin: 0, fontSize: 14, color: 'var(--ink)' }}>
            本机 CLI 历史会话 ({filteredExternals.length})
          </h3>
          <div className="cc-segment">
            {(['all', 'claude', 'codex', 'droid', 'antigravity', 'dsh'] as const).map((k) => (
              <button
                key={k}
                type="button"
                className={harnessFilter === k ? 'active' : ''}
                onClick={() => setHarnessFilter(k)}
              >
                {k === 'all' ? '全部' : k}
              </button>
            ))}
          </div>
        </div>

        {filteredExternals.length === 0 ? (
          <div className="cc-card" style={{ color: 'var(--dim)', fontSize: 13 }}>
            暂未扫描到匹配的本地 CLI 会话。点击上方「扫描本地项目与历史会话」刷新。
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 8 }}>
            {filteredExternals.slice(0, 60).map((ext) => (
              <div
                key={ext.id}
                role="button"
                tabIndex={0}
                onClick={() => onOpenExternal(ext.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onOpenExternal(ext.id);
                  }
                }}
                className="cc-card"
                style={{
                  padding: '10px 14px',
                  cursor: 'pointer',
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <div style={{ minWidth: 0, flex: '1 1 200px', display: 'grid', gap: 3 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <HarnessBadge kind={ext.harness} />
                    <strong style={{ color: 'var(--ink)', fontSize: 13.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {ext.title}
                    </strong>
                    {ext.activeWriting && <Badge tone="amber">活跃写入中</Badge>}
                    <span style={{ fontSize: 11.5, color: 'var(--quiet)' }}>
                      {formatTime(ext.updatedAt)}
                    </span>
                  </div>
                  {ext.cwd && (
                    <div className="mono" style={{ fontSize: 11.5, color: 'var(--dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {ext.cwd}
                    </div>
                  )}
                  {ext.snippet && (
                    <div style={{ fontSize: 12, color: 'var(--dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {ext.snippet}
                    </div>
                  )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenExternal(ext.id);
                    }}
                  >
                    只读预览
                  </Button>
                  {ext.takenOverTaskId ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenTask(ext.takenOverTaskId!);
                      }}
                    >
                      已接管 →
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      onClick={(e) => {
                        e.stopPropagation();
                        onTakeoverExternal(ext);
                      }}
                    >
                      一键接管
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

// ================= Project Detail & Live File Preview =================

interface ProjectDetailViewProps {
  project: ProjectItem | null;
  host: HostItem | null;
  tasks: TaskItem[];
  externalSessions: ExternalSessionItem[];
  onBackToHost: () => void;
  onOpenTask: (taskId: string) => void;
  onOpenExternal: (externalId: string) => void;
  onTakeoverExternal: (ext: ExternalSessionItem) => void;
  onOpenNewTask: (projectId: string) => void;
}

const PREFERRED_PREVIEW_FILES = [
  'README.md',
  'readme.md',
  'CLAUDE.md',
  'AGENTS.md',
  'package.json',
  'go.mod',
  'pyproject.toml',
  'Cargo.toml',
];

export function ProjectDetailView({
  project,
  host,
  tasks,
  externalSessions,
  onBackToHost,
  onOpenTask,
  onOpenExternal,
  onTakeoverExternal,
  onOpenNewTask,
}: ProjectDetailViewProps) {
  const [subTab, setSubTab] = useState<'files' | 'tasks' | 'external'>('files');
  const [subPath, setSubPath] = useState('');
  const [files, setFiles] = useState<ProjectFileEntry[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [fileFilter, setFileFilter] = useState('');
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<{
    path: string;
    content: string;
    size: number;
    truncated: boolean;
  } | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const projectTasks = useMemo(
    () => (project ? tasks.filter((t) => t.projectId === project.id) : []),
    [project, tasks],
  );
  const projectExternals = useMemo(
    () =>
      project
        ? externalSessions.filter(
            (e) => e.hostId === project.hostId && pathBelongsToProject(e.cwd, project.repoPath),
          )
        : [],
    [project, externalSessions],
  );

  const loadFileContent = useCallback(async (pid: string, relPath: string) => {
    setSelectedFilePath(relPath);
    setFileLoading(true);
    setFileError(null);
    setCopied(false);
    try {
      const res = await projectsApi.readFile(pid, relPath);
      setFileContent({
        path: res.path,
        content: res.content,
        size: res.size,
        truncated: res.truncated,
      });
    } catch (err) {
      setFileContent(null);
      setFileError(err instanceof Error ? err.message : '无法读取该文件内容');
    } finally {
      setFileLoading(false);
    }
  }, []);

  const loadFiles = useCallback(
    async (pid: string, nextSubPath: string, autoPreviewDefault: boolean) => {
      setFilesLoading(true);
      setFilesError(null);
      try {
        const res = await projectsApi.files(pid, nextSubPath || undefined);
        const sorted = [...res.items].sort((a, b) => {
          if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return a.path.localeCompare(b.path);
        });
        setFiles(sorted);
        if (autoPreviewDefault && !nextSubPath) {
          const hit = PREFERRED_PREVIEW_FILES.find((name) =>
            sorted.some((f) => !f.isDir && f.path.toLowerCase() === name.toLowerCase()),
          );
          if (hit) {
            const exact = sorted.find((f) => !f.isDir && f.path.toLowerCase() === hit.toLowerCase());
            if (exact) {
              void loadFileContent(pid, exact.path);
            }
          }
        }
      } catch (err) {
        setFiles([]);
        setFilesError(err instanceof Error ? err.message : '无法读取项目目录');
      } finally {
        setFilesLoading(false);
      }
    },
    [loadFileContent],
  );

  useEffect(() => {
    if (!project) return;
    setSubPath('');
    setSelectedFilePath(null);
    setFileContent(null);
    setFileError(null);
    setFileFilter('');
    void loadFiles(project.id, '', true);
  }, [project?.id, loadFiles]);

  // Display immediate entries under current subPath (unless searching across all loaded files)
  const visibleEntries = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    if (q) {
      return files.filter((f) => f.path.toLowerCase().includes(q)).slice(0, 200);
    }
    const prefix = subPath ? `${subPath.replace(/\/+$/, '')}/` : '';
    const immediate: ProjectFileEntry[] = [];
    const seen = new Set<string>();
    for (const f of files) {
      if (prefix && !f.path.startsWith(prefix)) continue;
      const rest = prefix ? f.path.slice(prefix.length) : f.path;
      if (!rest) continue;
      const slashIdx = rest.indexOf('/');
      if (slashIdx === -1) {
        if (!seen.has(f.path)) {
          seen.add(f.path);
          immediate.push(f);
        }
      } else {
        const dirPath = prefix + rest.slice(0, slashIdx);
        if (!seen.has(dirPath)) {
          seen.add(dirPath);
          immediate.push({ path: dirPath, isDir: true, size: 0 });
        }
      }
    }
    immediate.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.path.localeCompare(b.path);
    });
    return immediate;
  }, [files, subPath, fileFilter]);

  if (!project) {
    return (
      <div className="cc-card" style={{ maxWidth: 680 }}>
        <h2 className="cc-card-title">未找到项目</h2>
        <div style={{ marginTop: 10 }}>
          <Button type="button" size="sm" onClick={onBackToHost}>
            ← 返回宿主机
          </Button>
        </div>
      </div>
    );
  }

  const breadcrumbs = subPath ? subPath.split('/').filter(Boolean) : [];

  function handleNavigateSubPath(next: string) {
    if (!project) return;
    setSubPath(next);
    setFileFilter('');
    void loadFiles(project.id, next, false);
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14 }}>
      {/* Project Header */}
      <div className="cc-card" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, minWidth: 0, flex: '1 1 220px' }}>
            <Button type="button" size="sm" variant="ghost" onClick={onBackToHost}>
              ← {host?.name || '返回宿主机'}
            </Button>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <h2 className="cc-card-title" style={{ margin: 0 }}>{project.name}</h2>
                <Badge tone={host?.online ? 'green' : 'default'}>
                  {host?.online ? '主机在线' : '主机离线'}
                </Badge>
                <span className="mono" style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                  {project.defaultBranch}
                </span>
              </div>
              <div className="mono" style={{ fontSize: 12, color: 'var(--dim)', marginTop: 2, overflowWrap: 'anywhere' }}>
                {project.repoPath}
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button
              type="button"
              size="sm"
              disabled={filesLoading || !host?.online}
              onClick={() => void loadFiles(project.id, subPath, false)}
            >
              {filesLoading ? '刷新中…' : '刷新目录'}
            </Button>
            <Button type="button" size="sm" variant="primary" onClick={() => onOpenNewTask(project.id)}>
              + 在此项目新建任务
            </Button>
          </div>
        </div>

        <div className="cc-segment" style={{ justifySelf: 'start' }}>
          <button
            type="button"
            className={subTab === 'files' ? 'active' : ''}
            onClick={() => setSubTab('files')}
          >
            目录与文件预览
          </button>
          <button
            type="button"
            className={subTab === 'tasks' ? 'active' : ''}
            onClick={() => setSubTab('tasks')}
          >
            关联任务 ({projectTasks.length})
          </button>
          <button
            type="button"
            className={subTab === 'external' ? 'active' : ''}
            onClick={() => setSubTab('external')}
          >
            本地 CLI 历史会话 ({projectExternals.length})
          </button>
        </div>
      </div>

      {subTab === 'files' ? (
        <div className="cc-explorer-split">
          {/* Left: Directory Tree */}
          <div className="cc-card" style={{ padding: 12, display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4, fontSize: 12 }}>
              <button
                type="button"
                onClick={() => handleNavigateSubPath('')}
                style={{
                  background: 'none',
                  border: 0,
                  color: subPath ? 'var(--blue)' : 'var(--ink)',
                  fontWeight: subPath ? 500 : 600,
                  cursor: 'pointer',
                  padding: '2px 4px',
                }}
              >
                根目录
              </button>
              {breadcrumbs.map((seg, idx) => {
                const target = breadcrumbs.slice(0, idx + 1).join('/');
                const isLast = idx === breadcrumbs.length - 1;
                return (
                  <span key={target} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <span style={{ color: 'var(--quiet)' }}>/</span>
                    <button
                      type="button"
                      onClick={() => handleNavigateSubPath(target)}
                      className="mono"
                      style={{
                        background: 'none',
                        border: 0,
                        color: isLast ? 'var(--ink)' : 'var(--blue)',
                        fontWeight: isLast ? 600 : 500,
                        cursor: 'pointer',
                        padding: '2px 4px',
                        fontSize: 12,
                      }}
                    >
                      {seg}
                    </button>
                  </span>
                );
              })}
            </div>

            <input
              className="cc-input"
              value={fileFilter}
              onChange={(e) => setFileFilter(e.target.value)}
              placeholder="筛选文件名…"
            />

            {filesError && <Banner tone="error">{filesError}</Banner>}

            <div style={{ maxHeight: '62vh', overflowY: 'auto', display: 'grid', gap: 2 }}>
              {subPath && !fileFilter && (
                <button
                  type="button"
                  className="cc-nav-item"
                  onClick={() => {
                    const parent = breadcrumbs.slice(0, -1).join('/');
                    handleNavigateSubPath(parent);
                  }}
                >
                  <span className="mono">..</span>
                  <span style={{ fontSize: 11, color: 'var(--dim)' }}>返回上级</span>
                </button>
              )}

              {filesLoading ? (
                <div style={{ padding: 12, fontSize: 12, color: 'var(--dim)' }}>
                  正在从宿主机读取目录…
                </div>
              ) : visibleEntries.length === 0 ? (
                <div style={{ padding: 12, fontSize: 12, color: 'var(--dim)' }}>
                  目录为空或无匹配文件
                </div>
              ) : (
                visibleEntries.map((entry) => {
                  const displayName = fileFilter
                    ? entry.path
                    : entry.path.slice(subPath ? subPath.length + 1 : 0);
                  const isActive = !entry.isDir && selectedFilePath === entry.path;
                  return (
                    <button
                      key={entry.path}
                      type="button"
                      className={`cc-nav-item ${isActive ? 'active' : ''}`}
                      onClick={() => {
                        if (entry.isDir) {
                          handleNavigateSubPath(entry.path);
                        } else {
                          void loadFileContent(project.id, entry.path);
                        }
                      }}
                      style={{ justifyContent: 'space-between', gap: 6 }}
                    >
                      <span
                        className="mono"
                        title={entry.path}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 12,
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          color: entry.isDir ? 'var(--blue)' : 'var(--ink)',
                        }}
                      >
                        {entry.isDir ? <FolderIcon size={12} /> : <FileTextIcon size={12} />}
                        <span>{displayName}</span>
                      </span>
                      {!entry.isDir && (
                        <span className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)', flexShrink: 0 }}>
                          {formatBytes(entry.size)}
                        </span>
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Right: Read-Only File Viewer */}
          <div
            className="cc-card"
            style={{ padding: 14, display: 'grid', gap: 10, minHeight: 360, alignContent: 'start' }}
          >
            {selectedFilePath ? (
              <>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, borderBottom: '1px solid var(--hair)', paddingBottom: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <strong className="mono" style={{ fontSize: 12.5, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {selectedFilePath}
                    </strong>
                    {fileContent && (
                      <span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>
                        {formatBytes(fileContent.size)}
                      </span>
                    )}
                    {fileContent?.truncated && <Badge tone="amber">已截断（仅预览前 512KB）</Badge>}
                  </div>
                  {fileContent && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        void navigator.clipboard?.writeText(fileContent.content);
                        setCopied(true);
                        window.setTimeout(() => setCopied(false), 1500);
                      }}
                    >
                      {copied ? '已复制' : '复制全文'}
                    </Button>
                  )}
                </div>

                {fileLoading ? (
                  <div style={{ padding: 20, color: 'var(--dim)', fontSize: 13 }}>正在从宿主机读取文件内容…</div>
                ) : fileError ? (
                  <Banner tone="error">{fileError}</Banner>
                ) : fileContent ? (
                  <pre
                    className="mono"
                    style={{
                      margin: 0,
                      padding: 12,
                      borderRadius: 8,
                      background: 'var(--well)',
                      border: '1px solid var(--hair)',
                      fontSize: 12,
                      lineHeight: 1.55,
                      color: 'var(--ink)',
                      overflow: 'auto',
                      maxHeight: '64vh',
                      whiteSpace: 'pre',
                    }}
                  >
                    {fileContent.content || '（空文件）'}
                  </pre>
                ) : null}
              </>
            ) : (
              <div style={{ padding: 28, textAlign: 'center', color: 'var(--dim)', fontSize: 13 }}>
                点击左侧任意文件即可实时只读预览代码或文档内容。
              </div>
            )}
          </div>
        </div>
      ) : subTab === 'tasks' ? (
        <div style={{ display: 'grid', gap: 8 }}>
          {projectTasks.length === 0 ? (
            <div className="cc-card" style={{ color: 'var(--dim)', fontSize: 13 }}>
              该项目下暂无云端任务。点击右上角「+ 在此项目新建任务」发起隔离 worktree 编码任务。
            </div>
          ) : (
            projectTasks.map((t) => (
              <div
                key={t.id}
                role="button"
                tabIndex={0}
                onClick={() => onOpenTask(t.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onOpenTask(t.id);
                  }
                }}
                className="cc-card"
                style={{
                  padding: '10px 14px',
                  cursor: 'pointer',
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <div style={{ display: 'grid', gap: 3, minWidth: 0, flex: '1 1 180px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <HarnessBadge kind={t.harness} />
                    <strong style={{ color: 'var(--ink)', fontSize: 13.5 }}>{t.title}</strong>
                    <Badge tone={t.status === 'running' ? 'green' : t.status === 'waiting_approval' ? 'amber' : 'default'}>
                      {t.status}
                    </Badge>
                  </div>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                    {t.branchName || t.mode} · {formatTime(t.updatedAt)}
                  </span>
                </div>
                <Button type="button" size="sm" variant="primary">
                  进入工作台 →
                </Button>
              </div>
            ))
          )}
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 8 }}>
          {projectExternals.length === 0 ? (
            <div className="cc-card" style={{ color: 'var(--dim)', fontSize: 13 }}>
              暂未在该项目目录下发现本机 Claude / Codex / Droid / Antigravity 历史会话。
            </div>
          ) : (
            projectExternals.map((ext) => (
              <div
                key={ext.id}
                role="button"
                tabIndex={0}
                onClick={() => onOpenExternal(ext.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onOpenExternal(ext.id);
                  }
                }}
                className="cc-card"
                style={{
                  padding: '10px 14px',
                  cursor: 'pointer',
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <div style={{ display: 'grid', gap: 3, minWidth: 0, flex: '1 1 180px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <HarnessBadge kind={ext.harness} />
                    <strong style={{ color: 'var(--ink)', fontSize: 13.5 }}>{ext.title}</strong>
                    {ext.activeWriting && <Badge tone="amber">活跃写入中</Badge>}
                    <span style={{ fontSize: 11.5, color: 'var(--quiet)' }}>{formatTime(ext.updatedAt)}</span>
                  </div>
                  {ext.snippet && (
                    <div style={{ fontSize: 12, color: 'var(--dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {ext.snippet}
                    </div>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenExternal(ext.id);
                    }}
                  >
                    只读预览
                  </Button>
                  {ext.takenOverTaskId ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenTask(ext.takenOverTaskId!);
                      }}
                    >
                      已接管 →
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      onClick={(e) => {
                        e.stopPropagation();
                        onTakeoverExternal(ext);
                      }}
                    >
                      一键接管
                    </Button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

// ================= External Session Read-Only Preview =================

interface ExternalSessionPreviewViewProps {
  externalId: string | null;
  fallbackItem: ExternalSessionItem | null;
  onBack: () => void;
  onOpenProject: (projectId: string) => void;
  onOpenTask: (taskId: string) => void;
  onTakeoverExternal: (ext: ExternalSessionItem) => void;
}

export function ExternalSessionPreviewView({
  externalId,
  fallbackItem,
  onBack,
  onOpenProject,
  onOpenTask,
  onTakeoverExternal,
}: ExternalSessionPreviewViewProps) {
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ExternalSessionPreviewResponse | null>(null);

  const loadPreview = useCallback(async (id: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await externalApi.preview(id, { limit: 80 });
      setPreview(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法加载外部会话记录');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadOlderPreview = useCallback(async () => {
    if (!externalId || !preview?.hasMore || !preview.nextCursor || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const older = await externalApi.preview(externalId, {
        before: preview.nextCursor,
        limit: 80,
      });
      setPreview((prev) => {
        if (!prev) return older;
        const existingIds = new Set(prev.messages.map((m) => m.id).filter(Boolean));
        const uniqueOlder = older.messages.filter((m) => !m.id || !existingIds.has(m.id));
        return {
          ...prev,
          messages: [...uniqueOlder, ...prev.messages],
          hasMore: older.hasMore,
          nextCursor: older.nextCursor,
          historyTruncatedByHost: older.historyTruncatedByHost,
        };
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载更早的历史记录失败');
    } finally {
      setLoadingMore(false);
    }
  }, [externalId, preview?.hasMore, preview?.nextCursor, loadingMore]);

  useEffect(() => {
    if (!externalId) {
      setPreview(null);
      return;
    }
    void loadPreview(externalId);
  }, [externalId, loadPreview]);

  const item = preview?.item ?? fallbackItem;

  if (!externalId || !item) {
    return (
      <div className="cc-card" style={{ maxWidth: 680 }}>
        <h2 className="cc-card-title">未选择外部会话</h2>
        <div style={{ marginTop: 10 }}>
          <Button type="button" size="sm" onClick={onBack}>
            ← 返回
          </Button>
        </div>
      </div>
    );
  }

  const messages: ExternalPreviewMessage[] = preview?.messages ?? [];

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14 }}>
      {/* Header */}
      <div className="cc-card" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, minWidth: 0, flex: '1 1 220px' }}>
            <Button type="button" size="sm" variant="ghost" onClick={onBack}>
              ← 返回
            </Button>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <HarnessBadge kind={item.harness} />
                <h2 className="cc-card-title" style={{ margin: 0 }}>{item.title}</h2>
                <Badge tone="default">只读预览</Badge>
                {item.activeWriting && preview?.online !== false && <Badge tone="amber">活跃写入中</Badge>}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, marginTop: 4, fontSize: 12, color: 'var(--dim)' }}>
                <span className="mono">ID: {item.externalId}</span>
                <span>更新于 {formatTime(item.updatedAt)}</span>
                {item.cwd && (
                  preview?.projectId ? (
                    <button
                      type="button"
                      className="mono"
                      onClick={() => onOpenProject(preview.projectId!)}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        background: 'var(--bluewash)',
                        border: '1px solid var(--blueborder)',
                        color: 'var(--blue)',
                        borderRadius: 6,
                        padding: '1px 8px',
                        fontSize: 11.5,
                        cursor: 'pointer',
                        maxWidth: '100%',
                        overflowWrap: 'anywhere',
                        textAlign: 'left',
                      }}
                    >
                      <FolderIcon size={12} />
                      <span>{item.cwd} →</span>
                    </button>
                  ) : (
                    <span className="mono">{item.cwd}</span>
                  )
                )}
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button type="button" size="sm" disabled={loading} onClick={() => void loadPreview(externalId)}>
              {loading ? '刷新中…' : '刷新对话记录'}
            </Button>
            {item.takenOverTaskId ? (
              <Button type="button" size="sm" variant="primary" onClick={() => onOpenTask(item.takenOverTaskId!)}>
                进入已接管工作台 →
              </Button>
            ) : (
              <Button type="button" size="sm" variant="primary" onClick={() => onTakeoverExternal(item)}>
                一键接管到工作台继续对话
              </Button>
            )}
          </div>
        </div>

        {item.activeWriting && preview?.online !== false && (
          <Banner tone="info">
            该会话最近 60 秒内在宿主机有活跃写入，当前处于只读预览模式。如需接管，建议先在本地 CLI 结束当前轮次，或在接管弹窗中确认强制接管。
          </Banner>
        )}
        {error && <Banner tone="error">{error}</Banner>}
      </div>

      {/* Transcript Messages */}
      <div className="cc-card" style={{ display: 'grid', gap: 10 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 13, color: 'var(--ink)' }}>
            历史对话摘录 ({messages.length} 条{preview?.hasMore ? '+' : ''})
          </strong>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {preview?.hasMore && (
              <Button type="button" size="sm" variant="ghost" disabled={loadingMore} onClick={() => void loadOlderPreview()}>
                {loadingMore ? '加载中…' : '↑ 加载更早的历史消息'}
              </Button>
            )}
            {preview && !preview.online && (
              <Badge tone="amber">宿主机当前离线，仅显示最近缓存</Badge>
            )}
          </div>
        </div>

        {loading && messages.length === 0 ? (
          <div style={{ padding: 20, color: 'var(--dim)', fontSize: 13 }}>
            正在从宿主机读取只读会话记录…
          </div>
        ) : messages.length === 0 ? (
          <div style={{ padding: 20, color: 'var(--dim)', fontSize: 13 }}>
            未能解析到可读文本消息（该 CLI 版本记录格式可能不包含明文日志，或宿主机已离线）。您仍可直接点击右上角「一键接管到工作台继续对话」通过原生 resume 恢复会话。
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 10, maxHeight: '66vh', overflowY: 'auto', paddingRight: 4 }}>
            {messages.map((msg, idx) => {
              const isUser = msg.role === 'user';
              const isTool = msg.role === 'tool';
              const isSystem = msg.role === 'system';
              return (
                <div
                  key={`${idx}-${msg.role}`}
                  style={{
                    padding: '10px 12px',
                    borderRadius: 10,
                    background: isUser
                      ? 'var(--bluewash)'
                      : isTool || isSystem
                        ? 'var(--well)'
                        : 'var(--surface)',
                    border: `1px solid ${isUser ? 'var(--blueborder)' : 'var(--hair)'}`,
                    display: 'grid',
                    gap: 4,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span
                      style={{
                        fontSize: 11.5,
                        fontWeight: 600,
                        color: isUser
                          ? 'var(--blue)'
                          : isTool
                            ? 'var(--amber)'
                            : isSystem
                              ? 'var(--quiet)'
                              : 'var(--green)',
                      }}
                    >
                      {isUser ? '用户' : isTool ? '工具调用' : isSystem ? '系统上下文' : item.harness.toUpperCase()}
                    </span>
                    {msg.timestamp && (
                      <span className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)' }}>
                        {formatTime(msg.timestamp)}
                      </span>
                    )}
                  </div>
                  <div
                    style={{
                      fontSize: isTool ? 12 : 13,
                      color: 'var(--ink)',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                      lineHeight: 1.55,
                    }}
                    className={isTool ? 'mono' : undefined}
                  >
                    {msg.text}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
