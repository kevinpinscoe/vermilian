import React, { useEffect, useRef, useState } from 'react';
import { AttentionBox, Button } from '@vibe/core';
import type { HandoffOutcome } from '../../../shared/contowerHandoff';
import type { ContowerWorkArgs } from '../../../shared/ipc';
import { useConfig } from '../settings/api';
import { outcomeView } from './outcomeView';

// Work in ConTower (VERM-127, epic VERM-124): the one explicit action that
// asks ConTower on this computer to open or start work on a ticket. Only a
// click on this button sends a request; opening a ticket, the Runway, sorting
// and importing never do (VERM-106 boundary, asserted in e2e).
//
// Hidden unless ConTower is turned on in Settings → ConTower, so a computer
// without ConTower sees nothing new. The tracker and instance are resolved in
// the main process from the workspace's configuration; the panel sends only
// the workspace and the ticket's own native ID and key.

export interface WorkTarget {
  workspaceId: string;
  issue: ContowerWorkArgs['issue'];
}

export interface WorkInContowerState {
  enabled: boolean;
  pending: boolean;
  outcome: HandoffOutcome | null;
  ticketKey: string;
  run: () => void;
  dismiss: () => void;
}

export function useWorkInContower(target: WorkTarget | null): WorkInContowerState {
  const { data: config } = useConfig();
  const enabled = !!config?.contower?.enabled && !!target;
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<HandoffOutcome | null>(null);
  // Set synchronously, so a double-click sends one request, not two.
  const inFlight = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const ticketKey = target?.issue.key ?? '';
  const targetKey = target ? `${target.workspaceId}\u0000${target.issue.nativeId}` : '';
  // A result belongs to the ticket it was asked for.
  useEffect(() => {
    setOutcome(null);
  }, [targetKey]);

  function run() {
    if (!target || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setOutcome(null);
    const args: ContowerWorkArgs = { workspaceId: target.workspaceId, issue: target.issue, requestId: crypto.randomUUID() };
    void window.vermilian
      .contowerWork(args)
      .catch((e: unknown): HandoffOutcome => ({ outcome: 'unavailable', reason: 'bad-response', message: e instanceof Error ? e.message : String(e) }))
      .then((o) => {
        inFlight.current = false;
        if (!live.current) return;
        setPending(false);
        setOutcome(o);
      });
  }

  return { enabled, pending, outcome, ticketKey, run, dismiss: () => setOutcome(null) };
}

export function WorkInContowerButton({ state }: { state: WorkInContowerState }) {
  if (!state.enabled) return null;
  return (
    <Button
      data-testid="work-in-contower-btn"
      size="small"
      kind="secondary"
      loading={state.pending}
      disabled={state.pending}
      onClick={state.run}
    >
      Work in ConTower
    </Button>
  );
}

export function WorkInContowerResult({ state, className }: { state: WorkInContowerState; className?: string }) {
  if (!state.enabled || !state.outcome) return null;
  const v = outcomeView(state.outcome, state.ticketKey);
  return (
    <div className={className} data-testid="work-in-contower-result" data-outcome={state.outcome.outcome}>
      <AttentionBox type={v.tone} title={v.title} text={v.text} onClose={state.dismiss} />
    </div>
  );
}
