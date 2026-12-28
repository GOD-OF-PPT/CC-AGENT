# Cloud `host_events` Ordering, Delta Coalescing & JSONB Media Projections

Distilled from CC-AGENT Cloud control-plane stability audits (`apps/cloud/src/sessions/service.ts`, `apps/cloud/src/learning/service.ts`, `apps/cloud/src/learning/rsiKernel.ts`).

## 1. Chronological `host_events` Queries & Streaming Delta Coalescing

- `host_events.id` is a random UUID (`hev_${randomUUID()}`), never chronological. Every query seeking latest/tail events MUST order by `(hostEvents.createdAt, hostEvents.seq)`—never `.orderBy(desc(hostEvents.id))`.
- Assistant replies persisted in `host_events` (`eventType = 'message'`) arrive as token-level `delta: true` chunks. Always coalesce the chronological tail with `coalesceTaskEventsForWire` before extracting `resolutionSummary` or RSI micro-reflection summaries, and guard against trivial `<4`-char fragments falling through as candidate rules.

## 2. SQL-Side JSONB Base64 Stripping for Low-RAM VPS

- Never fetch full base64 media columns (e.g. `feedback_reports.attachments_json[].dataUrl`, up to 10 MB raw per row) on list, detail, status-sync, or WS-broadcast queries just to discard `dataUrl` in JS.
- Project slim columns inside PostgreSQL/PGlite (`jsonb_array_elements` + `elem - 'dataUrl'`), reserving full `attachments_json` reads exclusively for binary attachment proxy downloads, host staging, and explicit retry/queue-drain dispatch.
