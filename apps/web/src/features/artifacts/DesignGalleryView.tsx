import type { HarnessKind } from '@cc-agent/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { tasksApi, type TaskDetailResponse } from '../../lib/api';
import { formatUiError } from '../../lib/uiError';
import { useCopyFeedback } from '../../lib/shortcuts';
import { isTopmostModalContainer, useModalFocus } from '../../lib/useModalFocus';
import { getHarnessMeta } from '../../components/ui/IconFirst';
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, CopyIcon, DownloadIcon, RefreshIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, FieldHint, StatePanel, StudioSelect } from '../../components/ui/primitives';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  useBackDismiss,
} from '../../lib/mobileTouch';

interface DesignGalleryViewProps {
  taskId: string;
  artifacts: TaskDetailResponse['artifacts'];
  onRefresh: () => Promise<void>;
}

const SAMPLE_PROMPTS = [
  '极简深色仪表盘，8px 栅格与清晰信息层级',
  '移动端底部操作条与卡片列表高对比排版',
];

type DesignArtifact = TaskDetailResponse['artifacts'][number];

interface GalleryImage {
  source: { path: string | null; mimeType: string; embedded: string; createdAt: string; revision: number };
  attempt: number;
  status: 'idle' | 'loading' | 'ready' | 'error';
  base64: string;
  error?: string;
}

function getGalleryImages(artifacts: DesignArtifact[], previous?: ReadonlyMap<string, GalleryImage>) {
  return new Map(artifacts.filter((art) => art.kind === 'image').map((art) => {
    const old = previous?.get(art.id);
    const path = art.filePath;
    const mimeType = art.mimeType || 'image/png';
    const embedded = typeof art.metaJson?.dataBase64 === 'string' ? art.metaJson.dataBase64 : '';
    if (old && old.source.path === path && old.source.mimeType === mimeType &&
        old.source.embedded === embedded && old.source.createdAt === art.createdAt) {
      return [art.id, old] as const;
    }
    const image: GalleryImage = {
      source: { path, mimeType, embedded, createdAt: art.createdAt, revision: (old?.source.revision ?? 0) + 1 },
      attempt: 0,
      status: embedded ? 'ready' : 'idle',
      base64: embedded,
    };
    return [art.id, image] as const;
  }));
}

