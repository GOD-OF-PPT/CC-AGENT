import crypto from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { and, eq } from 'drizzle-orm';
import type { AppDb } from '../db/index.js';
import { credentials, webauthnChallenges, type CredentialRow } from '../db/schema.js';

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export interface WebAuthnConfig {
  rpName: string;
  rpID: string;
  origin: string;
}

function parseHttpOriginUrl(raw?: string): URL | null {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed;
    }
  } catch {
    // Ignore malformed client Origin headers (e.g. sandboxed iframe `Origin: null`)
  }
  return null;
}

export function resolveWebAuthnConfig(reqUrl: string, hostHeader?: string, originHeader?: string): WebAuthnConfig {
  const envOrigin = process.env.PUBLIC_ORIGIN?.trim();
  const envRpId = process.env.RP_ID?.trim();
  const envParsed = parseHttpOriginUrl(envOrigin);
  const headerParsed = envParsed ? null : parseHttpOriginUrl(originHeader);
  const parsed = envParsed ?? headerParsed ?? parseHttpOriginUrl(reqUrl) ?? new URL('http://localhost');
  const rpID = envRpId || (hostHeader ? hostHeader.split(':')[0] : parsed.hostname);
  return {
    rpName: 'CC-AGENT',
    rpID,
    origin: envParsed
      ? envOrigin!
      : headerParsed
        ? `${headerParsed.protocol}//${headerParsed.host}`
        : `${parsed.protocol}//${parsed.host}`,
  };
}

export async function createRegistrationChallenge(
  db: AppDb,
  config: WebAuthnConfig,
  params: {
    purpose: 'bootstrap' | 'register';
    userId: string;
    username: string;
    displayName: string;
    existingPasskeys: CredentialRow[];
  },
) {
  const options = await generateRegistrationOptions({
    rpName: config.rpName,
    rpID: config.rpID,
    userName: params.username,
    userDisplayName: params.displayName,
    userID: Buffer.from(params.userId, 'utf8'),
    attestationType: 'none',
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'preferred',
    },
    excludeCredentials: params.existingPasskeys
      .filter((k) => Boolean(k.credentialId))
      .map((k) => ({
        id: k.credentialId!,
        transports: (k.transportsJson ?? []) as AuthenticatorTransportFuture[],
      })),
  });

  const challengeId = `chg_${crypto.randomUUID().replace(/-/g, '')}`;
  await db.insert(webauthnChallenges).values({
    id: challengeId,
    challenge: options.challenge,
    purpose: params.purpose,
    userId: params.userId,
    expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
  });

  return { challengeId, options };
}

export async function consumeChallenge(
  db: AppDb,
  challengeId: string,
  expectedPurpose: string,
): Promise<{ challenge: string; userId: string | null } | null> {
  // Single atomic DELETE ... RETURNING prevents concurrent replay of a one-time challenge
  const deleted = await db
    .delete(webauthnChallenges)
    .where(and(eq(webauthnChallenges.id, challengeId), eq(webauthnChallenges.purpose, expectedPurpose)))
    .returning({
      challenge: webauthnChallenges.challenge,
      userId: webauthnChallenges.userId,
      expiresAt: webauthnChallenges.expiresAt,
    });

  const row = deleted[0];
  if (!row || row.expiresAt.getTime() <= Date.now()) {
    return null;
  }
  return { challenge: row.challenge, userId: row.userId };
}

export async function verifyPasskeyRegistration(
  config: WebAuthnConfig,
  expectedChallenge: string,
  response: RegistrationResponseJSON,
) {
  const verification = await verifyRegistrationResponse({
    response,
    expectedChallenge,
    expectedOrigin: config.origin,
    expectedRPID: config.rpID,
    requireUserVerification: false,
  });

  if (!verification.verified || !verification.registrationInfo) {
    throw new Error('Passkey registration verification failed');
  }

  const { credential } = verification.registrationInfo;
  return {
    credentialId: credential.id,
    publicKeyBase64Url: Buffer.from(credential.publicKey).toString('base64url'),
    counter: credential.counter,
    transports: credential.transports ?? [],
  };
}

export async function createAuthenticationChallenge(
  db: AppDb,
  config: WebAuthnConfig,
  passkeys: CredentialRow[],
) {
  const options = await generateAuthenticationOptions({
    rpID: config.rpID,
    userVerification: 'preferred',
    allowCredentials: passkeys
      .filter((k) => Boolean(k.credentialId))
      .map((k) => ({
        id: k.credentialId!,
        transports: (k.transportsJson ?? []) as AuthenticatorTransportFuture[],
      })),
  });

  const challengeId = `chg_${crypto.randomUUID().replace(/-/g, '')}`;
  await db.insert(webauthnChallenges).values({
    id: challengeId,
    challenge: options.challenge,
    purpose: 'login',
    userId: passkeys[0]?.userId ?? null,
    expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
  });

  return { challengeId, options };
}

export async function verifyPasskeyAuthentication(
  db: AppDb,
  config: WebAuthnConfig,
  expectedChallenge: string,
  response: AuthenticationResponseJSON,
): Promise<CredentialRow> {
  const rows = await db
    .select()
    .from(credentials)
    .where(and(eq(credentials.kind, 'passkey'), eq(credentials.credentialId, response.id)))
    .limit(1);

  const cred = rows[0];
  if (!cred || !cred.publicKey || !cred.credentialId) {
    throw new Error('Passkey credential not recognized');
  }

  const verification = await verifyAuthenticationResponse({
    response,
    expectedChallenge,
    expectedOrigin: config.origin,
    expectedRPID: config.rpID,
    credential: {
      id: cred.credentialId,
      publicKey: new Uint8Array(Buffer.from(cred.publicKey, 'base64url')),
      counter: cred.counter,
      transports: (cred.transportsJson ?? []) as AuthenticatorTransportFuture[],
    },
    requireUserVerification: false,
  });

  if (!verification.verified) {
    throw new Error('Passkey authentication failed');
  }

  await db
    .update(credentials)
    .set({
      counter: verification.authenticationInfo.newCounter,
      lastUsedAt: new Date(),
    })
    .where(eq(credentials.id, cred.id));

  return cred;
}
