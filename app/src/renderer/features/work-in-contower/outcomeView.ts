// What the Work in ConTower button shows for each outcome (VERM-127, contract
// VERM-125). Pure: no React, no Electron, unit-tested.
//
// Choosing between several lanes or sessions, Start fresh, and a session that
// cannot be resumed are explicit choices made in a dialog (VERM-128, VERM-131),
// so the panel normally never shows those outcomes as a message; their views
// remain for completeness.

import type { HandoffOutcome, SessionCandidate } from '../../../shared/contowerHandoff';

export interface OutcomeView {
  tone: 'positive' | 'warning' | 'negative';
  title: string;
  text: string;
}

export function outcomeView(o: HandoffOutcome, ticketKey: string): OutcomeView {
  switch (o.outcome) {
    case 'focused': {
      const via =
        o.match.via === 'mapping' ? ` (matched through ${o.match.laneTicketKey ?? o.lane.laneName}'s Ticket field)` : '';
      return { tone: 'positive', title: 'Already in ConTower', text: `In ConTower on ${o.host}: lane ${o.lane.laneName}${via}.` };
    }
    case 'started':
      return { tone: 'positive', title: 'Started in ConTower', text: `Started ${ticketKey} in ConTower on ${o.host}: lane ${o.lane.laneName}.` };
    case 'choose-lane': {
      const names = o.candidates.map((c) => c.laneName).join(', ');
      return {
        tone: 'warning',
        title: 'More than one lane matches',
        text: `${o.candidates.length} lanes in ConTower on ${o.host} match ${ticketKey}: ${names}. Choose one in ConTower.`,
      };
    }
    case 'no-capacity':
      return {
        tone: 'warning',
        title: 'No ConTower lane is free',
        text:
          o.eligibleLanes === 1
            ? `The one eligible lane in ConTower on ${o.host} is busy.`
            : `All ${o.eligibleLanes} eligible lanes in ConTower on ${o.host} are busy.`,
      };
    case 'ended-session-known':
      return {
        tone: 'warning',
        title: 'An ended session is known',
        text: `ConTower on ${o.host} knows an ended session for ${ticketKey}${o.sessionLabel ? ` (${o.sessionLabel})` : ''}. Start it fresh in ConTower.`,
      };
    // Version 2 (VERM-130, VERM-131).
    case 'resumed':
      return { tone: 'positive', title: 'Resumed in ConTower', text: `Resumed ${ticketKey} in ConTower on ${o.host}: lane ${o.lane.laneName}.` };
    case 'choose-session':
      return {
        tone: 'warning',
        title: 'More than one session can be resumed',
        text: `${o.candidates.length} sessions for ${ticketKey} can be resumed in ConTower on ${o.host}. Choose one, or start fresh.`,
      };
    case 'session-unavailable':
      return {
        tone: 'warning',
        title: 'The session cannot be resumed',
        text: `ConTower on ${o.host} cannot resume ${ticketKey}${o.sessionLabel ? ` (${o.sessionLabel})` : ''}: ${o.missing.map((m) => m.message).join(' ')} Start it fresh instead.`,
      };
    case 'refused':
      return { tone: 'negative', title: 'ConTower refused', text: `ConTower on ${o.host} refused: ${o.reason.message} (${o.reason.code})` };
    case 'unavailable':
      return { tone: 'negative', title: 'ConTower unavailable', text: o.message };
    case 'not-sent':
      return { tone: 'negative', title: 'Not sent to ConTower', text: o.message };
  }
}

/** The Start fresh question for a known ended session (VERM-128). */
export function endedSessionMessage(r: Extract<HandoffOutcome, { outcome: 'ended-session-known' }>, ticketKey: string): string {
  const label = r.sessionLabel ? ` (${r.sessionLabel})` : '';
  return (
    `ConTower on ${r.host} knows an ended session for ${ticketKey}${label}. ` +
    'Start fresh begins a new session in a free lane; the ended session is not resumed.'
  );
}

/** `YYYY-MM-DD HH:MM` in this computer's time zone; the raw value if it is not a date. */
export function localTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** One row of the session chooser (VERM-131). */
export interface SessionCandidateView {
  title: string;
  details: string[];
}

export function sessionCandidateView(c: SessionCandidate): SessionCandidateView {
  return {
    title: c.label ? `${c.label}, last active ${localTime(c.lastActivityAt)}` : `Last active ${localTime(c.lastActivityAt)}`,
    details: [
      `Started ${localTime(c.startedAt)} on ${c.host}`,
      c.branch ? `${c.directory} · branch ${c.branch}` : c.directory,
    ],
  };
}

/** The question above the session chooser (VERM-131). */
export function chooseSessionMessage(r: Extract<HandoffOutcome, { outcome: 'choose-session' }>, ticketKey: string): string {
  return (
    `${r.candidates.length} sessions for ${ticketKey} can be resumed in ConTower on ${r.host}. ` +
    'Resume one, or start fresh in a new session.'
  );
}

/** Why a session cannot be resumed, before the Start fresh question (VERM-131). */
export function sessionUnavailableMessage(r: Extract<HandoffOutcome, { outcome: 'session-unavailable' }>, ticketKey: string): string {
  const label = r.sessionLabel ? ` (${r.sessionLabel})` : '';
  return `ConTower on ${r.host} cannot resume the session for ${ticketKey}${label}. What is missing:`;
}

export const START_FRESH_NOTE = 'Start fresh begins a new session in a free lane; the earlier session is not resumed.';
