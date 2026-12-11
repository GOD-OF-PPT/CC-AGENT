import { HARNESS_KINDS } from '@cc-agent/protocol';
import { and, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp, sha256Hex } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { hosts } from '../db/schema.js';
import { STANDARD_ROLES } from '../teams/routes.js';
import { MCP_TOOL_DEFINITIONS, type McpOrchestrationService } from './server.js';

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

const updatePlanSchema = z.object({
  steps: z.array(planStepSchema).min(1),
});

const rejectPlanSchema = z.object({
  feedbackNote: z.string().min(1).max(4000),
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
    const resp = await mcpService.handleJsonRpc(body, {
      taskId,
      sessionId,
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
    if (methodName === 'initialize' || methodName === 'tools/list' || methodName === 'tools/call') {
      console.log(
        `[cc-cloud] mcp.host host=${host.id} method=${methodName}${toolName ? ` tool=${toolName}` : ''} task=${taskIdHeader ?? '-'}`,
      );
    }

    const resp = await mcpService.handleJsonRpc(body, {
      hostId: host.id,
      taskId: taskIdHeader,
      sessionId: sessionIdHeader,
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
      const updated = await mcpService.updatePlan(id, parsed.data.steps, auth.user.username);
      return c.json({ ok: true, id: updated.plan.id, status: updated.plan.status, steps: updated.steps });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/:id/plan/approve', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    try {
      const res = await mcpService.approvePlan(
        id,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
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
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });
}
