/** Small fetch helper with retry on rate limits and transient server errors. */
export interface HttpOptions {
  retries?: number;
  baseDelayMs?: number;
  fetchImpl?: typeof fetch;
}

export async function postJson(url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal | undefined, o: HttpOptions = {}): Promise<unknown> {
  const f = o.fetchImpl ?? fetch;
  const max = o.retries ?? 3;
  let last = '';
  for (let i = 0; i <= max; i++) {
    const res = await f(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
    if (res.ok) return res.json();
    last = `${res.status} ${(await res.text()).slice(0, 300)}`;
    const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
    if (!retryable || i === max) break;
    const ra = Number(res.headers.get('retry-after'));
    const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 30_000) : (o.baseDelayMs ?? 500) * 2 ** i;
    await new Promise((r) => setTimeout(r, wait));
  }
  throw new Error(`provider request failed: ${last}`);
}
