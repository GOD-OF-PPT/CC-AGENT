import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { TaskGoalContract } from '../goals/types.js';

// ================= M0 Tables =================

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  username: text('username').notNull().unique(),
  displayName: text('display_name').notNull(),
  preferencesJson: jsonb('preferences_json').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const credentials = pgTable(
  'credentials',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(), // 'passkey' | 'totp' | 'recovery_codes'
    label: text('label').notNull(),
    credentialId: text('credential_id'),
    publicKey: text('public_key'),
    counter: bigint('counter', { mode: 'number' }).notNull().default(0),
    transportsJson: jsonb('transports_json').$type<string[]>().notNull().default([]),
    secretEnc: text('secret_enc'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_credentials_user_id').on(table.userId),
    uniqueIndex('uq_credentials_credential_id').on(table.credentialId),
  ],
);

export const authSessions = pgTable(
  'auth_sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    csrfToken: text('csrf_token').notNull(),
    userAgent: text('user_agent'),
    ip: text('ip'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_auth_sessions_user_id').on(table.userId)],
);

export const webauthnChallenges = pgTable('webauthn_challenges', {
  id: text('id').primaryKey(),
  challenge: text('challenge').notNull(),
  purpose: text('purpose').notNull(),
  userId: text('user_id'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const pairingCodes = pgTable('pairing_codes', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  labelHint: text('label_hint'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const hosts = pgTable('hosts', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  os: text('os').notNull(),
  arch: text('arch').notNull(),
  version: text('version').notNull(),
  tokenHash: text('token_hash').notNull(),
  online: boolean('online').notNull().default(false),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  lastAckSeq: bigint('last_ack_seq', { mode: 'number' }).notNull().default(0),
  metricsJson: jsonb('metrics_json').$type<Record<string, unknown>>().notNull().default({}),
  clisJson: jsonb('clis_json').$type<unknown[]>().notNull().default([]),
  cloneRoot: text('clone_root'),
  maxConcurrentTasks: integer('max_concurrent_tasks'),
  stoppedAt: timestamp('stopped_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const hostEvents = pgTable(
  'host_events',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id, { onDelete: 'cascade' }),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    sessionId: text('session_id'),
    taskId: text('task_id'),
    eventType: text('event_type').notNull(),
    payloadJson: jsonb('payload_json').$type<unknown>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_host_events_host_seq').on(table.hostId, table.seq),
    index('idx_host_events_session_id').on(table.sessionId),
    index('idx_host_events_session_type_seq').on(table.sessionId, table.eventType, table.seq),
    index('idx_host_events_task_id').on(table.taskId),
    index('idx_host_events_task_created_seq').on(table.taskId, table.createdAt, table.seq),
    index('idx_host_events_task_type_created_seq').on(
      table.taskId,
      table.eventType,
      table.createdAt,
      table.seq,
    ),
  ],
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: text('id').primaryKey(),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id'),
    detailJson: jsonb('detail_json').$type<Record<string, unknown>>().notNull().default({}),
    ip: text('ip'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_audit_logs_created_at').on(table.createdAt),
    index('idx_audit_logs_action').on(table.action),
  ],
);

// ================= M1 Tables =================

export const projects = pgTable(
  'projects',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    repoPath: text('repo_path').notNull(),
    githubRepo: text('github_repo'),
    defaultBranch: text('default_branch').notNull().default('main'),
    defaultPermissionLevel: text('default_permission_level'),
    safeCommandsJson: jsonb('safe_commands_json').$type<string[]>().notNull().default([]),
    deployCommand: text('deploy_command'),
    maxConcurrentTasks: integer('max_concurrent_tasks'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_projects_host_id').on(table.hostId)],
);

export interface WorkspaceFileDigestEntry {
  path: string;
  status: string;
  digest: string;
}

export interface WorkspaceSnapshotState {
  headSha: string;
  dirtyFiles: WorkspaceFileDigestEntry[];
  capturedAt?: string;
}

export interface HarnessThreadAnchor {
  externalThreadId: string;
  lastSeenEventId: string | null;
  lastSeenTimestamp: string;
  workspaceSnapshot?: WorkspaceSnapshotState;
  model?: string;
  effort?: string;
  bridgedMcps?: string[];
  bridgedSkills?: string[];
  updatedAt: string;
}

export interface PreparedHandoffRecord {
  source: 'explicit_skill' | 'auto_snapshot';
  markdown: string;
  path?: string;
  tempPath?: string;
  focusArgs?: string;
  fromHarness: string;
  atMessageEventId: string | null;
  capturedAt: string;
}

export interface StagedSwitchState {
  fromHarness: string;
  fromChannelId?: string | null;
  fromModel?: string;
  fromEffort?: string;
  targetHarness: string;
  targetChannelId: string | null;
  targetModel: string;
  targetEffort: string;
  collaborationMode: 'plan' | 'default';
  bridgeMcpNames: string[];
  bridgeSkillSlugs: string[];
  ruleFilesToAnchor?: string[];
  handoffSource?: 'explicit_skill' | 'auto_snapshot';
  handoffPath?: string;
  handoffTempPath?: string;
  wasPausedFromRunning?: boolean;
  forceFreshSession?: boolean;
  reason?: string;
  stagedAt: string;
}

export const tasks = pgTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    status: text('status').notNull().default('queued'),
    mode: text('mode').notNull().default('worktree'), // 'worktree' | 'main_dir'
    branchName: text('branch_name'),
    worktreePath: text('worktree_path'),
    baseBranch: text('base_branch').notNull().default('main'),
    harness: text('harness').notNull().default('codex'),
    channelId: text('channel_id'),
    model: text('model').notNull().default('gpt-6.2-sol'),
    effort: text('effort').notNull().default('xhigh'),
    permissionLevel: text('permission_level').notNull().default('auto_in_worktree'),
    queueOrder: integer('queue_order').notNull().default(0),
    queuedOffline: boolean('queued_offline').notNull().default(false),
    source: text('source').notNull().default('manual'),
    sourceRefJson: jsonb('source_ref_json').$type<Record<string, unknown>>().notNull().default({}),
    prUrl: text('pr_url'),
    prNumber: integer('pr_number'),
    autoSwitchEnabled: boolean('auto_switch_enabled').notNull().default(false),
    safeReturnEnabled: boolean('safe_return_enabled').notNull().default(false),
    watchdogEnabled: boolean('watchdog_enabled').notNull().default(false),
    goalJson: jsonb('goal_json').$type<TaskGoalContract | null>(),
    originalHarness: text('original_harness'),
    originalChannelId: text('original_channel_id'),
    originalModel: text('original_model'),
    imageBudgetLimit: integer('image_budget_limit'),
    parentTaskId: text('parent_task_id'),
    role: text('role'),
    teamTemplateId: text('team_template_id'),
    lifecycleState: text('lifecycle_state').notNull().default('active'), // 'active' | 'settled'
    pinnedAt: timestamp('pinned_at', { withTimezone: true }),
    pinOrder: integer('pin_order'),
    lastVisitedAt: timestamp('last_visited_at', { withTimezone: true }),
    originKind: text('origin_kind').notNull().default('managed'), // 'managed' | 'external_resumed'
    originExternalId: text('origin_external_id'),
    harnessAnchorsJson: jsonb('harness_anchors_json').$type<Record<string, HarnessThreadAnchor>>().notNull().default({}),
    stagedSwitchJson: jsonb('staged_switch_json').$type<StagedSwitchState | null>(),
    collaborationMode: text('collaboration_mode').notNull().default('default'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_tasks_project_id').on(table.projectId),
    index('idx_tasks_host_id').on(table.hostId),
    index('idx_tasks_status').on(table.status),
  ],
);

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id, { onDelete: 'cascade' }),
    harness: text('harness').notNull(),
    channelId: text('channel_id'),
    role: text('role'),
    model: text('model').notNull().default(''),
    effort: text('effort').notNull().default(''),
    permissionLevel: text('permission_level').notNull().default('auto_in_worktree'),
    externalThreadId: text('external_thread_id'),
    status: text('status').notNull().default('starting'),
    parentSessionId: text('parent_session_id'),
    handoffSummary: text('handoff_summary'),
    lastSeenEventSeq: integer('last_seen_event_seq'),
    tokenUsageJson: jsonb('token_usage_json').$type<Record<string, unknown>>().notNull().default({}),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (table) => [index('idx_sessions_task_id').on(table.taskId)],
);

export const diffComments = pgTable(
  'diff_comments',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    filePath: text('file_path').notNull(),
    lineNumber: integer('line_number').notNull(),
    endLine: integer('end_line'),
    side: text('side').notNull().default('new'),
    body: text('body').notNull(),
    sentToAgent: boolean('sent_to_agent').notNull().default(false),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_diff_comments_task_id').on(table.taskId)],
);

export const artifacts = pgTable(
  'artifacts',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    sessionId: text('session_id'),
    kind: text('kind').notNull(), // 'diff' | 'file' | 'image' | 'log' | 'handoff'
    title: text('title').notNull(),
    filePath: text('file_path'),
    mimeType: text('mime_type'),
    contentText: text('content_text'),
    metaJson: jsonb('meta_json').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_artifacts_task_id').on(table.taskId)],
);

export const approvals = pgTable(
  'approvals',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id, { onDelete: 'cascade' }),
    harness: text('harness').notNull(),
    rpcRequestId: text('rpc_request_id').notNull(),
    category: text('category').notNull(),
    title: text('title').notNull(),
    commandText: text('command_text'),
    filePath: text('file_path'),
    rawInputJson: jsonb('raw_input_json').$type<unknown>().notNull().default({}),
    status: text('status').notNull().default('pending'), // 'pending' | 'allowed' | 'denied'
    decisionNote: text('decision_note'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_approvals_task_id').on(table.taskId),
    index('idx_approvals_status').on(table.status),
  ],
);

export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull().unique(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_push_subs_user_id').on(table.userId)],
);

export const modelCatalogs = pgTable(
  'model_catalogs',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id, { onDelete: 'cascade' }),
    harness: text('harness').notNull(),
    modelsJson: jsonb('models_json').$type<unknown[]>().notNull().default([]),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('uq_model_catalogs_host_harness').on(table.hostId, table.harness)],
);

