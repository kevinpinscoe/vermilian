import React, { useEffect, useRef, useState } from 'react';
import { Button, Text } from '@vibe/core';
import type { PomodoroConfig } from '../../../shared/config';
import { useTimerStore, getPhaseElapsed, fmtMs } from '../../stores/timer';
import { fireNotification } from './notifications';
import styles from './BreakBanner.module.css';

interface BreakBannerProps {
  pomodoro: PomodoroConfig;
  osNotifications: boolean;
  onStopAndLog: () => Promise<void>;
  /** Asks to stop without logging (VERM-290); the caller confirms first. */
  onStopWithoutLogging: () => void;
}

export function BreakBanner({ pomodoro, osNotifications, onStopAndLog, onStopWithoutLogging }: BreakBannerProps) {
  const timer = useTimerStore((s) => s.timer);
  const advanceToWork = useTimerStore((s) => s.advanceToWork);

  const [tick, setTick] = useState(0);
  const [stopping, setStopping] = useState(false);
  const phaseHandledRef = useRef(false);

  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    phaseHandledRef.current = false;
  }, [timer?.phase]);

  useEffect(() => {
    if (!timer) return;
    if (timer.phase !== 'short-break' && timer.phase !== 'long-break') return;
    if (timer.phaseStartedAt === null) return; // paused

    const breakMs =
      timer.phase === 'long-break'
        ? pomodoro.longBreak * 60 * 1000
        : pomodoro.shortBreak * 60 * 1000;
    const elapsed = getPhaseElapsed(timer);

    if (elapsed >= breakMs && !phaseHandledRef.current) {
      phaseHandledRef.current = true;
      advanceToWork();
      fireNotification(
        osNotifications,
        'Break complete',
        `Starting next 25-minute work block on '${timer.summary}'.`,
      );
    }
  
  }, [tick]);

  if (!timer || (timer.phase !== 'short-break' && timer.phase !== 'long-break')) return null;

  const breakMs =
    timer.phase === 'long-break'
      ? pomodoro.longBreak * 60 * 1000
      : pomodoro.shortBreak * 60 * 1000;
  const elapsed = getPhaseElapsed(timer);
  const remaining = Math.max(0, breakMs - elapsed);
  const isLong = timer.phase === 'long-break';

  async function handleStop() {
    setStopping(true);
    await onStopAndLog();
    setStopping(false);
  }

  return (
    <div className={styles.banner} data-testid="break-banner">
      <div className={styles.left}>
        <span className={`${styles.dot} ${isLong ? styles.dotLong : styles.dotShort}`} />
        <Text type="text2" weight="medium" className={styles.label}>
          {isLong ? 'Long break' : 'Short break'} — {timer.issueReadableId}
        </Text>
        <span className={styles.countdown} data-testid="break-time">{fmtMs(remaining)}</span>
      </div>
      <div className={styles.right}>
        <Button data-testid="break-skip-btn" size="small" kind="secondary" onClick={() => advanceToWork()}>
          Skip break
        </Button>
        <Button data-testid="break-stop-btn" size="small" color="negative" onClick={handleStop} loading={stopping}>
          Stop &amp; log
        </Button>
        <Button data-testid="break-stop-no-log-btn" size="small" kind="tertiary" onClick={onStopWithoutLogging} disabled={stopping}>
          Stop without logging
        </Button>
      </div>
    </div>
  );
}
