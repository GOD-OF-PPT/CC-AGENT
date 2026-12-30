import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  DownloadIcon,
  FolderIcon,
  GlobeIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  ServerIcon,
  ZapIcon,
} from '../../components/ui/icons';
import { ConfirmModal } from '../../components/ui/ConfirmArm';
import { Banner, Button, FieldHint } from '../../components/ui/primitives';
import {
  ApiError,
  formatHostOsShort,
  githubApi,
  hostsApi,
  isScratchChatProject,
  isWindowsOs,
  projectsApi,
  type GithubRepoItem,
  type HostBrowseDirEntry,
  type HostBrowseDirsResponse,
  type HostItem,
  type ProjectItem,
} from '../../lib/api';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  useBackDismiss,
} from '../../lib/mobileTouch';
import { formatUiError } from '../../lib/uiError';
import { isTopmostModalContainer, useModalFocus } from '../../lib/useModalFocus';

type AddProjectTab = 'browse' | 'discover' | 'github';

const TAB_ORDER: AddProjectTab[] = ['browse', 'discover', 'github'];

interface AddProjectModalProps {
  open: boolean;
  hosts: HostItem[];
  projects: ProjectItem[];
  defaultHostId: string | null;
  /** True when opened from inside NewTaskModal so selecting/adding immediately binds back to it. */
  openedFromNewSession?: boolean;
  onClose: () => void;
  onSelectHost?: (hostId: string) => void;
  onProjectAdded: (
    project: ProjectItem & { alreadyExisted?: boolean },
    opts: { openNewChat: boolean },
  ) => void;
  onWorkspaceDiscovered?: () => Promise<void>;
}

export function deriveProjectNameFromPath(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '';
  if (/^[a-zA-Z]:$/.test(cleaned)) return cleaned[0]!.toUpperCase();
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  const seg = idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
  return seg.trim();
}