export const modelGroups = pgTable('model_groups', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  kind: text('kind').notNull(), // 'equivalence' | 'fallback_chain'
  membersJson: jsonb('members_json').$type<unknown[]>().notNull().default([]),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const quotaStates = pgTable(
  'quota_states',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id, { onDelete: 'cascade' }),
    harness: text('harness').notNull(),
    modelKey: text('model_key').notNull(),
    usedPercent: doublePrecision('used_percent'),
    status: text('status').notNull().default('unknown'),
    resetAt: timestamp('reset_at', { withTimezone: true }),
    source: text('source').notNull().default('passive'),
    detailJson: jsonb('detail_json').$type<Record<string, unknown>>().notNull().default({}),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_quota_states_host_harness_model').on(table.hostId, table.harness, table.modelKey),
  ],
);

export const executorSwitches = pgTable(
  'executor_switches',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    fromSessionId: text('from_session_id'),
    toSessionId: text('to_session_id'),
    fromHarness: text('from_harness').notNull(),
    toHarness: text('to_harness').notNull(),
    fromChannelId: text('from_channel_id'),
    toChannelId: text('to_channel_id'),
    reason: text('reason').notNull(),
    handoffMarkdown: text('handoff_markdown').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_executor_switches_task_id').on(table.taskId)],
);

export const externalSessions = pgTable(
  'external_sessions',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id, { onDelete: 'cascade' }),
    harness: text('harness').notNull(),
    externalId: text('external_id').notNull(),
    title: text('title').notNull(),
    cwd: text('cwd'),
    harvestAttemptAt: timestamp('harvest_attempt_at', { withTimezone: true }),
    harvestedAtExt: timestamp('harvested_at_ext', { withTimezone: true }),
    updatedAtExt: timestamp('updated_at_ext', { withTimezone: true }).notNull(),
    activeWriting: boolean('active_writing').notNull().default(false),
    summaryJson: jsonb('summary_json').$type<Record<string, unknown>>().notNull().default({}),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_external_sessions_harvest_queue')
      .on(table.hostId, table.harvestAttemptAt.asc().nullsFirst(), table.updatedAtExt, table.id)
      .where(sql`${table.harvestedAtExt} IS DISTINCT FROM ${table.updatedAtExt}`),
    uniqueIndex('uq_external_sessions_host_harness_ext').on(
      table.hostId,
      table.harness,
      table.externalId,
    ),
  ],
);

// ================= M3 Tables =================

