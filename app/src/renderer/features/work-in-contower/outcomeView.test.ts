import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseWorkResult, type HandoffOutcome, type WorkResult } from '../../../shared/contowerHandoff';
import {
  chooseSessionMessage,
  endedSessionMessage,
  localTime,
  outcomeView,
  sessionCandidateView,
  sessionUnavailableMessage,
  START_FRESH_NOTE,
} from './outcomeView';

const FIXTURES = path.join(__dirname, '..', '..', '..', 'shared', 'fixtures', 'contower');
function result(name: string): WorkResult {
  const parsed = parseWorkResult(JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

describe('outcomeView', () => {
  it('names the host and lane when ConTower focused a live lane', () => {
    const r = result('result-focused.json');
    const v = outcomeView(r, 'READ-12');
    expect(v.tone).toBe('positive');
    expect(v.text).toContain(r.host);
    expect(r.outcome === 'focused' && v.text).toContain(r.outcome === 'focused' ? r.lane.laneName : '');
    expect(v.text).not.toContain('Ticket field');
  });

  it('says when the lane was matched through the Ticket field mapping', () => {
    const r = result('result-focused-via-mapping.json');
    const v = outcomeView(r, 'PLAT-7');
    expect(v.text).toMatch(/matched through .+'s Ticket field/);
  });

  it('names the host and lane when ConTower started work', () => {
    const r = result('result-started.json');
    const v = outcomeView(r, 'READ-12');
    expect(v.tone).toBe('positive');
    expect(v.title).toBe('Started in ConTower');
    expect(v.text).toContain('READ-12');
    expect(r.outcome === 'started' && v.text.includes(r.lane.laneName)).toBe(true);
  });

  it('reports full capacity with the number of eligible lanes', () => {
    const r = result('result-no-capacity.json');
    const v = outcomeView(r, 'READ-12');
    expect(v.tone).toBe('warning');
    expect(r.outcome === 'no-capacity' && v.text).toContain(r.outcome === 'no-capacity' ? `${r.eligibleLanes}` : '');
    expect(v.text).toContain('busy');
    const one = outcomeView({ ...(r as Extract<WorkResult, { outcome: 'no-capacity' }>), eligibleLanes: 1 }, 'READ-12');
    expect(one.text).toContain('The one eligible lane');
  });

  it('lists the candidates when several lanes match, and sends Kevin to ConTower to choose', () => {
    const r = result('result-choose-lane.json');
    const v = outcomeView(r, 'READ-12');
    expect(v.tone).toBe('warning');
    for (const c of r.outcome === 'choose-lane' ? r.candidates : []) expect(v.text).toContain(c.laneName);
  });

  it('reports an ended session as known', () => {
    expect(outcomeView(result('result-ended-session-known.json'), 'READ-12').title).toBe('An ended session is known');
  });

  it("shows a refusal's message and code, including an unknown code from a newer ConTower", () => {
    const r = result('result-refused-mapping-ambiguous.json');
    const v = outcomeView(r, 'PLAT-7');
    expect(v.tone).toBe('negative');
    expect(v.text).toContain('(mapping-ambiguous)');
    const unknown = { ...(r as Extract<WorkResult, { outcome: 'refused' }>), reason: { code: 'lane-on-fire', message: 'Lane is on fire.' } };
    expect(outcomeView(unknown, 'PLAT-7').text).toContain('Lane is on fire. (lane-on-fire)');
  });

  it('passes the client-side unavailable and not-sent messages through', () => {
    const unavailable: HandoffOutcome = { outcome: 'unavailable', reason: 'socket-missing', message: 'ConTower is not running.' };
    const notSent: HandoffOutcome = { outcome: 'not-sent', reason: 'jira-cloud-id-missing', message: 'Check the site URL.' };
    expect(outcomeView(unavailable, 'X-1')).toEqual({ tone: 'negative', title: 'ConTower unavailable', text: 'ConTower is not running.' });
    expect(outcomeView(notSent, 'X-1')).toEqual({ tone: 'negative', title: 'Not sent to ConTower', text: 'Check the site URL.' });
  });
});

describe('endedSessionMessage', () => {
  it('names the host, ticket and session, and says the ended session is not resumed', () => {
    const r = result('result-ended-session-known.json');
    if (r.outcome !== 'ended-session-known') throw new Error('fixture');
    const text = endedSessionMessage(r, 'READ-12');
    expect(text).toContain(r.host);
    expect(text).toContain('READ-12');
    expect(text).toContain(`(${r.sessionLabel})`);
    expect(text).toContain('not resumed');
    expect(endedSessionMessage({ ...r, sessionLabel: undefined }, 'READ-12')).not.toContain('(');
  });
});

describe('outcomeView, version 2 outcomes (VERM-130)', () => {
  it('names the lane a session was resumed in', () => {
    const r = result('result-resumed.json');
    const v = outcomeView(r, 'READ-12');
    expect(v.tone).toBe('positive');
    expect(v.text).toContain('Resumed READ-12');
    expect(v.text).toContain('spare-2');
  });

  it('counts the sessions that can be resumed and offers Start fresh', () => {
    const v = outcomeView(result('result-choose-session.json'), 'READ-12');
    expect(v.tone).toBe('warning');
    expect(v.text).toMatch(/^2 sessions .* start fresh\.$/);
  });

  it('says what is missing when a session cannot be resumed', () => {
    const r = result('result-session-unavailable.json');
    const v = outcomeView(r, 'READ-12');
    for (const m of r.outcome === 'session-unavailable' ? r.missing : []) expect(v.text).toContain(m.message);
    expect(v.text).toContain('Start it fresh');
  });
});

describe('session dialogs (VERM-131)', () => {
  it('formats a time as local YYYY-MM-DD HH:MM, and leaves a non-date alone', () => {
    const d = new Date(2026, 10, 30, 9, 5);
    expect(localTime(d.toISOString())).toBe('2026-11-30 09:05');
    expect(localTime('yesterday')).toBe('yesterday');
  });

  it('shows each candidate with its label, times, host, directory and branch', () => {
    const r = result('result-choose-session.json');
    if (r.outcome !== 'choose-session') throw new Error('fixture');
    const [withBranch, bare] = r.candidates;
    const a = sessionCandidateView(withBranch);
    expect(a.title).toBe(`${withBranch.label}, last active ${localTime(withBranch.lastActivityAt)}`);
    expect(a.details).toEqual([`Started ${localTime(withBranch.startedAt)} on ${withBranch.host}`, `${withBranch.directory} · branch ${withBranch.branch}`]);
    const b = sessionCandidateView(bare);
    expect(b.title).toBe(`Last active ${localTime(bare.lastActivityAt)}`);
    expect(b.details[1]).toBe(bare.directory);
  });

  it('asks which session to resume, naming the count, ticket and host', () => {
    const r = result('result-choose-session.json');
    if (r.outcome !== 'choose-session') throw new Error('fixture');
    const text = chooseSessionMessage(r, 'READ-12');
    expect(text).toContain(`${r.candidates.length} sessions for READ-12`);
    expect(text).toContain(r.host);
    expect(text).toContain('start fresh');
  });

  it('names the session that cannot be resumed; the missing pieces are listed separately', () => {
    const r = result('result-session-unavailable.json');
    if (r.outcome !== 'session-unavailable') throw new Error('fixture');
    const text = sessionUnavailableMessage(r, 'READ-12');
    expect(text).toContain(r.host);
    expect(text).toContain(`(${r.sessionLabel})`);
    expect(sessionUnavailableMessage({ ...r, sessionLabel: undefined }, 'READ-12')).not.toContain('(');
    expect(START_FRESH_NOTE).toContain('not resumed');
  });
});
