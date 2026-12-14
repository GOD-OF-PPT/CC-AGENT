import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { tasksApi, type TaskDetailResponse } from '../../lib/api';
import { CloseIcon } from '../../components/ui/icons';
import { Badge, Banner, Button } from '../../components/ui/primitives';
import { attachBackdropTouchLock, useBackDismiss } from '../../lib/mobileTouch';

interface DesignGalleryViewProps {
  taskId: string;
  artifacts: TaskDetailResponse['artifacts'];
  onRefresh: () => Promise<void>;
}

export function DesignGalleryView({ taskId, artifacts, onRefresh }: DesignGalleryViewProps) {
  const imageArtifacts = artifacts.filter((a) => a.kind === 'image');
  const [prompt, setPrompt] = useState('');
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [implHarness, setImplHarness] = useState<HarnessKind>('antigravity');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const previewArt = imageArtifacts.find((a) => a.id === previewId) ?? null;
  const previewBackdropRef = useRef<HTMLDivElement | null>(null);

  useBackDismiss(Boolean(previewArt), () => setPreviewId(null), 'design-gallery-preview');

  useEffect(() => {
    if (!previewArt) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setPreviewId(null);
      }
    };
    window.addEventListener('keydown', onKey);
    const detach = previewBackdropRef.current
      ? attachBackdropTouchLock(previewBackdropRef.current)
      : undefined;
    return () => {
      window.removeEventListener('keydown', onKey);
      detach?.();
    };
  }, [previewArt]);

  async function handleGenerate(overridePrompt?: string) {
    const p = (overridePrompt ?? prompt).trim();
    if (!p) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await tasksApi.generateImage(taskId, { prompt: p, size: '1024x1024', n: 1 });
      if (!overridePrompt) setPrompt('');
      setNotice('已调度 Codex 内置生图能力（零外部 API Key），生成后自动展示在设计候选网格');
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '发起生图失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleAdopt(artifactId: string) {
    setBusy(true);
    setError(null);
    try {
      await tasksApi.adoptArtifact(taskId, artifactId);
      setNotice('已标记采用该设计稿');
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '标记采用失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleImplement(artifactId: string) {
    setBusy(true);
    setError(null);
    try {
      await tasksApi.implementArtifact(taskId, artifactId, { targetHarness: implHarness });
      setNotice(`已通过多模态协议将设计稿派发给 ${implHarness} 实施`);
      setPreviewId(null);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '派发实施失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <div style={{ padding: 8, borderRadius: 8, background: 'var(--well)', border: '1px solid var(--hair)', display: 'grid', gap: 6 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <strong style={{ fontSize: 12, color: 'var(--ink)' }}>设计稿生成（Codex · GPT Image）</strong>
          <Badge tone="blue">{imageArtifacts.length} 张</Badge>
        </div>
        <div style={{ display: 'flex', gap: 6, minWidth: 0 }}>
          <input
            className="cc-input"
            style={{ minHeight: 30, flex: 1, minWidth: 0, fontSize: 11.5 }}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="描述 UI 设计稿（暗色 8px 栅格…）"
          />
          <Button type="button" size="sm" variant="primary" disabled={busy || !prompt.trim()} onClick={() => void handleGenerate()}>
            生成
          </Button>
        </div>
      </div>

      {error && <Banner tone="error">{error}</Banner>}
      {notice && <Banner tone="green">{notice}</Banner>}

      {/* 2x2 Design Candidate Grid aligned with 设计稿网格.png */}
      {imageArtifacts.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
          {imageArtifacts.map((art, idx) => {
            const meta = (art.metaJson ?? {}) as Record<string, unknown>;
            const b64 = typeof meta.dataBase64 === 'string' ? meta.dataBase64 : '';
            const adopted = meta.status === 'adopted';
            return (
              <button
                key={art.id}
                type="button"
                onClick={() => setPreviewId(art.id)}
                className="cc-card"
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
                  {b64 ? (
                    <img
                      src={`data:${art.mimeType || 'image/png'};base64,${b64}`}
                      alt={art.title}
                      style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                    />
                  ) : (
                    <span className="mono" style={{ fontSize: 10.5, color: 'var(--dim)' }}>
                      {art.title}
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

      {/* Fullscreen Preview Dialog aligned with 设计稿全屏预览.png */}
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
              if (e.target === e.currentTarget) setPreviewId(null);
            }}
          >
            <div className="v3-modal-card" style={{ maxWidth: 620, maxHeight: 'calc(var(--vvh, 100dvh) - 24px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px))', overflowY: 'auto', padding: 14, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, minWidth: 0 }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <strong style={{ color: 'var(--ink)', fontSize: 15, overflowWrap: 'anywhere' }}>{previewArt.title}</strong>
                <div style={{ fontSize: 11.5, color: 'var(--dim)', overflowWrap: 'anywhere' }} className="mono">
                  {previewArt.filePath} · Codex Built-in GPT Image
                </div>
              </div>
              <button
                type="button"
                className="v3-modal-close-btn"
                title="关闭 (Esc)"
                aria-label="关闭"
                onClick={() => setPreviewId(null)}
              >
                <CloseIcon size={15} />
              </button>
            </div>

            <div
              style={{
                borderRadius: 10,
                background: '#050608',
                minHeight: 240,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                overflow: 'hidden',
              }}
            >
              {typeof (previewArt.metaJson as Record<string, unknown>)?.dataBase64 === 'string' &&
              (previewArt.metaJson as Record<string, unknown>).dataBase64 ? (
                <img
                  src={`data:${previewArt.mimeType || 'image/png'};base64,${String((previewArt.metaJson as Record<string, unknown>).dataBase64)}`}
                  alt={previewArt.title}
                  style={{ maxWidth: '100%', maxHeight: 380, objectFit: 'contain' }}
                />
              ) : (
                <div style={{ color: 'var(--dim)', padding: 24 }}>图片文件位于 {previewArt.filePath}</div>
              )}
            </div>

            <div style={{ padding: 10, borderRadius: 8, background: 'var(--well)', border: '1px solid var(--hair)', display: 'grid', gap: 4 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong style={{ fontSize: 12, color: 'var(--ink)' }}>提示词与来源</strong>
                <Badge tone={(previewArt.metaJson as Record<string, unknown>)?.status === 'adopted' ? 'green' : 'default'}>
                  {(previewArt.metaJson as Record<string, unknown>)?.status === 'adopted' ? '已采用' : '候选'}
                </Badge>
              </div>
              <p style={{ margin: 0, fontSize: 12, color: 'var(--text)' }}>
                {previewArt.contentText || String((previewArt.metaJson as Record<string, unknown>)?.prompt || '—')}
              </p>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', flex: '1 1 180px', minWidth: 0 }}>
                <select
                  className="cc-input"
                  style={{ minHeight: 32, flex: '1 1 150px', width: 'auto', minWidth: 0 }}
                  value={implHarness}
                  onChange={(e) => setImplHarness(e.target.value as HarnessKind)}
                >
                  <option value="antigravity">Antigravity (ACP 多模态)</option>
                  <option value="droid">Factory Droid (ACP)</option>
                  <option value="dsh">DeepSeek (dsh ACP)</option>
                  <option value="codex">Codex (localImage)</option>
                  <option value="claude">Claude Code</option>
                </select>
                <Button type="button" size="sm" disabled={busy} onClick={() => void handleImplement(previewArt.id)}>
                  派发实施
                </Button>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void handleGenerate(
                      previewArt.contentText || String((previewArt.metaJson as Record<string, unknown>)?.prompt || '重新生成设计稿'),
                    )
                  }
                >
                  重新生成
                </Button>
                <Button type="button" variant="primary" size="sm" disabled={busy} onClick={() => void handleAdopt(previewArt.id)}>
                  采用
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
