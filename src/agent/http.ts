/** Small fetch helper: retries rate limits and transient server errors, stops at once on errors that will not clear. */
export interface HttpOptions {
  retries?: number;
  baseDelayMs?: number;
  fetchImpl?: typeof fetch;
}

/** A 429 that means "you are out of budget", not "slow down": retrying only wastes time. */
const OUT_OF_BUDGET = /spending cap|monthly (spend|spending)|insufficient[_ ]quota|billing|exceeded your current quota|credit balance|usage limit/i;

export async function postJson(url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal | undefined, o: HttpOptions = {}): Promise<unknown> {
  const f = o.fetchImpl ?? fetch;
  const max = o.retries ?? 5;
  let last = '';
  for (let i = 0; i <= max; i++) {
    const res = await f(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
    if (res.ok) return res.json();
    const text = (await res.text()).slice(0, 400);
    last = `${res.status} ${text}`;
    if (res.status === 429 && OUT_OF_BUDGET.test(text)) throw new Error(`provider budget exhausted (not retried): ${last}`);
    const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
    if (!retryable || i === max) break;
    const ra = Number(res.headers.get('retry-after'));
    const backoff = Math.min((o.baseDelayMs ?? 1000) * 2 ** i, 30_000);
    const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60_000) : backoff + Math.floor(Math.random() * 250);
    await new Promise((r) => setTimeout(r, wait));
  }
  throw new Error(`provider request failed: ${last}`);
}
