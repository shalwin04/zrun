import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateOffer, looksLikeLimit, otherAgent, OFFER_DEFAULTS } from '../../src/core/offers.js';
import type { Session, StateVersion } from '../../src/core/types.js';
import { inHerdr } from '../../src/integrations/herdr.js';

const session = (over: Partial<Session> = {}): Session => ({
  id: 's_aaaa', projectId: 'p', root: '/r', agent: 'claude', cwd: '/r', startedAt: 0, lastBeat: 0, token: 't', ...over,
});
const state = (status: 'in_progress' | 'blocked' | 'done', by = 'claude#aaaa', plan: any[] = [{ step: 'x', state: 'doing' }]): StateVersion => ({
  version: 1, at: 0, by, state: { goal: 'g', status, plan, next_action: 'n' },
});

test('limit messages are recognised, ordinary text is not', () => {
  assert.equal(looksLikeLimit('You have hit your usage limit. Resets at 5pm'), true);
  assert.equal(looksLikeLimit('rate limit exceeded'), true);
  assert.equal(looksLikeLimit('I refactored the limiter module and all tests pass'), false);
});

test('limit, blocked and idle each produce an offer; healthy sessions do not', () => {
  const now = 100 * 60_000;
  assert.equal(evaluateOffer(session({ limitHit: true }), 'claude#aaaa', null, now)?.reason, 'limit');
  assert.equal(evaluateOffer(session(), 'claude#aaaa', state('blocked'), now)?.reason, 'blocked');
  assert.equal(evaluateOffer(session({ lastActivity: now - OFFER_DEFAULTS.idleMs - 1 }), 'claude#aaaa', state('in_progress'), now)?.reason, 'idle');
  assert.equal(evaluateOffer(session({ lastActivity: now - 1000 }), 'claude#aaaa', state('in_progress'), now), null);
});

test('idle needs unfinished work and state written by this session', () => {
  const now = 100 * 60_000;
  const idle = session({ lastActivity: 0 });
  assert.equal(evaluateOffer(idle, 'claude#aaaa', state('in_progress', 'claude#aaaa', [{ step: 'x', state: 'done' }]), now), null);
  assert.equal(evaluateOffer(idle, 'claude#aaaa', state('in_progress', 'codex#bbbb'), now), null);
  assert.equal(evaluateOffer(idle, 'claude#aaaa', null, now), null);
});

test('a dismissed offer is suppressed during the cooldown, then returns', () => {
  const s = session({ limitHit: true, offerDismissedAt: 1000 });
  assert.equal(evaluateOffer(s, 'claude#aaaa', null, 1000 + OFFER_DEFAULTS.cooldownMs - 1), null);
  assert.equal(evaluateOffer(s, 'claude#aaaa', null, 1000 + OFFER_DEFAULTS.cooldownMs + 1)?.reason, 'limit');
});

test('offers point to the other agent; herdr detection needs its env', () => {
  assert.equal(otherAgent('claude'), 'codex');
  assert.equal(otherAgent('codex'), 'claude');
  assert.equal(inHerdr({}), false);
  assert.equal(inHerdr({ HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1' }), true);
});
