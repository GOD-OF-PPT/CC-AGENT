import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { sanitizePgQueryParams } from '../lib/pgSafeJson.js';
import { schema, type Schema } from './schema.js';

export type AppDb = PgDatabase<PgQueryResultHKT, Schema>;
export type DbDriver = 'pg' | 'pglite';

export interface DbHandle {
  db: AppDb;
  driver: DbDriver;
  ensureSchema(): Promise<void>;
  executeRaw(sql: string): Promise<void>;
  close(): Promise<void>;
}

const SCHEMA_STATEMENTS: readonly string[] = [
  // M0 Tables
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    preferences_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE TABLE IF NOT EXISTS credentials (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    credential_id TEXT,
    public_key TEXT,
    counter BIGINT NOT NULL DEFAULT 0,
    transports_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    secret_enc TEXT,
    last_used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_credentials_user_id ON credentials(user_id);`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_credentials_credential_id ON credentials(credential_id) WHERE credential_id IS NOT NULL;`,
  `CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf_token TEXT NOT NULL,
    user_agent TEXT,
    ip TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_id ON auth_sessions(user_id);`,
  `CREATE TABLE IF NOT EXISTS webauthn_challenges (
    id TEXT PRIMARY KEY,
    challenge TEXT NOT NULL,
    purpose TEXT NOT NULL,
    user_id TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE TABLE IF NOT EXISTS pairing_codes (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    label_hint TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE TABLE IF NOT EXISTS hosts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    os TEXT NOT NULL,
    arch TEXT NOT NULL,
    version TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    online BOOLEAN NOT NULL DEFAULT FALSE,
    last_seen_at TIMESTAMPTZ,
    last_ack_seq BIGINT NOT NULL DEFAULT 0,
    metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    clis_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    clone_root TEXT,
    stopped_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE TABLE IF NOT EXISTS host_events (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    seq BIGINT NOT NULL,
    session_id TEXT,
    task_id TEXT,
    event_type TEXT NOT NULL,
    payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_host_events_host_seq ON host_events(host_id, seq);`,
  `CREATE INDEX IF NOT EXISTS idx_host_events_session_id ON host_events(session_id);`,
  `CREATE INDEX IF NOT EXISTS idx_host_events_task_id ON host_events(task_id);`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT,
    detail_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    ip TEXT,
    user_agent TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);`,
  `CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action);`,

  // M1 Tables
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    repo_path TEXT NOT NULL,
    github_repo TEXT,
    default_branch TEXT NOT NULL DEFAULT 'main',
    default_permission_level TEXT,
    safe_commands_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_projects_host_id ON projects(host_id);`,
  `CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'queued',
    mode TEXT NOT NULL DEFAULT 'worktree',
    branch_name TEXT,
    worktree_path TEXT,
    base_branch TEXT NOT NULL DEFAULT 'main',
    harness TEXT NOT NULL DEFAULT 'codex',
    model TEXT NOT NULL DEFAULT 'gpt-6.2-sol',
    effort TEXT NOT NULL DEFAULT 'xhigh',
    permission_level TEXT NOT NULL DEFAULT 'auto_in_worktree',
    queue_order INTEGER NOT NULL DEFAULT 0,
    queued_offline BOOLEAN NOT NULL DEFAULT FALSE,
    source TEXT NOT NULL DEFAULT 'manual',
    source_ref_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    pr_url TEXT,
    pr_number INTEGER,
    archived_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_project_id ON tasks(project_id);`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_host_id ON tasks(host_id);`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    harness TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    effort TEXT NOT NULL DEFAULT '',
    permission_level TEXT NOT NULL DEFAULT 'auto_in_worktree',
    external_thread_id TEXT,
    status TEXT NOT NULL DEFAULT 'starting',
    parent_session_id TEXT,
    handoff_summary TEXT,
    token_usage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ended_at TIMESTAMPTZ
  );`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_task_id ON sessions(task_id);`,
  `CREATE TABLE IF NOT EXISTS diff_comments (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    file_path TEXT NOT NULL,
    line_number INTEGER NOT NULL,
    side TEXT NOT NULL DEFAULT 'new',
    body TEXT NOT NULL,
    sent_to_agent BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_diff_comments_task_id ON diff_comments(task_id);`,
  `CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    session_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    file_path TEXT,
    mime_type TEXT,
    content_text TEXT,
    meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_artifacts_task_id ON artifacts(task_id);`,
  `CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    harness TEXT NOT NULL,
    rpc_request_id TEXT NOT NULL,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    command_text TEXT,
    file_path TEXT,
    raw_input_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'pending',
    decision_note TEXT,
    requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ
  );`,
  `CREATE INDEX IF NOT EXISTS idx_approvals_task_id ON approvals(task_id);`,
  `CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);`,
  `CREATE TABLE IF NOT EXISTS push_subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    user_agent TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_push_subs_user_id ON push_subscriptions(user_id);`,
  `CREATE TABLE IF NOT EXISTS model_catalogs (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    harness TEXT NOT NULL,
    models_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_model_catalogs_host_harness ON model_catalogs(host_id, harness);`,
  `CREATE TABLE IF NOT EXISTS model_groups (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    members_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE TABLE IF NOT EXISTS quota_states (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    harness TEXT NOT NULL,
    model_key TEXT NOT NULL,
    used_percent DOUBLE PRECISION,
    status TEXT NOT NULL DEFAULT 'unknown',
    reset_at TIMESTAMPTZ,
    source TEXT NOT NULL DEFAULT 'passive',
    detail_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_quota_states_host_harness_model ON quota_states(host_id, harness, model_key);`,
  `CREATE TABLE IF NOT EXISTS executor_switches (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    from_session_id TEXT,
    to_session_id TEXT,
    from_harness TEXT NOT NULL,
    to_harness TEXT NOT NULL,
    reason TEXT NOT NULL,
    handoff_markdown TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_executor_switches_task_id ON executor_switches(task_id);`,
  `CREATE TABLE IF NOT EXISTS external_sessions (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    harness TEXT NOT NULL,
    external_id TEXT NOT NULL,
    title TEXT NOT NULL,
    cwd TEXT,
    updated_at_ext TIMESTAMPTZ NOT NULL,
    active_writing BOOLEAN NOT NULL DEFAULT FALSE,
    summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `ALTER TABLE external_sessions ADD COLUMN IF NOT EXISTS harvest_attempt_at TIMESTAMPTZ;`,
  `ALTER TABLE external_sessions ADD COLUMN IF NOT EXISTS harvested_at_ext TIMESTAMPTZ;`,
  `CREATE INDEX IF NOT EXISTS idx_external_sessions_harvest_queue
    ON external_sessions(host_id, harvest_attempt_at NULLS FIRST, updated_at_ext, id)
    WHERE harvested_at_ext IS DISTINCT FROM updated_at_ext;`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_external_sessions_host_harness_ext ON external_sessions(host_id, harness, external_id);`,
  // M2 Schema Migrations (idempotent for existing DBs)
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS github_repo TEXT;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual';`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS source_ref_json JSONB NOT NULL DEFAULT '{}'::jsonb;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS pr_url TEXT;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS pr_number INTEGER;`,
  // M3 Schema Migrations & Tables
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS auto_switch_enabled BOOLEAN NOT NULL DEFAULT FALSE;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS safe_return_enabled BOOLEAN NOT NULL DEFAULT FALSE;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS original_harness TEXT;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS original_model TEXT;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS image_budget_limit INTEGER;`,
  `CREATE TABLE IF NOT EXISTS workflows (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_builtin BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE TABLE IF NOT EXISTS workflow_runs (
    id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE RESTRICT,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'running',
    current_step_index INTEGER NOT NULL DEFAULT 0,
    loop_count INTEGER NOT NULL DEFAULT 0,
    auto_switch_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ended_at TIMESTAMPTZ
  );`,
  `DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'workflow_runs'::regclass
      AND conname = 'workflow_runs_workflow_id_fkey' AND confdeltype = 'c') THEN
      ALTER TABLE workflow_runs DROP CONSTRAINT workflow_runs_workflow_id_fkey,
        ADD CONSTRAINT workflow_runs_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES workflows(id) ON DELETE RESTRICT;
    END IF;
  END $$;`,
  `CREATE INDEX IF NOT EXISTS idx_workflow_runs_task_id ON workflow_runs(task_id);`,
  `CREATE TABLE IF NOT EXISTS step_runs (
    id TEXT PRIMARY KEY,
    workflow_run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
    step_index INTEGER NOT NULL,
    step_name TEXT NOT NULL,
    session_id TEXT,
    harness TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'running',
    iteration INTEGER NOT NULL DEFAULT 1,
    output_artifact_path TEXT,
    verdict TEXT,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ended_at TIMESTAMPTZ
  );`,
  `CREATE INDEX IF NOT EXISTS idx_step_runs_workflow_run_id ON step_runs(workflow_run_id);`,
  `CREATE TABLE IF NOT EXISTS automations (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    cron_expr TEXT NOT NULL,
    timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    mode TEXT NOT NULL DEFAULT 'task',
    workflow_id TEXT,
    prompt TEXT NOT NULL DEFAULT '',
    harness TEXT NOT NULL DEFAULT 'codex',
    model TEXT NOT NULL DEFAULT 'gpt-6.2-sol',
    effort TEXT NOT NULL DEFAULT 'high',
    offline_policy TEXT NOT NULL DEFAULT 'queue',
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    last_run_at TIMESTAMPTZ,
    next_run_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_automations_project_id ON automations(project_id);`,
  `CREATE TABLE IF NOT EXISTS automation_runs (
    id TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
    task_id TEXT,
    status TEXT NOT NULL,
    note TEXT,
    triggered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_automation_runs_automation_id ON automation_runs(automation_id);`,
  // M4 Schema Migrations & Tables
  `ALTER TABLE hosts ADD COLUMN IF NOT EXISTS max_concurrent_tasks INTEGER;`,
  `ALTER TABLE hosts ADD COLUMN IF NOT EXISTS stopped_at TIMESTAMPTZ;`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS max_concurrent_tasks INTEGER;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS parent_task_id TEXT;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS role TEXT;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS team_template_id TEXT;`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS role TEXT;`,
  `ALTER TABLE step_runs ADD COLUMN IF NOT EXISTS role TEXT;`,
  `CREATE TABLE IF NOT EXISTS team_templates (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    roles_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE TABLE IF NOT EXISTS task_plans (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending_review',
    steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    feedback_note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_task_plans_task_id ON task_plans(task_id);`,
  `CREATE TABLE IF NOT EXISTS supervisor_notes (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    session_id TEXT,
    action TEXT NOT NULL,
    summary TEXT NOT NULL,
    target_role TEXT,
    requires_confirmation BOOLEAN NOT NULL DEFAULT FALSE,
    confirmed BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_supervisor_notes_task_id ON supervisor_notes(task_id);`,
  // v3 M1 Thread Lifecycle & Unified Provenance Migrations (idempotent)
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS lifecycle_state TEXT NOT NULL DEFAULT 'active';`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS pin_order INTEGER;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS last_visited_at TIMESTAMPTZ;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS origin_kind TEXT NOT NULL DEFAULT 'managed';`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS origin_external_id TEXT;`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_lifecycle_state ON tasks(lifecycle_state);`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_origin_ext ON tasks(host_id, harness, origin_external_id);`,
  // v3 M3 Delta Handoff Watermark, Persistent Thread Queue & Dynamic Skills Catalog
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_event_seq INTEGER;`,
  `CREATE TABLE IF NOT EXISTS thread_queue_items (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    prompt TEXT NOT NULL,
    attachments_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    chips_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'queued',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_thread_queue_task_pos ON thread_queue_items(task_id, status, position);`,
  `CREATE TABLE IF NOT EXISTS host_skills_catalog (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    scope_key TEXT NOT NULL DEFAULT '__global__',
    project_id TEXT,
    harness TEXT NOT NULL DEFAULT 'all',
    items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_host_skills_scope_harness ON host_skills_catalog(host_id, scope_key, harness);`,
  // v3 M4 Multi-line Diff Comments & Hidden-Ref Turn Checkpoints
  `ALTER TABLE diff_comments ADD COLUMN IF NOT EXISTS end_line INTEGER;`,
  `ALTER TABLE diff_comments ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;`,
  `CREATE TABLE IF NOT EXISTS thread_checkpoints (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    session_id TEXT,
    turn_seq INTEGER NOT NULL,
    ref_name TEXT NOT NULL,
    base_commit TEXT NOT NULL DEFAULT '',
    tree_sha TEXT NOT NULL DEFAULT '',
    authored_files_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    additions INTEGER NOT NULL DEFAULT 0,
    deletions INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ready',
    label TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_thread_checkpoints_task_turn ON thread_checkpoints(task_id, turn_seq);`,
  `CREATE INDEX IF NOT EXISTS idx_thread_checkpoints_task_id ON thread_checkpoints(task_id);`,
  // v3 M5 Custom Model Channels (BYOK / Non-IDE Subscriptions)
  `CREATE TABLE IF NOT EXISTS model_channels (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    wire_protocol TEXT NOT NULL,
    carrier_harness TEXT NOT NULL,
    auth_mode TEXT NOT NULL DEFAULT 'bearer',
    base_url TEXT NOT NULL,
    api_key_enc TEXT,
    api_key_masked TEXT NOT NULL DEFAULT '',
    custom_headers_enc TEXT,
    custom_header_keys_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    models_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    slot_mapping_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    budget_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    max_output_tokens INTEGER,
    sort_order INTEGER NOT NULL DEFAULT 0,
    last_probed_at TIMESTAMPTZ,
    last_probe_ok BOOLEAN,
    last_probe_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS channel_id TEXT;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS original_channel_id TEXT;`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS channel_id TEXT;`,
  `ALTER TABLE step_runs ADD COLUMN IF NOT EXISTS channel_id TEXT;`,
  `ALTER TABLE automations ADD COLUMN IF NOT EXISTS channel_id TEXT;`,
  `ALTER TABLE automations ADD COLUMN IF NOT EXISTS target_task_id TEXT;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS watchdog_enabled BOOLEAN NOT NULL DEFAULT FALSE;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS goal_json JSONB;`,
  `ALTER TABLE automations ADD COLUMN IF NOT EXISTS run_at TIMESTAMPTZ;`,
  `ALTER TABLE automations ADD COLUMN IF NOT EXISTS max_runs INTEGER;`,
  `ALTER TABLE automations ADD COLUMN IF NOT EXISTS run_count INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE executor_switches ADD COLUMN IF NOT EXISTS from_channel_id TEXT;`,
  `ALTER TABLE executor_switches ADD COLUMN IF NOT EXISTS to_channel_id TEXT;`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_channel_id ON sessions(channel_id);`,
  // Cross-harness lossless thread anchors, staged standby switch & collaboration mode continuity
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS harness_anchors_json JSONB NOT NULL DEFAULT '{}'::jsonb;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS staged_switch_json JSONB;`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS collaboration_mode TEXT NOT NULL DEFAULT 'default';`,
  // Cross-session mailbox, handoff acceptance contracts & commit-push-deploy disposal
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS deploy_command TEXT;`,
  `ALTER TABLE thread_queue_items ADD COLUMN IF NOT EXISTS meta_json JSONB NOT NULL DEFAULT '{}'::jsonb;`,
  `CREATE TABLE IF NOT EXISTS session_messages (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    from_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    from_session_id TEXT,
    to_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    to_session_id TEXT,
    contract_id TEXT,
    correlation_id TEXT NOT NULL,
    round_no INTEGER NOT NULL DEFAULT 1,
    kind TEXT NOT NULL DEFAULT 'message',
    body TEXT NOT NULL,
    context_envelope_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    delivery_status TEXT NOT NULL DEFAULT 'queued',
    queue_item_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    delivered_at TIMESTAMPTZ
  );`,
  `CREATE INDEX IF NOT EXISTS idx_session_messages_to_task_id ON session_messages(to_task_id);`,
  `CREATE INDEX IF NOT EXISTS idx_session_messages_from_task_id ON session_messages(from_task_id);`,
  `CREATE INDEX IF NOT EXISTS idx_session_messages_correlation_id ON session_messages(correlation_id);`,
  `CREATE TABLE IF NOT EXISTS task_handoff_contracts (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    reviewer_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    correlation_id TEXT NOT NULL,
    trigger_mode TEXT NOT NULL DEFAULT 'on_turn_settle',
    criteria TEXT NOT NULL DEFAULT '',
    disposal_policy TEXT NOT NULL DEFAULT 'merge_push_deploy',
    deploy_command TEXT,
    rework_policy TEXT NOT NULL DEFAULT 'auto_return',
    max_rounds INTEGER NOT NULL DEFAULT 5,
    current_round INTEGER NOT NULL DEFAULT 0,
    auto_created_reviewer BOOLEAN NOT NULL DEFAULT FALSE,
    status TEXT NOT NULL DEFAULT 'armed',
    last_summary TEXT,
    verdict_summary TEXT,
    findings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    disposal_result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    pending_approval_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_handoff_contracts_source_task ON task_handoff_contracts(source_task_id);`,
  `CREATE INDEX IF NOT EXISTS idx_handoff_contracts_reviewer_task ON task_handoff_contracts(reviewer_task_id);`,
  `CREATE INDEX IF NOT EXISTS idx_handoff_contracts_status ON task_handoff_contracts(status);`,
  `CREATE TABLE IF NOT EXISTS token_usage_ledger (
    id TEXT PRIMARY KEY,
    source_key TEXT NOT NULL UNIQUE,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
    session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    harness TEXT NOT NULL,
    channel_id TEXT,
    billing_kind TEXT NOT NULL DEFAULT 'subscription',
    model TEXT NOT NULL DEFAULT '',
    effort TEXT NOT NULL DEFAULT '',
    session_role TEXT NOT NULL DEFAULT 'primary',
    orchestration_source TEXT NOT NULL DEFAULT 'manual',
    uncached_input_tokens BIGINT NOT NULL DEFAULT 0,
    cache_write_tokens BIGINT NOT NULL DEFAULT 0,
    cache_read_tokens BIGINT NOT NULL DEFAULT 0,
    output_tokens BIGINT NOT NULL DEFAULT 0,
    reasoning_tokens BIGINT NOT NULL DEFAULT 0,
    total_tokens BIGINT NOT NULL DEFAULT 0,
    context_used_tokens BIGINT,
    context_window_tokens BIGINT,
    actual_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
    equivalent_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
    is_estimated BOOLEAN NOT NULL DEFAULT FALSE,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `ALTER TABLE token_usage_ledger ALTER COLUMN uncached_input_tokens TYPE BIGINT;`,
  `ALTER TABLE token_usage_ledger ALTER COLUMN cache_write_tokens TYPE BIGINT;`,
  `ALTER TABLE token_usage_ledger ALTER COLUMN cache_read_tokens TYPE BIGINT;`,
  `ALTER TABLE token_usage_ledger ALTER COLUMN output_tokens TYPE BIGINT;`,
  `ALTER TABLE token_usage_ledger ALTER COLUMN reasoning_tokens TYPE BIGINT;`,
  `ALTER TABLE token_usage_ledger ALTER COLUMN total_tokens TYPE BIGINT;`,
  `ALTER TABLE token_usage_ledger ALTER COLUMN context_used_tokens TYPE BIGINT;`,
  `ALTER TABLE token_usage_ledger ALTER COLUMN context_window_tokens TYPE BIGINT;`,
  `CREATE INDEX IF NOT EXISTS idx_tul_recorded_at ON token_usage_ledger(recorded_at);`,
  `CREATE INDEX IF NOT EXISTS idx_tul_task_id ON token_usage_ledger(task_id);`,
  `CREATE INDEX IF NOT EXISTS idx_tul_session_id ON token_usage_ledger(session_id);`,
  `CREATE INDEX IF NOT EXISTS idx_tul_project_id ON token_usage_ledger(project_id);`,
  `CREATE INDEX IF NOT EXISTS idx_tul_harness_model ON token_usage_ledger(harness, model);`,
  `CREATE TABLE IF NOT EXISTS model_pricing_overrides (
    id TEXT PRIMARY KEY,
    model_pattern TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL DEFAULT '',
    input_price_per_1m DOUBLE PRECISION NOT NULL DEFAULT 0,
    cache_write_price_per_1m DOUBLE PRECISION NOT NULL DEFAULT 0,
    cache_read_price_per_1m DOUBLE PRECISION NOT NULL DEFAULT 0,
    output_price_per_1m DOUBLE PRECISION NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE TABLE IF NOT EXISTS subscription_plan_configs (
    id TEXT PRIMARY KEY,
    scope_key TEXT NOT NULL UNIQUE,
    host_id TEXT,
    harness TEXT NOT NULL,
    channel_id TEXT,
    plan_id TEXT NOT NULL,
    custom_5h_cost_usd DOUBLE PRECISION,
    custom_weekly_cost_usd DOUBLE PRECISION,
    custom_5h_tokens BIGINT,
    custom_weekly_tokens BIGINT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_host_events_task_created_seq ON host_events(task_id, created_at, seq);`,
  `CREATE INDEX IF NOT EXISTS idx_host_events_task_type_created_seq ON host_events(task_id, event_type, created_at, seq);`,
  `CREATE INDEX IF NOT EXISTS idx_host_events_session_type_seq ON host_events(session_id, event_type, seq DESC);`,
  // Institutional Learning & Self-Evolution Ledger (Two-Tier Global + Project Memory)
  `CREATE TABLE IF NOT EXISTS learning_items (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL DEFAULT 'project',
    scope_key TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'project_rule',
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    host_id TEXT REFERENCES hosts(id) ON DELETE CASCADE,
    source_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    source_session_id TEXT,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'proposed',
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    target_path TEXT NOT NULL,
    problem_summary TEXT NOT NULL DEFAULT '',
    root_cause TEXT NOT NULL DEFAULT '',
    fix_summary TEXT NOT NULL DEFAULT '',
    content_markdown TEXT NOT NULL DEFAULT '',
    confidence INTEGER NOT NULL DEFAULT 85,
    hit_count INTEGER NOT NULL DEFAULT 1,
    evidence_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    applied_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `ALTER TABLE learning_items ALTER COLUMN project_id DROP NOT NULL;`,
  `ALTER TABLE learning_items ALTER COLUMN host_id DROP NOT NULL;`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'project';`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS scope_key TEXT NOT NULL DEFAULT '';`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'project_rule';`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS confidence INTEGER NOT NULL DEFAULT 85;`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS hit_count INTEGER NOT NULL DEFAULT 1;`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS evidence_json JSONB NOT NULL DEFAULT '[]'::jsonb;`,
  `UPDATE learning_items SET scope_key = CASE WHEN scope = 'global' OR project_id IS NULL THEN '__global__' ELSE project_id END WHERE scope_key = '';`,
  `UPDATE learning_items SET category = 'project_skill' WHERE scope = 'project' AND kind = 'skill' AND category = 'project_rule';`,
  `CREATE INDEX IF NOT EXISTS idx_learning_items_project_status ON learning_items(project_id, status);`,
  `CREATE INDEX IF NOT EXISTS idx_learning_items_scope_status ON learning_items(scope, status);`,
  `DROP INDEX IF EXISTS uq_learning_items_project_kind_slug;`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_learning_items_scope_kind_slug ON learning_items(scope_key, kind, slug);`,
  `CREATE TABLE IF NOT EXISTS learning_episodes (
    id TEXT PRIMARY KEY,
    dedup_key TEXT NOT NULL,
    scope_hint TEXT NOT NULL DEFAULT 'project',
    category_hint TEXT NOT NULL DEFAULT 'project_rule',
    source_kind TEXT NOT NULL DEFAULT 'live_session',
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    host_id TEXT REFERENCES hosts(id) ON DELETE SET NULL,
    task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    session_id TEXT,
    cluster_key TEXT NOT NULL DEFAULT '',
    signal_type TEXT NOT NULL,
    signal_weight INTEGER NOT NULL DEFAULT 1,
    iteration_depth INTEGER NOT NULL DEFAULT 1,
    harness TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    user_excerpt TEXT NOT NULL DEFAULT '',
    arc_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'pending',
    learning_item_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    distilled_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_learning_episodes_dedup_key ON learning_episodes(dedup_key);`,
  `CREATE INDEX IF NOT EXISTS idx_learning_episodes_status_created ON learning_episodes(status, created_at DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_learning_episodes_cluster_key ON learning_episodes(cluster_key);`,
  `CREATE INDEX IF NOT EXISTS idx_learning_episodes_task_id ON learning_episodes(task_id);`,
  `CREATE TABLE IF NOT EXISTS self_evolution_config (
    id TEXT PRIMARY KEY,
    host_id TEXT REFERENCES hosts(id) ON DELETE SET NULL,
    harness TEXT NOT NULL DEFAULT 'codex',
    channel_id TEXT,
    model TEXT NOT NULL DEFAULT 'gpt-5.4',
    effort TEXT NOT NULL DEFAULT 'high',
    auto_refine_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    auto_inject_projects BOOLEAN NOT NULL DEFAULT TRUE,
    fallback_executors_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    auto_pool_fallback_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    last_refined_at TIMESTAMPTZ,
    last_refine_status TEXT,
    last_refine_note TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `ALTER TABLE self_evolution_config ADD COLUMN IF NOT EXISTS fallback_executors_json JSONB NOT NULL DEFAULT '[]'::jsonb;`,
  `ALTER TABLE self_evolution_config ADD COLUMN IF NOT EXISTS auto_pool_fallback_enabled BOOLEAN NOT NULL DEFAULT TRUE;`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS proposal_for_id TEXT;`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS proposal_base_revision_id TEXT;`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS current_revision_id TEXT;`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS injection_tier TEXT NOT NULL DEFAULT 'turn1_core';`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS trigger_globs_json JSONB NOT NULL DEFAULT '[]'::jsonb;`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS exposure_count INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS positive_outcome_count INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS negative_outcome_count INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS utility_score DOUBLE PRECISION NOT NULL DEFAULT 0.6;`,
  `ALTER TABLE learning_items ADD COLUMN IF NOT EXISTS declarative_check_json JSONB;`,
  `CREATE TABLE IF NOT EXISTS learning_revisions (
    id TEXT PRIMARY KEY,
    learning_item_id TEXT NOT NULL REFERENCES learning_items(id) ON DELETE CASCADE,
    parent_revision_id TEXT,
    version_no INTEGER NOT NULL DEFAULT 1,
    mutation_kind TEXT NOT NULL DEFAULT 'ai_create',
    title TEXT NOT NULL,
    fix_summary TEXT NOT NULL DEFAULT '',
    content_markdown TEXT NOT NULL DEFAULT '',
    declarative_check_json JSONB,
    gate_report_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by TEXT NOT NULL DEFAULT 'system',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `ALTER TABLE learning_revisions ADD COLUMN IF NOT EXISTS snapshot_meta_json JSONB;`,
  // Preserve legacy IDs and parent links while repairing duplicate version numbers once.
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = to_regclass('uq_learning_revisions_item_ver')) THEN
      LOCK TABLE learning_revisions IN SHARE ROW EXCLUSIVE MODE;
      WITH collisions AS (
        SELECT learning_item_id FROM learning_revisions GROUP BY learning_item_id, version_no HAVING count(*) > 1
      ), ordered AS (
        SELECT id, row_number() OVER (PARTITION BY learning_item_id ORDER BY version_no, created_at, id) AS n
        FROM learning_revisions WHERE learning_item_id IN (SELECT learning_item_id FROM collisions)
      )
      UPDATE learning_revisions r SET version_no = ordered.n FROM ordered WHERE r.id = ordered.id;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_learning_revisions_item_ver ON learning_revisions(learning_item_id, version_no);
    END IF;
  END $$;`,
  `CREATE TABLE IF NOT EXISTS learning_arc_credits (
    arc_key TEXT NOT NULL,
    learning_item_id TEXT NOT NULL REFERENCES learning_items(id) ON DELETE CASCADE
  );`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_learning_arc_credit ON learning_arc_credits(arc_key, learning_item_id);`,
  `INSERT INTO learning_arc_credits (arc_key, learning_item_id)
    SELECT e.dedup_key, i.id FROM learning_episodes e
    CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.learning_item_ids_json) = 'array'
      THEN e.learning_item_ids_json ELSE '[]'::jsonb END) AS link(id)
    JOIN learning_items i ON i.id = link.id
    WHERE e.status = 'distilled' ON CONFLICT DO NOTHING;`,
  `CREATE TABLE IF NOT EXISTS session_learning_attributions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    host_id TEXT REFERENCES hosts(id) ON DELETE SET NULL,
    harness TEXT NOT NULL DEFAULT '',
    channel_id TEXT,
    model TEXT NOT NULL DEFAULT '',
    effort TEXT NOT NULL DEFAULT '',
    task_domain TEXT NOT NULL DEFAULT 'general',
    injected_learning_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    invoked_skills_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    steer_count INTEGER NOT NULL DEFAULT 0,
    rewind_count INTEGER NOT NULL DEFAULT 0,
    switch_away BOOLEAN NOT NULL DEFAULT FALSE,
    verified_pass BOOLEAN NOT NULL DEFAULT FALSE,
    settled_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_session_learning_attr_session ON session_learning_attributions(session_id);`,
  `CREATE INDEX IF NOT EXISTS idx_session_learning_attr_task ON session_learning_attributions(task_id);`,
  `CREATE TABLE IF NOT EXISTS harness_routing_priors (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    task_domain TEXT NOT NULL,
    harness TEXT NOT NULL,
    channel_id TEXT,
    channel_key TEXT NOT NULL DEFAULT 'native',
    channel_name TEXT,
    model TEXT NOT NULL,
    sample_count INTEGER NOT NULL DEFAULT 0,
    one_shot_count INTEGER NOT NULL DEFAULT 0,
    rescue_win_count INTEGER NOT NULL DEFAULT 0,
    switch_away_count INTEGER NOT NULL DEFAULT 0,
    one_shot_success_rate DOUBLE PRECISION NOT NULL DEFAULT 0,
    switch_in_win_rate DOUBLE PRECISION NOT NULL DEFAULT 0,
    switch_out_fail_rate DOUBLE PRECISION NOT NULL DEFAULT 0,
    avg_tokens_per_resolve BIGINT NOT NULL DEFAULT 0,
    composite_score DOUBLE PRECISION NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_harness_routing_prior ON harness_routing_priors(host_id, task_domain, harness, channel_key, model);`,
  `CREATE TABLE IF NOT EXISTS project_optimization_configs (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    host_id TEXT REFERENCES hosts(id) ON DELETE SET NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    resident_task_id TEXT,
    automation_id TEXT,
    cron_expr TEXT NOT NULL DEFAULT '0 */6 * * *',
    execution_mode TEXT NOT NULL DEFAULT 'isolated_worktree',
    disposal_policy TEXT NOT NULL DEFAULT 'auto_merge_low_risk',
    primary_executor_json JSONB,
    fallback_executors_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    auto_pool_fallback_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    verify_commands_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    invariants_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    hotspot_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    failure_blacklist_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    rotation_cursor INTEGER NOT NULL DEFAULT 0,
    last_synthesized_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE TABLE IF NOT EXISTS project_optimization_runs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    host_id TEXT REFERENCES hosts(id) ON DELETE SET NULL,
    candidate_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    session_id TEXT,
    audit_dimension TEXT NOT NULL,
    branch_name TEXT,
    worktree_path TEXT,
    harness TEXT NOT NULL DEFAULT '',
    channel_id TEXT,
    model TEXT NOT NULL DEFAULT '',
    used_fallback BOOLEAN NOT NULL DEFAULT FALSE,
    status TEXT NOT NULL DEFAULT 'running',
    disposal_policy TEXT NOT NULL DEFAULT 'auto_merge_low_risk',
    touched_files_count INTEGER NOT NULL DEFAULT 0,
    additions INTEGER NOT NULL DEFAULT 0,
    deletions INTEGER NOT NULL DEFAULT 0,
    gate_report_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    summary TEXT NOT NULL DEFAULT '',
    merged_commit_sha TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
  );`,
  `CREATE INDEX IF NOT EXISTS idx_proj_opt_runs_project_created ON project_optimization_runs(project_id, created_at DESC);`,
  `ALTER TABLE project_optimization_configs ADD COLUMN IF NOT EXISTS ui_disposal_policy TEXT NOT NULL DEFAULT 'review_card';`,
  `CREATE TABLE IF NOT EXISTS project_optimization_findings (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    canonical_repo_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    audit_dimension TEXT NOT NULL,
    surface TEXT NOT NULL DEFAULT 'boundary',
    disposal_track TEXT NOT NULL DEFAULT 'auto_fix',
    severity TEXT NOT NULL DEFAULT 'medium',
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    evidence TEXT NOT NULL DEFAULT '',
    file_paths_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'open',
    claimed_run_id TEXT,
    source_run_id TEXT,
    resolved_run_id TEXT,
    resolved_commit_sha TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_proj_opt_findings_proj_status ON project_optimization_findings(project_id, status, created_at DESC);`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_proj_opt_findings_repo_fp ON project_optimization_findings(canonical_repo_key, fingerprint);`,
  // Feature Tree & 6-Role Multi-Agent Self-Optimization Pipeline Migrations (idempotent)
  `ALTER TABLE project_optimization_configs ADD COLUMN IF NOT EXISTS pipeline_mode TEXT NOT NULL DEFAULT 'multi_agent_6role';`,
  `ALTER TABLE project_optimization_configs ADD COLUMN IF NOT EXISTS sync_remote_before_run BOOLEAN NOT NULL DEFAULT TRUE;`,
  `ALTER TABLE project_optimization_configs ADD COLUMN IF NOT EXISTS role_executors_json JSONB NOT NULL DEFAULT '{}'::jsonb;`,
  `ALTER TABLE project_optimization_configs ADD COLUMN IF NOT EXISTS backlog_drain_state_json JSONB;`,
  `ALTER TABLE project_optimization_runs ADD COLUMN IF NOT EXISTS feature_node_key TEXT;`,
  `ALTER TABLE project_optimization_runs ADD COLUMN IF NOT EXISTS feature_node_title TEXT;`,
  `ALTER TABLE project_optimization_runs ADD COLUMN IF NOT EXISTS pipeline_stage TEXT NOT NULL DEFAULT 'scanning';`,
  `ALTER TABLE project_optimization_runs ADD COLUMN IF NOT EXISTS rework_round INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE project_optimization_runs ADD COLUMN IF NOT EXISTS stages_json JSONB NOT NULL DEFAULT '[]'::jsonb;`,
  `ALTER TABLE project_optimization_findings ADD COLUMN IF NOT EXISTS feature_node_key TEXT;`,
  `CREATE TABLE IF NOT EXISTS project_feature_nodes (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    canonical_repo_key TEXT NOT NULL,
    node_key TEXT NOT NULL,
    parent_node_key TEXT,
    depth INTEGER NOT NULL DEFAULT 2,
    domain_key TEXT NOT NULL,
    domain_title TEXT NOT NULL,
    domain_order INTEGER NOT NULL DEFAULT 0,
    node_order INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    source_kind TEXT NOT NULL DEFAULT 'builtin',
    default_track TEXT NOT NULL DEFAULT 'auto_fix',
    web_paths_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    cloud_paths_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    host_paths_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    test_suites_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    user_scenarios_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    micro_spec_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    health_status TEXT NOT NULL DEFAULT 'unscanned',
    health_score INTEGER NOT NULL DEFAULT 100,
    scan_count INTEGER NOT NULL DEFAULT 0,
    repair_count INTEGER NOT NULL DEFAULT 0,
    consec_patch_count INTEGER NOT NULL DEFAULT 0,
    consec_fail_count INTEGER NOT NULL DEFAULT 0,
    open_findings_count INTEGER NOT NULL DEFAULT 0,
    recent_error_signals INTEGER NOT NULL DEFAULT 0,
    cooldown_until TIMESTAMPTZ,
    last_scanned_at TIMESTAMPTZ,
    last_run_id TEXT,
    last_summary TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `ALTER TABLE project_feature_nodes ADD COLUMN IF NOT EXISTS parent_node_key TEXT;`,
  `ALTER TABLE project_feature_nodes ADD COLUMN IF NOT EXISTS depth INTEGER NOT NULL DEFAULT 2;`,
  `ALTER TABLE project_feature_nodes ADD COLUMN IF NOT EXISTS micro_spec_json JSONB NOT NULL DEFAULT '{}'::jsonb;`,
  `ALTER TABLE project_feature_nodes ADD COLUMN IF NOT EXISTS consec_fail_count INTEGER NOT NULL DEFAULT 0;`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_proj_feature_nodes_proj_key ON project_feature_nodes(project_id, node_key);`,
  `CREATE INDEX IF NOT EXISTS idx_proj_feature_nodes_repo ON project_feature_nodes(canonical_repo_key, domain_order, node_order);`,
  `CREATE INDEX IF NOT EXISTS idx_proj_feature_nodes_parent ON project_feature_nodes(project_id, parent_node_key, node_order);`,
  `CREATE TABLE IF NOT EXISTS feedback_reports (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    host_id TEXT REFERENCES hosts(id) ON DELETE SET NULL,
    kind TEXT NOT NULL DEFAULT 'bug',
    execution_mode TEXT NOT NULL DEFAULT 'self_optimize_pipeline',
    message TEXT NOT NULL,
    attachments_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    context_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'queued',
    delivery_note TEXT NOT NULL DEFAULT '',
    finding_id TEXT,
    optimization_run_id TEXT,
    resident_task_id TEXT,
    resident_session_id TEXT,
    resident_queue_item_id TEXT,
    pipeline_stage TEXT,
    stages_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    resolution_summary TEXT NOT NULL DEFAULT '',
    touched_files_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    additions INTEGER NOT NULL DEFAULT 0,
    deletions INTEGER NOT NULL DEFAULT 0,
    merged_commit_sha TEXT,
    last_error TEXT,
    actor TEXT NOT NULL DEFAULT 'owner',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
  );`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_reports_created ON feedback_reports(created_at DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_reports_status_created ON feedback_reports(status, created_at DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_reports_opt_run ON feedback_reports(optimization_run_id);`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS default_permission_level TEXT;`,
];

const PG_SAFE_QUERY_PATCHED = Symbol.for('cc-agent.pgSafeQueryPatched');

export function patchPgQueryable<T extends { query: (...args: unknown[]) => unknown }>(target: T): T {
  const rec = target as unknown as Record<PropertyKey, unknown>;
  if (rec[PG_SAFE_QUERY_PATCHED]) {
    return target;
  }
  const origQuery = target.query.bind(target);
  rec.query = (...args: unknown[]) => {
    // 1. Object config with embedded `.values` (e.g. `pool.query({ text, values })` or pg `Query` instance)
    if (args.length > 0 && args[0] && typeof args[0] === 'object') {
      const cfg = args[0] as { values?: unknown[] };
      if (Array.isArray(cfg.values)) {
        const cleaned = sanitizePgQueryParams(cfg.values);
        if (cleaned !== cfg.values) {
          const proto = Object.getPrototypeOf(cfg);
          if (proto === Object.prototype || proto === null) {
            args[0] = { ...cfg, values: cleaned };
          } else {
            cfg.values = cleaned;
          }
        }
      }
    }
    // 2. Positional params array — covers BOTH `query(sql, values)` AND Drizzle's
    //    2-argument `client.query(queryConfigObject, params)` where `args[0]` is a config object!
    if (args.length > 1 && Array.isArray(args[1])) {
      args[1] = sanitizePgQueryParams(args[1]);
    }
    return origQuery(...args);
  };
  rec[PG_SAFE_QUERY_PATCHED] = true;
  return target;
}

export function wrapPgPoolForSafeParams(pool: pg.Pool): pg.Pool {
  patchPgQueryable(pool as unknown as { query: (...args: unknown[]) => unknown });
  const origConnect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  (pool as unknown as Record<string, unknown>).connect = (...args: unknown[]) => {
    if (typeof args[0] === 'function') {
      const cb = args[0] as (
        err: Error | undefined,
        client: pg.PoolClient | undefined,
        done: (release?: unknown) => void,
      ) => void;
      return origConnect(
        (
          err: Error | undefined,
          client: pg.PoolClient | undefined,
          done: (release?: unknown) => void,
        ) => {
          if (client) {
            patchPgQueryable(client as unknown as { query: (...a: unknown[]) => unknown });
          }
          cb(err, client, done);
        },
      );
    }
    const res = origConnect(...args);
    if (res && typeof (res as Promise<pg.PoolClient>).then === 'function') {
      return (res as Promise<pg.PoolClient>).then((client) => {
        patchPgQueryable(client as unknown as { query: (...a: unknown[]) => unknown });
        return client;
      });
    }
    return res;
  };
  return pool;
}

function wrapPgliteForSafeParams(pglite: PGlite): PGlite {
  patchPgQueryable(pglite as unknown as { query: (...args: unknown[]) => unknown });
  const origTx = pglite.transaction.bind(pglite) as <T>(
    callback: (tx: unknown) => Promise<T>,
  ) => Promise<T>;
  (pglite as unknown as Record<string, unknown>).transaction = <T>(
    callback: (tx: unknown) => Promise<T>,
  ): Promise<T> => {
    return origTx((tx) => {
      if (tx && typeof tx === 'object' && typeof (tx as { query?: unknown }).query === 'function') {
        patchPgQueryable(tx as { query: (...args: unknown[]) => unknown });
      }
      return callback(tx);
    });
  };
  return pglite;
}

export async function createDb(databaseUrl = process.env.DATABASE_URL): Promise<DbHandle> {
  const url = (databaseUrl ?? '').trim();

  if (url.startsWith('postgres://') || url.startsWith('postgresql://')) {
    const pool = wrapPgPoolForSafeParams(new pg.Pool({ connectionString: url }));
    const db = drizzlePg(pool, { schema }) as unknown as AppDb;

    const executeRaw = async (sql: string): Promise<void> => {
      await pool.query(sql);
    };

    const ensureSchema = async (): Promise<void> => {
      for (const stmt of SCHEMA_STATEMENTS) {
        await pool.query(stmt);
      }
    };

    return {
      db,
      driver: 'pg',
      ensureSchema,
      executeRaw,
      close: async () => {
        await pool.end();
      },
    };
  }

  let pglite: PGlite;
  if (!url || url === 'memory://' || url === 'pglite://memory' || url === ':memory:') {
    pglite = new PGlite();
  } else {
    const dir = url.startsWith('pglite://') ? url.slice('pglite://'.length) : url;
    const resolved = path.resolve(dir);
    fs.mkdirSync(resolved, { recursive: true });
    pglite = new PGlite(resolved);
  }

  await pglite.waitReady;
  wrapPgliteForSafeParams(pglite);
  const db = drizzlePglite(pglite, { schema }) as unknown as AppDb;

  const executeRaw = async (sql: string): Promise<void> => {
    await pglite.exec(sql);
  };

  const ensureSchema = async (): Promise<void> => {
    for (const stmt of SCHEMA_STATEMENTS) {
      await pglite.exec(stmt);
    }
  };

  return {
    db,
    driver: 'pglite',
    ensureSchema,
    executeRaw,
    close: async () => {
      await pglite.close();
    },
  };
}

export { schema };
