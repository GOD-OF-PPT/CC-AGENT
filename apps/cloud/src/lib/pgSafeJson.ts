const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

// Single-pass matcher for odd-backslash JSON `\u0000` and surrogate escape sequences.
// Even-backslash sequences (`\\u0000`, `\\uD800`) represent literal user text and are skipped,
// valid surrogate pairs (`\uD83D\uDE00`) are preserved intact, and lone surrogates (including
// `\\uD800\uDC00` where the preceding `\\uD800` is literal text) are replaced with `\uFFFD`.
const JSON_ESCAPE_TOKEN_RE =
  /(?<!\\)((?:\\\\)*)\\u(?:0000|([dD][89abAB][0-9a-fA-F]{2})(?:\\u([dD][c-fC-F][0-9a-fA-F]{2}))?|([dD][c-fC-F][0-9a-fA-F]{2}))/gi;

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
  // Replace lone surrogates BEFORE stripping NUL so `\uD800\u0000\uDC00` becomes `\uFFFD\uFFFD`
  // rather than fusing two unrelated lone surrogates into a bogus supplementary code point.
  let out = str;
  if (hasLoneSurrogate) {
    const withWellFormed = out as string & { toWellFormed?: () => string };
    out =
      typeof withWellFormed.toWellFormed === 'function'
        ? withWellFormed.toWellFormed()
        : out.replace(LONE_SURROGATE_GLOBAL_RE, '\uFFFD');
  }
  return hasNull ? out.replace(/\u0000/g, '') : out;
}

function trySanitizeSerializedJson(str: string): string | null {
  const trimmed = str.trim();
  if (trimmed.length < 2) return null;
  const first = trimmed.charCodeAt(0);
  const last = trimmed.charCodeAt(trimmed.length - 1);
  const looksLikeJson =
    (first === 123 && last === 125) || // { ... }
    (first === 91 && last === 93) || // [ ... ]
    (first === 34 && last === 34); // " ... "
  if (!looksLikeJson) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const cleaned = sanitizePgValue(parsed);
  return cleaned === parsed ? str : JSON.stringify(cleaned);
}

/**
 * Sanitizes strings already serialized for PostgreSQL (including JSONB parameters
 * produced by Drizzle's `JSON.stringify`), stripping raw NUL bytes, odd-backslash
 * `\u0000` JSON escapes, and lone surrogate escapes while preserving literal `\\u0000` text.
 */
export function sanitizePgJsonEscapeString(str: string): string {
  const base = sanitizePgString(str);
  if (base.indexOf('\\u') === -1 && base.indexOf('\\U') === -1) {
    return base;
  }
  const jsonCleaned = trySanitizeSerializedJson(base);
  if (jsonCleaned !== null) {
    return jsonCleaned;
  }
  return base.replace(
    JSON_ESCAPE_TOKEN_RE,
    (match, evenSlashes: string, high?: string, lowPair?: string, loneLow?: string) => {
      if (high) {
        return lowPair ? match : `${evenSlashes}\\uFFFD`;
      }
      if (loneLow) {
        return `${evenSlashes}\\uFFFD`;
      }
      return evenSlashes;
    },
  );
}

function sanitizePgValueInner(
  value: unknown,
  memo: WeakMap<object, unknown>,
  inProgress: WeakSet<object>,
): unknown {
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
  if (memo.has(value)) {
    return memo.get(value);
  }
  if (inProgress.has(value)) {
    return value;
  }
  inProgress.add(value);

  if (Array.isArray(value)) {
    let changed = false;
    const next = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const orig = value[i];
      const cleaned = sanitizePgValueInner(orig, memo, inProgress);
      if (cleaned !== orig) changed = true;
      next[i] = cleaned;
    }
    inProgress.delete(value);
    const result = changed ? next : value;
    memo.set(value, result);
    return result;
  }

  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    inProgress.delete(value);
    memo.set(value, value);
    return value;
  }

  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  let changed = false;
  const next: Record<string, unknown> = proto === null ? Object.create(null) : {};
  for (const k of keys) {
    const cleanKey = sanitizePgString(k);
    const origVal = obj[k];
    const cleanVal = sanitizePgValueInner(origVal, memo, inProgress);
    if (cleanKey !== k || cleanVal !== origVal) {
      changed = true;
    }
    if (cleanKey === '__proto__') {
      Object.defineProperty(next, cleanKey, {
        value: cleanVal,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      next[cleanKey] = cleanVal;
    }
  }
  inProgress.delete(value);
  const result = changed ? next : value;
  memo.set(value, result);
  return result;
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
  return sanitizePgValueInner(value, new WeakMap<object, unknown>(), new WeakSet<object>()) as T;
}

/**
 * Sanitizes bound SQL query parameters right before `node-postgres` / `PGlite` dispatches them
 * to PostgreSQL: strips raw NUL bytes and lone UTF-16 surrogates from all strings, and strips
 * JSON `\u0000`/lone-surrogate escapes ONLY on serialized JSON payloads so plain TEXT columns
 * containing literal `\u0000` or `\uD800` text are preserved intact.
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
      const base = sanitizePgString(v);
      if (base.indexOf('\\u') !== -1 || base.indexOf('\\U') !== -1) {
        const jsonCleaned = trySanitizeSerializedJson(base);
        cleaned = jsonCleaned !== null ? jsonCleaned : base;
      } else {
        cleaned = base;
      }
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
