import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FeedbackFloatingButton } from '../../../features/feedback/FeedbackFloatingButton';
import { FeedbackModal } from '../../../features/feedback/FeedbackModal';
import { learningsApi, type FeedbackReportItem } from '../../../lib/api';
import type { FixtureModule } from '../registry';
import { ProposalControls } from './ProposalControls';
import './proposals.css';
import { attachScreenshots, counts, reports, stressContext } from './feedbackData';

const scenarios = {
  empty: '空白草稿 · 提交禁用',
  ready: '体验优化 · 常驻会话',
  'stress-submit': '长草稿 · 4 张截图 · 30 条回执',
  submitting: '提交中 · 忙碌锁',
  offline: '连接中断 · 保留草稿',
  recoverable: '图片格式错误 · 可重新选择',
  queued: '已入队 · 等待处理',
  fab: '右侧入口 · 待确认',
  'fab-empty': '右侧入口 · 无消息',
  'fab-running': '右侧入口 · 进行中',
  'fab-unread': '右侧入口 · 未读回执',
  'history-empty': '进度 · 无记录',
  'history-loading': '进度 · 正在加载',
  'history-error': '进度 · 加载失败',
  'stress-history': '进度 · 30 条长回执与失败诊断',
} as const;

type Scene = keyof typeof scenarios;
const storageKey = 'cc_feedback_modal_draft_v1';
const message = '切换到另一台主机后，输入框会挡住提交按钮。希望收起键盘后能继续编辑原来的内容。';
const offlineError = '网络连接中断，请检查连接后重试。';

function initialList(scene: Scene) {
  if (scene === 'fab-running') return reports.filter((item) => item.status === 'running');
  if (scene === 'fab-unread') return reports.filter((item) => item.status === 'completed');
  if (scene.startsWith('stress-') || scene === 'fab') return reports;
  if (scene === 'queued') return reports.filter((item) => item.status === 'queued').slice(0, 1);
  return [];
}

type Layout = 'current' | 'a' | 'b';

function FeedbackScene({ scene, layout }: { scene: Scene; layout: Layout }) {
  const [tab, setTab] = useState<'submit' | 'history' | null>(
    scene.startsWith('fab') ? null : scene.includes('history') || scene === 'queued' ? 'history' : 'submit',
  );
  const [items, setItems] = useState(() => initialList(scene));
  const [error, setError] = useState(scene === 'history-error' ? offlineError : null);
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(scene === 'history-loading');
  const [configured, setConfigured] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const stress = scene.startsWith('stress-');
  const summary = counts(items);

  // Install local responses before mounting the real modal. The gallery must never
  // dispatch a self-optimization job or change a user's saved draft.
  useLayoutEffect(() => {
    const previous = localStorage.getItem(storageKey);
    const draft = {
      kind: scene === 'ready' ? 'optimization' : 'bug',
      executionMode: scene === 'ready' ? 'resident_session' : 'self_optimize_pipeline',
      includeContext: true,
      message: stress ? reports[0]!.message : scene === 'empty' ? '' : message,
    };
    localStorage.setItem(storageKey, JSON.stringify(draft));
    const { submitFeedback, retryFeedback, disposeFeedback, getOptimizationRunDiff } = learningsApi;
    const unavailable = async () => {
      throw new Error('离线预览无法连接自优化服务');
    };
    let firstAttempt = true;
    let releaseSubmit: (() => void) | undefined;
    learningsApi.submitFeedback = async (payload) => {
      if (scene === 'submitting') {
        await new Promise<void>((resolve) => {
          releaseSubmit = resolve;
        });
      }
      if (scene === 'offline' && firstAttempt) {
        firstAttempt = false;
        throw new Error(offlineError);
      }
      return {
        feedback: { ...reports[3]!, id: 'local', message: payload.message },
        delivery: 'queued',
      };
    };
    learningsApi.retryFeedback = async (id) => ({
      feedback: { ...reports.find((item) => item.id === id)!, status: 'queued' },
      delivery: 'queued',
    });
    learningsApi.disposeFeedback = unavailable;
    learningsApi.getOptimizationRunDiff = unavailable;
    setConfigured(true);
    function restoreDraft() {
      if (previous === null) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, previous);
    }
    window.addEventListener('pagehide', restoreDraft);
    return () => {
      releaseSubmit?.();
      Object.assign(learningsApi, { submitFeedback, retryFeedback, disposeFeedback, getOptimizationRunDiff });
      window.removeEventListener('pagehide', restoreDraft);
      restoreDraft();
    };
  }, [scene]);

  useEffect(() => {
    if (!configured) return;
    const input = root.current?.querySelector<HTMLInputElement>('input[type=file]');
    if (scene === 'stress-submit' && input) attachScreenshots(input);
    if (scene === 'recoverable' && input) {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['invalid'], '录屏.txt', { type: 'text/plain' }));
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (scene === 'offline' || scene === 'submitting') {
      root.current?.querySelector<HTMLButtonElement>('[data-testid="feedback-submit-btn"]')?.click();
    }
  }, [configured, scene]);

  function update(item: FeedbackReportItem) {
    setItems((current) => [item, ...current.filter((row) => row.id !== item.id)]);
  }

  if (!configured) return null;
  return (
    <div ref={root} data-feedback-design={layout}>
      {layout === 'b' && <ProposalControls />}
      <FeedbackFloatingButton
        summary={summary}
        hidden={!!tab}
        hasUnreadResult={scene === 'fab-unread'}
        onOpen={(next) => setTab(next ?? 'submit')}
      />
      <FeedbackModal
        open={!!tab}
        initialTab={tab ?? 'submit'}
        feedbacks={items}
        summary={summary}
        contextSnapshot={stress ? stressContext : { view: '工作台', activeProjectName: '移动端工作区' }}
        loadingList={loading}
        listError={error}
        onClose={() => setTab(null)}
        onRefreshList={async () => {
          setLoading(false);
          setError(null);
        }}
        onFeedbackChanged={update}
        onOpenSelfOptimizeConsole={() => setNotice('预览目标 · 自优化控制台')}
        onOpenTask={(id) => setNotice(`预览会话 · ${id}`)}
        onToast={setNotice}
      />
      {notice && <div role="status">{notice}</div>}
    </div>
  );
}

function createFixture(layout: Layout): FixtureModule {
  const ids = Object.keys(scenarios) as Scene[];
  return {
    fixtureId: layout === 'current' ? 'feedback' : `feedback-${layout}`,
    title: layout === 'current' ? '右侧反馈浮窗' : `反馈浮窗 · 方案 ${layout.toUpperCase()}`,
    kind: layout === 'current' ? 'component' : 'ab-proposal',
    states: ids.filter((id) => layout === 'current' || (!id.includes('history') && id !== 'queued'))
      .map((scene) => ({
        id: scene,
        title: scenarios[scene],
        stress: scene.startsWith('stress-'),
        render: () => <FeedbackScene key={scene} scene={scene} layout={layout} />,
      })),
  };
}

export const fixtures = [createFixture('current'), createFixture('a'), createFixture('b')];
