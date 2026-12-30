import { useId, useLayoutEffect, useRef } from 'react';
import { AlertCircleIcon, CloseIcon } from '../../../components/ui/icons';
import { Button } from '../../../components/ui/primitives';
import type { ProjectOptimizationFindingItem } from '../../../lib/api';

export function SelfOptFindingSheet({
  finding,
  repairDisabledReason,
  findingBusy,
  onClose,
  onRepair,
  onChangeStatus,
  onToggleSelection,
}: {
  finding: ProjectOptimizationFindingItem;
  repairDisabledReason?: string;
  findingBusy: boolean;
  onClose: () => void;
  onRepair: () => void;
  onChangeStatus: (status: 'open' | 'dismissed') => void;
  onToggleSelection?: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => { if (element.open) element.close(); };
  }, []);

  return (
    <dialog
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-labelledby={heading}
      data-escape-trap="true"
      className="cc-so-finding-sheet"
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div className="cc-so-finding-sheet-body">
        <header>
          <h3 id={heading}>{finding.title}</h3>
          <Button autoFocus size="sm" variant="ghost" aria-label="关闭问题详情" onClick={onClose}>
            <CloseIcon size={16} />
          </Button>
        </header>
        {finding.description && finding.description !== finding.title && <p>{finding.description}</p>}
        {finding.lastError && finding.status === 'open' && (
          <p className="cc-so-finding-sheet-error"><AlertCircleIcon size={16} />上次未合入：{finding.lastError}</p>
        )}
        {finding.evidence && <p className="cc-so-finding-sheet-meta">源码实证：{finding.evidence}</p>}
        {finding.filePaths.length > 0 && (
          <ul>{finding.filePaths.map((path, index) => <li key={`${path}-${index}`}><code>{path}</code></li>)}</ul>
        )}
        {finding.status === 'resolved' && (
          <p className="cc-so-finding-sheet-meta">
            已解决{finding.resolvedCommitSha ? ` #${finding.resolvedCommitSha.slice(0, 8)}` : ''}
          </p>
        )}
        <div className="cc-so-flex-wrap">
          {finding.status === 'open' && (
            <>
              <Button variant="primary" disabled={Boolean(repairDisabledReason)} data-tip={repairDisabledReason} onClick={onRepair}>沙箱修复</Button>
              <Button variant="ghost" disabled={findingBusy} onClick={() => onChangeStatus('dismissed')}>忽略</Button>
            </>
          )}
          {finding.status === 'dismissed' && <Button disabled={findingBusy} onClick={() => onChangeStatus('open')}>重新打开</Button>}
          {onToggleSelection && <Button variant="ghost" onClick={onToggleSelection}>切换选择</Button>}
        </div>
      </div>
    </dialog>
  );
}
