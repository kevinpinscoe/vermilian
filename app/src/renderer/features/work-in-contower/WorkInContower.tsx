import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AttentionBox, Button, Modal, ModalBasicLayout, ModalContent, ModalHeader } from '@vibe/core';
import type { HandoffChoice, HandoffOutcome, WorkResult } from '../../../shared/contowerHandoff';
import type { ContowerWorkArgs } from '../../../shared/ipc';
import { useConfig } from '../settings/api';
import {
  chooseSessionMessage,
  endedSessionMessage,
  outcomeView,
  sessionCandidateView,
  sessionUnavailableMessage,
  START_FRESH_NOTE,
} from './outcomeView';
import modalLayout from '../../components/ModalLayout.module.css';
import styles from './WorkInContower.module.css';

// Work in ConTower (VERM-127, epic VERM-124): the one explicit action that
// asks ConTower on this computer to open or start work on a ticket. Only a
// click on this button sends a request; opening a ticket, the Runway, sorting
// and importing never do (VERM-106 boundary, asserted in e2e).
//
// Hidden unless ConTower is turned on in Settings → ConTower, so a computer
// without ConTower sees nothing new. The tracker and instance are resolved in
// the main process from the workspace's configuration; the panel sends only
// the workspace and the ticket's own native ID and key.
//
// Kevin is asked only when ConTower reports genuine ambiguity (VERM-128):
// `choose-lane` opens a lane chooser and `ended-session-known` asks before
// starting fresh. His choice goes back as a follow-up request with a new
// request ID linked to the one that asked (`followsRequestId`). Cancel sends
// nothing.
//
// Version 2 (VERM-131) adds resume: `resumed` is shown like `started`, with the
// host and lane; `choose-session` opens a session chooser with Resume on each
// session and Start fresh beside them; `session-unavailable` explains what is
// missing and offers Start fresh. Vermilian sends version 2 only to a ConTower
// that lists it, so a version 1 ConTower still asks the version 1 questions.

export interface WorkTarget {
  workspaceId: string;
  issue: ContowerWorkArgs['issue'];
}

/** The outcomes that ask Kevin to choose. */
const CHOICE_OUTCOMES = ['choose-lane', 'ended-session-known', 'choose-session', 'session-unavailable'] as const;
type ChoiceOutcome = (typeof CHOICE_OUTCOMES)[number];
type ChoiceResult = Extract<WorkResult, { outcome: ChoiceOutcome }>;
const asksForChoice = (o: HandoffOutcome): o is ChoiceResult => (CHOICE_OUTCOMES as readonly string[]).includes(o.outcome);

/** A result that needs Kevin's choice, and the request that produced it. */
export type PendingChoice = {
  result: ChoiceResult;
  requestId: string;
};

export interface WorkInContowerState {
  enabled: boolean;
  pending: boolean;
  outcome: HandoffOutcome | null;
  choice: PendingChoice | null;
  ticketKey: string;
  run: () => void;
  choose: (choice: HandoffChoice) => void;
  cancelChoice: () => void;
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

  const [choice, setChoice] = useState<PendingChoice | null>(null);
  const ticketKey = target?.issue.key ?? '';
  const targetKey = target ? `${target.workspaceId}\u0000${target.issue.nativeId}` : '';
  // A result, or a pending choice, belongs to the ticket it was asked for.
  useEffect(() => {
    setOutcome(null);
    setChoice(null);
  }, [targetKey]);

