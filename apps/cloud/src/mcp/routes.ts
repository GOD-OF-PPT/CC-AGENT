import { HARNESS_KINDS } from '@cc-agent/protocol';
import { and, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp, sha256Hex } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { hosts } from '../db/schema.js';
import { STANDARD_ROLES } from '../teams/routes.js';
import {
  validatePlanGraph,
  HANDOFF_DISPOSAL_POLICIES,
  MCP_TOOL_DEFINITIONS,
  type McpOrchestrationService,
} from './server.js';

const planStepSchema = z.object({
  stepNo: z.number().int().min(1).optional(),
  title: z.string().min(1).max(200),
  role: z.enum(STANDARD_ROLES),
  goal: z.string().max(10_000).default(''),
  harness: z.enum(HARNESS_KINDS).optional(),
  channelId: z.string().max(80).nullable().optional(),
  model: z.string().max(120).optional(),
  effort: z.string().max(40).optional(),
  dependsOn: z.array(z.number().int().min(1)).default([]),
  designArtifactId: z.string().optional(),
  subtaskId: z.string().nullable().optional(),
  status: z.enum(['pending', 'dispatched', 'completed', 'failed']).optional(),
});

const planVersionSchema = z.object({ expectedUpdatedAt: z.string().datetime() });

const updatePlanSchema = planVersionSchema.extend({
  steps: z.array(planStepSchema).min(1),
});

const rejectPlanSchema = planVersionSchema.extend({
  feedbackNote: z.string().min(1).max(4000),
});

export const handoffContractInputSchema = z.object({
  retryContractId: z.string().min(1).max(120).optional(),
  reviewerTaskId: z.string().max(120).nullable().optional(),
  reviewerHarness: z.enum(HARNESS_KINDS).optional(),
  reviewerModel: z.string().max(120).optional(),
  summary: z.string().max(20_000).optional(),
  criteria: z.string().max(10_000).optional(),
  disposalPolicy: z.enum(HANDOFF_DISPOSAL_POLICIES).optional(),
  deployCommand: z.string().max(1000).nullable().optional(),
  maxRounds: z.number().int().min(1).max(20).optional(),
  triggerMode: z.enum(['immediate', 'on_turn_settle']).default('on_turn_settle'),
});

const crossMessageSchema = z.object({
  targetTaskId: z.string().min(1).max(120),
  message: z.string().min(1).max(100_000),
  attachMyContext: z.boolean().optional(),
  deliveryMode: z.enum(['auto', 'queue']).optional(),
});

/**
 * Authenticated Web / Owner MCP JSON-RPC 2.0 endpoint (`/api/mcp`).
 */
export function createMcpRoutes(mcpService: McpOrchestrationService): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/tools', (c) => {
    return c.json({ tools: MCP_TOOL_DEFINITIONS });
  });

  router.post('/', async (c) => {
    const auth = c.get('auth');
    const body = await c.req.json().catch(() => null);
    if (!body) {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
    }
    const taskId = c.req.header('x-cc-task-id') || undefined;
    const sessionId = c.req.header('x-cc-session-id') || undefined;
    const cwd = c.req.header('x-cc-cwd') || undefined;
    const resp = await mcpService.handleJsonRpc(body, {
      taskId,
      sessionId,
      cwd,
      actor: auth.user.username,
    });
    return c.json(resp);
  });

  return router;
}

/**
 * Host-authenticated MCP JSON-RPC 2.0 endpoint (`/api/mcp/host`) invoked by `cc-host mcp-stdio`.
 * Validates `Authorization: Bearer <deviceToken>` against non-revoked hosts in DB.
 */
export function createHostMcpRoute(db: AppDb, mcpService: McpOrchestrationService): Hono {
  const router = new Hono();

  router.post('/', async (c) => {
    const authHeader = c.req.header('authorization') ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } }, 401);
    }

    const tokenHash = sha256Hex(token);
    const [host] = await db
      .select()
      .from(hosts)
      .where(and(eq(hosts.tokenHash, tokenHash), isNull(hosts.revokedAt)))
      .limit(1);
    if (!host) {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Invalid or revoked host token' } }, 401);
    }

    const body = await c.req.json().catch(() => null);
    if (!body) {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
    }

    const reqObj = body as { method?: unknown; params?: { name?: unknown } };
    const methodName = typeof reqObj?.method === 'string' ? reqObj.method : '';
    const toolName = typeof reqObj?.params?.name === 'string' ? reqObj.params.name : '';
    const taskIdHeader = c.req.header('x-cc-task-id') || undefined;
    const sessionIdHeader = c.req.header('x-cc-session-id') || undefined;
    const cwdHeader = c.req.header('x-cc-cwd') || undefined;
    if (methodName === 'initialize' || methodName === 'tools/list' || methodName === 'tools/call') {
      console.log(
        `[cc-cloud] mcp.host host=${host.id} method=${methodName}${toolName ? ` tool=${toolName}` : ''} task=${taskIdHeader ?? '-'}`,
      );
    }

    const resp = await mcpService.handleJsonRpc(body, {
      hostId: host.id,
      taskId: taskIdHeader,
      sessionId: sessionIdHeader,
      cwd: cwdHeader,
      actor: `host:${host.name}`,
    });
    return c.json(resp);
  });

  return router;
}

