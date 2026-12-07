import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppDb } from '../db/index.js';
import { authSessions, users, type UserRow } from '../db/schema.js';

export const SESSION_COOKIE_NAME = 'cc_session';
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

export interface AuthSessionRecord {
  sessionId: string;
  userId: string;
  csrfToken: string;
  expiresAt: Date;
  user: UserRow;
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function getClientIp(c: Context): string {
  const cf = c.req.header('cf-connecting-ip');
  if (cf) return cf.trim();
  const xff = c.req.header('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  return '127.0.0.1';
}

export function isSecureRequest(c: Context, publicOrigin?: string): boolean {
  if (publicOrigin?.startsWith('https://')) return true;
  if (c.req.header('x-forwarded-proto') === 'https') return true;
  return c.req.url.startsWith('https://');
}

export async function createSession(
  db: AppDb,
  c: Context,
  userId: string,
  publicOrigin?: string,
): Promise<{ rawToken: string; csrfToken: string; expiresAt: Date }> {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const sessionId = sha256Hex(rawToken);
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  await db.insert(authSessions).values({
    id: sessionId,
    userId,
    csrfToken,
    userAgent: c.req.header('user-agent') ?? null,
    ip: getClientIp(c),
    expiresAt,
  });

  setCookie(c, SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    secure: isSecureRequest(c, publicOrigin),
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });

  return { rawToken, csrfToken, expiresAt };
}

export async function resolveSessionFromToken(
  db: AppDb,
  rawToken: string | undefined,
): Promise<AuthSessionRecord | null> {
  if (!rawToken) return null;
  const sessionId = sha256Hex(rawToken);
  const rows = await db
    .select({
      session: authSessions,
      user: users,
    })
    .from(authSessions)
    .innerJoin(users, eq(authSessions.userId, users.id))
    .where(eq(authSessions.id, sessionId))
    .limit(1);

  if (rows.length === 0) return null;
  const { session, user } = rows[0];
  if (session.expiresAt.getTime() <= Date.now()) {
    await db.delete(authSessions).where(eq(authSessions.id, sessionId));
    return null;
  }

  return {
    sessionId: session.id,
    userId: session.userId,
    csrfToken: session.csrfToken,
    expiresAt: session.expiresAt,
    user,
  };
}

export async function resolveSessionFromContext(
  db: AppDb,
  c: Context,
): Promise<AuthSessionRecord | null> {
  const rawToken = getCookie(c, SESSION_COOKIE_NAME);
  return resolveSessionFromToken(db, rawToken);
}

export async function destroySession(db: AppDb, c: Context): Promise<void> {
  const rawToken = getCookie(c, SESSION_COOKIE_NAME);
  if (rawToken) {
    await db.delete(authSessions).where(eq(authSessions.id, sha256Hex(rawToken)));
  }
  deleteCookie(c, SESSION_COOKIE_NAME, { path: '/' });
}
