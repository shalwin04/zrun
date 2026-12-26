/** Small fetch helper: retries rate limits and transient server errors, stops at once on errors that will not clear. */
export interface HttpOptions {
  retries?: number;
  baseDelayMs?: number;
  fetchImpl?: typeof fetch;
  /** Give up on a request that has not answered after this long (default 5 minutes). For streams: no data for this long. */
  timeoutMs?: number;
  /** Stream the response (server-sent events) instead of waiting for the whole reply. */
  stream?: boolean;
}

/** A 429 that means "you are out of budget", not "slow down": retrying only wastes time. */
const OUT_OF_BUDGET = /spending cap|monthly (spend|spending)|insufficient[_ ]quota|billing|exceeded your current quota|credit balance|usage limit/i;

export class AbortedError extends Error {
  constructor() {
    super('aborted');
    this.name = 'AbortedError';
  }
}

export function isAbort(e: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || e instanceof AbortedError;
}

/** Sleep that ends early (with AbortedError) when the run is cancelled. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new AbortedError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** POST with retries; resolves with the first successful response (body not yet read). The timeout covers the wait for headers. */
export async function postRaw(url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal | undefined, o: HttpOptions = {}): Promise<Response> {
  const f = o.fetchImpl ?? fetch;
  const max = o.retries ?? 5;
  let last = '';
  for (let i = 0; i <= max; i++) {
    if (signal?.aborted) throw new AbortedError();
    const timeout = AbortSignal.timeout(o.timeoutMs ?? 300_000);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await f(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: sig });
    } catch (e) {
      if (isAbort(e, signal)) throw new AbortedError();
      if (timeout.aborted) {
        last = `no answer after ${Math.round((o.timeoutMs ?? 300_000) / 1000)}s`;
        if (i === max) break;
        continue;
      }
      throw e;
    }
    if (res.ok) return res;
    const text = (await res.text().catch(() => '')).slice(0, 400);
    last = `${res.status} ${text}`;
    if (res.status === 429 && OUT_OF_BUDGET.test(text)) throw new Error(`provider budget exhausted (not retried): ${last}`);
    const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
    if (!retryable || i === max) break;
    const ra = Number(res.headers.get('retry-after'));
    const backoff = Math.min((o.baseDelayMs ?? 1000) * 2 ** i, 30_000);
    const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60_000) : backoff + Math.floor(Math.random() * 250);
    await sleep(wait, signal);
  }
  throw new Error(`provider request failed: ${last}`);
}

export async function postJson(url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal | undefined, o: HttpOptions = {}): Promise<unknown> {
  const res = await postRaw(url, headers, body, signal, o);
  return res.json();
}

export interface SseEvent {
  event?: string;
  data: string;
}

/** Read a server-sent-events body. Ends with an error if nothing arrives for `idleMs`, or with AbortedError on cancel. */
export async function* sse(res: Response, signal: AbortSignal | undefined, idleMs = 120_000): AsyncGenerator<SseEvent> {
  if (!res.body) throw new Error('provider sent no stream');
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let idle = false;
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      idle = true;
      reader.cancel().catch(() => {});
    }, idleMs);
  };
  const onAbort = () => reader.cancel().catch(() => {});
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    arm();
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (e) {
        if (signal?.aborted) throw new AbortedError();
        throw e;
      }
      if (signal?.aborted) throw new AbortedError();
      if (idle) throw new Error(`stream stalled: no data for ${Math.round(idleMs / 1000)}s`);
      if (chunk.done) break;
      arm();
      buf += dec.decode(chunk.value, { stream: true });
      let i: number;
      while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
        const ev = parseBlock(block);
        if (ev) yield ev;
      }
    }
    const rest = parseBlock(buf);
    if (rest) yield rest;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    reader.cancel().catch(() => {});
  }
}

function parseBlock(block: string): SseEvent | null {
  let event: string | undefined;
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  return data.length ? { event, data: data.join('\n') } : null;
}

/** Run a streamed request again when the connection drops or stalls part-way (never on cancel or a refusal). */
export async function withStreamRetry<T>(attempt: (n: number) => Promise<T>, signal: AbortSignal | undefined, tries = 3, baseMs = 1000): Promise<T> {
  let err: unknown;
  for (let n = 0; n < tries; n++) {
    try {
      return await attempt(n);
    } catch (e) {
      if (isAbort(e, signal)) throw new AbortedError();
      const msg = e instanceof Error ? e.message : String(e);
      if (/provider (request failed|budget exhausted)|stream error \(fatal\)/.test(msg)) throw e;
      err = e;
      if (n < tries - 1) await sleep(baseMs * 2 ** n, signal);
    }
  }
  throw err;
}
