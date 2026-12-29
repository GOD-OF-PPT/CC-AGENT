import crypto from 'node:crypto';
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { PERMISSION_LEVELS, type PermissionLevel } from '@cc-agent/protocol';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AppDb } from '../db/index.js';
import { credentials, users } from '../db/schema.js';
import {
  createAuthMiddleware,
  createCsrfMiddleware,
  createRateLimiter,
  type AuthEnv,
} from './middleware.js';
import {
  consumeChallenge,
  createAuthenticationChallenge,
  createRegistrationChallenge,
  resolveWebAuthnConfig,
  verifyPasskeyAuthentication,
  verifyPasskeyRegistration,
} from './passkey.js';
import {
  createSession,
  destroySession,
  getClientIp,
  resolveSessionFromContext,
  timingSafeStringEqual,
} from './session.js';
import {
  buildOtpauthUri,
  decryptSecret,
  encryptSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  verifyTotpCode,
} from './totp.js';

export interface AuthRouterOptions {
  db: AppDb;
  bootstrapToken: string;
  sessionSecret: string;
  publicOrigin?: string;
  rateLimitMax?: number;
}

const DEFAULT_PREFERENCES = {
  theme: 'light',
  themePreset: 'song_zen',
  defaultPermissionLevel: 'auto_in_worktree' as PermissionLevel,
  defaultCloneRootWindows: 'E:/githome',
  defaultCloneRootMac: '/Users/gordon/githome',
  dndEnabled: false,
  dndStart: '23:00',
  dndEnd: '07:00',
};

const bootstrapStartSchema = z.object({
  bootstrapToken: z.string().min(1),
  username: z.string().min(1).max(64).default('owner'),
  displayName: z.string().min(1).max(80).default('Owner'),
});

const bootstrapCompleteSchema = z.object({
  bootstrapToken: z.string().min(1),
  userId: z.string().min(1),
  username: z.string().min(1).max(64),
  displayName: z.string().min(1).max(80),
  totpSecret: z.string().min(16),
  totpCode: z.string().min(6).max(8),
  passkeyLabel: z.string().min(1).max(80).optional(),
  challengeId: z.string().optional(),
  passkeyResponse: z.unknown().optional(),
});

const totpLoginSchema = z.object({
  code: z.string().min(6).max(32),
});

const passkeyVerifySchema = z.object({
  challengeId: z.string().min(1),
  response: z.unknown(),
  label: z.string().min(1).max(80).optional(),
});

const preferencesPatchSchema = z.object({
  theme: z.enum(['dark', 'light']).optional(),
  themePreset: z.enum(['classic', 'song_zen', 'monochrome']).optional(),
  defaultPermissionLevel: z.enum(PERMISSION_LEVELS).optional(),
  defaultCloneRootWindows: z.string().min(1).max(260).optional(),
  defaultCloneRootMac: z.string().min(1).max(260).optional(),
  dndEnabled: z.boolean().optional(),
  dndStart: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  dndEnd: z.string().regex(/^\d{2}:\d{2}$/).optional(),
});

function formatUser(u: typeof users.$inferSelect) {
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    preferences: { ...DEFAULT_PREFERENCES, ...(u.preferencesJson ?? {}) },
    createdAt: u.createdAt instanceof Date ? u.createdAt.toISOString() : String(u.createdAt),
  };
}