export const workflows = pgTable('workflows', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  stepsJson: jsonb('steps_json').$type<unknown[]>().notNull().default([]),
  isBuiltin: boolean('is_builtin').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const workflowRuns = pgTable(
  'workflow_runs',
  {
    id: text('id').primaryKey(),
    workflowId: text('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'restrict' }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('running'),
    currentStepIndex: integer('current_step_index').notNull().default(0),
    loopCount: integer('loop_count').notNull().default(0),
    autoSwitchEnabled: boolean('auto_switch_enabled').notNull().default(false),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (table) => [index('idx_workflow_runs_task_id').on(table.taskId)],
);

export const stepRuns = pgTable(
  'step_runs',
  {
    id: text('id').primaryKey(),
    workflowRunId: text('workflow_run_id')
      .notNull()
      .references(() => workflowRuns.id, { onDelete: 'cascade' }),
    stepIndex: integer('step_index').notNull(),
    stepName: text('step_name').notNull(),
    sessionId: text('session_id'),
    harness: text('harness').notNull(),
    channelId: text('channel_id'),
    role: text('role'),
    model: text('model').notNull().default(''),
    status: text('status').notNull().default('running'),
    iteration: integer('iteration').notNull().default(1),
    outputArtifactPath: text('output_artifact_path'),
    verdict: text('verdict'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (table) => [index('idx_step_runs_workflow_run_id').on(table.workflowRunId)],
);

export const automations = pgTable(
  'automations',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    cronExpr: text('cron_expr').notNull(),
    timezone: text('timezone').notNull().default('Asia/Shanghai'),
    mode: text('mode').notNull().default('task'),
    workflowId: text('workflow_id'),
    targetTaskId: text('target_task_id'),
    prompt: text('prompt').notNull().default(''),
    harness: text('harness').notNull().default('codex'),
    channelId: text('channel_id'),
    model: text('model').notNull().default('gpt-6.2-sol'),
    effort: text('effort').notNull().default('high'),
    offlinePolicy: text('offline_policy').notNull().default('queue'),
    enabled: boolean('enabled').notNull().default(true),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    runAt: timestamp('run_at', { withTimezone: true }),
    maxRuns: integer('max_runs'),
    runCount: integer('run_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_automations_project_id').on(table.projectId)],
);

export const automationRuns = pgTable(
  'automation_runs',
  {
    id: text('id').primaryKey(),
    automationId: text('automation_id')
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
    taskId: text('task_id'),
    status: text('status').notNull(),
    note: text('note'),
    triggeredAt: timestamp('triggered_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_automation_runs_automation_id').on(table.automationId)],
);

// ================= M4 Tables =================

export const teamTemplates = pgTable('team_templates', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  rolesJson: jsonb('roles_json').$type<unknown[]>().notNull().default([]),
  isDefault: boolean('is_default').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const taskPlans = pgTable(
  'task_plans',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .unique()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('pending_review'), // 'pending_review' | 'approved' | 'rejected'
    stepsJson: jsonb('steps_json').$type<unknown[]>().notNull().default([]),
    feedbackNote: text('feedback_note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_task_plans_task_id').on(table.taskId)],
);

export const supervisorNotes = pgTable(
  'supervisor_notes',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    sessionId: text('session_id'),
    action: text('action').notNull(), // 'post_note' | 'request_changes' | 'pause_task' | 'escalate' | 'approve_milestone'
    summary: text('summary').notNull(),
    targetRole: text('target_role'),
    requiresConfirmation: boolean('requires_confirmation').notNull().default(false),
    confirmed: boolean('confirmed').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_supervisor_notes_task_id').on(table.taskId)],
);

export const threadQueueItems = pgTable(
  'thread_queue_items',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    prompt: text('prompt').notNull(),
    attachmentsJson: jsonb('attachments_json').$type<unknown[]>().notNull().default([]),
    chipsJson: jsonb('chips_json').$type<unknown[]>().notNull().default([]),
    metaJson: jsonb('meta_json').$type<Record<string, unknown>>().notNull().default({}),
    status: text('status').notNull().default('queued'), // 'queued' | 'paused' | 'promoted' | 'dispatched' | 'cancelled'
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_thread_queue_task_pos').on(table.taskId, table.status, table.position)],
);

export const hostSkillsCatalog = pgTable(
  'host_skills_catalog',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id, { onDelete: 'cascade' }),
    scopeKey: text('scope_key').notNull().default('__global__'),
    projectId: text('project_id'),
    harness: text('harness').notNull().default('all'),
    itemsJson: jsonb('items_json').$type<unknown[]>().notNull().default([]),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_host_skills_scope_harness').on(table.hostId, table.scopeKey, table.harness),
  ],
);

export const threadCheckpoints = pgTable(
  'thread_checkpoints',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    sessionId: text('session_id'),
    turnSeq: integer('turn_seq').notNull(),
    refName: text('ref_name').notNull(),
    baseCommit: text('base_commit').notNull().default(''),
    treeSha: text('tree_sha').notNull().default(''),
    authoredFilesJson: jsonb('authored_files_json').$type<string[]>().notNull().default([]),
    additions: integer('additions').notNull().default(0),
    deletions: integer('deletions').notNull().default(0),
    status: text('status').notNull().default('ready'),
    label: text('label').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_thread_checkpoints_task_turn').on(table.taskId, table.turnSeq),
    index('idx_thread_checkpoints_task_id').on(table.taskId),
  ],
);

export interface ChannelModelDef {
  id: string;
  displayName?: string;
  efforts?: string[];
  defaultEffort?: string;
  supportsImageInput?: boolean;
  contextWindowTokens?: number;
  inputPricePer1M?: number;
  outputPricePer1M?: number;
  isDefault?: boolean;
}

export interface ChannelSlotMappingDef {
  defaultModel?: string;
  opusModel?: string;
  sonnetModel?: string;
  haikuModel?: string;
  smallFastModel?: string;
}

export interface ChannelBudgetDef {
  period?: 'daily' | 'weekly' | 'monthly' | 'total';
  maxTokens?: number | null;
  maxCostUsd?: number | null;
  warnAtPercent?: number;
  autoSwitchOnExceed?: boolean;
}

export const modelChannels = pgTable('model_channels', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  wireProtocol: text('wire_protocol').notNull(), // 'auto' | 'anthropic_messages' | 'openai_responses' | 'openai_chat_completions'
  carrierHarness: text('carrier_harness').notNull(), // 'claude' | 'codex' | 'droid'
  authMode: text('auth_mode').notNull().default('bearer'), // 'bearer' | 'x_api_key' | 'none'
  baseUrl: text('base_url').notNull(),
  apiKeyEnc: text('api_key_enc'),
  apiKeyMasked: text('api_key_masked').notNull().default(''),
  customHeadersEnc: text('custom_headers_enc'),
  customHeaderKeysJson: jsonb('custom_header_keys_json').$type<string[]>().notNull().default([]),
  modelsJson: jsonb('models_json').$type<ChannelModelDef[]>().notNull().default([]),
  slotMappingJson: jsonb('slot_mapping_json').$type<ChannelSlotMappingDef>().notNull().default({}),
  budgetJson: jsonb('budget_json').$type<ChannelBudgetDef>().notNull().default({}),
  maxOutputTokens: integer('max_output_tokens'),
  sortOrder: integer('sort_order').notNull().default(0),
  lastProbedAt: timestamp('last_probed_at', { withTimezone: true }),
  lastProbeOk: boolean('last_probe_ok'),
  lastProbeError: text('last_probe_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export interface CrossSessionMessageMeta {
  messageId: string;
  contractId?: string | null;
  correlationId: string;
  roundNo: number;
  maxRounds?: number;
  kind:
    | 'message'
    | 'acceptance_request'
    | 'verdict_approved'
    | 'verdict_changes_requested'
    | 'verdict_escalated';
  fromTaskId?: string | null;
  fromTitle?: string | null;
  fromHarness?: string | null;
  toTaskId: string;
  toTitle?: string | null;
  disposalPolicy?: string | null;
  disposalResult?: Record<string, unknown> | null;
}

export const sessionMessages = pgTable(
  'session_messages',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id, { onDelete: 'cascade' }),
    fromTaskId: text('from_task_id').references(() => tasks.id, { onDelete: 'set null' }),
    fromSessionId: text('from_session_id'),
    toTaskId: text('to_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    toSessionId: text('to_session_id'),
    contractId: text('contract_id'),
    correlationId: text('correlation_id').notNull(),
    roundNo: integer('round_no').notNull().default(1),
    kind: text('kind').notNull().default('message'),
    body: text('body').notNull(),
    contextEnvelopeJson: jsonb('context_envelope_json').$type<Record<string, unknown>>().notNull().default({}),
    deliveryStatus: text('delivery_status').notNull().default('queued'), // 'queued' | 'delivered' | 'cancelled' | 'failed'
    queueItemId: text('queue_item_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_session_messages_to_task_id').on(table.toTaskId),
    index('idx_session_messages_from_task_id').on(table.fromTaskId),
    index('idx_session_messages_correlation_id').on(table.correlationId),
  ],
);

export const taskHandoffContracts = pgTable(
  'task_handoff_contracts',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id, { onDelete: 'cascade' }),
    sourceTaskId: text('source_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    reviewerTaskId: text('reviewer_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    correlationId: text('correlation_id').notNull(),
    triggerMode: text('trigger_mode').notNull().default('on_turn_settle'), // 'on_turn_settle' | 'immediate'
    criteria: text('criteria').notNull().default(''),
    disposalPolicy: text('disposal_policy').notNull().default('merge_push_deploy'), // 'merge_push_deploy' | 'merge_and_push' | 'merge' | 'commit' | 'create_pr' | 'require_human_approval' | 'report_only'
    deployCommand: text('deploy_command'),
    reworkPolicy: text('rework_policy').notNull().default('auto_return'), // 'auto_return' | 'notify_human'
    maxRounds: integer('max_rounds').notNull().default(5),
    currentRound: integer('current_round').notNull().default(0),
    autoCreatedReviewer: boolean('auto_created_reviewer').notNull().default(false),
    status: text('status').notNull().default('armed'), // 'armed' | 'in_review' | 'changes_requested' | 'approved' | 'disposed' | 'escalated' | 'cancelled'
    lastSummary: text('last_summary'),
    verdictSummary: text('verdict_summary'),
    findingsJson: jsonb('findings_json').$type<unknown[]>().notNull().default([]),
    disposalResultJson: jsonb('disposal_result_json').$type<Record<string, unknown>>().notNull().default({}),
    pendingApprovalId: text('pending_approval_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_handoff_contracts_source_task').on(table.sourceTaskId),
    index('idx_handoff_contracts_reviewer_task').on(table.reviewerTaskId),
    index('idx_handoff_contracts_status').on(table.status),
  ],
);

