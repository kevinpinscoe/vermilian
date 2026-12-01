import React, { useState } from 'react';
import { AttentionBox, Button, Checkbox, Heading, Text, TextField } from '@vibe/core';
import type { SettingsDraft, TestState, UpdateDraft } from '../types';
import styles from '../SettingsView.module.css';

interface Props {
  draft: SettingsDraft;
  update: UpdateDraft;
}

// Work in ConTower (VERM-126): this computer's optional ConTower connection.
// Off by default. Test connection probes the path in the field, saved or not.
export function ContowerSection({ draft, update }: Props) {
  const [test, setTest] = useState<TestState>({ status: 'idle' });

  async function runTest() {
    setTest({ status: 'testing' });
    const r = await window.vermilian.contowerHealth({ socketPath: draft.contowerSocketPath });
    setTest(
      r.ok
        ? { status: 'success', message: `ConTower ${r.appVersion} answered on ${r.socketPath}.` }
        : { status: 'error', message: `${r.message} Socket: ${r.socketPath}` },
    );
  }

  return (
    <section className={styles.card} data-testid="contower-section">
      <Heading>ConTower (optional)</Heading>
      <Text>
        ConTower is a separate lane manager for Claude Code sessions in tmux. When it is on, a ticket&apos;s Work in ConTower
        button asks ConTower on this computer to open or start work on that ticket. Vermilian works fully without it.
      </Text>

      <div className={styles.inline}>
        <Checkbox
          data-testid="contower-enabled"
          checked={draft.contowerEnabled}
          aria-label="Use ConTower on this computer"
          onChange={() => update({ contowerEnabled: !draft.contowerEnabled })}
        />
        <Text>Use ConTower on this computer</Text>
      </div>

      <div className={styles.field}>
        <Text weight="bold">Socket path</Text>
        <TextField
          data-testid="contower-socket-path"
          placeholder="Default for this computer"
          value={draft.contowerSocketPath}
          onChange={(v) => update({ contowerSocketPath: v })}
        />
        <Text>Leave empty to use ConTower&apos;s default. Only a socket owned by you, which no one else can open, is used.</Text>
      </div>

      <div>
        <Button data-testid="contower-test-btn" kind="secondary" loading={test.status === 'testing'} onClick={runTest}>
          Test connection
        </Button>
      </div>

      {test.status === 'success' && (
        <AttentionBox data-testid="contower-test-result" type="positive" title="ConTower connected" text={test.message} />
      )}
      {test.status === 'error' && (
        <AttentionBox data-testid="contower-test-result" type="negative" title="ConTower unavailable" text={test.message} />
      )}
    </section>
  );
}
