import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { tasksApi, type TaskDetailResponse } from '../../lib/api';
import { formatUiError } from '../../lib/uiError';
import { useCopyFeedback } from '../../lib/shortcuts';
import { useModalFocus } from '../../lib/useModalFocus';
import { getHarnessMeta } from '../../components/ui/IconFirst';
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, CopyIcon, DownloadIcon, RefreshIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, FieldHint, StatePanel, StudioSelect } from '../../components/ui/primitives';
import { attachBackdropTouchLock, attachTouchScrollGuard, useBackDismiss } from '../../lib/mobileTouch';

interface DesignGalleryViewProps {
  taskId: string;
  artifacts: TaskDetailResponse['artifacts'];
  onRefresh: () => Promise<void>;
}

const SAMPLE_PROMPTS = [
  '极简深色仪表盘，8px 栅格与清晰信息层级',
  '移动端底部操作条与卡片列表高对比排版',
];

export function DesignGalleryView({ taskId, artifacts, onRefresh }: DesignGalleryViewProps) {
  const imageArtifacts = artifacts.filter((a) => a.kind === 'image');
  const [prompt, setPrompt] = useState('');
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [implHarness, setImplHarness] = useState<HarnessKind>('antigravity');
  const [activeAction, setActiveAction] = useState<'generate' | 'adopt' | 'implement' | 'refresh' | null>(null);
  const [generatingPending, setGeneratingPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [imgErrors, setImgErrors] = useState<Record<string, boolean>>({});
  const promptCopy = useCopyFeedback(1800);

  const busy = activeAction !== null;
  const previewIdx = previewId ? imageArtifacts.findIndex((a) => a.id === previewId) : -1;
  const previewArt = previewIdx >= 0 ? imageArtifacts[previewIdx]! : null;
  const previewBackdropRef = useRef<HTMLDivElement | null>(null);
  const previewCardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setGeneratingPending(false);
  }, [imageArtifacts.length, taskId]);

  useEffect(() => {
    setNotice(null);
    setError(null);
    setPreviewId(null);
    setImgErrors({});
  }, [taskId]);

  useBackDismiss(Boolean(previewArt), () => {
    if (!busy) setPreviewId(null);
  }, 'design-gallery-preview');

  useModalFocus({
    open: Boolean(previewArt),
    containerRef: previewCardRef,
    onClose: () => setPreviewId(null),
    canClose: !busy,
  });

  useEffect(() => {
    if (!previewArt) return;
    const onArrowNav = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.target instanceof Element && e.target.closest('input, textarea, select')) return;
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
    const detach = previewBackdropRef.current
      ? attachBackdropTouchLock(previewBackdropRef.current)
      : undefined;
    const detachGuard = previewCardRef.current
      ? attachTouchScrollGuard(previewCardRef.current, { verticalScrollSelectors: ['.v3-design-preview-body'] })
      : undefined;
    return () => {
      window.removeEventListener('keydown', onArrowNav);
      detach?.();
      detachGuard?.();
    };
  }, [previewArt, previewIdx, imageArtifacts]);

  async function handleManualRefresh() {
    setActiveAction('refresh');
    setError(null);
    try {
      await onRefresh();
    } catch (err) {
      setError(formatUiError(err, '刷新设计稿列表失败'));
    } finally {
      setActiveAction(null);
    }
  }

  async function handleGenerate(overridePrompt?: string) {
    const p = (overridePrompt ?? prompt).trim();
    if (!p) return;
    setActiveAction('generate');
    setError(null);
    setNotice(null);
    try {
      await tasksApi.generateImage(taskId, { prompt: p, size: '1024x1024', n: 1 });
      if (!overridePrompt) setPrompt('');
      setGeneratingPending(true);
      setNotice('已调度 Codex 内置生图能力（零外部 API Key），生成后将自动展示在设计候选网格');
      try {
        await onRefresh();
      } catch {
        // Generation already queued; avoid masking success with refresh error
      }
    } catch (err) {
      setError(formatUiError(err, '发起生图失败'));
    } finally {
      setActiveAction(null);
    }
  }

  async function handleAdopt(artifactId: string) {
    setActiveAction('adopt');
    setError(null);
    setNotice(null);
    try {
      await tasksApi.adoptArtifact(taskId, artifactId);
      setNotice('已标记采用该设计稿');
      try {
        await onRefresh();
      } catch {
        setNotice('已标记采用该设计稿，但刷新列表失败，请稍后手动刷新');
      }
    } catch (err) {
      setError(formatUiError(err, '标记采用失败'));
    } finally {
      setActiveAction(null);
    }
  }

  async function handleImplement(artifactId: string) {
    setActiveAction('implement');
    setError(null);
    setNotice(null);
    try {
      await tasksApi.implementArtifact(taskId, artifactId, { targetHarness: implHarness });
      const label = getHarnessMeta(implHarness).label;
      setNotice(`已通过多模态协议将设计稿派发给 ${label} 实施`);
      setPreviewId(null);
      try {
        await onRefresh();
      } catch {
        // Dispatch already succeeded
      }
    } catch (err) {
      setError(formatUiError(err, '派发实施失败'));
    } finally {
      setActiveAction(null);
    }
  }

  function handleDownloadPreview(art: TaskDetailResponse['artifacts'][number]) {
    const meta = (art.metaJson ?? {}) as Record<string, unknown>;
    const b64 = typeof meta.dataBase64 === 'string' ? meta.dataBase64 : '';
    if (!b64) return;
    const mime = art.mimeType || 'image/png';
    const ext = mime.includes('jpeg') ? 'jpg' : mime.includes('webp') ? 'webp' : 'png';
    const a = document.createElement('a');
    a.href = `data:${mime};base64,${b64}`;
    a.download = `${(art.title || 'design').replace(/[^\w\u4e00-\u9fff.-]+/g, '_')}.${ext}`;
    a.click();
  }

  const previewMeta = (previewArt?.metaJson ?? {}) as Record<string, unknown>;
  const previewAdopted = previewMeta.status === 'adopted';
  const previewB64 = typeof previewMeta.dataBase64 === 'string' ? previewMeta.dataBase64 : '';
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
          onSubmit={(e) => {
            e.preventDefault();
            void handleGenerate();
          }}
          style={{ display: 'flex', gap: 6, minWidth: 0, alignItems: 'center' }}
        >
          <input
            className="cc-input"
            aria-label="设计稿提示词"
            style={{ minHeight: 32, height: 32, flex: 1, minWidth: 0, fontSize: 11.5 }}
            value={prompt}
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
            const b64 = typeof meta.dataBase64 === 'string' ? meta.dataBase64 : '';
            const adopted = meta.status === 'adopted';
            const snippet = art.contentText || String(meta.prompt || '');
            const broken = Boolean(imgErrors[art.id]);
            return (
              <button
                key={art.id}
                type="button"
                onClick={() => setPreviewId(art.id)}
                className="cc-card"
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
                  {b64 && !broken ? (
                    <img
                      src={`data:${art.mimeType || 'image/png'};base64,${b64}`}
                      alt={art.title}
                      style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                      onError={() => setImgErrors((prev) => ({ ...prev, [art.id]: true }))}
                    />
                  ) : (
                    <span className="mono" style={{ fontSize: 10.5, color: 'var(--dim)', padding: '0 6px', textAlign: 'center' }}>
                      {broken ? '图片预览损坏，点击查看详情' : art.title}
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
                  {previewB64 && !imgErrors[previewArt.id] ? (
                    <img
                      src={`data:${previewArt.mimeType || 'image/png'};base64,${previewB64}`}
                      alt={previewArt.title}
                      style={{ maxWidth: '100%', maxHeight: 380, objectFit: 'contain' }}
                      onError={() => setImgErrors((prev) => ({ ...prev, [previewArt.id]: true }))}
                    />
                  ) : (
                    <div style={{ color: 'var(--dim)', padding: 24, textAlign: 'center', fontSize: 12.5 }}>
                      {imgErrors[previewArt.id]
                        ? '图片数据损坏或格式不支持预览'
                        : `图片文件位于 ${previewArt.filePath || '工作区产物目录'}`}
                    </div>
                  )}
                </div>

                <div style={{ padding: 10, borderRadius: 8, background: 'var(--well)', border: '1px solid var(--hair)', display: 'grid', gap: 6 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <strong style={{ fontSize: 12, color: 'var(--ink)' }}>提示词与来源</strong>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      {previewPromptText && (
                        <button
                          type="button"
                          className="cc-mini-btn"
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
                      {previewB64 && (
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={() => handleDownloadPreview(previewArt)}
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

              <div style={{ padding: '10px 14px max(12px, env(safe-area-inset-bottom, 12px))', borderTop: '1px solid var(--hair)', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0, background: 'var(--surface)' }}>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', flex: '1 1 180px', minWidth: 0 }}>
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
                <div style={{ display: 'flex', gap: 8 }}>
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
