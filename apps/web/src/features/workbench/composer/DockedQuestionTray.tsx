import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useRef, useState } from 'react';
import { ChevronDownIcon, ChevronRightIcon } from '../../../components/ui/icons';
import { attachTouchScrollGuard, isFinePointerDevice, useBackDismiss } from '../../../lib/mobileTouch';
import {
  countAnsweredDraftQuestions,
  createEmptyQuestionDraft,
  QuestionCard,
  type QuestionDraftState,
  type StructuredQuestionAnswerPayload,
} from '../timeline/StructuredCards';
import type { InteractiveQuestionItem } from '../timeline/structuredTools';

export interface DockedQuestionDescriptor {
  /** Stable key for draft preservation & reset when switching questions or threads */
  key: string;
  /** Corresponding timeline block id (`ap-...` or `q-...` or `ext-q-...`) */
  blockId: string;
  source: 'approval' | 'managed_async' | 'external_async';
  approvalId?: string;
  callId?: string;
  harness?: HarnessKind;
  title?: string;
  questions: InteractiveQuestionItem[];
  /** For external sessions: whether desktop Codex/CLI is currently active */
  externalActiveWriting?: boolean;
  /** For managed async questions: whether session is actively streaming (uses Steer) */
  isRunning?: boolean;
}

export interface DockedQuestionTrayProps {
  question: DockedQuestionDescriptor;
  /** Incrementing signal from timeline anchor to re-expand and focus the docked tray */
  focusSignal?: number;
  onSubmit: (
    descriptor: DockedQuestionDescriptor,
    payload: StructuredQuestionAnswerPayload,
  ) => Promise<void>;
  onSkip?: (descriptor: DockedQuestionDescriptor) => Promise<void>;
  onOpenFilePath?: (filePath: string, line?: number) => void;
  onJumpToBlock?: (blockId: string) => void;
  onCollapsedChange?: (collapsed: boolean) => void;
}

// Persist in-progress drafts & collapsed preference across thread switches / conditional unmounts
const persistedQuestionDrafts = new Map<string, QuestionDraftState>();
const persistedQuestionCollapsed = new Map<string, boolean>();
const MAX_PERSISTED_QUESTION_ENTRIES = 40;

function trimPersistedQuestionMaps() {
  while (persistedQuestionDrafts.size > MAX_PERSISTED_QUESTION_ENTRIES) {
    const oldest = persistedQuestionDrafts.keys().next().value;
    if (oldest === undefined) break;
    persistedQuestionDrafts.delete(oldest);
    persistedQuestionCollapsed.delete(oldest);
  }
}