/**
 * Manager Plan Approval endpoints mounted under `/api/tasks/:id/plan` (FR-ORC-09, D7).
 */
export function mountPlanRoutes(router: Hono<AuthEnv>, mcpService: McpOrchestrationService): void {
  router.get('/:id/plan', async (c) => {
    const id = c.req.param('id');
    const data = await mcpService.getPlan(id);
    return c.json({
      plan: data.plan
        ? {
            id: data.plan.id,
            taskId: data.plan.taskId,
            status: data.plan.status,
            feedbackNote: data.plan.feedbackNote,
            steps: data.steps,
            createdAt:
              data.plan.createdAt instanceof Date
                ? data.plan.createdAt.toISOString()
                : String(data.plan.createdAt),
            updatedAt:
              data.plan.updatedAt instanceof Date
                ? data.plan.updatedAt.toISOString()
                : String(data.plan.updatedAt),
          }
        : null,
      subtasks: data.subtasks.map((st) => ({
        id: st.id,
        title: st.title,
        role: st.role,
        status: st.status,
        harness: st.harness,
        model: st.model,
        branchName: st.branchName,
      })),
    });
  });

  router.put('/:id/plan', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = updatePlanSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid plan steps payload', details: parsed.error.flatten() }, 400);
    }
    try {
      validatePlanGraph(parsed.data.steps);
      const updated = await mcpService.updatePlan(id, parsed.data.steps, parsed.data.expectedUpdatedAt, auth.user.username);
      return c.json({ ok: true, updatedAt: updated.plan.updatedAt.toISOString(), id: updated.plan.id, status: updated.plan.status, steps: updated.steps });
    } catch (err) {
      return c.json({ error: (err as Error).message }, (err as Error).message.startsWith('PLAN_CONFLICT') ? 409 : 400);
    }
  });

  router.post('/:id/plan/approve', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = planVersionSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'expectedUpdatedAt is required' }, 400);
    try {
      const res = await mcpService.approvePlan(
        id,
        parsed.data.expectedUpdatedAt,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, (err as Error).message.startsWith('PLAN_CONFLICT') ? 409 : 400);
    }
  });

  router.post('/:id/plan/reject', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = rejectPlanSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'feedbackNote is required' }, 400);
    }
    try {
      const res = await mcpService.rejectPlan(
        id,
        parsed.data.feedbackNote,
        parsed.data.expectedUpdatedAt,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, (err as Error).message.startsWith('PLAN_CONFLICT') ? 409 : 400);
    }
  });

  // Cross-session handoff contracts & peer mailbox endpoints
  router.get('/:id/handoff-contracts', async (c) => {
    const id = c.req.param('id');
    const overview = await mcpService.getTaskHandoffOverview(id);
    return c.json(overview);
  });

  router.post('/:id/handoff-contracts', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = handoffContractInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid handoff contract payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const res = await mcpService.requestTaskAcceptance({
        sourceTaskId: id,
        retryContractId: parsed.data.retryContractId,
        reviewerTaskId: parsed.data.reviewerTaskId ?? undefined,
        reviewerHarness: parsed.data.reviewerHarness,
        reviewerModel: parsed.data.reviewerModel,
        summary: parsed.data.summary,
        criteria: parsed.data.criteria,
        disposalPolicy: parsed.data.disposalPolicy,
        deployCommand: parsed.data.deployCommand,
        maxRounds: parsed.data.maxRounds,
        triggerMode: parsed.data.triggerMode,
        actor: auth.user.username,
      });
      return c.json(res, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.delete('/:id/handoff-contracts/:contractId', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const contractId = c.req.param('contractId');
    try {
      const res = await mcpService.cancelHandoffContract(id, contractId, auth.user.username);
      return c.json(res);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.post('/:id/cross-message', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = crossMessageSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid cross-session message payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const res = await mcpService.sendPeerSessionMessage({
        fromTaskId: id,
        targetTaskOrExtId: parsed.data.targetTaskId,
        message: parsed.data.message,
        attachMyContext: parsed.data.attachMyContext,
        deliveryMode: parsed.data.deliveryMode,
        actor: auth.user.username,
      });
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });
}
