import { useEffect, useMemo, useRef, useState } from 'react';
import { hasActiveConfirmArm } from '../../components/ui/ConfirmArm';
import { CloseIcon, CommandIcon, SearchIcon } from '../../components/ui/icons';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
  useIsMobileTouch,
} from '../../lib/mobileTouch';
import { formatShortcutForOs, isApplePlatform } from '../../lib/shortcuts';
import { useModalFocus } from '../../lib/useModalFocus';

const TOUCH_TRIGGER_GLYPHS = new Set(['@', '$', '/', '!']);

export interface ShortcutItem {
  keys: string[];
  nonAppleKeys?: string[];
  label: string;
  note?: string;
}

export interface ShortcutGroup {
  id: string;
  title: string;
  items: ShortcutItem[];
}

function getEffectiveKeys(item: ShortcutItem, isApple: boolean): string[] {
  return !isApple && item.nonAppleKeys ? item.nonAppleKeys : item.keys;
}

function formatShortcutNoteForOs(note: string | undefined, isApple: boolean): string | undefined {
  if (!note || isApple) return note;
  return note.replace(/[⌘⌃⌥⇧]+⏎|[⌘⌃⌥⇧][A-Za-z0-9/,\\↑↓]|⏎/g, (m) => formatShortcutForOs(m));
}

export const SHORTCUT_GROUPS: ReadonlyArray<ShortcutGroup> = [
  {
    id: 'nav',
    title: '全局导航与面板',
    items: [
      { keys: ['⌘K', '⌘J'], nonAppleKeys: ['⌘K'], label: '打开全局跳转与命令面板', note: '输入 > 搜命令，@ 搜文件' },
      { keys: ['⌘P'], label: '模糊搜索工作区文件', note: '支持 path:行号 直跳' },
      { keys: ['⌘⇧P'], label: '打开命令面板（命令模式）' },
      { keys: ['⌘⇧O', '⌥N'], label: '在当前项目快速新建会话', note: '自动继承当前仓库上下文' },
      { keys: ['⌘B'], label: '展开 / 收起左侧会话栏', note: '输入框聚焦时同样生效' },
      { keys: ['⌘\\'], label: '展开 / 收起右侧检查器面板' },
      { keys: ['⌃J', '⌘⇧J'], label: '展开 / 收起宿主机集成终端' },
      { keys: ['⌥⌘↑', '⌥⌘↓'], label: '切换上一条 / 下一条活跃会话' },
      { keys: ['F6'], label: '四区域工作区焦点循环', note: '侧栏 → 时间线 → 输入框 → 检查器' },
      { keys: ['⌘,'], label: '打开设置与宿主机弹窗' },
      { keys: ['⌘/', '?'], label: '打开快捷键与触发器速查表', note: '? 仅在未聚焦输入框时生效' },
    ],
  },
  {
    id: 'composer',
    title: '输入框与内联触发器 (Composer)',
    items: [
      { keys: ['⏎'], label: '发送指令 / 创建并进入新会话' },
      { keys: ['⇧⏎'], label: '插入换行' },
      { keys: ['⌘⏎'], label: '内联新建态后台并发启动 / 弹窗快速提交', note: '内联新建页按此组合键将留在新建页继续派发' },
      { keys: ['@'], label: '句中引用工作区文件、目录或会话' },
      { keys: ['$'], label: '句中插入本地 Skill Chip' },
      { keys: ['/'], label: '行首打开斜杠命令与本地 Skills' },
      { keys: ['!'], label: '行首进入宿主机终端命令模式', note: '支持全角 ！，如 !git status，⏎ 发送至终端' },
      { keys: ['↑', '↓'], label: '回溯当前会话历史提示词', note: '输入框聚焦且位于首行 / 末行时生效' },
      { keys: ['Esc ×2'], label: '空输入框双击唤回上一条用户指令草稿', note: '450ms 内连按两次 Esc，仅回填输入框重编，不自动改写服务端历史' },
      { keys: ['⌘S'], label: '暂存当前草稿 / 恢复最近暂存' },
      { keys: ['⌘⇧V'], label: '强制按纯文本粘贴', note: '跳过 ≥ 32 KiB 自动转附件' },
    ],
  },
  {
    id: 'runtime',
    title: '运行中调度与模型控制',
    items: [
      { keys: ['⏎', '⌘⏎'], label: '运行中加入排队 (Queue) 或立即插队纠偏 (Steer)' },
      { keys: ['⌘⇧⏎'], label: '立即置顶插队发送队首 #1 排队指令', note: '空输入框按 ⌘⏎ 同样直接插队发送队首' },
      { keys: ['⌥↑'], label: '行内非破坏式编辑末条排队指令', note: '需光标位于输入框起始位置（第 0 位）时生效' },
      { keys: ['⌘⇧M'], label: '打开模型与跨引擎切换面板', note: '按住 Shift 多选可并行多模型' },
      { keys: ['⌘⇧E'], label: '循环切换推理强度 (Reasoning Effort)' },
      { keys: ['⌘⇧A'], label: '循环切换权限档位 (Permission Mode)' },
      { keys: ['⌘⇧D'], label: '开启 / 停止语音听写输入' },
      { keys: ['⌃O'], label: '复制最新一条 AI 回复到剪贴板' },
    ],
  },
  {
    id: 'review',
    title: '会话整理与代码 Diff 审阅',
    items: [
      { keys: ['F2'], label: '重命名左侧选中会话', note: '也可双击标题或右键打开菜单' },
      { keys: ['⌘Z'], label: '5 秒内撤销结案 / 置顶 / 延后 / 重命名', note: '未聚焦输入框时生效' },
      { keys: ['⌘F'], label: '对话内搜索 / 全屏 Diff 文件筛选' },
      { keys: ['Shift + 点击'], label: '在 Diff 视图框选多行范围批注', note: '如 L12–L20，可打包发回或挂入输入框' },
      { keys: ['⌥↑', '⌥↓'], label: '全屏 Diff 视图切换上一 / 下一变更文件' },
      { keys: ['拖拽会话'], label: '拖到「置顶」或「已结案」分组快速整理' },
    ],
  },
];

