/**
 * Per-IP counters for the anonymous surface.
 *
 * The visitor routes are the only ones that take work from someone who has not
 * authenticated: creating a conversation allocates rows, and posting a message
 * can spend an AI turn on the ollama box. Without a bound, a public widget is
 * an open invitation.
 *
 * In-process, like the login throttle in `auth/middleware.ts`, and carrying the
 * same caveat: it is per-process, so running more than one instance multiplies
 * every limit. Both belong in Redis alongside the event bus when this stops
 * being a single process — see the README's porting notes.
 */

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();

/**
 * Guards against unbounded growth from a wide spread of client IPs. Entries are
 * tiny and expire on their own, but nothing else would ever remove them.
 */
const MAX_TRACKED = 10_000;

export interface LimitResult {
  ok: boolean;
  retryAfterSeconds: number;
}

/**
 * Counts one hit against a fixed window and reports whether it is allowed.
 *
 * Fixed window rather than sliding: it is one integer per key, the failure mode
 * (a burst spanning a window boundary) is harmless here, and the limits are set
 * far enough above real use that the imprecision never decides anything.
 */
export function consume(bucket: string, key: string, limit: number, windowMs: number): LimitResult {
  const now = Date.now();
  const id = `${bucket}:${key}`;
  const existing = buckets.get(id);

  if (!existing || existing.resetAt <= now) {
    if (buckets.size >= MAX_TRACKED) sweep(now);
    buckets.set(id, { count: 1, resetAt: now + windowMs });
    return { ok: true, retryAfterSeconds: 0 };
  }

  existing.count += 1;
  if (existing.count > limit) {
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) };
  }

  return { ok: true, retryAfterSeconds: 0 };
}

function sweep(now: number): void {
  for (const [id, b] of buckets) {
    if (b.resetAt <= now) buckets.delete(id);
  }
}

/** Test seam; also useful from a REPL when tuning limits. */
export function reset(): void {
  buckets.clear();
}
