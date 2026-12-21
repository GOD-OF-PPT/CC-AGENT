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
    index('idx_host_events_task_id').on(table.taskId),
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
    updatedAtExt: timestamp('updated_at_ext', { withTimezone: true }).notNull(),
    activeWriting: boolean('active_writing').notNull().default(false),
    summaryJson: jsonb('summary_json').$type<Record<string, unknown>>().notNull().default({}),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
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
      .references(() => workflows.id, { onDelete: 'cascade' }),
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
export { integer };
