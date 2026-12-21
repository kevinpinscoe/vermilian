// Which workspace a Runway Markdown export is for when the workspace
// configuration cannot be read (VERM-279). Under per-workspace storage the
// configuration is in YouTrack articles, so with YouTrack unreachable, or its
// credential unreadable, there is no list to find the workspace in, although
// its Runway is on this computer. Electron-free; main/ipc.ts supplies the reads.
//
// What is already known is used, in this order, and nothing new is saved:
//   session  the last complete listing this session, kept in memory only and
//            only for the YouTrack server it was read from: the workspace's
//            name, tracker and tracker address.
//   local    after a start with no listing at all: the workspace ID this
//            computer last showed (active-workspace.json) and its Runway rows;
//            its name when the local layout file has that ID. The tracker's
//            address is not known, so tickets are written as keys, never as a
//            guessed link.
// A listing that answered is always believed: a workspace it does not have is
// not looked for here.

import type { ActiveBackendContext } from '../../shared/activeWorkspace';
import type { RunwayExportWorkspaceSource } from '../../shared/runwayMarkdownExport';

/** A configured workspace as far as the export needs it. */
export interface RunwayExportWorkspace {
  id: string;
  name: string;
  /** Its configured backend; absent or null means YouTrack (legacy) with no URL known here. */
  backend?: ActiveBackendContext | null;
}

export interface KnownExportWorkspace {
  workspace: RunwayExportWorkspace;
  source: Exclude<RunwayExportWorkspaceSource, 'configuration'>;
}

/** The last complete listing of this session, in memory only. */
export class SessionWorkspaces {
  private last: { server: string; workspaces: readonly RunwayExportWorkspace[] } | null = null;

  /** Replaces what is remembered with a listing that answered: names and backends only. */
  remember(server: string, workspaces: readonly RunwayExportWorkspace[]): void {
    this.last = { server, workspaces: workspaces.map(({ id, name, backend }) => ({ id, name, backend })) };
  }

  /** The workspace as last listed from `server`; null when that server has given no listing. */
  find(server: string, id: string): RunwayExportWorkspace | null {
    return this.last?.server === server ? (this.last.workspaces.find((w) => w.id === id) ?? null) : null;
  }
}

export interface KnownExportWorkspaceDeps {
  session: SessionWorkspaces;
  /** The configured YouTrack server the articles are on. */
  server: () => Promise<string>;
  /** The workspace this computer last showed; '' when none is recorded. */
  activeId: () => Promise<string>;
  /** Workspace names in the local layout file, by ID; may reject. */
  localNames: () => Promise<ReadonlyMap<string, string>>;
  /** Whether this computer has any Runway row for the workspace. */
  hasRows: (id: string) => boolean;
}

/** What is known here of workspace `id` without its configuration; null when nothing is. */
export async function knownExportWorkspace(deps: KnownExportWorkspaceDeps, id: string): Promise<KnownExportWorkspace | null> {
  const listed = deps.session.find(await deps.server(), id);
  if (listed) return { workspace: listed, source: 'session' };
  const name = (await deps.localNames().catch(() => new Map<string, string>())).get(id) ?? '';
  if (name === '' && id !== (await deps.activeId()) && !deps.hasRows(id)) return null;
  return { workspace: { id, name }, source: 'local' };
}

/** `read`, or null when it has not answered after `ms`: an unreachable server must not hold an export up. */
export async function answeredWithin<T>(read: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}
