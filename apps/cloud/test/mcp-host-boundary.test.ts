import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { hosts, projects, tasks } from '../src/db/schema.js';
import { sha256Hex } from '../src/auth/session.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';

describe('host-authenticated MCP task boundary', () => {
  const servers: RunningCloudServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('rejects a host token from impersonating a task owned by another host', async () => {
    const server = await startCloudServer({ port: 0, databaseUrl: 'pglite://memory' });
    servers.push(server);
    const ownerToken = crypto.randomBytes(24).toString('hex');
    const foreignToken = crypto.randomBytes(24).toString('hex');

    await server.dbHandle.db.insert(hosts).values([
      {
        id: 'hst_mcp_owner',
        name: 'owner-host',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.22',
        tokenHash: sha256Hex(ownerToken),
      },
      {
        id: 'hst_mcp_foreign',
        name: 'foreign-host',
        os: 'darwin',
        arch: 'arm64',
        version: '0.4.22',
        tokenHash: sha256Hex(foreignToken),
      },
    ]);
    await server.dbHandle.db.insert(projects).values({
      id: 'prj_mcp_foreign',
      hostId: 'hst_mcp_foreign',
      name: 'foreign-project',
      repoPath: '/tmp/foreign-project',
    });
    await server.dbHandle.db.insert(tasks).values({
      id: 'tsk_mcp_foreign',
      projectId: 'prj_mcp_foreign',
      hostId: 'hst_mcp_foreign',
      title: 'foreign task',
      description: 'private task context',
      harness: 'codex',
      model: 'gpt-5.4',
    });

    const response = await fetch(`${server.url}/api/mcp/host`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/json',
        'x-cc-task-id': 'tsk_mcp_foreign',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'whoami_task', arguments: {} },
      }),
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { error?: { message?: string } };
    expect(body.error?.message).toContain('not owned by the authenticated host');
  });
});
