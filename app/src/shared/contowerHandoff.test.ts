import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HANDOFF_CONTRACT,
  HANDOFF_ENDPOINTS,
  HANDOFF_VERSION,
  HANDOFF_VERSIONS,
  KNOWN_MISSING_CODES,
  KNOWN_REFUSAL_CODES,
  isCompatible,
  negotiateVersion,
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
    expect(HANDOFF_VERSION).toBe(2);
    expect(HANDOFF_VERSIONS).toEqual([1, 2]);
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
    const outcomes: WorkOutcome[] = [
      'focused',
      'started',
      'choose-lane',
      'no-capacity',
      'ended-session-known',
      'refused',
      'resumed',
      'choose-session',
      'session-unavailable',
    ];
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

  it('a ConTower that accepts no version this Vermilian speaks is incompatible', () => {
    const h = parseHealthResponse({ contract: HANDOFF_CONTRACT, versions: [3], app: 'contower', appVersion: '9.0.0' });
    expect(h.ok && isCompatible(h.value)).toBe(false);
  });
});

describe('version 2: resume (VERM-130)', () => {
  const result = (name: string) => {
    const p = parseWorkResult(load(name));
    if (!p.ok) throw new Error(`${name}: ${p.error}`);
    return p.value;
  };

  it('every version 1 fixture is still accepted unchanged', () => {
    const v1 = files.filter((f) => /^(request|result)-/.test(f) && (load(f) as { version: number }).version === 1);
    expect(v1.length).toBeGreaterThanOrEqual(15);
    for (const f of v1) {
      const p = f.startsWith('request-') ? parseWorkRequest(load(f)) : parseWorkResult(load(f));
      expect(p.ok ? null : p.error, f).toBeNull();
    }
  });

  it('a version 2 request may carry the version 1 choices and a resume choice', () => {
    const r = request('request-choice-resume.json');
    expect(r.version).toBe(2);
    expect(r.choice).toEqual({ kind: 'resume', sessionId: '00000000-0000-4000-8000-0000000000a1' });
    expect(request('request-v2-choice-start-fresh.json').choice).toEqual({ kind: 'start-fresh' });
    expect(request('request-v2-youtrack.json').choice).toBeUndefined();
  });

  it('a resume choice needs version 2, a session UUID and an earlier request', () => {
    const v1 = parseWorkRequest(load('invalid-request-resume-choice-v1.json'));
    expect(v1.ok ? '' : v1.error).toMatch(/version 2/);
    const none = parseWorkRequest(load('invalid-request-resume-without-session.json'));
    expect(none.ok ? '' : none.error).toMatch(/sessionId/);
    const r = request('request-choice-resume.json');
    expect(parseWorkRequest({ ...r, choice: { kind: 'resume', sessionId: 'READ-12' } }).ok).toBe(false);
    expect(parseWorkRequest({ ...r, choice: { kind: 'resume', sessionId: r.choice!.kind === 'resume' ? r.choice!.sessionId.toUpperCase() : '' } }).ok).toBe(false);
    const { followsRequestId: _f, ...unanchored } = r;
    expect(parseWorkRequest(unanchored).ok).toBe(false);
    expect(parseWorkRequest({ ...r, choice: { kind: 'other' } }).ok).toBe(false);
  });

  it('resumed names the lane and the session it resumed', () => {
    const r = result('result-resumed.json');
    expect(r.outcome === 'resumed' && [r.lane.laneName, r.sessionId]).toEqual(['spare-2', '00000000-0000-4000-8000-0000000000a1']);
  });

  it('choose-session gives each candidate its date, directory, branch, last activity and host, newest first', () => {
    const r = result('result-choose-session.json');
    if (r.outcome !== 'choose-session') throw new Error(r.outcome);
    expect(r.candidates).toHaveLength(2);
    const [a, b] = r.candidates;
    expect(Object.keys(a).sort()).toEqual(['branch', 'directory', 'host', 'label', 'lastActivityAt', 'sessionId', 'startedAt']);
    expect(b.branch).toBeUndefined(); // not in a repository, or not known
    expect(Date.parse(a.lastActivityAt)).toBeGreaterThan(Date.parse(b.lastActivityAt));
  });

  it('choose-session needs two different, complete candidates', () => {
    expect(parseWorkResult(load('invalid-result-choose-session-one-candidate.json')).ok).toBe(false);
    const r = load('result-choose-session.json') as { candidates: Record<string, unknown>[] };
    const [a, b] = r.candidates;
    expect(parseWorkResult({ ...r, candidates: [a, { ...a }] }).ok).toBe(false);
    for (const field of ['sessionId', 'startedAt', 'directory', 'lastActivityAt', 'host']) {
      const { [field]: _gone, ...rest } = b;
      const p = parseWorkResult({ ...r, candidates: [a, rest] });
      expect(p.ok ? '' : p.error, field).toMatch(new RegExp(field));
    }
    expect(parseWorkResult({ ...r, candidates: [a, { ...b, branch: '' }] }).ok).toBe(false);
    expect(parseWorkResult({ ...r, candidates: [a, { ...b, lastActivityAt: 'yesterday' }] }).ok).toBe(false);
  });

  it('session-unavailable says what is missing, and keeps a code from a newer ConTower', () => {
    const r = result('result-session-unavailable.json');
    if (r.outcome !== 'session-unavailable') throw new Error(r.outcome);
    expect(r.missing.map((m) => m.code)).toEqual(['transcript-missing', 'worktree-missing']);
    for (const m of r.missing) expect(KNOWN_MISSING_CODES).toContain(m.code);
    expect(parseWorkResult(load('invalid-result-session-unavailable-nothing-missing.json')).ok).toBe(false);
    const raw = load('result-session-unavailable.json') as Record<string, unknown>;
    expect(parseWorkResult({ ...raw, missing: [{ code: 'something-new', message: 'x' }] }).ok).toBe(true);
    expect(parseWorkResult({ ...raw, missing: [{ code: 'transcript-missing' }] }).ok).toBe(false);
    const { sessionId: _s, sessionLabel: _l, ...anonymous } = raw;
    expect(parseWorkResult(anonymous).ok).toBe(true);
  });

  it('a version 1 result never carries a version 2 outcome, and version 2 replaces ended-session-known', () => {
    const v1 = parseWorkResult(load('invalid-result-resumed-v1.json'));
    expect(v1.ok ? '' : v1.error).toMatch(/needs version 2/);
    for (const f of ['result-choose-session.json', 'result-session-unavailable.json']) {
      expect(parseWorkResult({ ...(load(f) as object), version: 1 }).ok, f).toBe(false);
    }
    const ended = parseWorkResult(load('invalid-result-ended-session-known-v2.json'));
    expect(ended.ok ? '' : ended.error).toMatch(/version 1 only/);
  });

  it('a version 2 result may still carry the other version 1 outcomes', () => {
    for (const f of ['result-focused.json', 'result-started.json', 'result-choose-lane.json', 'result-no-capacity.json', 'result-refused-mapping-ambiguous.json']) {
      const p = parseWorkResult({ ...(load(f) as object), version: 2 });
      expect(p.ok ? null : p.error, f).toBeNull();
    }
  });

  it('refuses an unknown version 3', () => {
    expect(parseWorkRequest({ ...request('request-v2-youtrack.json'), version: 3 }).ok).toBe(false);
    expect(parseWorkResult({ ...(load('result-resumed.json') as object), version: 3 }).ok).toBe(false);
  });

  it('adds session-unknown to the refusal codes', () => {
    expect(KNOWN_REFUSAL_CODES).toContain('session-unknown');
  });

  it('negotiates the highest shared version; a version 1 ConTower stays compatible', () => {
    const v2 = parseHealthResponse(load('health-v2.json'));
    const v1 = parseHealthResponse(load('health.json'));
    if (!v2.ok || !v1.ok) throw new Error('health fixtures');
    expect(negotiateVersion(v2.value)).toBe(2);
    expect(negotiateVersion(v1.value)).toBe(1);
    expect(isCompatible(v2.value)).toBe(true);
    expect(isCompatible(v1.value)).toBe(true);
    expect(isCompatible({ ...v1.value, versions: [2] })).toBe(true);
    expect(isCompatible({ ...v1.value, versions: [3] })).toBe(false);
    expect(negotiateVersion({ ...v1.value, versions: [3] })).toBeNull();
  });
});
