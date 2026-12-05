import React, { useEffect, useRef, useState } from 'react';
import { Button, Modal, ModalBasicLayout, ModalContent, ModalHeader } from '@vibe/core';
import { buildInfoRows, formatBuildInfo } from '../../../shared/buildInfo';
import modalLayout from '../../components/ModalLayout.module.css';
import styles from './AboutDialog.module.css';

// About Vermilian (VERM-197): the build stamped in at build time, plus the
// running platform, and a button that copies exactly the same text for pasting
// into coding-agent sessions and defect reports. Everything shown is validated in
// shared/buildInfo.ts, so it can hold no path, username, hostname or credential.
// It depends on no remote data, so it opens even when YouTrack is unreachable.
export function AboutDialog({ onClose }: { onClose: () => void }) {
  const platform = window.vermilian.runtimePlatform;
  const rows = buildInfoRows(__BUILD_STAMP__, platform);
  const [copyLabel, setCopyLabel] = useState('Copy build information');
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(resetTimer.current), []);

  function handleCopy() {
    navigator.clipboard.writeText(formatBuildInfo(__BUILD_STAMP__, platform)).then(
      () => setCopyLabel('Copied ✓'),
      () => setCopyLabel('Copy failed'),
    );
    clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => setCopyLabel('Copy build information'), 2000);
  }

  return (
    <Modal id="about-modal" data-testid="about-modal" show onClose={onClose} size="small">
      <ModalBasicLayout className={modalLayout.layout}>
        <ModalHeader title="About Vermilian" />
        <ModalContent>
          <dl className={styles.rows}>
            {rows.map((row) => (
              <React.Fragment key={row.testId}>
                <dt>{row.label}</dt>
                <dd data-testid={row.testId}>{row.value}</dd>
              </React.Fragment>
            ))}
          </dl>
          <div className={styles.actions}>
            <Button data-testid="about-copy" kind="primary" onClick={handleCopy}>
              {copyLabel}
            </Button>
            <Button data-testid="about-close" kind="tertiary" onClick={onClose}>
              Close
            </Button>
          </div>
        </ModalContent>
      </ModalBasicLayout>
    </Modal>
  );
}
