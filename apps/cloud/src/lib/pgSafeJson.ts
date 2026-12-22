const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

// Odd-backslash JSON `\u0000` escape (actual NUL character serialized by JSON.stringify).
// Even-backslash `\\u0000` represents literal user text `\u0000` and is preserved intact.
const JSON_NULL_ESCAPE_RE = /(?<!\\)((?:\\\\)*)\\u0000/gi;
const JSON_LONE_HIGH_SURROGATE_RE =
  /(?<!\\)((?:\\\\)*)\\u[dD][89abAB][0-9a-fA-F]{2}(?!\\u[dD][c-fC-F][0-9a-fA-F]{2})/g;
const JSON_LONE_LOW_SURROGATE_RE =
  /(?<!\\u[dD][89abAB][0-9a-fA-F]{2})(?<!\\)((?:\\\\)*)\\u[dD][c-fC-F][0-9a-fA-F]{2}/g;

/**
 * Strips raw NUL characters (`\u0000`) and replaces lone UTF-16 surrogates with U+FFFD
 * so PostgreSQL TEXT and JSONB columns never reject strings with 22P05 / 08P01.
 * Zero-allocation fast path when the string is already PostgreSQL-safe.
 */
export function sanitizePgString(str: string): string {
  const hasNull = str.indexOf('\0') !== -1;
  const hasLoneSurrogate = LONE_SURROGATE_RE.test(str);
  if (!hasNull && !hasLoneSurrogate) {
    return str;
  }
  const noNull = hasNull ? str.replace(/\u0000/g, '') : str;
  if (!hasLoneSurrogate) {
    return noNull;
  }
  const withWellFormed = noNull as string & { toWellFormed?: () => string };
  return typeof withWellFormed.toWellFormed === 'function'
    ? withWellFormed.toWellFormed()
    : noNull.replace(LONE_SURROGATE_GLOBAL_RE, '\uFFFD');
}

/**
 * Sanitizes strings already serialized for PostgreSQL (including JSONB parameters
 * produced by Drizzle's `JSON.stringify`), stripping raw NUL bytes, odd-backslash
 * `\u0000` JSON escapes, and lone surrogate escapes while preserving literal `\\u0000` text.
 */
export function sanitizePgJsonEscapeString(str: string): string {
  let out = sanitizePgString(str);
  if (out.indexOf('\\u') === -1 && out.indexOf('\\U') === -1) {
    return out;
  }
  out = out.replace(JSON_NULL_ESCAPE_RE, '$1');
  out = out.replace(JSON_LONE_HIGH_SURROGATE_RE, '$1\\uFFFD');
  out = out.replace(JSON_LONE_LOW_SURROGATE_RE, '$1\\uFFFD');
  return out;
}

function sanitizePgValueInner(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return sanitizePgString(value);
  }
  if (
    value === null ||
    typeof value !== 'object' ||
    value instanceof Date ||
    Buffer.isBuffer(value) ||
    ArrayBuffer.isView(value)
  ) {
    return value;
  }
  if (seen.has(value)) {
    return value;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    let changed = false;
    const next = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const orig = value[i];
      const cleaned = sanitizePgValueInner(orig, seen);
      if (cleaned !== orig) changed = true;
      next[i] = cleaned;
    }
    return changed ? next : value;
  }

  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }

  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const k of keys) {
    const cleanKey = sanitizePgString(k);
    const origVal = obj[k];
    const cleanVal = sanitizePgValueInner(origVal, seen);
    if (cleanKey !== k || cleanVal !== origVal) {
      changed = true;
    }
    next[cleanKey] = cleanVal;
  }
  return changed ? next : value;
}

/**
 * Recursively strips PostgreSQL-invalid `\u0000` characters and lone UTF-16 surrogates
 * from strings, arrays, and plain object keys/values without mutating the original object
 * (and returning the original reference untouched when no changes are needed).
 */
export function sanitizePgValue<T>(value: T): T {
  if (typeof value === 'string') {
    return sanitizePgString(value) as T;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  return sanitizePgValueInner(value, new WeakSet<object>()) as T;
}

/**
 * Sanitizes bound SQL query parameters right before `node-postgres` dispatches them
 * to PostgreSQL (covering both Drizzle JSONB stringified payloads and raw TEXT params).
 */
export function sanitizePgQueryParams(
  values: unknown[] | undefined,
): unknown[] | undefined {
  if (!Array.isArray(values) || values.length === 0) {
    return values;
  }
  let changed = false;
  const next = new Array<unknown>(values.length);
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    let cleaned: unknown;
    if (typeof v === 'string') {
      cleaned = sanitizePgJsonEscapeString(v);
    } else if (v !== null && typeof v === 'object') {
      cleaned = sanitizePgValue(v);
    } else {
      cleaned = v;
    }
    if (cleaned !== v) changed = true;
    next[i] = cleaned;
  }
  return changed ? next : values;
}
