import fs from 'node:fs';
import path from 'node:path';
import { PROTOCOL_VERSION } from '@cc-agent/protocol';
import { Hono } from 'hono';
import { createApprovalRoutes, type ApprovalService } from './approvals/routes.js';
import { createAuditRoutes } from './audit/routes.js';
import { createAutomationRoutes, type AutomationScheduler } from './automations/routes.js';
import {
  createAuthMiddleware,
  createCsrfMiddleware,
  createRateLimiter,
  type AuthEnv,
} from './auth/middleware.js';
import { createAuthRoutes } from './auth/routes.js';
import type { ImageCapabilityService } from './capabilities/image.js';
import { createModelChannelRoutes } from './channels/routes.js';
import { ModelChannelService } from './channels/service.js';
import type { ContextService } from './context/service.js';
import type { DbHandle } from './db/index.js';
import { createDharmaTtsRoutes, type DharmaTtsRouteOptions } from './dharma/tts.js';
import { createExternalSessionRoutes, type ExternalSessionService } from './external/routes.js';
import { createGithubRoutes, type GithubService } from './github/routes.js';
import type { GoalEngine } from './goals/engine.js';
import type { HostHub } from './hosts/hub.js';
import { createHostRoutes, createPublicHostPairRoute } from './hosts/routes.js';
import { createLearningRoutes } from './learning/routes.js';
import type { LearningAndEvolutionService } from './learning/service.js';
import { createHostMcpRoute, createMcpRoutes } from './mcp/routes.js';
import type { McpOrchestrationService } from './mcp/server.js';
import { createModelRoutes, type ModelCatalogService } from './models/routes.js';
import { createProjectRoutes } from './projects/routes.js';
import { createPushRoutes, type PushService } from './push/service.js';
import { createQuotaRoutes, type QuotaService } from './quotas/routes.js';
import type { SessionService } from './sessions/service.js';
import { createSkillsRoutes, type SkillsCatalogService } from './skills/routes.js';
import type { SupervisorEngine } from './supervisor/engine.js';
import { createTaskRoutes } from './tasks/routes.js';
import type { TaskService } from './tasks/service.js';
import { createTeamRoutes, type TeamService } from './teams/routes.js';
import { createUsageRoutes } from './usage/routes.js';
import type { UsageService } from './usage/service.js';
import type { WorkflowEngine } from './workflows/engine.js';
import { createWorkflowRoutes } from './workflows/routes.js';

export interface CloudAppOptions {
  dbHandle: DbHandle;
  hub: HostHub;
  taskService: TaskService;
  sessionService: SessionService;
  approvalService: ApprovalService;
  pushService: PushService;
  quotaService: QuotaService;
  modelService?: ModelCatalogService;
  channelService?: ModelChannelService;
  skillsService?: SkillsCatalogService;
  externalService: ExternalSessionService;
  githubService: GithubService;
  contextService: ContextService;
  imageService: ImageCapabilityService;
  workflowEngine: WorkflowEngine;
  automationScheduler: AutomationScheduler;
  teamService: TeamService;
  mcpService: McpOrchestrationService;
  supervisorEngine: SupervisorEngine;
  goalEngine?: GoalEngine;
  usageService?: UsageService;
  learningService?: LearningAndEvolutionService;
  bootstrapToken: string;
  sessionSecret: string;
  publicOrigin?: string;
  rateLimitMax?: number;
  webDistDir?: string;
  hostBinariesDir?: string;
  dharmaTts?: DharmaTtsRouteOptions;
}

const ALLOWED_HOST_BINARIES = new Set([
  'cc-host-windows-amd64.exe',
  'cc-host-darwin-arm64',
  'cc-host-darwin-amd64',
]);

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.mp3': 'audio/mpeg',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

