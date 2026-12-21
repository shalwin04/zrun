import { requestHash, type AgentEvent } from './log.js';
import type { Provider, ProviderRequest, ProviderResponse } from './types.js';

/** A provider that returns scripted responses in order. For tests and demos; fails loudly when the script runs out. */
export function scriptedProvider(steps: Array<ProviderResponse | ((req: ProviderRequest) => ProviderResponse)>): Provider {
  let i = 0;
  return {
    name: 'scripted',
    async complete(req) {
      const s = steps[i++];
      if (!s) throw new Error('scripted provider: no more responses');
      return typeof s === 'function' ? s(req) : s;
    },
  };
}

/**
 * Replays a recorded run without calling a model. Each request is compared with the recorded one, so a change in the loop,
 * the tools or the policies that alters the conversation shows up as a divergence instead of silently passing.
 */
export function replayProvider(events: AgentEvent[]): Provider & { divergences: string[] } {
  const reqs = events.filter((e): e is Extract<AgentEvent, { kind: 'request' }> => e.kind === 'request');
  const resps = events.filter((e): e is Extract<AgentEvent, { kind: 'response' }> => e.kind === 'response');
  let i = 0;
  const divergences: string[] = [];
  return {
    name: 'replay',
    divergences,
    async complete(req) {
      const rq = reqs[i];
      const rs = resps[i];
      i++;
      if (!rq || !rs) throw new Error('replay: the run asked for more model calls than were recorded');
      const h = requestHash(req);
      if (h !== rq.hash) divergences.push(`call ${rq.n}: request differs from the recording (${h} vs ${rq.hash})`);
      return rs.response;
    },
  };
}