export function DesignGalleryView({ taskId, artifacts, onRefresh }: DesignGalleryViewProps) {
  const imageArtifacts = artifacts.filter((a) => a.kind === 'image');
  const [prompt, setPrompt] = useState('');
  const [selection, setSelection] = useState<{ taskId: string; id: string } | null>(null);
  const previewId = selection?.taskId === taskId ? selection.id : null;
  const setPreviewId = useCallback((id: string | null) => setSelection(id ? { taskId, id } : null), [taskId]);
  const [implHarness, setImplHarness] = useState<HarnessKind>('antigravity');
  const [activeAction, setActiveAction] = useState<'generate' | 'adopt' | 'implement' | 'refresh' | null>(null);
  const [generatingPending, setGeneratingPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [gallery, setGallery] = useState(() => ({ taskId, artifacts, images: getGalleryImages(artifacts) }));
  if (gallery.taskId !== taskId || gallery.artifacts !== artifacts) {
    // Keep previous attempts only while their actual image source is unchanged.
    setGallery({ taskId, artifacts, images: getGalleryImages(artifacts, gallery.taskId === taskId ? gallery.images : undefined) });
  }
  const pendingReads = useRef(new Map<string, { source: GalleryImage['source']; controller: AbortController }>());
  const promptCopy = useCopyFeedback(1800);

  const busy = activeAction !== null;
  const previewIdx = previewId ? imageArtifacts.findIndex((a) => a.id === previewId) : -1;
  const previewArt = previewIdx >= 0 ? imageArtifacts[previewIdx]! : null;
  const previewImage = previewArt ? gallery.images.get(previewArt.id) : undefined;
  const previewOpen = Boolean(previewArt);
  const previewBackdropRef = useRef<HTMLDivElement | null>(null);
  const previewCardRef = useRef<HTMLDivElement | null>(null);
  const taskIdRef = useRef(taskId);
  taskIdRef.current = taskId;
  const actionBusyRef = useRef(false);
  const actionSeqRef = useRef(0);

  useEffect(() => {
    setGeneratingPending(false);
  }, [imageArtifacts.length, taskId]);

  useEffect(() => {
    actionSeqRef.current += 1;
    actionBusyRef.current = false;
    setActiveAction(null);
    setNotice(null);
    setError(null);
    setSelection(null);
    promptCopy.reset();
  }, [taskId, promptCopy.reset]);

  const updateImage = useCallback((id: string, current: GalleryImage, next: GalleryImage) => {
    setGallery((prev) => {
      if (prev.taskId !== taskId || prev.images.get(id) !== current) return prev;
      return { ...prev, images: new Map(prev.images).set(id, next) };
    });
  }, [taskId]);

  useEffect(() => {
    for (const [id, read] of pendingReads.current) {
      if (gallery.images.get(id)?.source === read.source) continue;
      read.controller.abort();
      pendingReads.current.delete(id);
    }
  }, [gallery.images]);

  useEffect(() => {
    const reads = pendingReads.current;
    return () => {
      for (const read of reads.values()) read.controller.abort();
      reads.clear();
    };
  }, []);

  const readImage = useCallback(async (id: string, image: GalleryImage) => {
    if (pendingReads.current.get(id)?.source === image.source) return;
    pendingReads.current.get(id)?.controller.abort();
    const controller = new AbortController();
    pendingReads.current.set(id, { source: image.source, controller });
    const loading: GalleryImage = { ...image, status: 'loading', attempt: image.attempt + 1, error: undefined };
    updateImage(id, image, loading);
    try {
      let base64 = image.source.embedded;
      if (image.source.path) {
        const reply = await tasksApi.readArtifact(taskId, image.source.path, true, controller.signal);
        if (!reply.exists || !reply.content) throw new Error('未读取到图片文件内容');
        base64 = reply.content;
      } else {
        await onRefresh();
      }
      if (!controller.signal.aborted) updateImage(id, loading, { ...loading, base64, status: 'ready' });
    } catch (err) {
      if (!controller.signal.aborted) {
        updateImage(id, loading, { ...loading, status: 'error', error: formatUiError(err, '读取设计稿失败') });
      }
    } finally {
      if (pendingReads.current.get(id)?.controller === controller) pendingReads.current.delete(id);
    }
  }, [onRefresh, taskId, updateImage]);

  useEffect(() => {
    if (previewId && previewImage?.status === 'idle' && previewImage.source.path) {
      void readImage(previewId, previewImage);
    }
  }, [previewId, previewImage, readImage]);

  function markDecodeFailure(id: string, image: GalleryImage) {
    updateImage(id, image, { ...image, status: 'error', error: '图片数据损坏或格式不支持预览' });
  }

  useBackDismiss(
    previewOpen,
    () => {
      if (busy || actionBusyRef.current) return false;
      setPreviewId(null);
      return true;
    },
    'design-gallery-preview',
  );

  useModalFocus({
    open: previewOpen,
    containerRef: previewCardRef,
    onClose: () => setPreviewId(null),
    canClose: !busy,
  });

  useEffect(() => {
    if (!previewOpen) return;
    const cleanups: Array<() => void> = [acquireModelSheetBodyLock()];
    if (previewBackdropRef.current) {
      cleanups.push(attachBackdropTouchLock(previewBackdropRef.current));
    }
    if (previewCardRef.current) {
      cleanups.push(
        attachTouchScrollGuard(previewCardRef.current, {
          verticalScrollSelectors: ['.v3-design-preview-body'],
        }),
      );
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [previewOpen]);

  useEffect(() => {
    if (!previewArt) return;
    const onArrowNav = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (busy || actionBusyRef.current) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (!isTopmostModalContainer(previewCardRef.current)) return;
      if (document.querySelector('.cc-feedback-backdrop, .cc-studio-select-menu')) return;
      if (
        e.target instanceof Element &&
        e.target.closest('input, textarea, select, [contenteditable="true"], [role="listbox"], [role="menu"]')
      ) {
        return;
      }
      if (imageArtifacts.length <= 1) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const prev = imageArtifacts[(previewIdx - 1 + imageArtifacts.length) % imageArtifacts.length];
        if (prev) setPreviewId(prev.id);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        const next = imageArtifacts[(previewIdx + 1) % imageArtifacts.length];
        if (next) setPreviewId(next.id);
      }
    };
    window.addEventListener('keydown', onArrowNav);
    return () => {
      window.removeEventListener('keydown', onArrowNav);
    };
  }, [previewArt, previewIdx, imageArtifacts, busy, setPreviewId]);

  async function handleManualRefresh() {
    if (actionBusyRef.current) return;
    const reqTaskId = taskId;
    const seq = ++actionSeqRef.current;
    actionBusyRef.current = true;
    setActiveAction('refresh');
    setError(null);
    try {
      await onRefresh();
    } catch (err) {
      if (taskIdRef.current === reqTaskId) {
        setError(formatUiError(err, '刷新设计稿列表失败'));
      }
    } finally {
      if (actionSeqRef.current === seq) {
        actionBusyRef.current = false;
        setActiveAction(null);
      }
    }
  }

  async function handleGenerate(overridePrompt?: string) {
    const p = (overridePrompt ?? prompt).trim();
    if (!p || actionBusyRef.current) return;
    const reqTaskId = taskId;
    const seq = ++actionSeqRef.current;
    actionBusyRef.current = true;
    setActiveAction('generate');
    setError(null);
    setNotice(null);
    try {
      await tasksApi.generateImage(reqTaskId, { prompt: p, size: '1024x1024', n: 1 });
      if (taskIdRef.current !== reqTaskId) return;
      if (!overridePrompt) setPrompt('');
      setGeneratingPending(true);
      setNotice('已调度 Codex 内置生图能力（零外部 API Key），生成后将自动展示在设计候选网格');
      try {
        await onRefresh();
      } catch {
        if (taskIdRef.current === reqTaskId) {
          setNotice('已调度 Codex 内置生图能力（零外部 API Key），刷新列表失败，请稍后手动刷新');
        }
      }
    } catch (err) {
      if (taskIdRef.current === reqTaskId) {
        setError(formatUiError(err, '发起生图失败'));
      }
    } finally {
      if (actionSeqRef.current === seq) {
        actionBusyRef.current = false;
        setActiveAction(null);
      }
    }
  }

  async function handleAdopt(artifactId: string) {
    if (actionBusyRef.current) return;
    const reqTaskId = taskId;
    const seq = ++actionSeqRef.current;
    actionBusyRef.current = true;
    setActiveAction('adopt');
    setError(null);
    setNotice(null);
    try {
      await tasksApi.adoptArtifact(reqTaskId, artifactId);
      if (taskIdRef.current !== reqTaskId) return;
      setNotice('已标记采用该设计稿');
      try {
        await onRefresh();
      } catch {
        if (taskIdRef.current === reqTaskId) {
          setNotice('已标记采用该设计稿，但刷新列表失败，请稍后手动刷新');
        }
      }
    } catch (err) {
      if (taskIdRef.current === reqTaskId) {
        setError(formatUiError(err, '标记采用失败'));
      }
    } finally {
      if (actionSeqRef.current === seq) {
        actionBusyRef.current = false;
        setActiveAction(null);
      }
    }
  }

  async function handleImplement(artifactId: string) {
    if (actionBusyRef.current) return;
    const reqTaskId = taskId;
    const targetHarness = implHarness;
    const seq = ++actionSeqRef.current;
    actionBusyRef.current = true;
    setActiveAction('implement');
    setError(null);
    setNotice(null);
    try {
      await tasksApi.implementArtifact(reqTaskId, artifactId, { targetHarness });
      if (taskIdRef.current !== reqTaskId) return;
      const label = getHarnessMeta(targetHarness).label;
      setNotice(`已通过多模态协议将设计稿派发给 ${label} 实施`);
      setPreviewId(null);
      try {
        await onRefresh();
      } catch {
        if (taskIdRef.current === reqTaskId) {
          setNotice(`已通过多模态协议将设计稿派发给 ${label} 实施，但刷新列表失败，请稍后手动刷新`);
        }
      }
    } catch (err) {
      if (taskIdRef.current === reqTaskId) {
        setError(formatUiError(err, '派发实施失败'));
      }
    } finally {
      if (actionSeqRef.current === seq) {
        actionBusyRef.current = false;
        setActiveAction(null);
      }
    }
  }

  function handleDownloadPreview(art: DesignArtifact, image: GalleryImage) {
    const mime = image.source.mimeType;
    const ext = mime.includes('jpeg') ? 'jpg' : mime.includes('webp') ? 'webp' : 'png';
    const a = document.createElement('a');
    a.href = `data:${mime};base64,${image.base64}`;
    a.download = `${(art.title || 'design').replace(/[^\w\u4e00-\u9fff.-]+/g, '_')}.${ext}`;
    a.click();
  }

  const previewMeta = (previewArt?.metaJson ?? {}) as Record<string, unknown>;
  const previewAdopted = previewMeta.status === 'adopted';
  const previewPromptText =
    previewArt?.contentText || String(previewMeta.prompt || '').trim();

  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <div style={{ padding: 8, borderRadius: 8, background: 'var(--well)', border: '1px solid var(--hair)', display: 'grid', gap: 6 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
          <strong style={{ fontSize: 12, color: 'var(--ink)' }}>设计稿生成（Codex · GPT Image）</strong>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Badge tone="blue">{imageArtifacts.length} 张</Badge>
            <button
              type="button"
              className="cc-mini-btn"
              aria-label="刷新设计稿"
              data-tip="刷新设计稿列表"
              disabled={busy}
              onClick={() => void handleManualRefresh()}
            >
              <RefreshIcon size={11} className={activeAction === 'refresh' ? 'cc-spin' : undefined} />
            </button>
          </div>
        </div>
        <form
          className="v3-design-prompt-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handleGenerate();
          }}
        >
          <input
            className="cc-input v3-design-prompt-input"
            aria-label="设计稿提示词"
            value={prompt}
            onKeyDown={(e) => {
              if ((e.nativeEvent.isComposing || e.keyCode === 229) && e.key === 'Enter') {
                e.preventDefault();
              }
            }}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="描述 UI 设计稿（暗色 8px 栅格…）"
          />
          <Button
            type="submit"
            size="sm"
            variant="default"
            loading={activeAction === 'generate'}
            loadingLabel="生成中…"
            disabled={busy || !prompt.trim()}
          >
            生成
          </Button>
        </form>
        {!prompt.trim() && imageArtifacts.length === 0 && (
          <FieldHint>输入界面描述后点击「生成」，或点下方示例快速开始</FieldHint>
        )}
      </div>

      {!previewArt && error && (
        <Banner tone="error" onDismiss={() => setError(null)}>
          {error}
        </Banner>
      )}
      {!previewArt && notice && (
        <Banner tone="green" onDismiss={() => setNotice(null)}>
          {notice}
        </Banner>
      )}

      {imageArtifacts.length === 0 && !generatingPending && (
        <StatePanel
          variant="empty"
          compact
          title="暂无设计候选稿"
          description="生成的视觉草案会以网格形式展示在这里，支持全屏对比、标记采用并直接派发实施。"
        />
      )}

      {imageArtifacts.length === 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {SAMPLE_PROMPTS.map((sp) => (
            <button
              key={sp}
              type="button"
              className="cc-mini-btn"
              disabled={busy}
              onClick={() => setPrompt(sp)}
            >
              示例：{sp.slice(0, 14)}…
            </button>
          ))}
        </div>
      )}

      {/* 2x2 Design Candidate Grid */}
      {(imageArtifacts.length > 0 || generatingPending) && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
          {generatingPending && (
            <div
              className="cc-card"
              role="status"
              aria-live="polite"
              style={{
                padding: 8,
                display: 'grid',
                gap: 6,
                alignContent: 'center',
                justifyItems: 'center',
                minHeight: 116,
                borderStyle: 'dashed',
              }}
            >
              <span className="cc-btn-spinner" aria-hidden="true" />
              <span style={{ fontSize: 11.5, color: 'var(--dim)' }}>正在生成设计稿…</span>
            </div>
          )}
          {imageArtifacts.map((art, idx) => {
            const meta = (art.metaJson ?? {}) as Record<string, unknown>;
            const image = gallery.images.get(art.id);
            const adopted = meta.status === 'adopted';
            const snippet = art.contentText || String(meta.prompt || '');
            return (
              <button
                key={art.id}
                type="button"
                onClick={() => setPreviewId(art.id)}
                className="cc-card v3-design-card"
                data-tip={snippet ? snippet.slice(0, 120) : art.title}
                style={{
                  padding: 6,
                  textAlign: 'left',
                  cursor: 'pointer',
                  display: 'grid',
                  gap: 6,
                  borderColor: adopted ? 'var(--green)' : 'var(--line)',
                }}
              >
                <div
                  style={{
                    height: 82,
                    borderRadius: 6,
                    overflow: 'hidden',
                    background: 'var(--bg)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  {image?.status === 'ready' ? (
                    <img
                      key={`${taskId}:${image.source.revision}:${image.attempt}`}
                      src={`data:${image.source.mimeType};base64,${image.base64}`}
                      alt={art.title}
                      style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                      onError={() => markDecodeFailure(art.id, image)}
                    />
                  ) : (
                    <span className="mono" style={{ fontSize: 10.5, color: 'var(--dim)', padding: '0 6px', textAlign: 'center' }}>
                      {image?.status === 'error' ? '图片预览失败，点击查看详情' : art.title}
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 4 }}>
                  <strong style={{ fontSize: 11.5, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    方案 {String.fromCharCode(65 + (idx % 26))}
                  </strong>
                  {adopted && <Badge tone="green">已采用</Badge>}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Fullscreen Preview Dialog */}
      {previewArt &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={previewBackdropRef}
            role="dialog"
            aria-modal="true"
            aria-label="设计稿全屏预览"
            className="v3-modal-backdrop"
            style={{ zIndex: 130 }}
            onClick={(e) => {
              if (e.target === e.currentTarget && !busy) setPreviewId(null);
            }}
          >
            <div
              ref={previewCardRef}
              className="v3-modal-card"
              style={{
                maxWidth: 620,
                maxHeight: 'calc(var(--vvh, 100dvh) - 24px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px))',
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
              }}
            >
              <div className="v3-modal-head">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <strong style={{ color: 'var(--ink)', fontSize: 14.5, overflowWrap: 'anywhere' }}>
                    {previewArt.title}
                    {imageArtifacts.length > 1 ? ` (${previewIdx + 1}/${imageArtifacts.length})` : ''}
                  </strong>
                  <div style={{ fontSize: 11.5, color: 'var(--dim)', overflowWrap: 'anywhere' }} className="mono">
                    {previewArt.filePath} · Codex Built-in GPT Image
                  </div>
                </div>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                  {imageArtifacts.length > 1 && (
                    <>
                      <button
                        type="button"
                        className="v3-modal-close-btn"
                        aria-label="上一张设计稿"
                        data-tip="上一张 (←)"
                        disabled={busy}
                        onClick={() => {
                          const prev = imageArtifacts[(previewIdx - 1 + imageArtifacts.length) % imageArtifacts.length];
                          if (prev) setPreviewId(prev.id);
                        }}
                      >
                        <ChevronLeftIcon size={14} />
                      </button>
                      <button
                        type="button"
                        className="v3-modal-close-btn"
                        aria-label="下一张设计稿"
                        data-tip="下一张 (→)"
                        disabled={busy}
                        onClick={() => {
                          const next = imageArtifacts[(previewIdx + 1) % imageArtifacts.length];
                          if (next) setPreviewId(next.id);
                        }}
                      >
                        <ChevronRightIcon size={14} />
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="v3-modal-close-btn"
                    data-tip="关闭 (Esc)"
                    aria-label="关闭"
                    disabled={busy}
                    onClick={() => setPreviewId(null)}
                  >
                    <CloseIcon size={15} />
                  </button>
                </div>
              </div>

              <div className="v3-design-preview-body" style={{ padding: 14, overflowY: 'auto', flex: '1 1 auto', minHeight: 0, display: 'grid', gap: 12 }}>
                {error && (
                  <Banner tone="error" onDismiss={() => setError(null)}>
                    {error}
                  </Banner>
                )}
                {notice && (
                  <Banner tone="green" onDismiss={() => setNotice(null)}>
                    {notice}
                  </Banner>
                )}

                <div
                  style={{
                    borderRadius: 10,
                    background: 'var(--well)',
                    border: '1px solid var(--hair)',
                    minHeight: 220,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    overflow: 'hidden',
                  }}
                >
                  {previewImage?.status === 'ready' ? (
                    <img
                      key={`${taskId}:${previewArt.id}:${previewImage.source.revision}:${previewImage.attempt}`}
                      src={`data:${previewImage.source.mimeType};base64,${previewImage.base64}`}
                      alt={previewArt.title}
                      style={{ maxWidth: '100%', maxHeight: 380, objectFit: 'contain' }}
                      onError={() => markDecodeFailure(previewArt.id, previewImage)}
                    />
                  ) : (
                    <div style={{ color: 'var(--dim)', padding: 24, textAlign: 'center', fontSize: 12.5, display: 'grid', gap: 8, overflowWrap: 'anywhere' }}>
                      {previewImage?.status === 'error' ? (
                        <>
                          <span role="alert">{previewImage.error}</span>
                          <Button type="button" size="sm" onClick={() => void readImage(previewArt.id, previewImage)}>
                            重新读取图片
                          </Button>
                        </>
                      ) : previewImage?.source.path ? (
                        <span role="status">正在读取图片…</span>
                      ) : (
                        <span>暂无可预览图片</span>
                      )}
                    </div>
                  )}
                </div>

                <div style={{ padding: 10, borderRadius: 8, background: 'var(--well)', border: '1px solid var(--hair)', display: 'grid', gap: 6 }}>
                  <div className="v3-design-meta-head">
                    <strong style={{ fontSize: 12, color: 'var(--ink)' }}>提示词与来源</strong>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      {previewPromptText && (
                        <button
                          type="button"
                          className={`cc-mini-btn ${promptCopy.state === 'ok' ? 'is-ok' : promptCopy.state === 'fail' ? 'is-fail' : ''}`}
                          onClick={() => void promptCopy.copy(previewPromptText)}
                        >
                          <CopyIcon size={11} />{' '}
                          {promptCopy.state === 'ok'
                            ? '已复制'
                            : promptCopy.state === 'fail'
                              ? '复制失败'
                              : '复制提示词'}
                        </button>
                      )}
                      {previewImage?.status === 'ready' && (
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={() => handleDownloadPreview(previewArt, previewImage)}
                        >
                          <DownloadIcon size={11} /> 下载
                        </button>
                      )}
                      <Badge tone={previewAdopted ? 'green' : 'default'}>
                        {previewAdopted ? '已采用' : '候选'}
                      </Badge>
                    </div>
                  </div>
                  <p style={{ margin: 0, fontSize: 12, color: 'var(--text)', overflowWrap: 'anywhere' }}>
                    {previewPromptText || '—'}
                  </p>
                </div>
              </div>

              <div className="v3-design-preview-foot">
                <div className="v3-design-preview-impl">
                  <StudioSelect
                    variant="inline"
                    ariaLabel="选择实施引擎"
                    disabled={busy}
                    value={implHarness}
                    onChange={(v) => setImplHarness(v as HarnessKind)}
                    options={[
                      { value: 'antigravity', label: 'Antigravity (ACP 多模态)' },
                      { value: 'droid', label: 'Factory Droid (ACP)' },
                      { value: 'dsh', label: 'DeepSeek (dsh ACP)' },
                      { value: 'codex', label: 'Codex (localImage)' },
                      { value: 'claude', label: 'Claude Code' },
                    ]}
                  />
                  <Button
                    type="button"
                    size="sm"
                    loading={activeAction === 'implement'}
                    loadingLabel="派发中…"
                    disabled={busy}
                    onClick={() => void handleImplement(previewArt.id)}
                  >
                    派发实施
                  </Button>
                </div>
                <div className="v3-design-preview-primary">
                  <Button
                    type="button"
                    size="sm"
                    loading={activeAction === 'generate'}
                    loadingLabel="生成中…"
                    disabled={busy}
                    onClick={() =>
                      void handleGenerate(previewPromptText || '重新生成设计稿')
                    }
                  >
                    重新生成
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    loading={activeAction === 'adopt'}
                    loadingLabel="保存中…"
                    disabled={busy || previewAdopted}
                    onClick={() => void handleAdopt(previewArt.id)}
                  >
                    {previewAdopted ? '已采用' : '采用'}
                  </Button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
