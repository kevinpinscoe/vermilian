// Workspace switches, one at a time, newest choice wins (VERM-160).
//
// Switching is asynchronous and the main process stores the choice, so two
// calls in flight together could be stored in one order and shown in another.
// Only one call is sent at a time; while it runs, only the newest choice waits.
// An answer that a newer choice has overtaken is not shown, unless that newer
// choice then fails: the screen must match what the main process stored.

import type { ActiveWorkspaceContext, SetActiveWorkspaceResult } from '../shared/activeWorkspace';

export interface WorkspaceSwitchIO {
  /** Asks the main process to switch. */
  send(id: string): Promise<SetActiveWorkspaceResult>;
  /** Shows the workspace the main process now holds. */
  apply(context: ActiveWorkspaceContext): void | Promise<void>;
  /** Tells the user a switch failed. */
  fail(message: string): void;
  /** A call threw, so what is stored is not known: read it again. */
  recheck(): void;
}

export interface WorkspaceSwitchQueue {
  /** The newest choice not yet settled, or null when nothing is in flight. */
  target(): string | null;
  /** Resolves true when `id` is the workspace shown once the switches settle. */
  request(id: string, io: WorkspaceSwitchIO): Promise<boolean>;
}

export function createWorkspaceSwitchQueue(): WorkspaceSwitchQueue {
  let sending: string | null = null;
  let waiting: { id: string; io: WorkspaceSwitchIO } | null = null;
  let running: Promise<string | null> = Promise.resolve(null);

  async function drain(first: { id: string; io: WorkspaceSwitchIO }): Promise<string | null> {
    let shown: string | null = null;
    let landed: ActiveWorkspaceContext | null = null;
    let uncertain = false;
    let current: { id: string; io: WorkspaceSwitchIO } | null = first;
    try {
      while (current) {
        const { id, io } = current;
        sending = id;
        try {
          const result = await io.send(id);
          if (result.ok) {
            landed = result.context;
            uncertain = false;
          } else {
            io.fail(result.message);
          }
        } catch (e) {
          uncertain = true;
          io.fail(e instanceof Error ? e.message : String(e));
        }
        if (!waiting && landed) {
          await io.apply(landed);
          shown = landed.workspaceId;
          landed = null;
        }
        if (!waiting && uncertain) {
          io.recheck();
          uncertain = false;
        }
        current = waiting;
        waiting = null;
      }
      return shown;
    } finally {
      sending = null;
      waiting = null;
    }
  }

  return {
    target: () => waiting?.id ?? sending,
    async request(id, io) {
      if (sending !== null) {
        // Back to the one already on its way: nothing newer is wanted.
        waiting = id === sending ? null : { id, io };
      } else {
        running = drain({ id, io });
      }
      return (await running) === id;
    },
  };
}

/** The app's one queue: it outlives AppShell, which Settings unmounts. */
export const workspaceSwitchQueue = createWorkspaceSwitchQueue();