  function send(extra: Pick<ContowerWorkArgs, 'followsRequestId' | 'choice'> = {}) {
    if (!target || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setOutcome(null);
    setChoice(null);
    const requestId = crypto.randomUUID();
    const args: ContowerWorkArgs = { workspaceId: target.workspaceId, issue: target.issue, requestId, ...extra };
    void window.vermilian
      .contowerWork(args)
      .catch((e: unknown): HandoffOutcome => ({ outcome: 'unavailable', reason: 'bad-response', message: e instanceof Error ? e.message : String(e) }))
      .then((o) => {
        inFlight.current = false;
        if (!live.current) return;
        setPending(false);
        if (asksForChoice(o)) setChoice({ result: o, requestId });
        else setOutcome(o);
      });
  }

  const cancelChoice = useCallback(() => setChoice(null), []);

  function choose(c: HandoffChoice) {
    if (!choice) return;
    send({ followsRequestId: choice.requestId, choice: c });
  }

  return {
    enabled,
    pending,
    outcome,
    choice: enabled ? choice : null,
    ticketKey,
    run: () => send(),
    choose,
    cancelChoice,
    dismiss: () => setOutcome(null),
  };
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

/**
 * The choices ConTower can ask for: a lane and Start fresh after an ended
 * session (version 1, VERM-128); a session to resume, and Start fresh when a
 * session cannot be resumed (version 2, VERM-131). Cancel sends nothing.
 */
export function WorkInContowerChoice({ state }: { state: WorkInContowerState }) {
  const pending = state.choice;
  const cancel = state.cancelChoice;
  // Escape cancels the dialog only. The detail panels close on Escape
  // themselves, so the key is caught in the capture phase, before it reaches
  // them, and stopped there.
  useEffect(() => {
    if (!pending) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      cancel();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [pending, cancel]);
  if (!pending) return null;
  const r = pending.result;

  if (r.outcome === 'choose-lane') {
    return (
      <Modal id="contower-choose-lane-modal" show onClose={state.cancelChoice} size="medium">
        <ModalBasicLayout className={modalLayout.layout}>
          <ModalHeader title="Choose a ConTower lane" />
          <ModalContent>
            <div data-testid="contower-choose-lane-dialog">
              <p className={styles.text}>
                {r.candidates.length} lanes in ConTower on {r.host} match {state.ticketKey}. Choose the one to bring to the front.
              </p>
              <ul className={styles.candidates}>
                {r.candidates.map((c) => (
                  <li key={c.laneId} className={styles.candidate} data-testid="contower-lane-candidate" data-lane-name={c.laneName}>
                    <div className={styles.candidateText}>
                      <span className={styles.laneName}>{c.laneName}</span>
                      <span className={styles.laneMeta}>
                        {r.host} · {c.state}
                        {c.ticketKey ? ` · ${c.ticketKey}` : ''}
                      </span>
                    </div>
                    <Button size="small" kind="secondary" data-testid="contower-lane-choose" onClick={() => state.choose({ kind: 'lane', laneId: c.laneId })}>
                      Use this lane
                    </Button>
                  </li>
                ))}
              </ul>
              <div className={styles.actions}>
                <Button kind="tertiary" data-testid="contower-choice-cancel" onClick={state.cancelChoice}>
                  Cancel
                </Button>
              </div>
            </div>
          </ModalContent>
        </ModalBasicLayout>
      </Modal>
    );
  }

  const startFresh = (
    <Button data-testid="contower-start-fresh" onClick={() => state.choose({ kind: 'start-fresh' })}>
      Start fresh
    </Button>
  );
  const cancelButton = (
    <Button kind="tertiary" data-testid="contower-choice-cancel" onClick={state.cancelChoice}>
      Cancel
    </Button>
  );

  if (r.outcome === 'choose-session') {
    return (
      <Modal id="contower-choose-session-modal" show onClose={state.cancelChoice} size="medium">
        <ModalBasicLayout className={modalLayout.layout}>
          <ModalHeader title="Resume a session in ConTower" />
          <ModalContent>
            <div data-testid="contower-choose-session-dialog">
              <p className={styles.text} data-testid="contower-choose-session-message">
                {chooseSessionMessage(r, state.ticketKey)}
              </p>
              <ul className={styles.candidates}>
                {r.candidates.map((c) => {
                  const v = sessionCandidateView(c);
                  return (
                    <li key={c.sessionId} className={styles.candidate} data-testid="contower-session-candidate" data-session-id={c.sessionId}>
                      <div className={styles.candidateText}>
                        <span className={styles.laneName}>{v.title}</span>
                        {v.details.map((d) => (
                          <span key={d} className={styles.laneMeta}>
                            {d}
                          </span>
                        ))}
                      </div>
                      <Button
                        size="small"
                        kind="secondary"
                        data-testid="contower-session-resume"
                        onClick={() => state.choose({ kind: 'resume', sessionId: c.sessionId })}
                      >
                        Resume
                      </Button>
                    </li>
                  );
                })}
              </ul>
              <p className={styles.note}>{START_FRESH_NOTE}</p>
              <div className={styles.actions}>
                {cancelButton}
                {startFresh}
              </div>
            </div>
          </ModalContent>
        </ModalBasicLayout>
      </Modal>
    );
  }

  if (r.outcome === 'session-unavailable') {
    return (
      <Modal id="contower-session-unavailable-modal" show onClose={state.cancelChoice} size="medium">
        <ModalBasicLayout className={modalLayout.layout}>
          <ModalHeader title="The session cannot be resumed" />
          <ModalContent>
            <div data-testid="contower-session-unavailable-dialog">
              <p className={styles.text} data-testid="contower-session-unavailable-message">
                {sessionUnavailableMessage(r, state.ticketKey)}
              </p>
              <ul className={styles.missing}>
                {r.missing.map((m, i) => (
                  <li key={`${m.code}-${i}`} data-testid="contower-missing-piece" data-code={m.code}>
                    {m.message}
                  </li>
                ))}
              </ul>
              <p className={styles.note}>{START_FRESH_NOTE}</p>
              <div className={styles.actions}>
                {cancelButton}
                {startFresh}
              </div>
            </div>
          </ModalContent>
        </ModalBasicLayout>
      </Modal>
    );
  }

  return (
    <Modal id="contower-start-fresh-modal" show onClose={state.cancelChoice} size="small">
      <ModalBasicLayout className={modalLayout.layout}>
        <ModalHeader title="Start fresh in ConTower?" />
        <ModalContent>
          <div data-testid="contower-start-fresh-dialog">
            <p className={styles.text} data-testid="contower-start-fresh-message">
              {endedSessionMessage(r, state.ticketKey)}
            </p>
            <div className={styles.actions}>
              <Button kind="tertiary" data-testid="contower-choice-cancel" onClick={state.cancelChoice}>
                Cancel
              </Button>
              <Button data-testid="contower-start-fresh" onClick={() => state.choose({ kind: 'start-fresh' })}>
                Start fresh
              </Button>
            </div>
          </div>
        </ModalContent>
      </ModalBasicLayout>
    </Modal>
  );
}
