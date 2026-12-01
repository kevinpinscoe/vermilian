import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HANDOFF_CONTRACT,
  HANDOFF_ENDPOINTS,
  HANDOFF_VERSION,
  isCompatible,
  normaliseYouTrackInstance,
  parseHealthResponse,
  parseWorkRequest,
  parseWorkResult,
  sameTicket,
  ticketIdentityKey,
  type WorkOutcome,
  type WorkRequest,
} from './contowerHandoff';

const FIXTURES = join(__dirname, 'fixtures', 'contower');
const load = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
const files = readdirSync(FIXTURES).filter((f) => f.endsWith('.json'));
const request = (name: string): WorkRequest => {
  const parsed = parseWorkRequest(load(name));
  if (!parsed.ok) throw new Error(`${name}: ${parsed.error}`);
  return parsed.value;
};

describe('contract constants', () => {
  it('names the contract, version and versioned endpoints', () => {
    expect(HANDOFF_CONTRACT).toBe('vermilian-contower');
    expect(HANDOFF_VERSION).toBe(1);
    expect(HANDOFF_ENDPOINTS.health).toEqual({ method: 'GET', path: '/v1/health' });
    expect(HANDOFF_ENDPOINTS.work).toEqual({ method: 'POST', path: '/v1/work' });
  });
});

describe('fixtures', () => {
  it('every fixture file is covered by a naming rule', () => {
    for (const f of files) {
      expect(/^(request|invalid-request|result|invalid-result|health)[a-z0-9-]*\.json$/.test(f), f).toBe(true);
    }
  });

  it.each(files.filter((f) => f.startsWith('request-')))('%s is a valid request', (f) => {
    const parsed = parseWorkRequest(load(f));
    expect(parsed.ok ? null : parsed.error).toBeNull();
  });

  it.each(files.filter((f) => f.startsWith('invalid-request-')))('%s is rejected', (f) => {
    expect(parseWorkRequest(load(f)).ok).toBe(false);
  });

  it.each(files.filter((f) => f.startsWith('result-')))('%s is a valid result', (f) => {
    const parsed = parseWorkResult(load(f));
    expect(parsed.ok ? null : parsed.error).toBeNull();
  });

  it.each(files.filter((f) => f.startsWith('invalid-result-')))('%s is rejected', (f) => {
    expect(parseWorkResult(load(f)).ok).toBe(false);
  });

  it('has a valid result fixture for every outcome', () => {
    const outcomes: WorkOutcome[] = ['focused', 'started', 'choose-lane', 'no-capacity', 'ended-session-known', 'refused'];
    const seen = files
      .filter((f) => f.startsWith('result-'))
      .map((f) => parseWorkResult(load(f)))
      .flatMap((p) => (p.ok ? [p.value.outcome] : []));
    for (const o of outcomes) expect(seen, o).toContain(o);
  });

  it('health fixture is compatible with this version', () => {
    const parsed = parseHealthResponse(load('health.json'));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(isCompatible(parsed.value)).toBe(true);
  });
});

describe('ticket identity', () => {
  it('two Jira workspaces with different site-URL aliases give the same identity', () => {
    const a = request('request-jira-alias-a.json').ticket;
    const b = request('request-jira-alias-b.json').ticket;
    expect(a.url).not.toBe(b.url);
    expect(sameTicket(a, b)).toBe(true);
    expect(ticketIdentityKey(a)).toBe('jira|0b9e7c1a-5d3f-4e2a-9c61-7f0a2b3c4d5e|10042');
  });

  it('the readable key alone never makes two tickets the same', () => {
    const a = request('request-youtrack.json').ticket;
    expect(sameTicket(a, { ...a, nativeId: '2-99' })).toBe(false);
    expect(sameTicket(a, { ...a, instance: 'https://other.example.test' })).toBe(false);
    expect(sameTicket(a, { ...a, key: 'ELSE-1', summary: 'different' } as typeof a)).toBe(true);
  });

  it('a YouTrack ticket and its mapped Jira ticket are different identities (ConTower applies the mapping)', () => {
    expect(sameTicket(request('request-youtrack-mapped.json').ticket, request('request-jira.json').ticket)).toBe(false);
  });

  it('rejects a Jira request identified by site URL instead of cloudId', () => {
    const parsed = parseWorkRequest(load('invalid-request-jira-site-url-instance.json'));
    expect(parsed.ok ? '' : parsed.error).toMatch(/cloudId/);
  });

  it('rejects a key-only ticket', () => {
    expect(parseWorkRequest(load('invalid-request-key-only.json')).ok).toBe(false);
  });
});

