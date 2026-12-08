import type { GitDiffFile, HarnessKind } from '@cc-agent/protocol';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { MarkdownContent } from '../../components/ui/MarkdownContent';
import { Badge, Banner, Button, HarnessBadge, StatusDot } from '../../components/ui/primitives';
import {
  externalApi,
  projectsApi,
  tasksApi,
  type ExternalSessionItem,
  type HostItem,
  type ProjectFileEntry,
  type ProjectItem,
  type TaskDetailResponse,
  type TaskItem,
} from '../../lib/api';
import type { CloudWSClient } from '../../lib/ws';
import { DesignGalleryView } from '../artifacts/DesignGalleryView';
import { TerminalView } from '../terminal/TerminalView';

export type InspectorTab = 'files' | 'diff' | 'artifacts' | 'subtasks' | 'details' | 'terminal';

export type InspectorTarget =
  | { kind: 'task'; task: TaskItem; detail: TaskDetailResponse; project: ProjectItem | null }
  | { kind: 'external'; session: ExternalSessionItem; project: ProjectItem | null }
  | { kind: 'project'; project: ProjectItem | null };

interface WorkspaceInspectorDockProps {
  activeTab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  onCollapse: () => void;
  target: InspectorTarget;
  requestedPreviewPath?: string | null;
  onClearRequestedPreview?: () => void;
  onFilesLoaded?: (paths: string[]) => void;
  onZoomImage?: (src: string, alt?: string) => void;
  hosts: HostItem[];
  selectedHostId: string | null;
  tasks: TaskItem[];
  ws: CloudWSClient | null;
  theme: 'dark' | 'light';
  onSelectHost: (hostId: string) => void;
  onRefreshDetail: () => Promise<void>;
  onOpenFullDiff: () => void;
  onOpenPlanApproval?: () => void;
  onOpenTimeline?: () => void;
  onSelectTask: (taskId: string) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function WorkspaceInspectorDock({
  activeTab,
  onTabChange,
  onCollapse,
  target,
  requestedPreviewPath,
  onClearRequestedPreview,
  onFilesLoaded,
  onZoomImage,
  hosts,
  selectedHostId,
  tasks,
  ws,
  theme,
  onSelectHost,
  onRefreshDetail,
  onOpenFullDiff,
  onOpenPlanApproval,
  onOpenTimeline,
  onSelectTask,
}: WorkspaceInspectorDockProps) {
  const [treeOpen, setTreeOpen] = useState(true);
  const [subPath, setSubPath] = useState('');
  const [rootPathLabel, setRootPathLabel] = useState('');
  const [entries, setEntries] = useState<ProjectFileEntry[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [fileFilter, setFileFilter] = useState('');
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<{
    path: string;
    content: string;
    size: number;
    truncated: boolean;
    isBase64?: boolean;
    mimeType?: string;
  } | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [renderMd, setRenderMd] = useState(true);
  const [copied, setCopied] = useState(false);

  // Code Review inline diff & annotation state
  const [diffFiles, setDiffFiles] = useState<GitDiffFile[]>([]);
  const [diffStats, setDiffStats] = useState({ add: 0, del: 0 });
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [draftCommentLine, setDraftCommentLine] = useState<{
    filePath: string;
    lineNumber: number;
    side: 'old' | 'new';
  } | null>(null);
  const [draftCommentBody, setDraftCommentBody] = useState('');
  const [diffActionBusy, setDiffActionBusy] = useState(false);
  const [diffNotice, setDiffNotice] = useState<string | null>(null);

  // Artifacts cross-review & rule-sync state
  const [crossReviewHarness, setCrossReviewHarness] = useState<HarnessKind>('droid');
  const [rulesSyncDiff, setRulesSyncDiff] = useState<{
    files: Array<{ targetFile: string; changed: boolean; unifiedDiff: string }>;
  } | null>(null);
  const [artBusy, setArtBusy] = useState(false);
  const [artNotice, setArtNotice] = useState<string | null>(null);
  const [artError, setArtError] = useState<string | null>(null);

  const targetKey =
    target.kind === 'task'
      ? `task:${target.task.id}`
      : target.kind === 'external'
        ? `ext:${target.session.id}`
        : `prj:${target.project?.id ?? 'none'}`;

  const defaultRootLabel =
    target.kind === 'task'
      ? target.task.worktreePath || target.project?.repoPath || ''
      : target.kind === 'external'
        ? target.session.cwd || target.project?.repoPath || ''
        : target.project?.repoPath || '';

  const loadDirectory = useCallback(
    async (nextSubPath: string) => {
      setFilesLoading(true);
      setFilesError(null);
      try {
        if (target.kind === 'task') {
          if (target.task.worktreePath) {
            const res = await tasksApi.files(target.task.id);
            setEntries(Array.isArray(res.items) ? res.items : []);
            setRootPathLabel(target.task.worktreePath);
          } else if (target.project) {
            const res = await projectsApi.files(target.project.id, nextSubPath || undefined);
            setEntries(Array.isArray(res.items) ? res.items : []);
            setRootPathLabel(res.repoPath || target.project.repoPath);
          } else {
            setEntries([]);
          }
        } else if (target.kind === 'external') {
          const res = await externalApi.files(target.session.id, nextSubPath || undefined);
          setEntries(Array.isArray(res.items) ? res.items : []);
          setRootPathLabel(res.rootPath || target.session.cwd || target.project?.repoPath || '');
        } else if (target.project) {
          const res = await projectsApi.files(target.project.id, nextSubPath || undefined);
          setEntries(Array.isArray(res.items) ? res.items : []);
          setRootPathLabel(res.repoPath || target.project.repoPath);
        } else {
          setEntries([]);
          setRootPathLabel('');
        }
      } catch (err) {
        setEntries([]);
        setFilesError(err instanceof Error ? err.message : '无法读取宿主机目录');
      } finally {
        setFilesLoading(false);
      }
    },
    [target],
  );

  const loadFile = useCallback(
    async (relPath: string) => {
      setSelectedFile(relPath);
      setFileLoading(true);
      setFileError(null);
      setCopied(false);
      try {
        if (target.kind === 'task') {
          if (target.task.worktreePath) {
            const res = await tasksApi.readFile(target.task.id, relPath);
            setFileContent(res);
          } else if (target.project) {
            const res = await projectsApi.readFile(target.project.id, relPath);
            setFileContent({
              path: res.path,
              content: res.content,
              size: res.size,
              truncated: res.truncated,
              isBase64: res.isBase64,
              mimeType: res.mimeType,
            });
          }
        } else if (target.kind === 'external') {
          const res = await externalApi.readFile(target.session.id, relPath);
          setFileContent({
            path: res.path,
            content: res.content,
            size: res.size,
            truncated: res.truncated,
            isBase64: res.isBase64,
            mimeType: res.mimeType,
          });
        } else if (target.project) {
          const res = await projectsApi.readFile(target.project.id, relPath);
          setFileContent({
            path: res.path,
            content: res.content,
            size: res.size,
            truncated: res.truncated,
            isBase64: res.isBase64,
            mimeType: res.mimeType,
          });
        }
      } catch (err) {
        setFileContent(null);
        setFileError(err instanceof Error ? err.message : `无法读取文件：${relPath}`);
      } finally {
        setFileLoading(false);
      }
    },
    [target],
  );

  // Reset & reload directory when target changes
  useEffect(() => {
    setSubPath('');
    setEntries([]);
    setSelectedFile(null);
    setFileContent(null);
    setFileError(null);
    setFilesError(null);
    setFileFilter('');
    setRootPathLabel(defaultRootLabel);
    if (activeTab === 'files') {
      void loadDirectory('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey]);

  // Notify parent workbench of loaded file paths for `@` file mention autocomplete
  useEffect(() => {
    if (!onFilesLoaded) return;
    const paths = entries
      .filter((e) => !e.isDir && e.path !== '.git' && !e.path.startsWith('.git/'))
      .map((e) => e.path);
    onFilesLoaded(paths);
  }, [entries, onFilesLoaded]);

  // Reload directory when switching into 'files' tab if empty
  useEffect(() => {
    if (activeTab === 'files' && entries.length === 0 && !filesLoading && !filesError) {
      void loadDirectory(subPath);
    }
  }, [activeTab, entries.length, filesLoading, filesError, loadDirectory, subPath]);

  // Open file requested by clicking a file chip inside chat Markdown
  useEffect(() => {
    if (!requestedPreviewPath) return;
    onTabChange('files');
    void loadFile(requestedPreviewPath);
    onClearRequestedPreview?.();
  }, [requestedPreviewPath, loadFile, onTabChange, onClearRequestedPreview]);

  // Load inline git diff when Code Review tab is active on a Task
  useEffect(() => {
    if (activeTab !== 'diff' || target.kind !== 'task') return;
    setDiffLoading(true);
    setDiffError(null);
    tasksApi
      .diff(target.task.id)
      .then((res) => {
        setDiffFiles(res.files ?? []);
        setDiffStats({ add: res.totalAdditions ?? 0, del: res.totalDeletions ?? 0 });
      })
      .catch((err) => {
        setDiffFiles([]);
        setDiffError(err instanceof Error ? err.message : '无法加载实时 Git Diff');
      })
      .finally(() => setDiffLoading(false));
  }, [activeTab, targetKey, target]);

  const visibleEntries = useMemo(() => {
    const cleanEntries = entries.filter(
      (f) => f.path !== '.git' && !f.path.endsWith('/.git') && !f.path.startsWith('.git/'),
    );
    const q = fileFilter.trim().toLowerCase();
    if (q) {
      return cleanEntries.filter((f) => f.path.toLowerCase().includes(q)).slice(0, 200);
    }
    const prefix = subPath ? `${subPath.replace(/\/+$/, '')}/` : '';
    const immediate: ProjectFileEntry[] = [];
    const seen = new Set<string>();
    for (const f of cleanEntries) {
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
  }, [entries, subPath, fileFilter]);

  const breadcrumbs = subPath ? subPath.split('/').filter(Boolean) : [];
  const activeTask = target.kind === 'task' ? target.task : null;
  const activeDetail = target.kind === 'task' ? target.detail : null;
  const childTasks = useMemo(
    () => (activeTask ? tasks.filter((t) => t.parentTaskId === activeTask.id) : []),
    [activeTask, tasks],
  );
  const parentTask = useMemo(
    () => (activeTask?.parentTaskId ? tasks.find((t) => t.id === activeTask.parentTaskId) ?? null : null),
    [activeTask, tasks],
  );
  const unsentComments = activeDetail
    ? activeDetail.comments.filter((c) => !c.sentToAgent).length
    : 0;
  const artifactCount = activeDetail?.artifacts.length ?? 0;

  const targetHostId =
    target.kind === 'task'
      ? target.task.hostId
      : target.kind === 'external'
        ? target.session.hostId
        : target.project?.hostId ?? selectedHostId;
  const targetHost = hosts.find((h) => h.id === targetHostId) ?? hosts.find((h) => !h.revokedAt) ?? null;

  function navigateFolder(next: string) {
    setSubPath(next);
    setFileFilter('');
    if (target.kind !== 'task') {
      void loadDirectory(next);
    }
  }

  const isMarkdownFile = Boolean(selectedFile && /\.md$/i.test(selectedFile));
  const isSvgFile = Boolean(selectedFile && /\.svg$/i.test(selectedFile));
  const isBinaryImageFile = Boolean(
    fileContent?.isBase64 &&
      (fileContent.mimeType?.startsWith('image/') ||
        /\.(?:png|jpg|jpeg|gif|webp|bmp|ico)$/i.test(selectedFile ?? '')),
  );
  const previewImageDataUrl = isBinaryImageFile && fileContent
    ? `data:${fileContent.mimeType || 'image/png'};base64,${fileContent.content}`
    : isSvgFile && fileContent && !fileContent.isBase64
      ? `data:image/svg+xml;utf8,${encodeURIComponent(fileContent.content)}`
      : null;

  return (
    <aside className="cc-dock" aria-label="右侧详情与文件预览面板">
      {/* Top Dock Tabs matching Reference Screenshot */}
      <div className="cc-dock-tabs">
        <button
          type="button"
          className={`cc-dock-tab ${activeTab === 'details' ? 'active' : ''}`}
          onClick={() => onTabChange('details')}
        >
          详情
        </button>
        <button
          type="button"
          className={`cc-dock-tab ${activeTab === 'files' ? 'active' : ''}`}
          onClick={() => onTabChange('files')}
        >
          文件
        </button>
        <button
          type="button"
          className={`cc-dock-tab ${activeTab === 'diff' ? 'active' : ''}`}
          onClick={() => onTabChange('diff')}
        >
          Diff{unsentComments > 0 ? `(${unsentComments})` : ''}
        </button>
        <button
          type="button"
          className={`cc-dock-tab ${activeTab === 'artifacts' ? 'active' : ''}`}
          onClick={() => onTabChange('artifacts')}
        >
          产物{artifactCount > 0 ? `(${artifactCount})` : ''}
        </button>
        <button
          type="button"
          className={`cc-dock-tab ${activeTab === 'subtasks' ? 'active' : ''}`}
          onClick={() => onTabChange('subtasks')}
        >
          子任务{childTasks.length > 0 ? `(${childTasks.length})` : ''}
        </button>
        <button
          type="button"
          className={`cc-dock-tab ${activeTab === 'terminal' ? 'active' : ''}`}
          onClick={() => onTabChange('terminal')}
        >
          终端
        </button>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="cc-dock-close"
          onClick={onCollapse}
          title="收起右侧面板"
        >
          ✕
        </button>
      </div>

      {/* Tab Body */}
      {activeTab === 'files' ? (
        <div className="cc-dock-files-wrap">
          <div className="cc-dock-files-bar">
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => setTreeOpen((v) => !v)}
            >
              {treeOpen ? '◂ 收起目录' : '▸ 展开目录'}
            </button>
            <span className="mono cc-dock-path" title={rootPathLabel || defaultRootLabel}>
              {rootPathLabel || defaultRootLabel || '未绑定项目目录'}
            </span>
            <button
              type="button"
              className="cc-mini-btn"
              disabled={filesLoading}
              onClick={() => void loadDirectory(subPath)}
              title="刷新目录"
            >
              {filesLoading ? '…' : '刷新'}
            </button>
          </div>

          <div className={`cc-dock-files-split ${treeOpen ? '' : 'tree-collapsed'}`}>
            {treeOpen && (
              <div className="cc-dock-tree">
                <input
                  className="cc-input cc-dock-filter"
                  value={fileFilter}
                  onChange={(e) => setFileFilter(e.target.value)}
                  placeholder="过滤文件名..."
                />
                {subPath && !fileFilter && (
                  <div className="cc-dock-crumbs">
                    <button type="button" onClick={() => navigateFolder('')}>
                      根目录
                    </button>
                    {breadcrumbs.map((seg, i) => {
                      const targetSub = breadcrumbs.slice(0, i + 1).join('/');
                      return (
                        <span key={targetSub}>
                          <span style={{ opacity: 0.45 }}>/</span>
                          <button type="button" onClick={() => navigateFolder(targetSub)}>
                            {seg}
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}

                <div className="cc-dock-tree-list">
                  {subPath && !fileFilter && (
                    <button
                      type="button"
                      className="cc-tree-row"
                      onClick={() => navigateFolder(breadcrumbs.slice(0, -1).join('/'))}
                    >
                      <span className="mono">..</span>
                      <span style={{ fontSize: 10.5, color: 'var(--quiet)' }}>上级</span>
                    </button>
                  )}

                  {filesError ? (
                    <div style={{ padding: 8, fontSize: 11.5, color: 'var(--red)' }}>{filesError}</div>
                  ) : filesLoading ? (
                    <div style={{ padding: 10, fontSize: 11.5, color: 'var(--dim)' }}>读取目录中…</div>
                  ) : visibleEntries.length === 0 ? (
                    <div style={{ padding: 10, fontSize: 11.5, color: 'var(--quiet)' }}>
                      {rootPathLabel || defaultRootLabel ? '目录为空或无匹配项' : '请选择项目或会话'}
                    </div>
                  ) : (
                    visibleEntries.map((entry) => {
                      const name = fileFilter
                        ? entry.path
                        : entry.path.slice(subPath ? subPath.length + 1 : 0);
                      const isSel = !entry.isDir && selectedFile === entry.path;
                      return (
                        <button
                          key={entry.path}
                          type="button"
                          className={`cc-tree-row ${isSel ? 'active' : ''}`}
                          title={entry.path}
                          onClick={() => {
                            if (entry.isDir) {
                              navigateFolder(entry.path);
                            } else {
                              void loadFile(entry.path);
                            }
                          }}
                        >
                          <span className="cc-tree-name mono">
                            <span style={{ color: entry.isDir ? 'var(--amber)' : 'var(--dim)' }}>
                              {entry.isDir
                                ? '📁'
                                : /\.(?:png|jpg|jpeg|gif|webp|svg|bmp|ico)$/i.test(entry.path)
                                  ? '🖼'
                                  : '📄'}
                            </span>{' '}
                            {name}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            <div className="cc-dock-viewer">
              {selectedFile ? (
                <>
                  <div className="cc-dock-viewer-head">
                    <span className="mono cc-dock-viewer-path" title={selectedFile}>
                      {selectedFile}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      {fileContent && (
                        <span className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)' }}>
                          {formatBytes(fileContent.size)}
                        </span>
                      )}
                      {(isMarkdownFile || isSvgFile) && (
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={() => setRenderMd((v) => !v)}
                        >
                          {renderMd ? '源码' : '渲染'}
                        </button>
                      )}
                      {fileContent && !isBinaryImageFile && (
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={() => {
                            void navigator.clipboard?.writeText(fileContent.content);
                            setCopied(true);
                            window.setTimeout(() => setCopied(false), 1400);
                          }}
                        >
                          {copied ? '已复制' : '复制'}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="cc-dock-viewer-body">
                    {fileLoading ? (
                      <div style={{ padding: 16, fontSize: 12, color: 'var(--dim)' }}>正在从宿主机读取文件…</div>
                    ) : fileError ? (
                      <div style={{ padding: 12 }}>
                        <Banner tone="error">{fileError}</Banner>
                      </div>
                    ) : fileContent ? (
                      <>
                        {fileContent.truncated && (
                          <div style={{ padding: '6px 10px' }}>
                            <Badge tone="amber">大文件已截断，仅展示前 1MB</Badge>
                          </div>
                        )}
                        {previewImageDataUrl && (isBinaryImageFile || renderMd) ? (
                          <div className="cc-img-preview-stage">
                            <button
                              type="button"
                              className="cc-img-preview-btn"
                              onClick={() => onZoomImage?.(previewImageDataUrl, selectedFile ?? undefined)}
                              title="点击全屏放大查看"
                            >
                              <img
                                src={previewImageDataUrl}
                                alt={selectedFile ?? 'image'}
                                className="cc-img-preview-el"
                              />
                            </button>
                            <div className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>
                              {fileContent.mimeType || (isSvgFile ? 'image/svg+xml' : 'image')} · {formatBytes(fileContent.size)}（点击放大）
                            </div>
                          </div>
                        ) : isMarkdownFile && renderMd ? (
                          <div style={{ padding: '12px 14px' }}>
                            <MarkdownContent
                              text={fileContent.content}
                              onOpenFilePath={(p) => void loadFile(p)}
                              onZoomImage={onZoomImage}
                            />
                          </div>
                        ) : (
                          <pre className="cc-file-code mono">
                            {(fileContent.content || '（空文件）').split('\n').map((line, i) => (
                              <div key={i} className="cc-file-line">
                                <span className="cc-file-ln">{i + 1}</span>
                                <span className="cc-file-txt">{line || ' '}</span>
                              </div>
                            ))}
                          </pre>
                        )}
                      </>
                    ) : null}
                  </div>
                </>
              ) : (
                <div className="cc-dock-viewer-empty">
                  从左侧目录选择文件，或点击对话流中的文件路径直接在此预览。
                </div>
              )}
            </div>
          </div>
        </div>
      ) : activeTab === 'diff' ? (
        <div className="cc-dock-scroll">
          {activeTask ? (
            <div style={{ display: 'grid', gap: 10 }}>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Badge tone="green">+{diffStats.add}</Badge>
                  <Badge tone="red">-{diffStats.del}</Badge>
                  <span style={{ fontSize: 12, color: 'var(--dim)' }}>
                    {diffFiles.length} 个文件 · {unsentComments} 条待发批注
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  {unsentComments > 0 && (
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      disabled={diffActionBusy}
                      onClick={async () => {
                        setDiffActionBusy(true);
                        setDiffError(null);
                        setDiffNotice(null);
                        try {
                          const res = await tasksApi.sendComments(activeTask.id);
                          setDiffNotice(`已打包 ${res.sentCount} 条行级批注发回 ${activeTask.harness} 修订`);
                          await onRefreshDetail();
                        } catch (err) {
                          setDiffError(err instanceof Error ? err.message : '发送批注失败');
                        } finally {
                          setDiffActionBusy(false);
                        }
                      }}
                    >
                      {diffActionBusy ? '发送中…' : `打包 ${unsentComments} 条批注发回 Agent`}
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="ghost" onClick={onOpenFullDiff}>
                    全屏 / PR
                  </Button>
                </div>
              </div>
              <div style={{ fontSize: 11, color: 'var(--quiet)' }}>
                点击任意 Diff 代码行添加精确行号批注，随后一键打包发回当前 Agent 修订。
              </div>
              {diffNotice && <Banner tone="green">{diffNotice}</Banner>}
              {diffLoading ? (
                <div style={{ fontSize: 12, color: 'var(--dim)' }}>正在计算实时 Git Diff…</div>
              ) : diffError ? (
                <Banner tone="error">{diffError}</Banner>
              ) : diffFiles.length === 0 ? (
                <div style={{ fontSize: 12.5, color: 'var(--dim)', padding: '12px 4px' }}>
                  当前 worktree 暂无未提交改动。
                </div>
              ) : (
                diffFiles.map((f) => {
                  const fileComments = (activeDetail?.comments ?? []).filter(
                    (c) => c.filePath === f.path,
                  );
                  return (
                    <details key={f.path} open className="cc-card" style={{ padding: 10 }}>
                      <summary
                        className="mono"
                        style={{
                          cursor: 'pointer',
                          fontSize: 12,
                          color: 'var(--ink)',
                          display: 'flex',
                          justifyContent: 'space-between',
                        }}
                      >
                        <span>{f.path}</span>
                        <span>
                          <span style={{ color: 'var(--green)' }}>+{f.additions}</span>{' '}
                          <span style={{ color: 'var(--red)' }}>-{f.deletions}</span>
                        </span>
                      </summary>
                      <div className="cc-diff-table" style={{ marginTop: 8, maxHeight: 320, overflow: 'auto' }}>
                        {f.lines.slice(0, 120).map((ln, idx) => {
                          const lineNum = ln.newLine || ln.oldLine || 0;
                          const side: 'old' | 'new' = ln.kind === 'del' ? 'old' : 'new';
                          const lineNotes = lineNum
                            ? fileComments.filter((c) => c.lineNumber === lineNum)
                            : [];
                          const isDrafting =
                            draftCommentLine &&
                            draftCommentLine.filePath === f.path &&
                            draftCommentLine.lineNumber === lineNum &&
                            lineNum > 0;
                          return (
                            <div key={idx}>
                              <div
                                className={`cc-diff-row ${ln.kind}`}
                                style={{ cursor: lineNum > 0 ? 'pointer' : 'default' }}
                                title={lineNum > 0 ? `点击在第 ${lineNum} 行添加审查批注` : undefined}
                                onClick={() => {
                                  if (lineNum > 0) {
                                    setDraftCommentLine({ filePath: f.path, lineNumber: lineNum, side });
                                    setDraftCommentBody('');
                                  }
                                }}
                              >
                                <span className="cc-diff-ln">{lineNum || ''}</span>
                                <span className="cc-diff-sig">
                                  {ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ' '}
                                </span>
                                <span className="cc-diff-code">{ln.text}</span>
                              </div>
                              {lineNotes.map((note) => (
                                <div
                                  key={note.id}
                                  style={{
                                    margin: '4px 6px 6px 36px',
                                    padding: '6px 9px',
                                    borderRadius: 6,
                                    border: `1px solid ${note.sentToAgent ? 'var(--hair)' : 'var(--amberline)'}`,
                                    background: 'var(--surface)',
                                    fontSize: 12,
                                  }}
                                >
                                  <div style={{ fontSize: 10.5, color: note.sentToAgent ? 'var(--quiet)' : 'var(--amber)', marginBottom: 2 }}>
                                    L{note.lineNumber} · {note.sentToAgent ? '已发回 Agent' : '待发批注'}
                                  </div>
                                  <div style={{ color: 'var(--ink)' }}>{note.body}</div>
                                </div>
                              ))}
                              {isDrafting && (
                                <div
                                  style={{
                                    margin: '4px 6px 6px 36px',
                                    padding: 8,
                                    borderRadius: 6,
                                    border: '1px solid var(--amberline)',
                                    background: 'var(--surface)',
                                    display: 'grid',
                                    gap: 6,
                                  }}
                                >
                                  <input
                                    autoFocus
                                    className="cc-input"
                                    style={{ height: 28, fontSize: 12 }}
                                    value={draftCommentBody}
                                    onChange={(e) => setDraftCommentBody(e.target.value)}
                                    placeholder={`在 L${lineNum} 输入审查批注（Enter 保存）…`}
                                    onKeyDown={async (e) => {
                                      if (e.key === 'Escape') {
                                        setDraftCommentLine(null);
                                      } else if (e.key === 'Enter' && draftCommentBody.trim()) {
                                        setDiffActionBusy(true);
                                        try {
                                          await tasksApi.addComment(activeTask.id, {
                                            filePath: f.path,
                                            lineNumber: lineNum,
                                            side,
                                            body: draftCommentBody.trim(),
                                          });
                                          setDraftCommentLine(null);
                                          setDraftCommentBody('');
                                          await onRefreshDetail();
                                        } catch (err) {
                                          setDiffError(err instanceof Error ? err.message : '保存批注失败');
                                        } finally {
                                          setDiffActionBusy(false);
                                        }
                                      }
                                    }}
                                  />
                                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      onClick={() => setDraftCommentLine(null)}
                                    >
                                      取消
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="primary"
                                      disabled={diffActionBusy || !draftCommentBody.trim()}
                                      onClick={async () => {
                                        if (!draftCommentBody.trim()) return;
                                        setDiffActionBusy(true);
                                        try {
                                          await tasksApi.addComment(activeTask.id, {
                                            filePath: f.path,
                                            lineNumber: lineNum,
                                            side,
                                            body: draftCommentBody.trim(),
                                          });
                                          setDraftCommentLine(null);
                                          setDraftCommentBody('');
                                          await onRefreshDetail();
                                        } catch (err) {
                                          setDiffError(err instanceof Error ? err.message : '保存批注失败');
                                        } finally {
                                          setDiffActionBusy(false);
                                        }
                                      }}
                                    >
                                      保存批注
                                    </Button>
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </details>
                  );
                })
              )}
            </div>
          ) : (
            <div style={{ fontSize: 12.5, color: 'var(--dim)', padding: 12 }}>
              发送首条消息唤醒当前会话或新建 Worktree 任务后，即可在此实时查看 Diff 并添加行级批注。
            </div>
          )}
        </div>
      ) : activeTab === 'artifacts' ? (
        <div className="cc-dock-scroll">
          {activeTask && activeDetail ? (
            <div style={{ display: 'grid', gap: 10 }}>
              {artNotice && <Banner tone="green">{artNotice}</Banner>}
              {artError && <Banner tone="error">{artError}</Banner>}
              <DesignGalleryView taskId={activeTask.id} artifacts={activeDetail.artifacts} onRefresh={onRefreshDetail} />
              <div style={{ padding: 10, borderRadius: 8, background: 'var(--well)', border: '1px solid var(--hair)', display: 'grid', gap: 8 }}>
                <strong style={{ fontSize: 12, color: 'var(--ink)' }}>交叉审查与规范同步</strong>
                <div style={{ display: 'flex', gap: 6 }}>
                  <select
                    className="cc-input"
                    style={{ height: 30, flex: 1, fontSize: 12 }}
                    value={crossReviewHarness}
                    onChange={(e) => setCrossReviewHarness(e.target.value as HarnessKind)}
                  >
                    <option value="droid">Droid 审查</option>
                    <option value="claude">Claude 审查</option>
                    <option value="codex">Codex 审查</option>
                    <option value="antigravity">Antigravity 审查</option>
                  </select>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    disabled={artBusy}
                    onClick={async () => {
                      setArtBusy(true);
                      setArtError(null);
                      setArtNotice(null);
                      try {
                        await tasksApi.startCrossReview(activeTask.id, { reviewerHarness: crossReviewHarness });
                        setArtNotice(`已启动 ${crossReviewHarness} 只读交叉审查，结果将写入 .agents/task/review.md`);
                        await onRefreshDetail();
                      } catch (err) {
                        setArtError(err instanceof Error ? err.message : '启动交叉审查失败');
                      } finally {
                        setArtBusy(false);
                      }
                    }}
                  >
                    交叉审查
                  </Button>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {activeDetail.artifacts.some((a) => a.kind === 'review') && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={artBusy}
                      onClick={async () => {
                        setArtBusy(true);
                        setArtError(null);
                        try {
                          await tasksApi.applyCrossReview(activeTask.id);
                          setArtNotice('已将 .agents/task/review.md 一键发回原执行器修复');
                          await onRefreshDetail();
                        } catch (err) {
                          setArtError(err instanceof Error ? err.message : '回传审查意见失败');
                        } finally {
                          setArtBusy(false);
                        }
                      }}
                    >
                      回传 review.md 修复
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={artBusy}
                    onClick={async () => {
                      setArtBusy(true);
                      setArtError(null);
                      try {
                        const preview = await projectsApi.previewSyncRules(activeTask.projectId);
                        setRulesSyncDiff({ files: preview.files });
                      } catch (err) {
                        setArtError(err instanceof Error ? err.message : '无法读取 AGENTS.md 预览同步');
                      } finally {
                        setArtBusy(false);
                      }
                    }}
                  >
                    同步 AGENTS.md
                  </Button>
                </div>
              </div>

              {rulesSyncDiff && (
                <div className="cc-card" style={{ padding: 10, display: 'grid', gap: 6, borderColor: 'var(--blueborder)' }}>
                  <strong style={{ fontSize: 12, color: 'var(--ink)' }}>AGENTS.md → CLAUDE.md Diff 预览</strong>
                  {rulesSyncDiff.files.map((f) => (
                    <div key={f.targetFile}>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--blue)' }}>
                        {f.targetFile} ({f.changed ? '有变更' : '已一致'})
                      </div>
                      {f.unifiedDiff && (
                        <pre className="cc-code-block" style={{ maxHeight: 120, overflow: 'auto', margin: '4px 0 0', fontSize: 10.5 }}>
                          {f.unifiedDiff}
                        </pre>
                      )}
                    </div>
                  ))}
                  <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                    <Button type="button" size="sm" onClick={() => setRulesSyncDiff(null)}>
                      取消
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      disabled={artBusy}
                      onClick={async () => {
                        setArtBusy(true);
                        try {
                          await projectsApi.applySyncRules(activeTask.projectId);
                          setRulesSyncDiff(null);
                          setArtNotice('已确认并同步 AGENTS.md → CLAUDE.md');
                        } catch (err) {
                          setArtError(err instanceof Error ? err.message : '应用同步失败');
                        } finally {
                          setArtBusy(false);
                        }
                      }}
                    >
                      确认写入
                    </Button>
                  </div>
                </div>
              )}

              {activeDetail.artifacts.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--dim)' }}>暂无任务产物。</div>
              ) : (
                activeDetail.artifacts.map((art) => (
                  <div key={art.id} className="cc-code-block" style={{ display: 'grid', gap: 4 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <strong>{art.title}</strong>
                      <Badge>{art.kind}</Badge>
                    </div>
                    {art.filePath && (
                      <button
                        type="button"
                        className="cc-md-file-chip mono"
                        onClick={() => {
                          onTabChange('files');
                          void loadFile(art.filePath!);
                        }}
                      >
                        📄 {art.filePath}
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          ) : (
            <div style={{ fontSize: 12.5, color: 'var(--dim)', padding: 12 }}>
              选择或创建云端任务后，此处将展示设计图产物、交叉审查报告（review.md）与规范同步工具。
            </div>
          )}
        </div>
      ) : activeTab === 'subtasks' ? (
        <div className="cc-dock-scroll">
          {activeTask ? (
            <div style={{ display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {onOpenPlanApproval && (
                  <Button type="button" size="sm" variant="primary" onClick={onOpenPlanApproval}>
                    {activeTask.status === 'plan_review' ? '确认经理计划' : '查看执行计划'}
                  </Button>
                )}
                {onOpenTimeline && (
                  <Button type="button" size="sm" onClick={onOpenTimeline}>
                    时间线 / 监督者
                  </Button>
                )}
              </div>

              {parentTask && (
                <div className="cc-card" style={{ padding: 10, display: 'grid', gap: 4 }}>
                  <span style={{ fontSize: 11, color: 'var(--dim)' }}>父编排任务</span>
                  <button
                    type="button"
                    className="cc-nav-item"
                    onClick={() => onSelectTask(parentTask.id)}
                  >
                    <HarnessBadge kind={parentTask.harness} />
                    <span style={{ flex: 1 }}>{parentTask.title}</span>
                  </button>
                </div>
              )}

              <div style={{ display: 'grid', gap: 6 }}>
                <strong style={{ fontSize: 12.5, color: 'var(--ink)' }}>
                  协同子任务 ({childTasks.length})
                </strong>
                {childTasks.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--dim)' }}>
                    当前任务为单执行器会话，无派生子任务。可通过「+ 新建任务 → 团队模板」启动 5 角色协同编排。
                  </div>
                ) : (
                  childTasks.map((sub) => (
                    <button
                      key={sub.id}
                      type="button"
                      className="cc-card"
                      style={{
                        padding: '8px 10px',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        textAlign: 'left',
                      }}
                      onClick={() => onSelectTask(sub.id)}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <HarnessBadge kind={sub.harness} />
                          {sub.role && <Badge tone="purple">{sub.role}</Badge>}
                          <span style={{ fontSize: 12.5, color: 'var(--ink)' }}>{sub.title}</span>
                        </div>
                        <span className="mono" style={{ fontSize: 11, color: 'var(--quiet)' }}>
                          {sub.status} · {sub.model}
                        </span>
                      </div>
                      <span style={{ color: 'var(--blue)', fontSize: 12 }}>进入 →</span>
                    </button>
                  ))
                )}
              </div>
            </div>
          ) : (
            <div style={{ fontSize: 12.5, color: 'var(--dim)', padding: 12 }}>
              仅云端协同任务包含子任务与执行计划。
            </div>
          )}
        </div>
      ) : activeTab === 'details' ? (
        <div className="cc-dock-scroll">
          <div style={{ display: 'grid', gap: 12 }}>
            {/* Session / Task Metadata */}
            <div className="cc-card" style={{ padding: 12, display: 'grid', gap: 6 }}>
              <strong style={{ fontSize: 12.5, color: 'var(--ink)' }}>会话上下文</strong>
              {target.kind === 'task' ? (
                <div style={{ display: 'grid', gap: 4, fontSize: 12 }}>
                  <div><span style={{ color: 'var(--dim)' }}>任务 ID：</span><span className="mono">{target.task.id}</span></div>
                  <div><span style={{ color: 'var(--dim)' }}>执行器：</span><span className="mono">{target.task.harness} / {target.task.model} ({target.task.effort})</span></div>
                  <div><span style={{ color: 'var(--dim)' }}>分支：</span><span className="mono">{target.task.branchName || '(排队中)'} → {target.task.baseBranch}</span></div>
                  <div><span style={{ color: 'var(--dim)' }}>权限档位：</span><span className="mono">{target.task.permissionLevel}</span></div>
                  <div><span style={{ color: 'var(--dim)' }}>工作目录：</span><span className="mono" style={{ wordBreak: 'break-all' }}>{target.task.worktreePath || target.project?.repoPath || '-'}</span></div>
                  <div style={{ marginTop: 6 }}>
                    <a
                      className="cc-btn cc-btn-sm"
                      href={`/api/tasks/${encodeURIComponent(target.task.id)}/export.md`}
                      style={{ textDecoration: 'none' }}
                    >
                      导出会话 Markdown
                    </a>
                  </div>
                </div>
              ) : target.kind === 'external' ? (
                <div style={{ display: 'grid', gap: 4, fontSize: 12 }}>
                  <div><span style={{ color: 'var(--dim)' }}>来源平台：</span><HarnessBadge kind={target.session.harness} /></div>
                  <div><span style={{ color: 'var(--dim)' }}>外部会话 ID：</span><span className="mono" style={{ wordBreak: 'break-all' }}>{target.session.externalId}</span></div>
                  <div><span style={{ color: 'var(--dim)' }}>本地目录：</span><span className="mono" style={{ wordBreak: 'break-all' }}>{target.session.cwd || '-'}</span></div>
                  <div><span style={{ color: 'var(--dim)' }}>关联项目：</span><span className="mono">{target.project?.name || '未绑定'}</span></div>
                </div>
              ) : (
                <div style={{ display: 'grid', gap: 4, fontSize: 12 }}>
                  <div><span style={{ color: 'var(--dim)' }}>当前项目：</span><strong>{target.project?.name || '未选择'}</strong></div>
                  <div><span style={{ color: 'var(--dim)' }}>仓库路径：</span><span className="mono" style={{ wordBreak: 'break-all' }}>{target.project?.repoPath || '-'}</span></div>
                </div>
              )}
            </div>

            {/* Host Card */}
            {targetHost && (
              <div className="cc-card" style={{ padding: 12, display: 'grid', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <StatusDot status={targetHost.online ? 'online' : 'offline'} />
                    <strong style={{ fontSize: 12.5, color: 'var(--ink)' }}>{targetHost.name}</strong>
                  </div>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>
                    {targetHost.os}/{targetHost.arch}
                  </span>
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                  <span style={{ whiteSpace: 'nowrap' }}>根目录：</span>
                  <span className="mono">{targetHost.cloneRoot || '未设置'}</span>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                  {(targetHost.clis ?? [])
                    .filter((c) => c.installed)
                    .map((cli) => (
                      <span
                        key={cli.kind}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          padding: '2px 6px',
                          borderRadius: 6,
                          background: 'var(--well)',
                          border: '1px solid var(--hair)',
                          fontSize: 11,
                        }}
                      >
                        <HarnessBadge kind={cli.kind} />
                        <span className="mono" style={{ color: 'var(--dim)' }}>{cli.version || ''}</span>
                      </span>
                    ))}
                </div>
              </div>
            )}

            {/* Executor Switch History */}
            {activeDetail && activeDetail.switches.length > 0 && (
              <div className="cc-card" style={{ padding: 12, display: 'grid', gap: 6 }}>
                <strong style={{ fontSize: 12.5, color: 'var(--ink)' }}>执行器切换记录</strong>
                {activeDetail.switches.map((sw) => (
                  <div key={sw.id} style={{ fontSize: 12, color: 'var(--text)' }}>
                    {sw.fromHarness} → <strong>{sw.toHarness}</strong>（{sw.reason}）
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="cc-dock-scroll" style={{ padding: 8 }}>
          <TerminalView
            ws={ws}
            hosts={hosts}
            selectedHostId={targetHost?.id ?? selectedHostId}
            theme={theme}
            onSelectHost={onSelectHost}
          />
        </div>
      )}
    </aside>
  );
}
