import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type DbHandle } from '../src/db/index.js';
import { hosts, pairingCodes } from '../src/db/schema.js';
import type { HostHub } from '../src/hosts/hub.js';
import { createHostRoutes, createPublicHostPairRoute } from '../src/hosts/routes.js';

describe('one-time host pairing', () => {
  let handle: DbHandle;
  let publicRoutes: ReturnType<typeof createPublicHostPairRoute>;
  let hostRoutes: ReturnType<typeof createHostRoutes>;

  beforeAll(async () => {
    handle = await createDb('memory://');
    await handle.ensureSchema();
    publicRoutes = createPublicHostPairRoute(handle.db);
    hostRoutes = createHostRoutes(handle.db, {} as HostHub);
  });

  afterAll(async () => {
    await handle?.close();
  });

  async function createCode(expiresAt = new Date(Date.now() + 60_000)) {
    const id = randomUUID();
    const shortCode = randomBytes(4).toString('hex').toUpperCase();
    const code = `${shortCode.slice(0, 4)}-${shortCode.slice(4)}`;
    await handle.db.insert(pairingCodes).values({ id, code, expiresAt });
    return { id, code };
  }

  function redeem(code: string, name: string) {
    return publicRoutes.request('/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name, os: 'linux', arch: 'amd64', version: '0.4.35' }),
    });
  }

  async function status(id: string) {
    const response = await hostRoutes.request(`/pairing-codes/${id}`);
    expect(response.headers.get('cache-control')).toBe('no-store');
    return (await response.json() as { status: string }).status;
  }

  it('issues credentials to only one competing redemption', async () => {
    const { code, id } = await createCode();
    const responses = await Promise.all([redeem(code, 'pair-race-a'), redeem(code, 'pair-race-b')]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 401]);
    const rejected = responses.find((response) => response.status === 401)!;
    expect(await rejected.json()).toEqual({ code: 'already_used', error: 'Pairing code already used' });
    expect(await status(id)).toBe('already_used');
    const [winner] = await handle.db.select({ name: hosts.name }).from(hosts).where(eq(hosts.name, 'pair-race-a'));
    const [other] = await handle.db.select({ name: hosts.name }).from(hosts).where(eq(hosts.name, 'pair-race-b'));
    expect(Number(Boolean(winner)) + Number(Boolean(other))).toBe(1);
  });

  it('rolls back the claim when inserting the host fails and accepts the same code on retry', async () => {
    await handle.executeRaw("ALTER TABLE hosts ADD CONSTRAINT fixture_host_insert CHECK (name <> 'pair-fixture-reject')");
    const { code, id } = await createCode();
    expect(await status(id)).toBe('ready');
    const failed = await redeem(code, 'pair-fixture-reject');
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ code: 'pairing_retryable' });
    const [row] = await handle.db.select().from(pairingCodes).where(eq(pairingCodes.id, id));
    expect(row?.usedAt).toBeNull();
    expect(await status(id)).toBe('pairing_retryable');
    expect((await redeem(code, 'pair-fixture-retry')).status).toBe(201);
    expect(await status(id)).toBe('already_used');
  });

  it('distinguishes expired codes from consumed ones', async () => {
    const { code, id } = await createCode(new Date(Date.now() - 1000));
    const response = await redeem(code, 'pair-fixture-expired');
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ code: 'expired', error: 'Pairing code expired' });
    expect(await status(id)).toBe('expired');
  });
});
