# Composer Queue, Streaming & History Pagination Stability

Distilled from historical CC-AGENT interactive queue, mobile send, archive convergence, and large-thread pagination fixes (`e50e2ad`, `t-c5b710ef`, `058afd8`, `e3b51dc`, `4432c93`, `t-0d6dfb9a`, `QueueTrayStability.test.tsx`, `subtask-live-delivery.test.ts`, `history-pagination.test.ts`).

## 1. QueueTray Anti-Flicker & Polling-Storm Prevention

- Guard queued message state with a monotonic mutation counter so stale in-flight `tasksApi.detail()` responses never revert newer WebSocket `task.queue_updated` mutations.
- Never trigger `tasksApi.detail()` polling storms on contiguous `assistant_delta` or `thinking` streaming frames; refresh full task detail only on actual lifecycle or status transitions.

## 2. System Wakeup Isolation & Live Mid-Turn Delivery

- Hide internal system wakeups (`[SUBTASK_EVENT]`, `[CROSS_SESSION]`, `[ACCEPTANCE_]`) from the user-facing `QueueTray`, `Alt+ArrowUp` prompt recall, drag/reorder controls, and clear-all actions.
- Deliver `[SUBTASK_EVENT]` updates mid-turn via native `session.steer` on harnesses that support steering (e.g., `codex`), or piggyback pending notices on active `cc_agent` MCP tool responses without aborting non-steerable turns.

## 3. Touch/IME Send Responsiveness, WS-Confirmed Draft Clearing & Archive Convergence

- Never call unconditional `e.preventDefault()` on `pointerdown` of Send, Queue, or Steer buttons — it blocks mobile virtual-keyboard IME composition commit (`e50e2ad`). Fall back to reading the live `<textarea>` DOM value and surface immediate busy feedback.
- Because Cloud persists and broadcasts the user `message` over WebSocket BEFORE awaiting slow upstream `session.start` (up to 90s on resumed/multimodal turns), clear the Composer draft and settle any optimistic `"正在核对..."` sending receipt as soon as the matching user message arrives via WebSocket/timeline rather than blocking UI convergence on HTTP response (`epi_0431427eba7e`, `t-4d675299`); restore the draft only if the send genuinely fails without being persisted.
- When settling or archiving an active thread, immediately advance selection to the next thread, update `taskDetail` cache optimistically, guard against stale in-flight refreshes resurrecting the archived row, and persist external session `lifecycleState` (`t-c5b710ef`).

## 4. Bounded Tail Pagination & Stream Ordering

- Load bounded tail windows for large threads (>4500 events) using coalesced `beforeSeq` cursor pagination and host `external.read_range` byte-range reads while preserving scroll anchor height to eliminate upward-scroll jitter (`058afd8`, `history-pagination.test.ts`).
- Sort incoming streaming deltas deterministically by `seq`, drop pre-ready ACP replay echoes (`e3b51dc`), and separate non-delta reasoning blocks with clean paragraph breaks (`4432c93`).