// ================= Multi-Dimensional Token Usage Analytics Tables =================

export const tokenUsageLedger = pgTable(
  'token_usage_ledger',
  {
    id: text('id').primaryKey(),
    sourceKey: text('source_key').notNull().unique(),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id, { onDelete: 'cascade' }),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'set null' }),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => sessions.id, { onDelete: 'cascade' }),
    harness: text('harness').notNull(),
    channelId: text('channel_id'),
    billingKind: text('billing_kind').notNull().default('subscription'), // 'subscription' | 'byok_api'
    model: text('model').notNull().default(''),
    effort: text('effort').notNull().default(''),
    sessionRole: text('session_role').notNull().default('primary'),
    orchestrationSource: text('orchestration_source').notNull().default('manual'),
    uncachedInputTokens: bigint('uncached_input_tokens', { mode: 'number' }).notNull().default(0),
    cacheWriteTokens: bigint('cache_write_tokens', { mode: 'number' }).notNull().default(0),
    cacheReadTokens: bigint('cache_read_tokens', { mode: 'number' }).notNull().default(0),
    outputTokens: bigint('output_tokens', { mode: 'number' }).notNull().default(0),
    reasoningTokens: bigint('reasoning_tokens', { mode: 'number' }).notNull().default(0),
    totalTokens: bigint('total_tokens', { mode: 'number' }).notNull().default(0),
    contextUsedTokens: bigint('context_used_tokens', { mode: 'number' }),
    contextWindowTokens: bigint('context_window_tokens', { mode: 'number' }),
    actualCostUsd: doublePrecision('actual_cost_usd').notNull().default(0),
    equivalentCostUsd: doublePrecision('equivalent_cost_usd').notNull().default(0),
    isEstimated: boolean('is_estimated').notNull().default(false),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_tul_recorded_at').on(table.recordedAt),
    index('idx_tul_task_id').on(table.taskId),
    index('idx_tul_session_id').on(table.sessionId),
    index('idx_tul_project_id').on(table.projectId),
    index('idx_tul_harness_model').on(table.harness, table.model),
  ],
);