export function createApp(options: CloudAppOptions): Hono {
  const app = new Hono();

  app.get('/api/health', (c) => {
    return c.json({
      ok: true,
      service: 'cc-agent-cloud',
      driver: options.dbHandle.driver,
      protocolVersion: PROTOCOL_VERSION,
      time: new Date().toISOString(),
    });
  });

  app.route(
    '/api/auth',
    createAuthRoutes({
      db: options.dbHandle.db,
      bootstrapToken: options.bootstrapToken,
      sessionSecret: options.sessionSecret,
      publicOrigin: options.publicOrigin,
      rateLimitMax: options.rateLimitMax,
    }),
  );

  // Public rate-limited pairing redemption endpoint for cc-host pair
  const publicHostApi = new Hono();
  publicHostApi.use('/pair', createRateLimiter({ maxRequests: options.rateLimitMax ?? 30 }));
  publicHostApi.route('/', createPublicHostPairRoute(options.dbHandle.db));
  app.route('/api/hosts', publicHostApi);

  // Host-authenticated MCP JSON-RPC endpoint invoked by `cc-host mcp-stdio`
  app.route('/api/mcp/host', createHostMcpRoute(options.dbHandle.db, options.mcpService));

  // Pre-built cross-compiled cc-host binaries for easy Windows / macOS upgrade
  const hostBinariesDir = path.resolve(
    options.hostBinariesDir ?? process.env.HOST_BINARIES_DIR?.trim() ?? '/app/downloads',
  );
  app.get('/downloads/:filename', (c) => {
    const filename = c.req.param('filename');
    if (!ALLOWED_HOST_BINARIES.has(filename)) {
      return c.json({ error: 'Not found' }, 404);
    }
    const target = path.resolve(hostBinariesDir, filename);
    if (!target.startsWith(hostBinariesDir) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
      return c.json({ error: 'Binary not available on this server' }, 404);
    }
    const body = fs.readFileSync(target);
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="${filename}"`,
        'content-length': String(body.byteLength),
        'cache-control': 'no-cache',
      },
    });
  });

  // Protected API routes (authenticated + CSRF enforced on mutations)
  const channelService =
    options.channelService ??
    new ModelChannelService(options.dbHandle.db, options.hub, options.sessionSecret);
  options.sessionService.setChannelService(channelService);

  const protectedApi = new Hono<AuthEnv>();
  protectedApi.use('*', createAuthMiddleware(options.dbHandle.db));
  protectedApi.use('*', createCsrfMiddleware());
  protectedApi.route('/audit-logs', createAuditRoutes(options.dbHandle.db));
  protectedApi.route(
    '/hosts',
    createHostRoutes(options.dbHandle.db, options.hub, options.publicOrigin, options.sessionService),
  );
  if (options.learningService) {
    options.externalService.setLearningService(options.learningService);
  }

  protectedApi.route(
    '/projects',
    createProjectRoutes(
      options.dbHandle.db,
      options.contextService,
      options.hub,
      options.externalService,
      options.learningService,
    ),
  );
  const taskRoutes = createTaskRoutes(
    options.dbHandle.db,
    options.taskService,
    options.sessionService,
    options.githubService,
    options.contextService,
    options.imageService,
    options.mcpService,
    options.supervisorEngine,
    options.externalService,
    options.automationScheduler,
    options.goalEngine,
    options.learningService,
  );
  protectedApi.route('/tasks', taskRoutes);
  protectedApi.route('/threads', taskRoutes);
  protectedApi.route('/mcp', createMcpRoutes(options.mcpService));
  protectedApi.route('/github', createGithubRoutes(options.githubService));
  protectedApi.route('/workflows', createWorkflowRoutes(options.dbHandle.db, options.workflowEngine));
  protectedApi.route('/team-templates', createTeamRoutes(options.dbHandle.db, options.teamService));
  protectedApi.route('/automations', createAutomationRoutes(options.dbHandle.db, options.automationScheduler));
  protectedApi.route('/usage', createUsageRoutes(options.dbHandle.db, options.usageService));
  protectedApi.route('/approvals', createApprovalRoutes(options.dbHandle.db, options.approvalService));
  protectedApi.route('/push', createPushRoutes(options.dbHandle.db, options.pushService));
  protectedApi.route('/quotas', createQuotaRoutes(options.dbHandle.db, options.hub, options.quotaService));
  protectedApi.route('/model-channels', createModelChannelRoutes(channelService));
  if (options.modelService) {
    protectedApi.route('/models', createModelRoutes(options.dbHandle.db, options.hub, options.modelService));
  }
  if (options.skillsService) {
    protectedApi.route('/skills', createSkillsRoutes(options.dbHandle.db, options.hub, options.skillsService));
  }
  if (options.learningService) {
    protectedApi.route('/learnings', createLearningRoutes(options.learningService));
  }
  protectedApi.route('/external-sessions', createExternalSessionRoutes(options.dbHandle.db, options.externalService));
  protectedApi.route('/dharma', createDharmaTtsRoutes(options.dharmaTts));
  app.route('/api', protectedApi);

  // Serve built PWA static assets if WEB_DIST_DIR exists (production VPS / single container)
  const webDist = options.webDistDir ? path.resolve(options.webDistDir) : null;
  if (webDist && fs.existsSync(webDist)) {
    app.get('*', (c) => {
      if (c.req.path.startsWith('/api/') || c.req.path.startsWith('/ws/')) {
        return c.json({ error: 'Not found' }, 404);
      }
      const rel = c.req.path === '/' ? 'index.html' : c.req.path.replace(/^\/+/, '');
      const candidate = path.resolve(webDist, rel);
      const safeTarget =
        candidate.startsWith(webDist) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
          ? candidate
          : path.join(webDist, 'index.html');
      if (!fs.existsSync(safeTarget)) {
        return c.text('Not found', 404);
      }
      const ext = path.extname(safeTarget).toLowerCase();
      const body = fs.readFileSync(safeTarget);
      const isImmutableAsset =
        (rel.startsWith('assets/') ||
          rel.startsWith('fonts/') ||
          rel.startsWith('dharma/') ||
          rel.startsWith('icons/')) &&
        safeTarget === candidate;
      const headers: Record<string, string> = {
        'content-type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
        'cache-control': isImmutableAsset
          ? 'public, max-age=31536000, immutable'
          : 'no-cache, no-store, must-revalidate',
      };
      if (!isImmutableAsset) {
        headers.pragma = 'no-cache';
        headers.expires = '0';
      }
      if (ext === '.mp3') {
        headers['accept-ranges'] = 'bytes';
        const rangeHeader = c.req.header('range');
        if (rangeHeader) {
          const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
          if (match) {
            const total = body.byteLength;
            const start = match[1] ? Number.parseInt(match[1], 10) : Math.max(0, total - Number.parseInt(match[2] || '0', 10));
            const end = match[2] ? Math.min(total - 1, Number.parseInt(match[2], 10)) : total - 1;
            if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && start < total) {
              const slice = body.subarray(start, end + 1);
              headers['content-range'] = `bytes ${start}-${end}/${total}`;
              headers['content-length'] = String(slice.byteLength);
              return new Response(new Uint8Array(slice), { status: 206, headers });
            }
            return new Response(null, {
              status: 416,
              headers: { 'content-range': `bytes */${total}` },
            });
          }
        }
        headers['content-length'] = String(body.byteLength);
      }
      return new Response(body, {
        status: 200,
        headers,
      });
    });
  }

  app.notFound((c) => {
    if (c.req.path.startsWith('/api/')) {
      return c.json({ error: 'Not found' }, 404);
    }
    return c.text('Not found', 404);
  });

  return app;
}
