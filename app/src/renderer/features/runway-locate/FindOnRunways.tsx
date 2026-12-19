// Find on Runways (VERM-281): the top bar's command and its dialog. Type or
// paste a ticket key, a YouTrack internal ID or a ticket link; the result
// lists every Runway on this computer holding it. Read-only: nothing is
// written, no filter or sort changes, and no tracker is asked. Opened from the
// top bar button or Ctrl+Shift+F (Cmd+Shift+F on macOS).

import React, { useEffect, useRef, useState } from 'react';
import { Button, Modal, Tooltip, ModalBasicLayout, ModalContent, ModalHeader, Text } from '@vibe/core';
import type { RunwayLocateResult } from '../../../shared/runwayLocate';
import modalLayout from '../../components/ModalLayout.module.css';
import { RunwayLocations } from './RunwayLocations';
import { FIND_ON_RUNWAYS_SHORTCUT, isFindOnRunwaysShortcut } from './shortcut';
import styles from './RunwayLocate.module.css';

const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);

export function FindOnRunways() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isFindOnRunwaysShortcut(e, IS_MAC)) return;
      e.preventDefault();
      setOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <>
      <Tooltip content={`Find which Runways hold a ticket (${FIND_ON_RUNWAYS_SHORTCUT(IS_MAC)})`}>
        <Button size="small" kind="tertiary" data-testid="topbar-find-on-runways" onClick={() => setOpen(true)}>
          Find on Runways
        </Button>
      </Tooltip>
      {open && <FindOnRunwaysDialog onClose={() => setOpen(false)} />}
    </>
  );
}

function FindOnRunwaysDialog({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RunwayLocateResult | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  async function find() {
    setBusy(true);
    try {
      setResult(await window.vermilian.runwayLocate({ text }));
    } catch (err) {
      setResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal id="find-on-runways-modal" data-testid="find-on-runways" show size="medium" onClose={onClose}>
      <ModalBasicLayout className={modalLayout.layout}>
        <ModalHeader title="Find on Runways" />
        <ModalContent>
          <Text type="text2" element="p">
            A YouTrack or Jira ticket key, or a ticket link. Every workspace’s Runway on this computer is checked; nothing is changed.
          </Text>
          <form
            className={styles.form}
            onSubmit={(e) => {
              e.preventDefault();
              void find();
            }}
          >
            <input
              ref={input}
              className={styles.input}
              data-testid="find-on-runways-input"
              aria-label="Ticket key or link"
              placeholder="READ-12 or a ticket link"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <Button type="submit" size="small" data-testid="find-on-runways-submit" loading={busy}>
              Find
            </Button>
          </form>
          {result && !result.ok && (
            <p className={styles.error} role="alert" data-testid="find-on-runways-error">
              {result.message}
            </p>
          )}
          {result?.ok && <RunwayLocations result={result} onJump={onClose} testIdPrefix="find-on-runways" />}
        </ModalContent>
      </ModalBasicLayout>
    </Modal>
  );
}