export const modelPricingOverrides = pgTable('model_pricing_overrides', {
  id: text('id').primaryKey(),
  modelPattern: text('model_pattern').notNull().unique(),
  displayName: text('display_name').notNull().default(''),
  inputPricePer1M: doublePrecision('input_price_per_1m').notNull().default(0),
  cacheWritePricePer1M: doublePrecision('cache_write_price_per_1m').notNull().default(0),
  cacheReadPricePer1M: doublePrecision('cache_read_price_per_1m').notNull().default(0),
  outputPricePer1M: doublePrecision('output_price_per_1m').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const subscriptionPlanConfigs = pgTable('subscription_plan_configs', {
  id: text('id').primaryKey(),
  scopeKey: text('scope_key').notNull().unique(),
  hostId: text('host_id'),
  harness: text('harness').notNull(),
  channelId: text('channel_id'),
  planId: text('plan_id').notNull(),
  custom5hCostUsd: doublePrecision('custom_5h_cost_usd'),
  customWeeklyCostUsd: doublePrecision('custom_weekly_cost_usd'),
  custom5hTokens: bigint('custom_5h_tokens', { mode: 'number' }),
  customWeeklyTokens: bigint('custom_weekly_tokens', { mode: 'number' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ================= Institutional Learning & Self-Evolution Tables =================

export const learningItems = pgTable(
  'learning_items',
  {
    id: text('id').primaryKey(),
    scope: text('scope').notNull().default('project'), // 'global' | 'project'
    scopeKey: text('scope_key').notNull().default(''), // '__global__' | project_id
    category: text('category').notNull().default('project_rule'), // 'persona_style' | 'defect_guardrail' | 'portable_skill' | 'project_rule' | 'project_skill'
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    hostId: text('host_id').references(() => hosts.id, { onDelete: 'cascade' }),
    sourceTaskId: text('source_task_id').references(() => tasks.id, { onDelete: 'set null' }),
    sourceSessionId: text('source_session_id'),
    kind: text('kind').notNull(), // 'rule' | 'skill'
    status: text('status').notNull().default('proposed'), // 'proposed' | 'applied' | 'archived'
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    targetPath: text('target_path').notNull(),
    problemSummary: text('problem_summary').notNull().default(''),
    rootCause: text('root_cause').notNull().default(''),
    fixSummary: text('fix_summary').notNull().default(''),
    contentMarkdown: text('content_markdown').notNull().default(''),
    confidence: integer('confidence').notNull().default(85),
    hitCount: integer('hit_count').notNull().default(1),
    evidenceJson: jsonb('evidence_json').$type<unknown[]>().notNull().default([]),
    proposalForId: text('proposal_for_id'),
    proposalBaseRevisionId: text('proposal_base_revision_id'),
    currentRevisionId: text('current_revision_id'),
    injectionTier: text('injection_tier').notNull().default('turn1_core'), // 'turn1_core' | 'domain_triggered' | 'on_demand_skill'
    triggerGlobsJson: jsonb('trigger_globs_json').$type<string[]>().notNull().default([]),
    exposureCount: integer('exposure_count').notNull().default(0),
    positiveOutcomeCount: integer('positive_outcome_count').notNull().default(0),
    negativeOutcomeCount: integer('negative_outcome_count').notNull().default(0),
    utilityScore: doublePrecision('utility_score').notNull().default(0.6),
    declarativeCheckJson: jsonb('declarative_check_json').$type<Record<string, unknown> | null>(),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_learning_items_project_status').on(table.projectId, table.status),
    index('idx_learning_items_scope_status').on(table.scope, table.status),
    uniqueIndex('uq_learning_items_scope_kind_slug').on(table.scopeKey, table.kind, table.slug),
  ],
);

export const learningArcCredits = pgTable(
  'learning_arc_credits',
  {
    arcKey: text('arc_key').notNull(),
    learningItemId: text('learning_item_id').notNull().references(() => learningItems.id, { onDelete: 'cascade' }),
  },
  (table) => [uniqueIndex('uq_learning_arc_credit').on(table.arcKey, table.learningItemId)],
);

export const learningEpisodes = pgTable(
  'learning_episodes',
  {
    id: text('id').primaryKey(),
    dedupKey: text('dedup_key').notNull(),
    scopeHint: text('scope_hint').notNull().default('project'), // 'global' | 'project'
    categoryHint: text('category_hint').notNull().default('project_rule'),
    sourceKind: text('source_kind').notNull().default('live_session'), // 'live_session' | 'cloud_history' | 'external_transcript' | 'local_corpus'
    projectId: text('project_id').references(() => projects.id, { onDelete: 'set null' }),
    hostId: text('host_id').references(() => hosts.id, { onDelete: 'set null' }),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    sessionId: text('session_id'),
    clusterKey: text('cluster_key').notNull().default(''),
    signalType: text('signal_type').notNull(), // 'user_correction' | 'mid_turn_steer' | 'checkpoint_rewind' | 'interrupt_redirect' | 'review_rejection' | 'executor_override' | 'workflow_preference' | 'correlated_arc'
    signalWeight: integer('signal_weight').notNull().default(1),
    iterationDepth: integer('iteration_depth').notNull().default(1),
    harness: text('harness').notNull().default(''),
    model: text('model').notNull().default(''),
    userExcerpt: text('user_excerpt').notNull().default(''),
    arcJson: jsonb('arc_json').$type<Record<string, unknown>>().notNull().default({}),
    status: text('status').notNull().default('pending'), // 'pending' | 'distilled' | 'skipped'
    learningItemIdsJson: jsonb('learning_item_ids_json').$type<string[]>().notNull().default([]),
    distilledAt: timestamp('distilled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_learning_episodes_dedup_key').on(table.dedupKey),
    index('idx_learning_episodes_status_created').on(table.status, table.createdAt),
    index('idx_learning_episodes_cluster_key').on(table.clusterKey),
    index('idx_learning_episodes_task_id').on(table.taskId),
  ],
);

export interface ExecutorFallbackSlot {
  hostId?: string | null;
  hostName?: string | null;
  harness: string;
  channelId: string | null;
  channelName?: string | null;
  model: string;
  effort: string;
}

export const selfEvolutionConfig = pgTable('self_evolution_config', {
  id: text('id').primaryKey(),
  hostId: text('host_id').references(() => hosts.id, { onDelete: 'set null' }),
  harness: text('harness').notNull().default('codex'),
  channelId: text('channel_id'),
  model: text('model').notNull().default('gpt-5.4'),
  effort: text('effort').notNull().default('high'),
  fallbackExecutorsJson: jsonb('fallback_executors_json')
    .$type<ExecutorFallbackSlot[]>()
    .notNull()
    .default([]),
  autoPoolFallbackEnabled: boolean('auto_pool_fallback_enabled').notNull().default(true),
  autoRefineEnabled: boolean('auto_refine_enabled').notNull().default(true),
  autoInjectProjects: boolean('auto_inject_projects').notNull().default(true),
  lastRefinedAt: timestamp('last_refined_at', { withTimezone: true }),
  lastRefineStatus: text('last_refine_status'),
  lastRefineNote: text('last_refine_note'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ================= RSI Evolution Kernel, Attribution, MGM Routing & Multi-Project Optimizer Tables =================

export const learningRevisions = pgTable(
  'learning_revisions',
  {
    id: text('id').primaryKey(),
    learningItemId: text('learning_item_id')
      .notNull()
      .references(() => learningItems.id, { onDelete: 'cascade' }),
    parentRevisionId: text('parent_revision_id'),
    versionNo: integer('version_no').notNull().default(1),
    mutationKind: text('mutation_kind').notNull().default('ai_create'), // 'seed' | 'ai_create' | 'ai_revise' | 'semantic_merge' | 'promotion' | 'rollback' | 'manual'
    title: text('title').notNull(),
    fixSummary: text('fix_summary').notNull().default(''),
    contentMarkdown: text('content_markdown').notNull().default(''),
    declarativeCheckJson: jsonb('declarative_check_json').$type<Record<string, unknown> | null>(),
    snapshotMetaJson: jsonb('snapshot_meta_json').$type<{
      problemSummary: string;
      rootCause: string;
      injectionTier: string;
      triggerGlobsJson: string[];
    }>(),
    gateReportJson: jsonb('gate_report_json').$type<Record<string, unknown>>().notNull().default({}),
    createdBy: text('created_by').notNull().default('system'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('uq_learning_revisions_item_ver').on(table.learningItemId, table.versionNo)],
);

export const sessionLearningAttributions = pgTable(
  'session_learning_attributions',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'set null' }),
    hostId: text('host_id').references(() => hosts.id, { onDelete: 'set null' }),
    harness: text('harness').notNull().default(''),
    channelId: text('channel_id'),
    model: text('model').notNull().default(''),
    effort: text('effort').notNull().default(''),
    taskDomain: text('task_domain').notNull().default('general'),
    injectedLearningIdsJson: jsonb('injected_learning_ids_json').$type<string[]>().notNull().default([]),
    invokedSkillsJson: jsonb('invoked_skills_json').$type<string[]>().notNull().default([]),
    steerCount: integer('steer_count').notNull().default(0),
    rewindCount: integer('rewind_count').notNull().default(0),
    switchAway: boolean('switch_away').notNull().default(false),
    verifiedPass: boolean('verified_pass').notNull().default(false),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_session_learning_attr_session').on(table.sessionId),
    index('idx_session_learning_attr_task').on(table.taskId),
  ],
);

export const harnessRoutingPriors = pgTable(
  'harness_routing_priors',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id, { onDelete: 'cascade' }),
    taskDomain: text('task_domain').notNull(),
    harness: text('harness').notNull(),
    channelId: text('channel_id'),
    channelKey: text('channel_key').notNull().default('native'),
    channelName: text('channel_name'),
    model: text('model').notNull(),
    sampleCount: integer('sample_count').notNull().default(0),
    oneShotCount: integer('one_shot_count').notNull().default(0),
    rescueWinCount: integer('rescue_win_count').notNull().default(0),
    switchAwayCount: integer('switch_away_count').notNull().default(0),
    oneShotSuccessRate: doublePrecision('one_shot_success_rate').notNull().default(0),
    switchInWinRate: doublePrecision('switch_in_win_rate').notNull().default(0),
    switchOutFailRate: doublePrecision('switch_out_fail_rate').notNull().default(0),
    avgTokensPerResolve: bigint('avg_tokens_per_resolve', { mode: 'number' }).notNull().default(0),
    compositeScore: doublePrecision('composite_score').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_harness_routing_prior').on(
      table.hostId,
      table.taskDomain,
      table.harness,
      table.channelKey,
      table.model,
    ),
  ],
);

export type OptimizationAgentRole =
  | 'scanner'
  | 'architect'
  | 'implementer'
  | 'reviewer'
  | 'tester'
  | 'evolver';

export type OptimizationPipelineStage =
  | 'scanning'
  | 'planning'
  | 'implementing'
  | 'reviewing'
  | 'testing'
  | 'verifying'
  | 'feedback'
  | 'settled';

export type OptimizationStageStatus =
  | 'pending'
  | 'running'
  | 'passed'
  | 'rework'
  | 'skipped'
  | 'failed';

export interface OptimizationStageRecord {
  role: OptimizationAgentRole;
  status: OptimizationStageStatus;
  round: number;
  sessionId?: string | null;
  harness?: string | null;
  channelId?: string | null;
  model?: string | null;
  usedFallback?: boolean;
  fallbackReason?: string | null;
  verdict?: string | null;
  summary?: string | null;
  artifactJson?: Record<string, unknown> | null;
  startedAt?: string | null;
  completedAt?: string | null;
  durationMs?: number | null;
  cumulativeDurationMs?: number | null;
  attemptCount?: number | null;
}

export type RoleExecutorOverrides = Partial<
  Record<OptimizationAgentRole, ExecutorFallbackSlot | null>
>;

export type BacklogDrainMode = 'serial' | 'parallel';

export interface BacklogDrainState {
  active: boolean;
  mode: BacklogDrainMode;
  maxConcurrency: number;
  /** Number of findings merged into 1 single-worktree Mega-Batch round (default 50). */
  batchSize?: number;
  /** Planned serial round count computed at launch/tick (e.g. ceil(238 / 50) = 5). */
  totalPlannedBatches?: number;
  /** 1-based serial round index currently running or most recently launched. */
  currentBatchIndex?: number;
  startedAt: string | null;
  startedBy: string | null;
  initialEligibleCount: number;
  processedRunsCount: number;
  resolvedCount: number;
  reviewReadyCount: number;
  consecutiveFailures: number;
  lastRunId: string | null;
  lastEventAt: string | null;
  pausedReason:
    | 'completed'
    | 'manual_pause'
    | 'circuit_breaker'
    | 'review_backlog_cap'
    | 'host_offline_waiting'
    | null;
  pausedNote: string | null;
}

export const projectOptimizationConfigs = pgTable('project_optimization_configs', {
  projectId: text('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  hostId: text('host_id').references(() => hosts.id, { onDelete: 'set null' }),
  enabled: boolean('enabled').notNull().default(true),
  residentTaskId: text('resident_task_id'),
  automationId: text('automation_id'),
  cronExpr: text('cron_expr').notNull().default('0 */6 * * *'),
  executionMode: text('execution_mode').notNull().default('isolated_worktree'), // 'isolated_worktree' | 'main_dir_readonly_report'
  disposalPolicy: text('disposal_policy').notNull().default('auto_merge_low_risk'), // 'auto_merge_low_risk' | 'review_card'
  uiDisposalPolicy: text('ui_disposal_policy').notNull().default('review_card'), // 'review_card' | 'auto_merge_low_risk'
  pipelineMode: text('pipeline_mode').notNull().default('multi_agent_6role'), // 'multi_agent_6role' | 'legacy_single_agent'
  syncRemoteBeforeRun: boolean('sync_remote_before_run').notNull().default(true),
  primaryExecutorJson: jsonb('primary_executor_json').$type<ExecutorFallbackSlot | null>(),
  fallbackExecutorsJson: jsonb('fallback_executors_json')
    .$type<ExecutorFallbackSlot[]>()
    .notNull()
    .default([]),
  roleExecutorsJson: jsonb('role_executors_json')
    .$type<RoleExecutorOverrides>()
    .notNull()
    .default({}),
  autoPoolFallbackEnabled: boolean('auto_pool_fallback_enabled').notNull().default(true),
  verifyCommandsJson: jsonb('verify_commands_json').$type<string[]>().notNull().default([]),
  invariantsJson: jsonb('invariants_json').$type<Record<string, unknown>>().notNull().default({}),
  hotspotSummaryJson: jsonb('hotspot_summary_json').$type<Record<string, unknown>>().notNull().default({}),
  failureBlacklistJson: jsonb('failure_blacklist_json').$type<unknown[]>().notNull().default([]),
  backlogDrainStateJson: jsonb('backlog_drain_state_json').$type<BacklogDrainState | null>(),
  rotationCursor: integer('rotation_cursor').notNull().default(0),
  lastSynthesizedAt: timestamp('last_synthesized_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const projectOptimizationRuns = pgTable(
  'project_optimization_runs',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    hostId: text('host_id').references(() => hosts.id, { onDelete: 'set null' }),
    candidateTaskId: text('candidate_task_id').references(() => tasks.id, { onDelete: 'set null' }),
    sessionId: text('session_id'),
    auditDimension: text('audit_dimension').notNull(),
    featureNodeKey: text('feature_node_key'),
    featureNodeTitle: text('feature_node_title'),
    pipelineStage: text('pipeline_stage').notNull().default('scanning'),
    reworkRound: integer('rework_round').notNull().default(0),
    stagesJson: jsonb('stages_json').$type<OptimizationStageRecord[]>().notNull().default([]),
    branchName: text('branch_name'),
    worktreePath: text('worktree_path'),
    harness: text('harness').notNull().default(''),
    channelId: text('channel_id'),
    model: text('model').notNull().default(''),
    usedFallback: boolean('used_fallback').notNull().default(false),
    status: text('status').notNull().default('running'), // 'running' | 'verifying' | 'auto_merged' | 'review_ready' | 'clean_noop' | 'gate_failed' | 'merged_manual' | 'discarded'
    disposalPolicy: text('disposal_policy').notNull().default('auto_merge_low_risk'),
    touchedFilesCount: integer('touched_files_count').notNull().default(0),
    additions: integer('additions').notNull().default(0),
    deletions: integer('deletions').notNull().default(0),
    gateReportJson: jsonb('gate_report_json').$type<Record<string, unknown>>().notNull().default({}),
    summary: text('summary').notNull().default(''),
    mergedCommitSha: text('merged_commit_sha'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [index('idx_proj_opt_runs_project_created').on(table.projectId, table.createdAt)],
);

export const projectOptimizationFindings = pgTable(
  'project_optimization_findings',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    canonicalRepoKey: text('canonical_repo_key').notNull(),
    fingerprint: text('fingerprint').notNull(),
    auditDimension: text('audit_dimension').notNull(),
    featureNodeKey: text('feature_node_key'),
    surface: text('surface').notNull().default('boundary'), // 'ui_ux' | 'cloud' | 'host' | 'tests' | 'boundary'
    disposalTrack: text('disposal_track').notNull().default('auto_fix'), // 'auto_fix' | 'ui_review_card'
    severity: text('severity').notNull().default('medium'), // 'high' | 'medium' | 'low'
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    evidence: text('evidence').notNull().default(''),
    filePathsJson: jsonb('file_paths_json').$type<string[]>().notNull().default([]),
    status: text('status').notNull().default('open'), // 'open' | 'in_progress' | 'resolved' | 'dismissed'
    claimedRunId: text('claimed_run_id'),
    sourceRunId: text('source_run_id'),
    resolvedRunId: text('resolved_run_id'),
    resolvedCommitSha: text('resolved_commit_sha'),
    attemptCount: integer('attempt_count').notNull().default(0),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_proj_opt_findings_proj_status').on(table.projectId, table.status, table.createdAt),
    uniqueIndex('uq_proj_opt_findings_repo_fp').on(table.canonicalRepoKey, table.fingerprint),
  ],
);

export const projectFeatureNodes = pgTable(
  'project_feature_nodes',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    canonicalRepoKey: text('canonical_repo_key').notNull(),
    nodeKey: text('node_key').notNull(),
    parentNodeKey: text('parent_node_key'),
    depth: integer('depth').notNull().default(2),
    domainKey: text('domain_key').notNull(),
    domainTitle: text('domain_title').notNull(),
    domainOrder: integer('domain_order').notNull().default(0),
    nodeOrder: integer('node_order').notNull().default(0),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    sourceKind: text('source_kind').notNull().default('builtin'), // 'builtin' | 'synthesized'
    defaultTrack: text('default_track').notNull().default('auto_fix'), // 'auto_fix' | 'ui_review_card'
    webPathsJson: jsonb('web_paths_json').$type<string[]>().notNull().default([]),
    cloudPathsJson: jsonb('cloud_paths_json').$type<string[]>().notNull().default([]),
    hostPathsJson: jsonb('host_paths_json').$type<string[]>().notNull().default([]),
    testSuitesJson: jsonb('test_suites_json').$type<string[]>().notNull().default([]),
    userScenariosJson: jsonb('user_scenarios_json').$type<string[]>().notNull().default([]),
    microSpecJson: jsonb('micro_spec_json').$type<Record<string, unknown>>().notNull().default({}),
    healthStatus: text('health_status').notNull().default('unscanned'), // 'unscanned' | 'healthy_cooldown' | 'needs_attention' | 'consolidate_arch' | 'running'
    healthScore: integer('health_score').notNull().default(100),
    scanCount: integer('scan_count').notNull().default(0),
    repairCount: integer('repair_count').notNull().default(0),
    consecPatchCount: integer('consec_patch_count').notNull().default(0),
    consecFailCount: integer('consec_fail_count').notNull().default(0),
    openFindingsCount: integer('open_findings_count').notNull().default(0),
    recentErrorSignals: integer('recent_error_signals').notNull().default(0),
    cooldownUntil: timestamp('cooldown_until', { withTimezone: true }),
    lastScannedAt: timestamp('last_scanned_at', { withTimezone: true }),
    lastRunId: text('last_run_id'),
    lastSummary: text('last_summary').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_proj_feature_nodes_proj_key').on(table.projectId, table.nodeKey),
    index('idx_proj_feature_nodes_repo').on(table.canonicalRepoKey, table.domainOrder, table.nodeOrder),
    index('idx_proj_feature_nodes_parent').on(table.projectId, table.parentNodeKey, table.nodeOrder),
  ],
);

export type FeedbackKind = 'bug' | 'optimization';
export type FeedbackExecutionMode = 'self_optimize_pipeline' | 'resident_session';
export type FeedbackStatus =
  | 'queued'
  | 'running'
  | 'review_ready'
  | 'completed'
  | 'failed'
  | 'discarded';

export interface StoredFeedbackAttachment {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  dataUrl: string;
  stagedRelPath?: string;
}

export interface FeedbackClientContext {
  view?: string | null;
  routePath?: string | null;
  activeTaskId?: string | null;
  activeTaskTitle?: string | null;
  activeHarness?: string | null;
  activeModel?: string | null;
  activeProjectId?: string | null;
  activeProjectName?: string | null;
  viewportWidth?: number | null;
  viewportHeight?: number | null;
  deviceKind?: 'desktop' | 'mobile' | null;
  themePreset?: string | null;
  themeMode?: 'light' | 'dark' | null;
  recentError?: string | null;
}

export const feedbackReports = pgTable(
  'feedback_reports',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'set null' }),
    hostId: text('host_id').references(() => hosts.id, { onDelete: 'set null' }),
    kind: text('kind').notNull().default('bug'), // 'bug' | 'optimization'
    executionMode: text('execution_mode').notNull().default('self_optimize_pipeline'), // 'self_optimize_pipeline' | 'resident_session'
    message: text('message').notNull(),
    attachmentsJson: jsonb('attachments_json')
      .$type<StoredFeedbackAttachment[]>()
      .notNull()
      .default([]),
    contextJson: jsonb('context_json').$type<FeedbackClientContext>().notNull().default({}),
    status: text('status').notNull().default('queued'), // 'queued' | 'running' | 'review_ready' | 'completed' | 'failed' | 'discarded'
    deliveryNote: text('delivery_note').notNull().default(''),
    findingId: text('finding_id'),
    optimizationRunId: text('optimization_run_id'),
    residentTaskId: text('resident_task_id'),
    residentSessionId: text('resident_session_id'),
    residentQueueItemId: text('resident_queue_item_id'),
    pipelineStage: text('pipeline_stage'),
    stagesJson: jsonb('stages_json').$type<OptimizationStageRecord[]>().notNull().default([]),
    resolutionSummary: text('resolution_summary').notNull().default(''),
    touchedFilesJson: jsonb('touched_files_json').$type<string[]>().notNull().default([]),
    additions: integer('additions').notNull().default(0),
    deletions: integer('deletions').notNull().default(0),
    mergedCommitSha: text('merged_commit_sha'),
    lastError: text('last_error'),
    actor: text('actor').notNull().default('owner'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_feedback_reports_created').on(table.createdAt),
    index('idx_feedback_reports_status_created').on(table.status, table.createdAt),
    index('idx_feedback_reports_opt_run').on(table.optimizationRunId),
  ],
);

export const schema = {
  users,
  credentials,
  authSessions,
  webauthnChallenges,
  pairingCodes,
  hosts,
  hostEvents,
  auditLogs,
  projects,
  tasks,
  sessions,
  diffComments,
  artifacts,
  approvals,
  pushSubscriptions,
  modelCatalogs,
  modelChannels,
  modelGroups,
  quotaStates,
  executorSwitches,
  externalSessions,
  workflows,
  workflowRuns,
  stepRuns,
  automations,
  automationRuns,
  teamTemplates,
  taskPlans,
  supervisorNotes,
  threadQueueItems,
  hostSkillsCatalog,
  threadCheckpoints,
  sessionMessages,
  taskHandoffContracts,
  tokenUsageLedger,
  modelPricingOverrides,
  subscriptionPlanConfigs,
  learningItems,
  learningArcCredits,
  learningEpisodes,
  selfEvolutionConfig,
  learningRevisions,
  sessionLearningAttributions,
  harnessRoutingPriors,
  projectOptimizationConfigs,
  projectOptimizationRuns,
  projectOptimizationFindings,
  projectFeatureNodes,
  feedbackReports,
};

export type Schema = typeof schema;
export type UserRow = typeof users.$inferSelect;
export type CredentialRow = typeof credentials.$inferSelect;
export type HostRow = typeof hosts.$inferSelect;
export type AuditLogRow = typeof auditLogs.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
export type TaskRow = typeof tasks.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type ApprovalRow = typeof approvals.$inferSelect;
export type TeamTemplateRow = typeof teamTemplates.$inferSelect;
export type TaskPlanRow = typeof taskPlans.$inferSelect;
export type SupervisorNoteRow = typeof supervisorNotes.$inferSelect;
export type ThreadQueueItemRow = typeof threadQueueItems.$inferSelect;
export type HostSkillsCatalogRow = typeof hostSkillsCatalog.$inferSelect;
export type ThreadCheckpointRow = typeof threadCheckpoints.$inferSelect;
export type ModelChannelRow = typeof modelChannels.$inferSelect;
export type SessionMessageRow = typeof sessionMessages.$inferSelect;
export type TaskHandoffContractRow = typeof taskHandoffContracts.$inferSelect;
export type TokenUsageLedgerRow = typeof tokenUsageLedger.$inferSelect;
export type ModelPricingOverrideRow = typeof modelPricingOverrides.$inferSelect;
export type SubscriptionPlanConfigRow = typeof subscriptionPlanConfigs.$inferSelect;
export type LearningItemRow = typeof learningItems.$inferSelect;
export type LearningEpisodeRow = typeof learningEpisodes.$inferSelect;
export type SelfEvolutionConfigRow = typeof selfEvolutionConfig.$inferSelect;
export type LearningRevisionRow = typeof learningRevisions.$inferSelect;
export type SessionLearningAttributionRow = typeof sessionLearningAttributions.$inferSelect;
export type HarnessRoutingPriorRow = typeof harnessRoutingPriors.$inferSelect;
export type ProjectOptimizationConfigRow = typeof projectOptimizationConfigs.$inferSelect;
export type ProjectOptimizationRunRow = typeof projectOptimizationRuns.$inferSelect;
export type ProjectOptimizationFindingRow = typeof projectOptimizationFindings.$inferSelect;
export type ProjectFeatureNodeRow = typeof projectFeatureNodes.$inferSelect;
export type FeedbackReportRow = typeof feedbackReports.$inferSelect;
export { integer };