export function splitPathBreadcrumbs(
  rawPath: string,
  isWin: boolean,
): Array<{ label: string; path: string }> {
  const trimmed = rawPath.trim();
  if (!trimmed) return [];
  const slashed = trimmed.replace(/\\+/g, '/').replace(/\/{2,}/g, '/');
  if (isWin) {
    const driveMatch = slashed.match(/^([a-zA-Z]:)(?:\/(.*))?$/);
    if (!driveMatch) {
      return [{ label: slashed, path: slashed }];
    }
    const drive = `${driveMatch[1]!.toUpperCase()}/`;
    const rest = (driveMatch[2] ?? '').replace(/^\/+|\/+$/g, '');
    const crumbs: Array<{ label: string; path: string }> = [{ label: drive, path: drive }];
    if (!rest) return crumbs;
    const parts = rest.split('/').filter(Boolean);
    let acc = drive;
    for (const part of parts) {
      acc = acc.endsWith('/') ? `${acc}${part}` : `${acc}/${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  const normalized = slashed.length > 1 ? slashed.replace(/\/+$/, '') : slashed;
  if (normalized === '/') return [{ label: '/', path: '/' }];
  const crumbs: Array<{ label: string; path: string }> = [];
  const isAbs = normalized.startsWith('/');
  if (isAbs) crumbs.push({ label: '/', path: '/' });
  const parts = normalized.split('/').filter(Boolean);
  let acc = isAbs ? '' : '';
  for (const part of parts) {
    acc = isAbs ? `${acc}/${part}` : acc ? `${acc}/${part}` : part;
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

function parseRepoInputForClone(raw: string): { nameWithOwner: string; cloneUrl?: string; repoName?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Direct owner/repo shorthand
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
    const clean = trimmed.replace(/\.git$/i, '');
    return { nameWithOwner: clean, repoName: clean.split('/')[1] };
  }
  // HTTPS or SSH Git URL
  const ghMatch = trimmed.match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (ghMatch?.[1]) {
    return {
      nameWithOwner: ghMatch[1],
      cloneUrl: trimmed,
      repoName: ghMatch[1].split('/')[1],
    };
  }
  const tail = trimmed.replace(/\/+$/, '').split(/[/:]/).pop()?.replace(/\.git$/i, '');
  if (tail && /^(?:https?:\/\/|git@|ssh:\/\/)/i.test(trimmed)) {
    return {
      nameWithOwner: tail,
      cloneUrl: trimmed,
      repoName: tail,
    };
  }
  return null;
}

export function AddProjectModal({
  open,
  hosts,
  projects,
  defaultHostId,
  openedFromNewSession = false,
  onClose,
  onSelectHost,
  onProjectAdded,
  onWorkspaceDiscovered,
}: AddProjectModalProps) {
  const activeHosts = useMemo(() => hosts.filter((h) => !h.revokedAt), [hosts]);
  const [hostId, setHostId] = useState<string>(() => defaultHostId ?? '');
  const [tab, setTab] = useState<AddProjectTab>('browse');

  // Browse tab state
  const [browseData, setBrowseData] = useState<HostBrowseDirsResponse | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [pathInput, setPathInput] = useState('');
  const [pathDraftBaseline, setPathDraftBaseline] = useState<string | null>(null);
  const [nameInput, setNameInput] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [dirFilter, setDirFilter] = useState('');
  const [dirFilterFocused, setDirFilterFocused] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [openNewChatAfter, setOpenNewChatAfter] = useState(true);

  // Discover tab state
  const [discoverBusy, setDiscoverBusy] = useState(false);
  const [discoverNotice, setDiscoverNotice] = useState<string | null>(null);
  const [discoverError, setDiscoverError] = useState<string | null>(null);

  // GitHub clone tab state
  const [ghRepos, setGhRepos] = useState<GithubRepoItem[]>([]);
  const [ghLoadedHostId, setGhLoadedHostId] = useState<string | null>(null);
  const [ghLoading, setGhLoading] = useState(false);
  const [ghError, setGhError] = useState<string | null>(null);
  const [ghQuery, setGhQuery] = useState('');
  const [ghQueryFocused, setGhQueryFocused] = useState(false);
  const [manualCloneInput, setManualCloneInput] = useState('');

  // Shared submit/error state
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<'path' | 'name' | null>(null);
  const [errorNonce, setErrorNonce] = useState(0);
  const [discardOpen, setDiscardOpen] = useState(false);

  const tabIdPrefix = useId();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const pathInputRef = useRef<HTMLInputElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const errorBannerRef = useRef<HTMLDivElement | null>(null);
  const errorFocusRef = useRef<'path' | 'name' | 'banner' | null>(null);
  const browseReqSeqRef = useRef(0);
  const pathEditRevisionRef = useRef(0);
  const ghReqSeqRef = useRef(0);
  const discoverReqSeqRef = useRef(0);
  const submitInFlightRef = useRef(false);
  const busyKeyRef = useRef<string | null>(null);
  busyKeyRef.current = busyKey;
  const tabRefs = useRef<Record<AddProjectTab, HTMLButtonElement | null>>({
    browse: null,
    discover: null,
    github: null,
  });
  const dirFilterInputRef = useRef<HTMLInputElement | null>(null);
  const ghQueryInputRef = useRef<HTMLInputElement | null>(null);
  const wasOpenRef = useRef(false);
  const loadedHostKeyRef = useRef<string | null>(null);
  const lastHostOnlineRef = useRef<boolean | null>(null);

  const isActionBusy = Boolean(busyKey) || discoverBusy;
  const trimmedPath = pathInput.trim();
  const hasPathDraft =
    pathDraftBaseline !== null && trimmedPath !== (browseData?.currentPath ?? pathDraftBaseline);
  const isDirty = hasPathDraft || nameTouched || Boolean(manualCloneInput.trim());
  const requestClose = useCallback((): boolean => {
    if (isActionBusy || submitInFlightRef.current || discardOpen) return false;
    if (isDirty) {
      setDiscardOpen(true);
      return false;
    }
    onClose();
    return true;
  }, [discardOpen, isActionBusy, isDirty, onClose]);

  const selectTab = useCallback((next: AddProjectTab, focusTab = false) => {
    setTab(next);
    setError(null);
    setFieldError(null);
    setDiscoverError(null);
    setDirFilterFocused(false);
    setGhQueryFocused(false);
    if (focusTab) {
      tabRefs.current[next]?.focus();
    }
  }, []);

  useBackDismiss(open, requestClose, 'add-project-modal');
  useModalFocus({
    open,
    containerRef: cardRef,
    canClose: !isActionBusy,
    onClose: requestClose,
  });

  // Escape-to-clear for focused non-empty filter inputs (registered after useModalFocus)
  useEffect(() => {
    if (!open || typeof window === 'undefined' || typeof document === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.key !== 'Escape' || e.defaultPrevented) return;
      if (!isTopmostModalContainer(cardRef.current)) return;
      if (tab === 'browse' && document.activeElement === dirFilterInputRef.current && dirFilter) {
        e.preventDefault();
        e.stopPropagation();
        setDirFilter('');
        return;
      }
      if (tab === 'github' && document.activeElement === ghQueryInputRef.current && ghQuery) {
        e.preventDefault();
        e.stopPropagation();
        setGhQuery('');
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, tab, dirFilter, ghQuery]);

  const selectedHost = useMemo(
    () => activeHosts.find((h) => h.id === hostId) ?? activeHosts.find((h) => h.online) ?? activeHosts[0] ?? null,
    [activeHosts, hostId],
  );
  const isWinHost = isWindowsOs(selectedHost?.os);

  const hostProjects = useMemo(
    () => projects.filter((p) => !isScratchChatProject(p) && p.hostId === selectedHost?.id),
    [projects, selectedHost?.id],
  );

  // Initialize when modal opens; invalidate in-flight requests and reset transient flags when closed
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      loadedHostKeyRef.current = null;
      lastHostOnlineRef.current = null;
      setHostId('');
      browseReqSeqRef.current += 1;
      ghReqSeqRef.current += 1;
      discoverReqSeqRef.current += 1;
      submitInFlightRef.current = false;
      setDiscoverBusy(false);
      setBrowseLoading(false);
      setGhLoading(false);
      setBusyKey(null);
      setDiscardOpen(false);
      setDirFilterFocused(false);
      setGhQueryFocused(false);
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const nextHost =
      (defaultHostId && activeHosts.some((h) => h.id === defaultHostId) ? defaultHostId : null) ??
      activeHosts.find((h) => h.online)?.id ??
      activeHosts[0]?.id ??
      '';
    setHostId(nextHost);
    setTab('browse');
    setError(null);
    setFieldError(null);
    setBrowseError(null);
    setGhError(null);
    setDiscoverNotice(null);
    setDiscoverError(null);
    setDiscardOpen(false);
    setDirFilter('');
    setDirFilterFocused(false);
    setNameTouched(false);
    setManualCloneInput('');
    setGhQuery('');
    setGhQueryFocused(false);
  }, [open, defaultHostId, activeHosts]);

  // Touch scroll locks
  useEffect(() => {
    if (!open) return;
    const cleanups: Array<() => void> = [];
    if (backdropRef.current) cleanups.push(attachBackdropTouchLock(backdropRef.current));
    if (cardRef.current) {
      cleanups.push(
        attachTouchScrollGuard(cardRef.current, {
          verticalScrollSelectors: ['.cc-ap-list', '.cc-ap-body'],
          horizontalScrollSelectors: ['.cc-ap-host-pills', '.cc-ap-tabs'],
          allowSelfVerticalScroll: true,
        }),
      );
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [open]);

  const offlineBrowseMessage = (hostName: string) =>
    `宿主机 ${hostName} 当前离线，无法校验远程目录；请先恢复宿主机在线后再提交登记（已保留当前路径与项目名草稿）。`;

  const loadDirectory = useCallback(
    async (
      targetHostId: string,
      targetPath?: string,
      options?: { preserveDrafts?: boolean },
    ) => {
      if (!targetHostId) return;
      const preserveDrafts = Boolean(options?.preserveDrafts);
      const reqSeq = ++browseReqSeqRef.current;
      const pathEditRevision = pathEditRevisionRef.current;
      setBrowseLoading(true);
      setBrowseError(null);
      setError(null);
      try {
        const res = await hostsApi.listDirs(targetHostId, targetPath);
        if (browseReqSeqRef.current !== reqSeq) return;
        setBrowseData(res);
        if (!preserveDrafts && pathEditRevisionRef.current === pathEditRevision) {
          setPathInput(res.currentPath);
          setPathDraftBaseline(null);
          setDirFilter('');
          setNameTouched(false);
          setNameInput(deriveProjectNameFromPath(res.currentPath));
        }
        setFieldError(null);
      } catch (err) {
        if (browseReqSeqRef.current !== reqSeq) return;
        const msg = formatUiError(err, '无法读取宿主机目录');
        setBrowseError(msg);
        if (!preserveDrafts && targetPath && pathEditRevisionRef.current === pathEditRevision) {
          setPathInput(targetPath);
        }
      } finally {
        if (browseReqSeqRef.current === reqSeq) {
          setBrowseLoading(false);
        }
      }
    },
    [],
  );

  // Explicit reset only when the modal opens or the selected host changes.
  // Host online/name/cloneRoot refreshes must never wipe in-progress drafts.
  useEffect(() => {
    if (!open || !selectedHost?.id) return;
    if (!hostId || selectedHost.id !== hostId) return;
    if (loadedHostKeyRef.current === selectedHost.id) return;
    loadedHostKeyRef.current = selectedHost.id;
    lastHostOnlineRef.current = selectedHost.online;
    browseReqSeqRef.current += 1;
    ghReqSeqRef.current += 1;
    discoverReqSeqRef.current += 1;
    if (!busyKeyRef.current) {
      submitInFlightRef.current = false;
    }
    setBrowseData(null);
    setBrowseError(null);
    setBrowseLoading(false);
    setDiscoverBusy(false);
    setDirFilter('');
    setDirFilterFocused(false);
    setError(null);
    setFieldError(null);
    setGhRepos([]);
    setGhLoadedHostId(null);
    setGhError(null);
    setGhLoading(false);
    setGhQuery('');
    setGhQueryFocused(false);
    setPathInput(selectedHost.cloneRoot ?? '');
    setPathDraftBaseline(null);
    setNameInput(deriveProjectNameFromPath(selectedHost.cloneRoot ?? ''));
    setNameTouched(false);
    setDiscoverNotice(null);
    setDiscoverError(null);
    if (selectedHost.online) {
      void loadDirectory(selectedHost.id);
    } else {
      setBrowseError(offlineBrowseMessage(selectedHost.name));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, hostId, selectedHost?.id, loadDirectory]);

  // Same-host online/offline transitions keep every path/name draft intact.
  useEffect(() => {
    if (!open || !selectedHost?.id) return;
    if (!hostId || selectedHost.id !== hostId) return;
    if (loadedHostKeyRef.current !== selectedHost.id) return;
    if (lastHostOnlineRef.current === selectedHost.online) return;
    lastHostOnlineRef.current = selectedHost.online;
    if (!selectedHost.online) {
      browseReqSeqRef.current += 1;
      setBrowseLoading(false);
      setDirFilter('');
      setDirFilterFocused(false);
      setBrowseError(offlineBrowseMessage(selectedHost.name));
      return;
    }
    setBrowseError((prev) => (prev && prev.includes('当前离线') ? null : prev));
    const draftPath = pathInput.trim();
    void loadDirectory(selectedHost.id, draftPath || undefined, { preserveDrafts: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, hostId, selectedHost?.id, selectedHost?.online, loadDirectory]);

  // Scroll/focus the offending field or sticky error banner after a registration failure.
  useEffect(() => {
    if (!error) return;
    const target = errorFocusRef.current;
    if (!target) return;
    errorFocusRef.current = null;
    const el =
      target === 'path'
        ? pathInputRef.current
        : target === 'name'
          ? nameInputRef.current
          : errorBannerRef.current;
    if (!el) return;
    const run = () => {
      el.focus?.();
      el.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    };
    run();
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(run);
    }
  }, [error, errorNonce, fieldError]);

  const loadGithubRepos = useCallback(
    async (targetHostId: string, force = false) => {
      if (!targetHostId) return;
      if (!force && ghLoadedHostId === targetHostId && ghRepos.length > 0) return;
      const reqSeq = ++ghReqSeqRef.current;
      setGhLoading(true);
      setGhError(null);
      try {
        const res = await githubApi.listRepos(targetHostId);
        if (ghReqSeqRef.current !== reqSeq) return;
        setGhRepos(res.items);
        setGhLoadedHostId(targetHostId);
      } catch (err) {
        if (ghReqSeqRef.current !== reqSeq) return;
        setGhRepos([]);
        setGhError(
          formatUiError(
            err,
            '无法加载 GitHub 仓库列表（请确认该宿主机已登录 gh CLI，或直接使用上方仓库地址克隆）',
          ),
        );
      } finally {
        if (ghReqSeqRef.current === reqSeq) {
          setGhLoading(false);
        }
      }
    },
    [ghLoadedHostId, ghRepos.length],
  );

  useEffect(() => {
    if (!open || tab !== 'github' || !selectedHost?.id || !selectedHost.online) return;
    if (ghLoadedHostId !== selectedHost.id) {
      void loadGithubRepos(selectedHost.id);
    }
  }, [open, tab, selectedHost?.id, selectedHost?.online, ghLoadedHostId, loadGithubRepos]);

  const visibleEntries = useMemo(() => {
    const raw = browseData?.entries ?? [];
    const q = dirFilter.trim().toLowerCase();
    return raw.filter((e) => {
      if (!showHidden && e.hidden && !q) return false;
      if (!q) return true;
      return e.name.toLowerCase().includes(q) || e.markers.some((m) => m.toLowerCase().includes(q));
    });
  }, [browseData?.entries, dirFilter, showHidden]);

  const hiddenCount = useMemo(
    () => (browseData?.entries ?? []).filter((e) => e.hidden).length,
    [browseData?.entries],
  );

  const breadcrumbs = useMemo(
    () => splitPathBreadcrumbs(browseData?.currentPath || pathInput, isWinHost),
    [browseData?.currentPath, pathInput, isWinHost],
  );

  const filteredGhRepos = useMemo(() => {
    const q = ghQuery.trim().toLowerCase();
    if (!q) return ghRepos;
    return ghRepos.filter(
      (r) =>
        r.nameWithOwner.toLowerCase().includes(q) ||
        (r.description ?? '').toLowerCase().includes(q),
    );
  }, [ghRepos, ghQuery]);

  const trimmedName = nameInput.trim();
  const pathMatchesLoadedDir = Boolean(browseData && trimmedPath && trimmedPath === browseData.currentPath);
  const currentDirValid = Boolean(
    selectedHost?.online && browseData && !browseLoading && !browseError && pathMatchesLoadedDir,
  );

  if (!open) return null;

  function setRegistrationError(message: string, field: 'path' | 'name' | 'banner') {
    errorFocusRef.current = field;
    setFieldError(field === 'banner' ? null : field);
    setError(message);
    setErrorNonce((n) => n + 1);
  }

  function setBannerError(message: string) {
    errorFocusRef.current = 'banner';
    setFieldError(null);
    setError(message);
    setErrorNonce((n) => n + 1);
  }

  function describeRegistrationError(err: unknown): {
    message: string;
    field: 'path' | 'name' | 'banner';
  } {
    const status = err instanceof ApiError ? err.status : 0;
    const raw = err instanceof Error ? err.message.trim() : '';
    const rawHasCjk = /[\u4e00-\u9fff]/.test(raw);
    if (status === 409) {
      return {
        message:
          raw && rawHasCjk
            ? raw
            : '该目录已在当前宿主机登记为项目，请更换路径或直接选择已有项目。',
        field: 'path',
      };
    }
    if (status === 400) {
      const mentionsName =
        /项目名称|项目名|name/i.test(raw) && !/路径|目录|path|repo/i.test(raw);
      const hasDetail = Boolean(raw) && !/^HTTP \d{3}$/i.test(raw);
      return {
        message:
          raw && rawHasCjk
            ? raw
            : mentionsName
              ? hasDetail
                ? `请输入有效的项目名称（${raw}）。`
                : '请输入有效的项目名称。'
              : hasDetail
                ? `目录路径无效或不存在（${raw}），请重新选择宿主机上的有效文件夹。`
                : '目录路径无效或不存在，请重新选择宿主机上的有效文件夹。',
        field: mentionsName ? 'name' : 'path',
      };
    }
    if (status === 503) {
      return {
        message:
          raw && rawHasCjk
            ? raw
            : '目标宿主机当前离线，请先恢复宿主机在线后再提交登记。',
        field: 'banner',
      };
    }
    return {
      message: formatUiError(err, '添加项目失败'),
      field: 'banner',
    };
  }

  async function registerPath(targetPath: string, customName?: string, key = 'submit') {
    if (!selectedHost || busyKey || discoverBusy || submitInFlightRef.current) return;
    const cleanPath = targetPath.trim();
    const cleanName = (customName ?? deriveProjectNameFromPath(cleanPath)).trim();
    if (!cleanPath) {
      setRegistrationError('请先选择或输入有效的本地项目路径与项目名称。', 'path');
      return;
    }
    if (!cleanName) {
      setRegistrationError('请先选择或输入有效的本地项目路径与项目名称。', 'name');
      return;
    }
    if (!selectedHost.online) {
      setRegistrationError(
        `宿主机 ${selectedHost.name} 当前离线，请先恢复宿主机在线后再提交登记。`,
        'banner',
      );
      return;
    }
    submitInFlightRef.current = true;
    setBusyKey(key);
    setError(null);
    setFieldError(null);
    try {
      const created = await projectsApi.create({
        hostId: selectedHost.id,
        name: cleanName,
        repoPath: cleanPath,
      });
      onSelectHost?.(selectedHost.id);
      onProjectAdded(created, { openNewChat: openNewChatAfter });
      onClose();
    } catch (err) {
      const { message, field } = describeRegistrationError(err);
      setRegistrationError(message, field);
    } finally {
      submitInFlightRef.current = false;
      setBusyKey(null);
    }
  }

  async function handleConfirmCurrent(e: FormEvent) {
    e.preventDefault();
    if (!selectedHost || busyKey || discoverBusy || submitInFlightRef.current) return;
    if (!selectedHost.online) {
      setRegistrationError(
        `宿主机 ${selectedHost.name} 当前离线，请先恢复宿主机在线后再提交登记。`,
        'banner',
      );
      return;
    }
    if (browseLoading) {
      setRegistrationError('正在校验远程目录，请稍候再提交。', 'banner');
      return;
    }
    if (browseError) {
      setRegistrationError('当前目录未通过远程校验，请修正路径并点击「前往」重新验证。', 'path');
      return;
    }
    if (!browseData || trimmedPath !== browseData.currentPath) {
      setRegistrationError('请先点击「前往」校验当前输入的目录路径后再提交。', 'path');
      return;
    }
    if (!trimmedName) {
      setRegistrationError('请先选择或输入有效的本地项目路径与项目名称。', 'name');
      return;
    }
    if (browseData.currentRegisteredProjectId) {
      const existing = hostProjects.find((p) => p.id === browseData.currentRegisteredProjectId);
      if (existing) {
        submitInFlightRef.current = true;
        try {
          onSelectHost?.(existing.hostId);
          onProjectAdded({ ...existing, alreadyExisted: true }, { openNewChat: openNewChatAfter });
          onClose();
        } finally {
          submitInFlightRef.current = false;
        }
        return;
      }
    }
    await registerPath(trimmedPath, trimmedName, 'submit-current');
  }

  async function handleOpenExistingEntry(entry: HostBrowseDirEntry) {
    if (busyKey || discoverBusy || submitInFlightRef.current) return;
    const existing = entry.projectId
      ? projects.find((p) => p.id === entry.projectId)
      : undefined;
    if (existing) {
      submitInFlightRef.current = true;
      try {
        onSelectHost?.(existing.hostId);
        onProjectAdded(
          { ...existing, alreadyExisted: true },
          { openNewChat: openedFromNewSession ? true : openNewChatAfter },
        );
        onClose();
      } finally {
        submitInFlightRef.current = false;
      }
    } else {
      await registerPath(entry.path, entry.name, `entry:${entry.path}`);
    }
  }

  async function handleRunDiscover() {
    if (!selectedHost || !selectedHost.online || busyKey || discoverBusy || submitInFlightRef.current) return;
    submitInFlightRef.current = true;
    const reqSeq = ++discoverReqSeqRef.current;
    const targetHostId = selectedHost.id;
    const targetHostName = selectedHost.name;
    setDiscoverBusy(true);
    setError(null);
    setDiscoverNotice(null);
    setDiscoverError(null);
    try {
      const res = await projectsApi.discover(targetHostId);
      if (discoverReqSeqRef.current !== reqSeq) return;
      const resState = res as { ok?: boolean; error?: string; syncedHosts?: number };
      if (resState.ok === false || (resState.syncedHosts ?? 1) < 1) {
        throw new Error(
          resState.error || `宿主机 ${targetHostName} 未返回扫描结果，可能当前离线或连接超时`,
        );
      }
      if (onWorkspaceDiscovered) {
        await onWorkspaceDiscovered();
      }
      if (discoverReqSeqRef.current !== reqSeq) return;
      setDiscoverNotice(
        `扫描完成：在 ${targetHostName} 新发现 ${res.projectsDiscovered} 个项目，同步 ${res.totalDiscovered} 条本地会话。`,
      );
      if (selectedHost.online) {
        void loadDirectory(targetHostId, browseData?.currentPath);
      }
    } catch (err) {
      if (discoverReqSeqRef.current !== reqSeq) return;
      const reason = formatUiError(err, '扫描宿主机项目失败').replace(/[。.！!]+$/, '');
      setDiscoverNotice(null);
      setDiscoverError(
        `扫描失败：${reason}。请确认 ${targetHostName} 在线且连接正常后，点击「立即扫描 ${targetHostName}」重试。`,
      );
    } finally {
      if (discoverReqSeqRef.current === reqSeq) {
        submitInFlightRef.current = false;
        setDiscoverBusy(false);
      }
    }
  }

  async function handleCloneRepo(item: { nameWithOwner: string; cloneUrl?: string; repoName?: string }, key: string) {
    if (!selectedHost || busyKey || discoverBusy || submitInFlightRef.current) return;
    submitInFlightRef.current = true;
    setBusyKey(key);
    setError(null);
    try {
      const created = await githubApi.cloneRepo({
        hostId: selectedHost.id,
        nameWithOwner: item.nameWithOwner,
        ...(item.cloneUrl ? { cloneUrl: item.cloneUrl } : {}),
        ...(item.repoName ? { repoName: item.repoName } : {}),
      });
      onSelectHost?.(selectedHost.id);
      onProjectAdded(created, { openNewChat: openNewChatAfter });
      onClose();
    } catch (err) {
      setBannerError(formatUiError(err, '克隆 GitHub 仓库失败'));
    } finally {
      submitInFlightRef.current = false;
      setBusyKey(null);
    }
  }

  async function handleManualCloneSubmit(e: FormEvent) {
    e.preventDefault();
    if (!selectedHost || !selectedHost.online || busyKey || discoverBusy || submitInFlightRef.current) return;
    const parsed = parseRepoInputForClone(manualCloneInput);
    if (!parsed) {
      setBannerError('请输入有效的仓库标识（如 owner/repo 或 https://github.com/owner/repo.git）。');
      return;
    }
    await handleCloneRepo(parsed, 'manual-clone');
  }

  const currentIsAlreadyRegistered = Boolean(
    browseData?.currentRegisteredProjectId && pathMatchesLoadedDir,
  );

  return (
    <div
      ref={backdropRef}
      role="dialog"
      aria-modal="true"
      aria-label="新建项目"
      className="v3-modal-backdrop cc-ap-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div ref={cardRef} className="v3-modal-card wide cc-ap-card" tabIndex={-1}>
        {/* Header */}
        <div className="v3-modal-head cc-ap-head">
          <div style={{ minWidth: 0, flex: '1 1 auto' }}>
            <h2 className="cc-card-title" style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
              <FolderIcon size={17} />
              <span>新建项目</span>
            </h2>
            <p className="cc-card-subtitle" style={{ margin: '3px 0 0' }}>
              {selectedHost
                ? `目标宿主机：${selectedHost.name}（${selectedHost.os}/${selectedHost.arch} · ${selectedHost.online ? '在线' : '离线'}）`
                : '请先在「设置 → 宿主机」中配对一台在线主机'}
            </p>
          </div>
          <button
            type="button"
            className="v3-modal-close-btn"
            title="关闭 (Esc)"
            aria-label="关闭"
            disabled={isActionBusy}
            onClick={requestClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        {/* Host Switcher + Tabs */}
        <div className="cc-ap-toolbar">
          {activeHosts.length > 1 && (
            <div className="cc-ap-host-strip" role="group" aria-label="选择项目所属宿主机">
              <span className="cc-ap-strip-label">
                <ServerIcon size={12} />
                <span>宿主机</span>
              </span>
              <div className="cc-ap-host-pills">
                {activeHosts.map((h) => {
                  const active = selectedHost?.id === h.id;
                  const osTag = formatHostOsShort(h.os);
                  return (
                    <button
                      key={h.id}
                      type="button"
                      className={`cc-new-harness-pill ${active ? 'active' : ''}`}
                      aria-pressed={active}
                      disabled={Boolean(busyKey)}
                      onClick={() => {
                        setHostId(h.id);
                        onSelectHost?.(h.id);
                      }}
                    >
                      <span className={`cc-dot ${h.online ? 'online' : 'offline'}`} />
                      <span>{h.name}</span>
                      <span className="cc-new-host-os mono">{osTag}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div
            className="cc-segment cc-ap-tabs"
            role="tablist"
            aria-label="新增项目方式"
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              const idx = TAB_ORDER.indexOf(tab);
              if (e.key === 'ArrowRight') {
                e.preventDefault();
                selectTab(TAB_ORDER[(idx + 1) % TAB_ORDER.length]!, true);
              } else if (e.key === 'ArrowLeft') {
                e.preventDefault();
                selectTab(TAB_ORDER[(idx - 1 + TAB_ORDER.length) % TAB_ORDER.length]!, true);
              } else if (e.key === 'Home') {
                e.preventDefault();
                selectTab(TAB_ORDER[0]!, true);
              } else if (e.key === 'End') {
                e.preventDefault();
                selectTab(TAB_ORDER[TAB_ORDER.length - 1]!, true);
              }
            }}
          >
            <button
              ref={(el) => {
                tabRefs.current.browse = el;
              }}
              id={`${tabIdPrefix}-tab-browse`}
              type="button"
              role="tab"
              aria-selected={tab === 'browse'}
              aria-controls={selectedHost ? `${tabIdPrefix}-panel-browse` : undefined}
              tabIndex={tab === 'browse' ? 0 : -1}
              className={tab === 'browse' ? 'active' : ''}
              onClick={() => selectTab('browse')}
            >
              <FolderIcon size={13} />
              <span>浏览本机目录</span>
            </button>
            <button
              ref={(el) => {
                tabRefs.current.discover = el;
              }}
              id={`${tabIdPrefix}-tab-discover`}
              type="button"
              role="tab"
              aria-selected={tab === 'discover'}
              aria-controls={selectedHost ? `${tabIdPrefix}-panel-discover` : undefined}
              tabIndex={tab === 'discover' ? 0 : -1}
              className={tab === 'discover' ? 'active' : ''}
              onClick={() => selectTab('discover')}
            >
              <ZapIcon size={13} />
              <span>一键扫描发现</span>
            </button>
            <button
              ref={(el) => {
                tabRefs.current.github = el;
              }}
              id={`${tabIdPrefix}-tab-github`}
              type="button"
              role="tab"
              aria-selected={tab === 'github'}
              aria-controls={selectedHost ? `${tabIdPrefix}-panel-github` : undefined}
              tabIndex={tab === 'github' ? 0 : -1}
              className={tab === 'github' ? 'active' : ''}
              onClick={() => selectTab('github')}
            >
              <GlobeIcon size={13} />
              <span>从 GitHub 克隆</span>
            </button>
          </div>
        </div>

        <div className="cc-ap-body">
          {error && tab !== 'browse' && (
            <div
              ref={errorBannerRef}
              id="cc-ap-register-error"
              tabIndex={-1}
              style={{ marginBottom: 10, outline: 'none' }}
            >
              <Banner tone="error">{error}</Banner>
            </div>
          )}

          {!selectedHost ? (
            <div className="cc-ap-empty">
              暂无已配对宿主机，请先前往「设置 → 宿主机」生成配对码并运行 <code>cc-host pair</code>。
            </div>
          ) : tab === 'browse' ? (
            <div
              className="cc-ap-browse"
              role="tabpanel"
              id={`${tabIdPrefix}-panel-browse`}
              aria-labelledby={`${tabIdPrefix}-tab-browse`}
            >
              {/* Quick roots */}
              {browseData && browseData.quickRoots.length > 0 && (
                <div className="cc-ap-quick-roots">
                  {browseData.quickRoots.map((r) => {
                    const isCur = r.path.toLowerCase() === browseData.currentPath.toLowerCase();
                    return (
                      <button
                        key={r.path}
                        type="button"
                        className={`cc-new-project-pill ${isCur ? 'active' : ''}`}
                        title={r.path}
                        disabled={browseLoading || !selectedHost.online}
                        onClick={() => void loadDirectory(selectedHost.id, r.path)}
                      >
                        <FolderIcon size={11} />
                        <span>{r.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Path navigator bar (single-row icon controls on mobile) */}
              <div className="cc-ap-path-bar">
                <button
                  type="button"
                  className="cc-mini-btn cc-ap-icon-btn"
                  title="返回上级目录"
                  aria-label="返回上级目录"
                  disabled={!browseData?.parentPath || browseLoading || !selectedHost.online}
                  onClick={() => {
                    if (browseData?.parentPath) {
                      void loadDirectory(selectedHost.id, browseData.parentPath);
                    }
                  }}
                >
                  <ArrowUpIcon size={13} />
                  <span className="cc-ap-btn-txt">上级</span>
                </button>
                <input
                  ref={pathInputRef}
                  className={`cc-input mono cc-ap-path-input ${fieldError === 'path' ? 'is-invalid' : ''}`}
                  aria-invalid={fieldError === 'path' ? true : undefined}
                  aria-describedby={fieldError === 'path' && error ? 'cc-ap-register-error' : undefined}
                  style={
                    fieldError === 'path'
                      ? { borderColor: 'var(--red)', outline: '2px solid var(--red)', outlineOffset: 1 }
                      : undefined
                  }
                  value={pathInput}
                  onChange={(e) => {
                    const next = e.target.value;
                    pathEditRevisionRef.current += 1;
                    setPathDraftBaseline((baseline) => baseline ?? trimmedPath);
                    setPathInput(next);
                    if (fieldError === 'path') setFieldError(null);
                    if (!nameTouched) {
                      setNameInput(deriveProjectNameFromPath(next));
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      if (selectedHost.online && pathInput.trim()) {
                        void loadDirectory(selectedHost.id, pathInput.trim());
                      }
                    }
                  }}
                  placeholder={isWinHost ? 'E:/githome/my-project' : '/Users/name/projects/my-project'}
                  aria-label="宿主机目录路径"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="cc-ap-go-btn"
                  disabled={browseLoading || !selectedHost.online || !pathInput.trim()}
                  onClick={() => void loadDirectory(selectedHost.id, pathInput.trim())}
                >
                  {browseLoading ? '…' : '前往'}
                </Button>
                <button
                  type="button"
                  className="cc-mini-btn cc-ap-icon-btn"
                  title="刷新当前目录"
                  aria-label="刷新当前目录"
                  disabled={browseLoading || !selectedHost.online}
                  onClick={() => void loadDirectory(selectedHost.id, browseData?.currentPath || pathInput)}
                >
                  <RefreshIcon size={13} className={browseLoading ? 'v5-spin' : undefined} />
                </button>
              </div>

              {/* Breadcrumbs */}
              {breadcrumbs.length > 0 && (
                <div className="cc-ap-breadcrumbs" aria-label="目录面包屑">
                  {breadcrumbs.map((crumb, idx) => {
                    const isLast = idx === breadcrumbs.length - 1;
                    return (
                      <span key={crumb.path} className="cc-ap-crumb-wrap">
                        {idx > 0 && <ChevronRightIcon size={10} className="cc-ap-crumb-sep" />}
                        <button
                          type="button"
                          className={`cc-ap-crumb-btn mono ${isLast ? 'is-current' : ''}`}
                          disabled={isLast || browseLoading || !selectedHost.online}
                          onClick={() => void loadDirectory(selectedHost.id, crumb.path)}
                        >
                          {crumb.label}
                        </button>
                      </span>
                    );
                  })}
                  {browseData && browseData.currentMarkers.length > 0 && (
                    <span className="cc-ap-crumb-markers">
                      {browseData.currentMarkers.map((m) => (
                        <span key={m} className="cc-ap-marker-tag">
                          {m}
                        </span>
                      ))}
                    </span>
                  )}
                </div>
              )}

              {browseError && (
                <div style={{ margin: '6px 0' }}>
                  <Banner
                    tone="amber"
                    action={
                      selectedHost.online ? (
                        <Button
                          type="button"
                          size="sm"
                          disabled={browseLoading}
                          onClick={() => void loadDirectory(selectedHost.id, pathInput.trim() || browseData?.currentPath || undefined)}
                        >
                          重试
                        </Button>
                      ) : undefined
                    }
                  >
                    {browseError}
                  </Banner>
                </div>
              )}

              {/* Filter + hidden toggle */}
              {selectedHost.online && (
                <div className="cc-ap-filter-row">
                  <div className="cc-ap-search-wrap">
                    <SearchIcon size={12} className="cc-ap-search-ic" />
                    <input
                      ref={dirFilterInputRef}
                      className="cc-ap-search-input"
                      value={dirFilter}
                      onChange={(e) => setDirFilter(e.target.value)}
                      onFocus={() => setDirFilterFocused(true)}
                      onBlur={() => setDirFilterFocused(false)}
                      data-escape-trap={tab === 'browse' && dirFilterFocused && Boolean(dirFilter) ? 'true' : undefined}
                      placeholder="过滤当前目录下的子文件夹…"
                      aria-label="过滤子文件夹"
                    />
                    {dirFilter && (
                      <button
                        type="button"
                        className="v4-search-clear-btn"
                        aria-label="清空子文件夹筛选"
                        onClick={() => {
                          setDirFilter('');
                          dirFilterInputRef.current?.focus();
                        }}
                      >
                        <CloseIcon size={10} />
                      </button>
                    )}
                  </div>
                  {hiddenCount > 0 && (
                    <label className="cc-ap-hidden-toggle">
                      <input
                        type="checkbox"
                        checked={showHidden}
                        onChange={(e) => setShowHidden(e.target.checked)}
                      />
                      <span>隐藏目录 ({hiddenCount})</span>
                    </label>
                  )}
                </div>
              )}

              {/* Directory entries list */}
              <div className="cc-ap-list" role="list" aria-label="子目录列表">
                {browseLoading && !browseData ? (
                  <div className="cc-ap-empty">正在读取 {selectedHost.name} 目录…</div>
                ) : visibleEntries.length === 0 ? (
                  <div className="cc-ap-empty">
                    {dirFilter.trim()
                      ? `当前目录下没有匹配「${dirFilter.trim()}」的子文件夹`
                      : browseData
                        ? '当前目录下没有子文件夹，可直接点击下方「添加当前目录」将其登记为项目。'
                        : '直接在下方输入路径即可登记本地目录。'}
                  </div>
                ) : (
                  visibleEntries.map((entry) => {
                    const rowBusy = busyKey === `entry:${entry.path}`;
                    return (
                      <div
                        key={entry.path}
                        role="listitem"
                        className={`cc-ap-dir-row ${entry.alreadyRegistered ? 'is-registered' : ''}`}
                      >
                        <button
                          type="button"
                          className="cc-ap-dir-main"
                          onClick={() => void loadDirectory(selectedHost.id, entry.path)}
                          title={`进入 ${entry.path}`}
                        >
                          <FolderIcon size={14} className="cc-ap-dir-ic" />
                          <span className="cc-ap-dir-info">
                            <span className="cc-ap-dir-name mono">{entry.name}</span>
                            {(entry.markers.length > 0 || entry.alreadyRegistered) && (
                              <span className="cc-ap-dir-meta">
                                {entry.markers.length > 0 && (
                                  <span className="cc-ap-dir-markers">
                                    {entry.markers.map((m) => (
                                      <span key={m} className="cc-ap-marker-tag">
                                        {m}
                                      </span>
                                    ))}
                                  </span>
                                )}
                                {entry.alreadyRegistered && (
                                  <span className="cc-ap-registered-pill">
                                    <CheckIcon size={10} />
                                    <span>已添加</span>
                                  </span>
                                )}
                              </span>
                            )}
                          </span>
                          <ChevronRightIcon size={12} style={{ marginLeft: 'auto', color: 'var(--quiet)', flexShrink: 0 }} aria-hidden="true" />
                        </button>
                        <div className="cc-ap-dir-actions">
                          {entry.alreadyRegistered ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={isActionBusy}
                              onClick={() => void handleOpenExistingEntry(entry)}
                            >
                              去对话
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              variant="primary"
                              disabled={isActionBusy || !selectedHost.online || browseLoading || Boolean(browseError)}
                              onClick={() => void registerPath(entry.path, entry.name, `entry:${entry.path}`)}
                            >
                              {rowBusy ? '添加中…' : '选为项目'}
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          ) : tab === 'discover' ? (
            <div
              className="cc-ap-discover"
              role="tabpanel"
              id={`${tabIdPrefix}-panel-discover`}
              aria-labelledby={`${tabIdPrefix}-tab-discover`}
            >
              <div className="cc-ap-discover-hero">
                <div className="cc-ap-discover-copy">
                  <strong>自动扫描 {selectedHost.name} 本地工作区</strong>
                  <p>
                    自动检索托管根目录（
                    <code className="mono">{selectedHost.cloneRoot || '默认目录'}</code>
                    ）及本机 Codex / Claude / Droid / Antigravity / DSH 历史会话涉及的项目目录，去重后一键导入。
                  </p>
                </div>
                <Button
                  type="button"
                  variant="primary"
                  disabled={!selectedHost.online || isActionBusy}
                  onClick={() => void handleRunDiscover()}
                >
                  <RefreshIcon size={13} className={discoverBusy ? 'v5-spin' : undefined} />
                  <span>{discoverBusy ? '正在扫描…' : `立即扫描 ${selectedHost.name}`}</span>
                </Button>
              </div>

              {discoverError && (
                <div style={{ marginBottom: 10 }}>
                  <Banner tone="error">{discoverError}</Banner>
                </div>
              )}
              {discoverNotice && <Banner tone="info">{discoverNotice}</Banner>}

              <div className="cc-ap-existing-section">
                <div className="cc-ap-section-head">
                  <span>{selectedHost.name} 已登记项目（{hostProjects.length}）</span>
                </div>
                {hostProjects.length === 0 ? (
                  <div className="cc-ap-empty">该宿主机暂无已登记项目，点击上方按钮自动扫描或切到「浏览本机目录」选择。</div>
                ) : (
                  <div className="cc-ap-list">
                    {hostProjects.map((p) => (
                      <div key={p.id} className="cc-ap-dir-row is-registered">
                        <div className="cc-ap-dir-main" style={{ cursor: 'default' }}>
                          <FolderIcon size={14} className="cc-ap-dir-ic" />
                          <div style={{ minWidth: 0, display: 'grid', gap: 1 }}>
                            <span className="cc-ap-dir-name">{p.name}</span>
                            <span className="mono" style={{ fontSize: 11, color: 'var(--dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {p.repoPath}
                            </span>
                          </div>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={isActionBusy}
                          onClick={() => {
                            if (busyKey || discoverBusy || submitInFlightRef.current) return;
                            submitInFlightRef.current = true;
                            try {
                              onSelectHost?.(p.hostId);
                              onProjectAdded({ ...p, alreadyExisted: true }, { openNewChat: true });
                              onClose();
                            } finally {
                              submitInFlightRef.current = false;
                            }
                          }}
                        >
                          去对话
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div
              className="cc-ap-github"
              role="tabpanel"
              id={`${tabIdPrefix}-panel-github`}
              aria-labelledby={`${tabIdPrefix}-tab-github`}
            >
              <form noValidate onSubmit={handleManualCloneSubmit} className="cc-ap-manual-clone">
                <input
                  className="cc-input mono cc-ap-manual-clone-input"
                  value={manualCloneInput}
                  onChange={(e) => setManualCloneInput(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.nativeEvent.isComposing || e.keyCode === 229) && e.key === 'Enter') {
                      e.preventDefault();
                    }
                  }}
                  placeholder="直接输入 owner/repo 或 Git URL（将克隆至宿主机托管目录）"
                  aria-label="Git 仓库地址或 owner/repo"
                  disabled={!selectedHost.online || isActionBusy}
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  disabled={!selectedHost.online || isActionBusy || !manualCloneInput.trim()}
                >
                  <DownloadIcon size={12} />
                  <span>{busyKey === 'manual-clone' ? '克隆中…' : '克隆'}</span>
                </Button>
              </form>

              <div className="cc-ap-filter-row">
                <div className="cc-ap-search-wrap">
                  <SearchIcon size={12} className="cc-ap-search-ic" />
                  <input
                    ref={ghQueryInputRef}
                    className="cc-ap-search-input"
                    value={ghQuery}
                    onChange={(e) => setGhQuery(e.target.value)}
                    onFocus={() => setGhQueryFocused(true)}
                    onBlur={() => setGhQueryFocused(false)}
                    data-escape-trap={tab === 'github' && ghQueryFocused && Boolean(ghQuery) ? 'true' : undefined}
                    placeholder="搜索你的 GitHub 仓库…"
                    aria-label="搜索 GitHub 仓库"
                  />
                  {ghQuery && (
                    <button
                      type="button"
                      className="v4-search-clear-btn"
                      aria-label="清空仓库搜索"
                      onClick={() => {
                        setGhQuery('');
                        ghQueryInputRef.current?.focus();
                      }}
                    >
                      <CloseIcon size={10} />
                    </button>
                  )}
                </div>
                <span
                  className="mono"
                  title={selectedHost.cloneRoot || '默认目录'}
                  style={{
                    fontSize: 11,
                    color: 'var(--dim)',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    minWidth: 0,
                    maxWidth: '45%',
                  }}
                >
                  目标：{selectedHost.cloneRoot || '默认目录'}
                </span>
                <button
                  type="button"
                  className="cc-mini-btn cc-ap-icon-btn"
                  title="重新拉取 GitHub 仓库"
                  aria-label="重新拉取 GitHub 仓库"
                  disabled={!selectedHost.online || ghLoading}
                  onClick={() => void loadGithubRepos(selectedHost.id, true)}
                >
                  <RefreshIcon size={12} className={ghLoading ? 'v5-spin' : undefined} />
                </button>
              </div>

              {ghError && (
                <div style={{ margin: '6px 0' }}>
                  <Banner
                    tone="error"
                    onDismiss={() => setGhError(null)}
                    action={
                      selectedHost.online ? (
                        <Button
                          type="button"
                          size="sm"
                          disabled={ghLoading}
                          onClick={() => void loadGithubRepos(selectedHost.id, true)}
                        >
                          重试
                        </Button>
                      ) : undefined
                    }
                  >
                    {ghError}
                  </Banner>
                </div>
              )}

              <div className="cc-ap-list">
                {!selectedHost.online ? (
                  <div className="cc-ap-empty">宿主机 {selectedHost.name} 当前离线，上线后可从 GitHub 克隆。</div>
                ) : ghLoading ? (
                  <div className="cc-ap-empty">正在通过 {selectedHost.name} 的 gh CLI 拉取仓库列表…</div>
                ) : filteredGhRepos.length === 0 ? (
                  <div className="cc-ap-empty">
                    {ghQuery.trim()
                      ? `没有匹配「${ghQuery.trim()}」的仓库`
                      : '暂无可列出的 GitHub 仓库，可在上方直接输入 owner/repo 或 Git 地址克隆。'}
                  </div>
                ) : (
                  filteredGhRepos.map((repo) => {
                    const rowBusy = busyKey === `gh:${repo.nameWithOwner}`;
                    return (
                      <div key={repo.nameWithOwner} className="cc-ap-dir-row">
                        <div className="cc-ap-dir-main" style={{ cursor: 'default' }}>
                          <GlobeIcon size={14} className="cc-ap-dir-ic" />
                          <div style={{ minWidth: 0, display: 'grid', gap: 2 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                              <span className="cc-ap-dir-name mono">{repo.nameWithOwner}</span>
                              {repo.isPrivate && <span className="cc-ap-marker-tag">Private</span>}
                            </div>
                            {repo.description && (
                              <span style={{ fontSize: 11.5, color: 'var(--dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {repo.description}
                              </span>
                            )}
                          </div>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="primary"
                          disabled={isActionBusy}
                          onClick={() =>
                            void handleCloneRepo(
                              { nameWithOwner: repo.nameWithOwner, repoName: repo.name },
                              `gh:${repo.nameWithOwner}`,
                            )
                          }
                        >
                          {rowBusy ? '克隆中…' : '克隆并添加'}
                        </Button>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>

        {/* Pinned Footer outside scroll area so mobile never clips confirm CTA */}
        {selectedHost && tab === 'browse' && (
          <form
            onSubmit={handleConfirmCurrent}
            className="cc-ap-confirm-bar cc-ap-pinned-footer"
            noValidate
          >
            {error && (
              <div
                ref={errorBannerRef}
                id="cc-ap-register-error"
                tabIndex={-1}
                className="cc-ap-footer-error"
                style={{ flexBasis: '100%', marginBottom: 2, outline: 'none' }}
              >
                <Banner tone="error">{error}</Banner>
              </div>
            )}
            <div className="cc-ap-confirm-fields">
              <label className="cc-ap-name-field">
                <span className="cc-ap-field-label">项目名称</span>
                <input
                  ref={nameInputRef}
                  className={`cc-input cc-ap-name-input ${fieldError === 'name' ? 'is-invalid' : ''}`}
                  style={
                    fieldError === 'name'
                      ? {
                          borderColor: 'var(--red)',
                          outline: '2px solid var(--red)',
                          outlineOffset: 1,
                        }
                      : undefined
                  }
                  aria-required="true"
                  aria-invalid={fieldError === 'name' ? true : undefined}
                  aria-describedby={fieldError === 'name' && error ? 'cc-ap-register-error' : undefined}
                  value={nameInput}
                  onChange={(e) => {
                    setNameInput(e.target.value);
                    setNameTouched(true);
                    if (fieldError === 'name') setFieldError(null);
                  }}
                  onKeyDown={(e) => {
                    if ((e.nativeEvent.isComposing || e.keyCode === 229) && e.key === 'Enter') {
                      e.preventDefault();
                    }
                  }}
                  placeholder="自动取文件夹名，可自定义"
                />
              </label>
              {!openedFromNewSession && (
                <label className="cc-ap-autoopen-toggle">
                  <input
                    type="checkbox"
                    checked={openNewChatAfter}
                    onChange={(e) => setOpenNewChatAfter(e.target.checked)}
                  />
                  <span>添加后打开新建会话</span>
                </label>
              )}
            </div>
            <div className="cc-ap-confirm-actions">
              <Button type="button" size="sm" variant="ghost" disabled={isActionBusy} onClick={requestClose}>
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                variant="primary"
                disabled={
                  isActionBusy ||
                  !trimmedPath ||
                  !trimmedName ||
                  !selectedHost.online ||
                  browseLoading ||
                  Boolean(browseError) ||
                  !currentDirValid
                }
              >
                <PlusIcon size={12} />
                <span>
                  {busyKey === 'submit-current'
                    ? '添加中…'
                    : currentIsAlreadyRegistered
                      ? openedFromNewSession
                        ? '已在工作区 · 选择此项目'
                        : '已在工作区 · 去对话'
                      : openedFromNewSession
                        ? '添加并选为当前会话项目'
                        : '添加当前目录'}
                </span>
              </Button>
            </div>
            {!selectedHost.online ? (
              <FieldHint tone="warn">宿主机离线，请先恢复宿主机在线后再提交登记（已保留当前草稿）</FieldHint>
            ) : browseLoading ? (
              <FieldHint>正在校验远程目录…</FieldHint>
            ) : browseError ? (
              <FieldHint tone="error">当前目录未通过远程校验，请修正路径并点击「前往」</FieldHint>
            ) : !trimmedPath || !trimmedName ? (
              <FieldHint>请输入有效的目录路径与项目名称后提交</FieldHint>
            ) : !pathMatchesLoadedDir ? (
              <FieldHint tone="warn">请先点击「前往」校验当前输入的目录路径</FieldHint>
            ) : null}
          </form>
        )}
      </div>

      <ConfirmModal
        open={discardOpen}
        title="放弃当前输入并关闭？"
        description="您已手动修改目录路径、项目名称或 Git 克隆地址，关闭后这些输入不会保留。"
        confirmLabel="放弃并关闭"
        cancelLabel="继续编辑"
        danger={false}
        onCancel={() => setDiscardOpen(false)}
        onConfirm={() => {
          setDiscardOpen(false);
          onClose();
        }}
      />
    </div>
  );
}
