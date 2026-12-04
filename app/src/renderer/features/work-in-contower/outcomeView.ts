// What the Work in ConTower button shows for each outcome (VERM-127, contract
// VERM-125). Pure: no React, no Electron, unit-tested.
//
// Choosing between several lanes and Start fresh are explicit choices made in
// a dialog (VERM-128), so the panel normally never shows those two outcomes as
// a message; their views remain for completeness.

import type { HandoffOutcome } from '../../../shared/contowerHandoff';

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
    // Version 2 (VERM-130). The client still sends version 1, so these arrive only once
    // VERM-131 moves it to version 2 and adds the session dialogs.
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
