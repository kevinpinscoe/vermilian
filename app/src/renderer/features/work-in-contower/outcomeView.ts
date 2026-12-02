// What the Work in ConTower button shows for each outcome (VERM-127, contract
// VERM-125). Pure: no React, no Electron, unit-tested.
//
// Choosing between several lanes and Start fresh are explicit choices sent
// back as a follow-up; they arrive in VERM-128, so for now those two outcomes
// say what ConTower found and that the choice is made in ConTower.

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
    case 'refused':
      return { tone: 'negative', title: 'ConTower refused', text: `ConTower on ${o.host} refused: ${o.reason.message} (${o.reason.code})` };
    case 'unavailable':
      return { tone: 'negative', title: 'ConTower unavailable', text: o.message };
    case 'not-sent':
      return { tone: 'negative', title: 'Not sent to ConTower', text: o.message };
  }
}