export interface ShortcutsHelpModalProps {
  open: boolean;
  onClose: () => void;
}

export function ShortcutsHelpModal({ open, onClose }: ShortcutsHelpModalProps) {
  const [query, setQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const isMobileTouch = useIsMobileTouch();
  const isApple = isApplePlatform();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  useBackDismiss(
    open,
    () => {
      onClose();
      return true;
    },
    'shortcuts-help-modal',
  );
  useModalFocus({
    open,
    containerRef: cardRef,
    onClose,
    initialFocusSelector: isFinePointerDevice() ? '.v3-shortcuts-search-bar input' : undefined,
  });

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSearchFocused(false);
    const releaseBodyLock = acquireModelSheetBodyLock();
    const detachBackdrop = backdropRef.current
      ? attachBackdropTouchLock(backdropRef.current)
      : undefined;
    const detachCard = cardRef.current
      ? attachTouchScrollGuard(cardRef.current, { verticalScrollSelectors: ['.v3-shortcuts-body'] })
      : undefined;
    return () => {
      detachBackdrop?.();
      detachCard?.();
      releaseBodyLock();
    };
  }, [open]);

  const filteredGroups = useMemo(() => {
    const ordered = isMobileTouch
      ? [...SHORTCUT_GROUPS].sort((a, b) => (a.id === 'composer' ? -1 : b.id === 'composer' ? 1 : 0))
      : SHORTCUT_GROUPS;
    const q = query.trim().toLowerCase();
    if (!q) return ordered;
    return ordered
      .map((grp) => ({
        ...grp,
        items: grp.items.filter((it) => {
          const effectiveKeys = getEffectiveKeys(it, isApple);
          const renderedNote = formatShortcutNoteForOs(it.note, isApple);
          return (
            it.label.toLowerCase().includes(q) ||
            (it.note && it.note.toLowerCase().includes(q)) ||
            (renderedNote && renderedNote.toLowerCase().includes(q)) ||
            effectiveKeys.some(
              (k) => k.toLowerCase().includes(q) || formatShortcutForOs(k).toLowerCase().includes(q),
            ) ||
            grp.title.toLowerCase().includes(q)
          );
        }),
      }))
      .filter((grp) => grp.items.length > 0);
  }, [query, isMobileTouch, isApple]);

  const totalMatchCount = useMemo(
    () => filteredGroups.reduce((sum, grp) => sum + grp.items.length, 0),
    [filteredGroups],
  );

  if (!open) return null;

  return (
    <div
      ref={backdropRef}
      role="dialog"
      aria-modal="true"
      aria-label="快捷键与交互速查表"
      className="v3-modal-backdrop v3-shortcuts-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={cardRef} tabIndex={-1} className="v3-modal-card v3-shortcuts-modal">
        <div className="v3-modal-head">
          <div className="v3-shortcuts-head-main">
            <CommandIcon size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
            <strong className="v3-shortcuts-title">快捷键与交互速查表</strong>
            <span className="v3-kbd">{formatShortcutForOs('⌘/')}</span>
          </div>
          <button
            type="button"
            className="v3-modal-close-btn"
            title="关闭 (Esc)"
            aria-label="关闭"
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        <div className="v3-shortcuts-search-bar">
          <SearchIcon size={13} style={{ color: 'var(--quiet)', flexShrink: 0 }} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => setSearchFocused(false)}
            data-escape-trap={searchFocused && Boolean(query) ? 'true' : undefined}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape') {
                if (!e.defaultPrevented && Boolean(query) && !hasActiveConfirmArm()) {
                  e.preventDefault();
                  e.stopPropagation();
                  setQuery('');
                }
                return;
              }
              if (e.key === 'Enter') {
                e.preventDefault();
              }
            }}
            placeholder={`搜索快捷键、触发符号（如 !、$、${formatShortcutForOs('⌘B')}、后台、Diff）…`}
            aria-label="筛选快捷键"
          />
          {query.trim().length > 0 && (
            <span className="v3-shortcuts-match-count mono" role="status" aria-live="polite">
              匹配 {totalMatchCount} 项
            </span>
          )}
          {query && (
            <button
              type="button"
              className="v4-search-clear-btn"
              aria-label="清空搜索"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
            >
              <CloseIcon size={11} />
            </button>
          )}
        </div>

        <div className="v3-shortcuts-body">
          {filteredGroups.length === 0 ? (
            <div style={{ padding: '20px 12px', textAlign: 'center', color: 'var(--quiet)', fontSize: 12.5, display: 'grid', gap: 8, justifyItems: 'center' }}>
              <span>未找到匹配「{query.trim()}」的快捷键或交互触发器</span>
              <button
                type="button"
                className="cc-mini-btn v3-shortcuts-reset-btn"
                onClick={() => {
                  setQuery('');
                  inputRef.current?.focus();
                }}
              >
                清空搜索
              </button>
            </div>
          ) : (
            <div className="v3-shortcuts-grid">
              {filteredGroups.map((group) => (
                <section key={group.id} className="v3-shortcuts-group" aria-label={group.title}>
                  <h3 className="v3-shortcuts-group-title">{group.title}</h3>
                  <div className="v3-shortcuts-list">
                    {group.items.map((item) => {
                      const renderedNote = formatShortcutNoteForOs(item.note, isApple);
                      const effectiveKeys = getEffectiveKeys(item, isApple);
                      return (
                        <div key={`${group.id}:${item.label}`} className="v3-shortcut-row">
                          <div className="v3-shortcut-info">
                            <span className="v3-shortcut-label">{item.label}</span>
                            {renderedNote && <span className="v3-shortcut-note">{renderedNote}</span>}
                          </div>
                          <div className="v3-shortcut-keys">
                            {effectiveKeys.map((k, idx) => (
                              <span
                                key={`${k}-${idx}`}
                                className={`v3-kbd${TOUCH_TRIGGER_GLYPHS.has(k) ? ' v3-trigger-glyph' : ''}`}
                              >
                                {formatShortcutForOs(k)}
                              </span>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