describe('normaliseYouTrackInstance', () => {
  it.each([
    ['https://YouTrack.Example.Test/', 'https://youtrack.example.test'],
    ['https://youtrack.example.test:443/youtrack/', 'https://youtrack.example.test/youtrack'],
    ['http://youtrack.example.test:8080', 'http://youtrack.example.test:8080'],
    ['https://youtrack.example.test/?q=1#x', 'https://youtrack.example.test'],
  ])('%s → %s', (raw, want) => {
    expect(normaliseYouTrackInstance(raw)).toBe(want);
  });

  it.each(['ftp://youtrack.example.test', 'not a url', 'https://user:pw@youtrack.example.test'])('rejects %s', (raw) => {
    expect(normaliseYouTrackInstance(raw)).toBeNull();
  });

  it('a request must carry the normalised form', () => {
    const r = load('request-youtrack.json') as WorkRequest;
    expect(parseWorkRequest({ ...r, ticket: { ...r.ticket, instance: 'https://youtrack.example.test/' } }).ok).toBe(false);
  });
});

describe('requests and choices', () => {
  it('a choice must follow an earlier request', () => {
    expect(parseWorkRequest(load('invalid-request-choice-without-follows.json')).ok).toBe(false);
    const r = request('request-choice-lane.json');
    expect(parseWorkRequest({ ...r, followsRequestId: r.requestId }).ok).toBe(false);
  });

  it('followsRequestId without a choice is rejected', () => {
    const r = request('request-youtrack.json');
    expect(parseWorkRequest({ ...r, followsRequestId: '00000000-0000-4000-8000-000000000099' }).ok).toBe(false);
  });

  it('rejects an unknown choice kind and a non-UUID request id', () => {
    const r = request('request-choice-lane.json');
    expect(parseWorkRequest({ ...r, choice: { kind: 'resume' } }).ok).toBe(false);
    expect(parseWorkRequest({ ...r, requestId: 'click-1' }).ok).toBe(false);
  });

  it('rejects a wrong version and a YouTrack readable ID used as the native ID', () => {
    expect(parseWorkRequest(load('invalid-request-wrong-version.json')).ok).toBe(false);
    expect(parseWorkRequest(load('invalid-request-youtrack-readable-id-as-native.json')).ok).toBe(false);
  });

  it('rejects non-objects', () => {
    for (const v of [null, 'x', 1, []]) expect(parseWorkRequest(v).ok).toBe(false);
  });
});

describe('results', () => {
  it('a mapped match says so and names the lane ticket', () => {
    const p = parseWorkResult(load('result-focused-via-mapping.json'));
    expect(p.ok && p.value.outcome === 'focused' ? p.value.match : null).toEqual({ via: 'mapping', laneTicketKey: 'OPS-3' });
  });

  it('keeps an unknown refusal code from a newer ConTower', () => {
    const r = load('result-refused-mapping-ambiguous.json') as Record<string, unknown>;
    expect(parseWorkResult({ ...r, reason: { code: 'something-new', message: 'x' } }).ok).toBe(true);
  });

  it('a ConTower that does not accept version 1 is incompatible', () => {
    const h = parseHealthResponse({ contract: HANDOFF_CONTRACT, versions: [2], app: 'contower', appVersion: '9.0.0' });
    expect(h.ok && isCompatible(h.value)).toBe(false);
  });
});
