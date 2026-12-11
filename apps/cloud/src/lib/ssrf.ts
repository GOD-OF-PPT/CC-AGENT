import dns from 'node:dns/promises';
import net from 'node:net';

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isBlockedIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().split('%')[0] ?? '';
  if (!ip || ip === '::' || ip === '::1' || ip === '0:0:0:0:0:0:0:1' || ip === '0:0:0:0:0:0:0:0') {
    return true;
  }
  if (ip.startsWith('::ffff:')) {
    const v4 = ip.slice('::ffff:'.length);
    if (net.isIPv4(v4)) return isBlockedIpv4(v4);
    // Hex-encoded IPv4-mapped IPv6 (e.g. ::ffff:7f00:1)
    return true;
  }
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // fc00::/7 unique local
  if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
    return true; // fe80::/10 link-local
  }
  if (ip.startsWith('ff')) return true; // multicast
  return false;
}

export function isBlockedIpAddress(ip: string): boolean {
  const ver = net.isIP(ip);
  if (ver === 4) return isBlockedIpv4(ip);
  if (ver === 6) return isBlockedIpv6(ip);
  return true;
}

/**
 * Validates that a URL is safe to probe directly from the Cloud Control Plane when no online
 * Host is available. Local / LAN / intranet endpoints must be probed via an online cc-host.
 */
export async function assertSafePublicEndpoint(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SsrfBlockedError('无效的 Base URL 格式');
  }

  const allowHttp = process.env.CC_ALLOW_CLOUD_HTTP_PROBE === '1';
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new SsrfBlockedError(
      '无在线宿主机时，云端直连探测仅允许公网 HTTPS 地址（本地 http:// / 局域网端点请确保宿主机在线后通过宿主机探测）',
    );
  }
  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError('Base URL 中禁止包含内嵌用户名或密码');
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new SsrfBlockedError('云端直连禁止访问本地或内网域名，请通过在线宿主机探测');
  }

  if (net.isIP(host)) {
    if (isBlockedIpAddress(host)) {
      throw new SsrfBlockedError(`云端直连禁止访问回环、私网或元数据地址 (${host})，请通过在线宿主机探测`);
    }
    return parsed;
  }

  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = await dns.lookup(host, { all: true });
  } catch (err) {
    throw new SsrfBlockedError(`域名解析失败 (${host}): ${(err as Error).message}`);
  }
  if (!resolved || resolved.length === 0) {
    throw new SsrfBlockedError(`域名未解析出有效地址 (${host})`);
  }
  for (const entry of resolved) {
    if (isBlockedIpAddress(entry.address)) {
      throw new SsrfBlockedError(
        `域名 ${host} 解析到受保护的内网/回环地址 (${entry.address})，云端直连已拦截，请通过在线宿主机探测`,
      );
    }
  }
  return parsed;
}