export function createAuthRoutes(options: AuthRouterOptions): Hono {
  const { db, bootstrapToken, sessionSecret, publicOrigin } = options;
  const router = new Hono();
  const rateLimit = createRateLimiter({ maxRequests: options.rateLimitMax ?? 30 });
  const requireAuth = createAuthMiddleware(db);
  const requireCsrf = createCsrfMiddleware();

  router.get('/status', async (c) => {
    const existingUsers = await db.select().from(users).limit(1);
    const bootstrapped = existingUsers.length > 0;
    const session = await resolveSessionFromContext(db, c);

    return c.json({
      bootstrapped,
      authenticated: Boolean(session),
      cfAccessEnabled: Boolean(process.env.CF_ACCESS_AUD?.trim()),
      user: session ? formatUser(session.user) : null,
      csrfToken: session ? session.csrfToken : null,
    });
  });

  router.post('/bootstrap/start', rateLimit, async (c) => {
    const existing = await db.select({ id: users.id }).from(users).limit(1);
    if (existing.length > 0) {
      return c.json({ error: 'Instance already initialized; bootstrap is permanently locked.' }, 403);
    }

    const parsed = bootstrapStartSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid bootstrap request', details: parsed.error.flatten() }, 400);
    }

    if (!timingSafeStringEqual(parsed.data.bootstrapToken, bootstrapToken)) {
      await recordAudit(db, {
        actor: 'anonymous',
        action: 'auth.bootstrap.rejected',
        targetType: 'system',
        detail: { reason: 'invalid_bootstrap_token' },
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json({ error: 'Invalid bootstrap token' }, 403);
    }

    const userId = `usr_${crypto.randomUUID().replace(/-/g, '')}`;
    const totpSecret = generateTotpSecret();
    const otpauthUri = buildOtpauthUri(totpSecret, parsed.data.username);

    const webauthnCfg = resolveWebAuthnConfig(
      c.req.url,
      c.req.header('host'),
      c.req.header('origin'),
    );
    const reg = await createRegistrationChallenge(db, webauthnCfg, {
      purpose: 'bootstrap',
      userId,
      username: parsed.data.username,
      displayName: parsed.data.displayName,
      existingPasskeys: [],
    });

    return c.json({
      userId,
      username: parsed.data.username,
      displayName: parsed.data.displayName,
      totpSecret,
      otpauthUri,
      challengeId: reg.challengeId,
      webauthnOptions: reg.options,
    });
  });

  router.post('/bootstrap/complete', rateLimit, async (c) => {
    const existing = await db.select({ id: users.id }).from(users).limit(1);
    if (existing.length > 0) {
      return c.json({ error: 'Instance already initialized; bootstrap is permanently locked.' }, 403);
    }

    const parsed = bootstrapCompleteSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid bootstrap completion payload', details: parsed.error.flatten() }, 400);
    }

    const data = parsed.data;
    if (!timingSafeStringEqual(data.bootstrapToken, bootstrapToken)) {
      return c.json({ error: 'Invalid bootstrap token' }, 403);
    }

    if (!verifyTotpCode(data.totpSecret, data.totpCode)) {
      return c.json({ error: 'Invalid TOTP verification code' }, 400);
    }

    let verifiedPasskey:
      | {
          credentialId: string;
          publicKeyBase64Url: string;
          counter: number;
          transports: string[];
        }
      | null = null;

    if (data.passkeyResponse && data.challengeId) {
      const ch = await consumeChallenge(db, data.challengeId, 'bootstrap');
      if (!ch) {
        return c.json({ error: 'WebAuthn challenge expired or invalid' }, 400);
      }
      const webauthnCfg = resolveWebAuthnConfig(
        c.req.url,
        c.req.header('host'),
        c.req.header('origin'),
      );
      try {
        verifiedPasskey = await verifyPasskeyRegistration(
          webauthnCfg,
          ch.challenge,
          data.passkeyResponse as RegistrationResponseJSON,
        );
      } catch (err) {
        return c.json({ error: (err as Error).message }, 400);
      }
    }

    // Re-check single-owner invariant immediately prior to insert
    const recheck = await db.select({ id: users.id }).from(users).limit(1);
    if (recheck.length > 0) {
      return c.json({ error: 'Instance already initialized; bootstrap is permanently locked.' }, 403);
    }

    const recoveryCodes = generateRecoveryCodes(10);
    const hashedRecovery = recoveryCodes.map((code) => hashRecoveryCode(code));

    await db.insert(users).values({
      id: data.userId,
      username: data.username,
      displayName: data.displayName,
      preferencesJson: DEFAULT_PREFERENCES,
    });

    await db.insert(credentials).values({
      id: `crd_${crypto.randomUUID().replace(/-/g, '')}`,
      userId: data.userId,
      kind: 'totp',
      label: 'Authenticator TOTP',
      secretEnc: encryptSecret(data.totpSecret, sessionSecret),
    });

    await db.insert(credentials).values({
      id: `crd_${crypto.randomUUID().replace(/-/g, '')}`,
      userId: data.userId,
      kind: 'recovery_codes',
      label: 'One-Time Recovery Codes',
      secretEnc: encryptSecret(JSON.stringify(hashedRecovery), sessionSecret),
    });

    if (verifiedPasskey) {
      await db.insert(credentials).values({
        id: `crd_${crypto.randomUUID().replace(/-/g, '')}`,
        userId: data.userId,
        kind: 'passkey',
        label: data.passkeyLabel ?? 'Primary Passkey',
        credentialId: verifiedPasskey.credentialId,
        publicKey: verifiedPasskey.publicKeyBase64Url,
        counter: verifiedPasskey.counter,
        transportsJson: verifiedPasskey.transports,
      });
    }

    const session = await createSession(db, c, data.userId, publicOrigin);
    const [createdUser] = await db.select().from(users).where(eq(users.id, data.userId)).limit(1);

    await recordAudit(db, {
      actor: data.username,
      action: 'auth.bootstrap',
      targetType: 'user',
      targetId: data.userId,
      detail: { passkeyBound: Boolean(verifiedPasskey), recoveryCodesCount: recoveryCodes.length },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    return c.json({
      user: formatUser(createdUser),
      csrfToken: session.csrfToken,
      recoveryCodes,
    });
  });

  router.post('/login/passkey/options', rateLimit, async (c) => {
    const passkeys = await db
      .select()
      .from(credentials)
      .where(eq(credentials.kind, 'passkey'));

    if (passkeys.length === 0) {
      return c.json({ error: 'No passkeys registered on this instance; please sign in with TOTP.' }, 400);
    }

    const webauthnCfg = resolveWebAuthnConfig(
      c.req.url,
      c.req.header('host'),
      c.req.header('origin'),
    );
    const { challengeId, options: authOpts } = await createAuthenticationChallenge(
      db,
      webauthnCfg,
      passkeys,
    );

    return c.json({ challengeId, options: authOpts });
  });

  router.post('/login/passkey/verify', rateLimit, async (c) => {
    const parsed = passkeyVerifySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid passkey assertion payload' }, 400);
    }

    const ch = await consumeChallenge(db, parsed.data.challengeId, 'login');
    if (!ch) {
      return c.json({ error: 'Passkey challenge expired or invalid' }, 400);
    }

    const webauthnCfg = resolveWebAuthnConfig(
      c.req.url,
      c.req.header('host'),
      c.req.header('origin'),
    );

    try {
      const cred = await verifyPasskeyAuthentication(
        db,
        webauthnCfg,
        ch.challenge,
        parsed.data.response as AuthenticationResponseJSON,
      );
      const [user] = await db.select().from(users).where(eq(users.id, cred.userId)).limit(1);
      if (!user) {
        return c.json({ error: 'Owner account not found' }, 401);
      }

      const session = await createSession(db, c, user.id, publicOrigin);
      await recordAudit(db, {
        actor: user.username,
        action: 'auth.login.passkey',
        targetType: 'credential',
        targetId: cred.id,
        detail: { label: cred.label },
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });

      return c.json({
        user: formatUser(user),
        csrfToken: session.csrfToken,
      });
    } catch (err) {
      await recordAudit(db, {
        actor: 'anonymous',
        action: 'auth.login.failed',
        targetType: 'passkey',
        detail: { reason: (err as Error).message },
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json({ error: (err as Error).message }, 401);
    }
  });

  router.post('/login/totp', rateLimit, async (c) => {
    const parsed = totpLoginSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid verification code format' }, 400);
    }

    const [owner] = await db.select().from(users).limit(1);
    if (!owner) {
      return c.json({ error: 'Instance is not bootstrapped yet' }, 400);
    }

    const userCreds = await db
      .select()
      .from(credentials)
      .where(eq(credentials.userId, owner.id));

    const totpCred = userCreds.find((cr) => cr.kind === 'totp' && cr.secretEnc);
    let matched = false;
    let usedRecoveryCode = false;

    if (totpCred?.secretEnc) {
      const secret = decryptSecret(totpCred.secretEnc, sessionSecret);
      if (verifyTotpCode(secret, parsed.data.code)) {
        matched = true;
        await db
          .update(credentials)
          .set({ lastUsedAt: new Date() })
          .where(eq(credentials.id, totpCred.id));
      }
    }

    if (!matched) {
      const recoveryCred = userCreds.find((cr) => cr.kind === 'recovery_codes' && cr.secretEnc);
      if (recoveryCred?.secretEnc) {
        const hashes = JSON.parse(decryptSecret(recoveryCred.secretEnc, sessionSecret)) as string[];
        const candidateHash = hashRecoveryCode(parsed.data.code);
        const idx = hashes.findIndex((h) => timingSafeStringEqual(h, candidateHash));
        if (idx !== -1) {
          matched = true;
          usedRecoveryCode = true;
          hashes.splice(idx, 1);
          await db
            .update(credentials)
            .set({
              secretEnc: encryptSecret(JSON.stringify(hashes), sessionSecret),
              lastUsedAt: new Date(),
            })
            .where(eq(credentials.id, recoveryCred.id));
        }
      }
    }

    if (!matched) {
      await recordAudit(db, {
        actor: owner.username,
        action: 'auth.login.failed',
        targetType: 'totp',
        detail: { reason: 'invalid_code' },
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json({ error: 'Invalid TOTP or recovery code' }, 401);
    }

    const session = await createSession(db, c, owner.id, publicOrigin);
    await recordAudit(db, {
      actor: owner.username,
      action: usedRecoveryCode ? 'auth.login.recovery_code' : 'auth.login.totp',
      targetType: 'user',
      targetId: owner.id,
      detail: { usedRecoveryCode },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    return c.json({
      user: formatUser(owner),
      csrfToken: session.csrfToken,
      usedRecoveryCode,
    });
  });

  // Protected authenticated endpoints
  const authed = new Hono<AuthEnv>();
  authed.use('*', requireAuth);
  authed.use('*', requireCsrf);

  authed.post('/logout', async (c) => {
    const auth = c.get('auth');
    await destroySession(db, c);
    await recordAudit(db, {
      actor: auth.user.username,
      action: 'auth.logout',
      targetType: 'session',
      targetId: auth.sessionId.slice(0, 12),
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });
    return c.json({ ok: true });
  });

  authed.get('/credentials', async (c) => {
    const auth = c.get('auth');
    const rows = await db
      .select()
      .from(credentials)
      .where(eq(credentials.userId, auth.userId));

    const items = rows.map((r) => {
      let remainingRecoveryCodes: number | undefined;
      if (r.kind === 'recovery_codes' && r.secretEnc) {
        try {
          const parsed = JSON.parse(decryptSecret(r.secretEnc, sessionSecret)) as string[];
          remainingRecoveryCodes = parsed.length;
        } catch {
          remainingRecoveryCodes = 0;
        }
      }
      return {
        id: r.id,
        kind: r.kind,
        label: r.label,
        credentialId: r.credentialId,
        transports: r.transportsJson,
        remainingRecoveryCodes,
        lastUsedAt: r.lastUsedAt instanceof Date ? r.lastUsedAt.toISOString() : r.lastUsedAt,
        createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
      };
    });

    return c.json({ items });
  });

  authed.post('/passkeys/options', async (c) => {
    const auth = c.get('auth');
    const existingPasskeys = await db
      .select()
      .from(credentials)
      .where(and(eq(credentials.userId, auth.userId), eq(credentials.kind, 'passkey')));

    const webauthnCfg = resolveWebAuthnConfig(
      c.req.url,
      c.req.header('host'),
      c.req.header('origin'),
    );
    const { challengeId, options: regOpts } = await createRegistrationChallenge(db, webauthnCfg, {
      purpose: 'register',
      userId: auth.userId,
      username: auth.user.username,
      displayName: auth.user.displayName,
      existingPasskeys,
    });

    return c.json({ challengeId, options: regOpts });
  });

  authed.post('/passkeys/verify', async (c) => {
    const auth = c.get('auth');
    const parsed = passkeyVerifySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid passkey registration payload' }, 400);
    }

    const ch = await consumeChallenge(db, parsed.data.challengeId, 'register');
    if (!ch || ch.userId !== auth.userId) {
      return c.json({ error: 'Registration challenge expired or invalid' }, 400);
    }

    const webauthnCfg = resolveWebAuthnConfig(
      c.req.url,
      c.req.header('host'),
      c.req.header('origin'),
    );

    try {
      const verified = await verifyPasskeyRegistration(
        webauthnCfg,
        ch.challenge,
        parsed.data.response as RegistrationResponseJSON,
      );
      const id = `crd_${crypto.randomUUID().replace(/-/g, '')}`;
      const label = parsed.data.label ?? `Passkey (${new Date().toISOString().slice(0, 10)})`;

      await db.insert(credentials).values({
        id,
        userId: auth.userId,
        kind: 'passkey',
        label,
        credentialId: verified.credentialId,
        publicKey: verified.publicKeyBase64Url,
        counter: verified.counter,
        transportsJson: verified.transports,
      });

      await recordAudit(db, {
        actor: auth.user.username,
        action: 'auth.passkey.added',
        targetType: 'credential',
        targetId: id,
        detail: { label },
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });

      return c.json({ id, label, credentialId: verified.credentialId });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  authed.delete('/passkeys/:id', async (c) => {
    const auth = c.get('auth');
    const targetId = c.req.param('id');
    const userCreds = await db
      .select()
      .from(credentials)
      .where(eq(credentials.userId, auth.userId));

    const target = userCreds.find((cr) => cr.id === targetId && cr.kind === 'passkey');
    if (!target) {
      return c.json({ error: 'Passkey not found' }, 404);
    }

    // Must retain at least 1 login factor (passkey or totp)
    const loginFactors = userCreds.filter((cr) => cr.kind === 'passkey' || cr.kind === 'totp');
    if (loginFactors.length <= 1) {
      return c.json({ error: 'Cannot remove the last authentication credential' }, 400);
    }

    await db.delete(credentials).where(eq(credentials.id, targetId));
    await recordAudit(db, {
      actor: auth.user.username,
      action: 'auth.passkey.deleted',
      targetType: 'credential',
      targetId,
      detail: { label: target.label },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    return c.json({ ok: true });
  });

  authed.patch('/preferences', async (c) => {
    const auth = c.get('auth');
    const parsed = preferencesPatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid preferences update', details: parsed.error.flatten() }, 400);
    }

    const merged = {
      ...DEFAULT_PREFERENCES,
      ...(auth.user.preferencesJson ?? {}),
      ...parsed.data,
    };

    await db
      .update(users)
      .set({ preferencesJson: merged })
      .where(eq(users.id, auth.userId));

    await recordAudit(db, {
      actor: auth.user.username,
      action: 'user.preferences.updated',
      targetType: 'user',
      targetId: auth.userId,
      detail: parsed.data,
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    return c.json({ preferences: merged });
  });

  router.route('/', authed);
  return router;
}
