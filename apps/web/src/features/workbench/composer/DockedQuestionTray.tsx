import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useId, useRef, useState } from 'react';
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
  const [cardBusy, setCardBusy] = useState(false);
  const [draftVersion, setDraftVersion] = useState(0);
  const trayPanelId = useId();
  const trayRef = useRef<HTMLDivElement | null>(null);
  const collapsedBtnRef = useRef<HTMLButtonElement | null>(null);
  const pendingFocusTargetRef = useRef<'card' | 'pill' | null>(null);
  const questionKeyRef = useRef(question.key);
  questionKeyRef.current = question.key;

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

  // Restore stored collapsed state & clear busy/focus intent when switching between questions
  useEffect(() => {
    setCollapsedState(persistedQuestionCollapsed.get(question.key) ?? false);
    setCardBusy(false);
    pendingFocusTargetRef.current = null;
  }, [question.key]);

  // Expand & schedule focus when timeline anchor requests focus
  useEffect(() => {
    if (focusSignal <= 0) return;
    pendingFocusTargetRef.current = 'card';
    persistedQuestionCollapsed.set(questionKeyRef.current, false);
    setCollapsedState(false);
  }, [focusSignal]);

  // Deterministic post-commit focus restoration between collapsed pill and expanded card
  useEffect(() => {
    if (collapsed) {
      if (pendingFocusTargetRef.current === 'pill') {
        pendingFocusTargetRef.current = null;
        collapsedBtnRef.current?.focus();
      }
      return;
    }
    if (pendingFocusTargetRef.current === 'card') {
      pendingFocusTargetRef.current = null;
      trayRef.current?.querySelector<HTMLElement>('.v3-question-card')?.focus();
    }
  }, [collapsed, focusSignal, question.key]);

  // Android / mobile back button collapses expanded tray before exiting app (blocked while submitting)
  useBackDismiss(
    !collapsed,
    () => {
      if (cardBusy) return false;
      pendingFocusTargetRef.current = 'pill';
      setCollapsed(true);
      return true;
    },
    `docked-question-${question.key}`,
  );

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
          ref={collapsedBtnRef}
          type="button"
          className="v3-q-collapsed-btn"
          aria-expanded={false}
          aria-controls={trayPanelId}
          title={firstClean}
          onClick={() => {
            pendingFocusTargetRef.current = 'card';
            setCollapsed(false);
          }}
        >
          <span className="v3-q-badge-mark" aria-hidden="true">?</span>
          <span className="v3-q-collapsed-body">
            <span className="v3-q-collapsed-meta">
              待你回答 · {question.questions.length} 题
              {answeredCount > 0 ? ` · 已选 ${answeredCount}/${question.questions.length}` : ''}
            </span>
            <span className="v3-q-collapsed-preview">{firstClean}</span>
          </span>
          <span className="v3-q-collapsed-action">
            <span className="v3-q-collapsed-action-full">展开作答</span>
            <span className="v3-q-collapsed-action-short">展开</span>
            <ChevronRightIcon size={11} />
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
      id={trayPanelId}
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
        onBusyChange={setCardBusy}
        onRequestCollapse={() => {
          if (cardBusy) return;
          pendingFocusTargetRef.current = 'pill';
          setCollapsed(true);
        }}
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
              aria-expanded={true}
              aria-controls={trayPanelId}
              disabled={cardBusy}
              title={
                isFinePointerDevice()
                  ? '收起提问卡（保留已选草稿，按 Esc 亦可收起）'
                  : '收起提问卡（保留已选草稿）'
              }
              onClick={() => {
                if (cardBusy) return;
                pendingFocusTargetRef.current = 'pill';
                setCollapsed(true);
              }}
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