export function DockedQuestionTray({
  question,
  focusSignal = 0,
  onSubmit,
  onSkip,
  onOpenFilePath,
  onJumpToBlock,
  onCollapsedChange,
}: DockedQuestionTrayProps) {
  const [collapsed, setCollapsedState] = useState<boolean>(
    () => persistedQuestionCollapsed.get(question.key) ?? false,
  );
  const [draftVersion, setDraftVersion] = useState(0);
  const trayRef = useRef<HTMLDivElement | null>(null);

  const setCollapsed = (next: boolean) => {
    persistedQuestionCollapsed.set(question.key, next);
    setCollapsedState(next);
  };

  // Suppress unused warning — `draftVersion` forces re-render when module map updates
  void draftVersion;
  const currentDraft = persistedQuestionDrafts.get(question.key) ?? createEmptyQuestionDraft();

  useEffect(() => {
    onCollapsedChange?.(collapsed);
  }, [collapsed, onCollapsedChange]);

  useEffect(() => {
    return () => {
      onCollapsedChange?.(true);
    };
  }, [onCollapsedChange]);

  // Restore stored collapsed state when switching between questions (defaults to expanded for new questions)
  useEffect(() => {
    setCollapsedState(persistedQuestionCollapsed.get(question.key) ?? false);
  }, [question.key]);

  // Expand & focus when timeline anchor requests focus
  useEffect(() => {
    if (focusSignal <= 0) return;
    setCollapsed(false);
    const id = window.setTimeout(() => {
      trayRef.current?.querySelector<HTMLElement>('.v3-question-card')?.focus();
    }, 20);
    return () => window.clearTimeout(id);
  }, [focusSignal]);

  // Android / mobile back button collapses expanded tray before exiting app
  useBackDismiss(!collapsed, () => setCollapsed(true), `docked-question-${question.key}`);

  // Touch scroll isolation inside tray body on mobile WebKit
  useEffect(() => {
    if (collapsed || !trayRef.current) return;
    return attachTouchScrollGuard(trayRef.current, {
      verticalScrollSelectors: ['.v3-question-list'],
      horizontalScrollSelectors: ['.v3-q-stepper'],
      allowSelfVerticalScroll: false,
    });
  }, [collapsed, question.key]);

  const answeredCount = countAnsweredDraftQuestions(question.questions, currentDraft);

  if (collapsed) {
    const firstRaw = question.questions[0]?.header || question.questions[0]?.question || '待你回答';
    const firstClean = firstRaw.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim();
    return (
      <div className="v3-q-collapsed-pill" role="region" aria-label="已收起的待回答提问">
        <button
          type="button"
          className="v3-q-collapsed-btn"
          title={firstClean}
          onClick={() => {
            setCollapsed(false);
            window.setTimeout(() => {
              trayRef.current?.querySelector<HTMLElement>('.v3-question-card')?.focus();
            }, 20);
          }}
        >
          <span className="v3-q-badge-mark" aria-hidden="true">?</span>
          <span className="v3-q-collapsed-text">
            待你回答（{question.questions.length} 题
            {answeredCount > 0 ? ` · 已选 ${answeredCount}/${question.questions.length}` : ''}
            ）：{firstClean}
          </span>
          <span className="v3-q-collapsed-action">
            展开作答 <ChevronRightIcon size={11} />
          </span>
        </button>
      </div>
    );
  }

  const bannerNotice =
    question.source === 'external_async' ? (
      question.externalActiveWriting ? (
        <span>
          外部本地会话正在活跃写入 · 提交回答将自动接管续聊（若原线程被桌面端占用将自动创建独立续聊分支）
        </span>
      ) : (
        <span>外部本地会话提问 · 提交回答将自动接管并在原上下文继续执行</span>
      )
    ) : question.source === 'managed_async' && question.isRunning ? (
      <span>非阻塞提问 · 提交后将通过 Steer 实时插入当前执行流</span>
    ) : undefined;

  return (
    <div
      ref={trayRef}
      className={`v3-docked-question-tray ${question.source === 'approval' ? 'v3-security-surface' : ''}`}
      data-security-surface={question.source === 'approval' ? 'true' : undefined}
      data-docked-question-source={question.source}
    >
      <QuestionCard
        key={question.key}
        questions={question.questions}
        interactive={true}
        variant="docked"
        stepped={question.questions.length > 1}
        bannerNotice={bannerNotice}
        draft={currentDraft}
        onChangeDraft={(updater) => {
          const prev = persistedQuestionDrafts.get(question.key) ?? createEmptyQuestionDraft();
          persistedQuestionDrafts.set(question.key, updater(prev));
          trimPersistedQuestionMaps();
          setDraftVersion((v) => v + 1);
        }}
        onOpenFilePath={onOpenFilePath}
        onRequestCollapse={() => setCollapsed(true)}
        headerActions={
          <div className="v3-q-dock-header-btns">
            {onJumpToBlock && (
              <button
                type="button"
                className="cc-mini-btn v3-q-jump-btn"
                title="在对话流中定位此提问"
                onClick={() => onJumpToBlock(question.blockId)}
              >
                定位
              </button>
            )}
            <button
              type="button"
              className="cc-mini-btn v3-q-collapse-btn"
              title={
                isFinePointerDevice()
                  ? '收起提问卡（保留已选草稿，按 Esc 亦可收起）'
                  : '收起提问卡（保留已选草稿）'
              }
              onClick={() => setCollapsed(true)}
            >
              <ChevronDownIcon size={11} />
              <span>收起</span>
            </button>
          </div>
        }
        onSubmitStructured={async (payload) => {
          await onSubmit(question, payload);
          persistedQuestionDrafts.delete(question.key);
          persistedQuestionCollapsed.delete(question.key);
          setDraftVersion((v) => v + 1);
        }}
        onSkip={
          onSkip
            ? async () => {
                await onSkip(question);
                persistedQuestionDrafts.delete(question.key);
                persistedQuestionCollapsed.delete(question.key);
                setDraftVersion((v) => v + 1);
              }
            : undefined
        }
      />
    </div>
  );
}
