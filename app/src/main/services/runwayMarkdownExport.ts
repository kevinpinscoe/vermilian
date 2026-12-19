// Runway Markdown export, main-process read (VERM-278, parent VERM-269): one
// workspace's Runway rows, read under the application write gate and written
// as Markdown by the pure serializer (shared/runwayMarkdownExport.ts).
//
// Read-only. It writes nothing to Vermilian state and calls no tracker: the
// rows come from runway_item, the name and tracker base URL from the
// workspace configuration, and ticket summaries only from what the caller
// already holds locally. Kept free of Electron so it runs under vitest.
//
// The read takes the gate (VERM-247) with the workspace as its scope, so it
// sees a consistent Runway and is refused — reading nothing — while an
// unfinished coordinated operation holds the workspace, or while that cannot
// be established (ADR-0014 §5, fail closed), as a write to it would be.
//
// Only the allowlisted fields leave this module: each row's kind, stored ID,
// depth and text, the workspace's name, its tracker kind and its tracker's
// public base URL. Credential references, credential sources and every other
// setting stay here. The serializer's exportViolations screen withholds a
// result that still looks like it holds a secret.

import type { ActiveBackendContext } from '../../shared/activeWorkspace';
import path from 'node:path';
import {
  RUNWAY_EXPORT_MAX_KNOWN,
  runwayExportFileName,
  type RunwayMarkdownExportResult,
  RUNWAY_EXPORT_MAX_SUMMARY,
  serializeRunwayMarkdown,
  type RunwayExportRow,
  type RunwayExportTicketInfo,
  type RunwayMarkdownExportReadResult,
} from '../../shared/runwayMarkdownExport';
import { runwayWorkspaceTracker } from '../../shared/runwayItem';
import { WorkspaceWriteRefusedError, type WriteScope } from './applicationWriteGate';
import type { RunwayItemStore } from './runwayItemStore';

/** A configured workspace as far as the export needs it. */
export interface RunwayExportWorkspace {
  id: string;
  name: string;
  /** Its configured backend; absent or null means YouTrack (legacy) with no URL known here. */
  backend?: ActiveBackendContext | null;
}

export interface RunwayMarkdownExportDeps {
  /** Reads the workspace configuration (legacy or per-workspace storage). */
  workspaces: () => Promise<readonly RunwayExportWorkspace[]>;
  /** The open Runway store; only `list` is used. */
  store: () => Pick<RunwayItemStore, 'list'>;
  /** The application write gate. */
  gate: { run<T>(operation: () => T | Promise<T>, scope?: WriteScope): Promise<T> };
}

export interface RunwayMarkdownExportArgs {
  workspaceId: string;
  /** Ticket details the caller already holds locally, by stored ID. Optional; never fetched. */
  known?: Record<string, RunwayExportTicketInfo>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The known-details map, keeping only a summary string and a resolved flag per entry; null when malformed. */
function knownOf(v: unknown): Record<string, RunwayExportTicketInfo> | null {
  if (v === undefined) return {};
  if (!isRecord(v)) return null;
  const entries = Object.entries(v);
  if (entries.length > RUNWAY_EXPORT_MAX_KNOWN) return null;
  const out: Record<string, RunwayExportTicketInfo> = {};
  for (const [id, info] of entries) {
    if (!isRecord(info)) return null;
    const summary = typeof info.summary === 'string' ? info.summary.slice(0, RUNWAY_EXPORT_MAX_SUMMARY) : null;
    const resolved = typeof info.resolved === 'boolean' ? info.resolved : null;
    out[id] = { summary, resolved };
  }
  return out;
}

const backendBaseUrl = (b: ActiveBackendContext | null | undefined): string | null =>
  !b ? null : b.kind === 'youtrack' ? b.serverUrl || null : b.siteUrl || null;

/** Reads `workspaceId`'s Runway and writes it as Markdown. Never throws. */
export async function readRunwayMarkdownExport(deps: RunwayMarkdownExportDeps, args: unknown): Promise<RunwayMarkdownExportReadResult> {
  if (!isRecord(args) || typeof args.workspaceId !== 'string' || args.workspaceId === '') {
    return { ok: false, code: 'invalid-args', error: 'A workspace ID is required.' };
  }
  const workspaceId = args.workspaceId;
  const known = knownOf(args.known);
  if (known === null) return { ok: false, code: 'invalid-args', error: 'The ticket details sent with the export are malformed.' };

  const find = async () => (await deps.workspaces()).find((w) => w.id === workspaceId) ?? null;
  try {
    if (!(await find())) return { ok: false, code: 'unknown-workspace', error: 'That workspace is not configured on this computer.' };
    // Inside the gate: the lock check, the workspace again, then the rows, so they are one consistent view.
    const read = await deps.gate.run(async () => {
      const ws = await find();
      if (!ws) return null;
      const rows: RunwayExportRow[] = deps
        .store()
        .list(workspaceId)
        .map((r) => ({ itemId: r.itemId, kind: r.kind, depth: r.depth, text: r.text }));
      return { ws, rows };
    }, { workspaces: [workspaceId] });
    if (!read) return { ok: false, code: 'unknown-workspace', error: 'That workspace is not configured on this computer.' };

    const document = serializeRunwayMarkdown({
      workspaceName: read.ws.name,
      tracker: { kind: runwayWorkspaceTracker(read.ws), baseUrl: backendBaseUrl(read.ws.backend) },
      rows: read.rows,
      known,
    });
    if (document.violations.length > 0) {
      const lines = document.violations.map((v) => /\[(\d+)\]/.exec(v.path)?.[1]).filter((n): n is string => n !== undefined).map((n) => Number(n) + 1);
      return {
        ok: false,
        code: 'secret',
        error: `The export was not written: ${lines.length > 0 ? `line${lines.length > 1 ? 's' : ''} ${[...new Set(lines)].join(', ')} of it look` : 'it looks'} like a credential. Remove the credential from the Runway, then export again.`,
      };
    }
    return { ok: true, workspaceId, workspaceName: read.ws.name, document };
  } catch (err) {
    if (err instanceof WorkspaceWriteRefusedError) {
      return err.code === 'workspace-locked'
        ? {
            ok: false,
            code: 'workspace-locked',
            error: `This Runway cannot be exported while unfinished operation ${err.operationId ?? '(unknown)'} holds its workspace. Finish or resolve that operation first. Nothing was written.`,
          }
        : {
            ok: false,
            code: 'state-unavailable',
            error: 'This Runway cannot be exported now: whether its workspace is held by an unfinished operation cannot be established. Nothing was written.',
          };
    }
    return { ok: false, code: 'read-failed', error: `The Runway could not be read: ${(err as Error)?.message ?? String(err)}` };
  }
}

// ---------------------------------------------------------------------------
// Export Markdown… (VERM-279): read, ask where, write.

export interface RunwayMarkdownSaveDeps extends RunwayMarkdownExportDeps {
  /**
   * The native Save As, suggesting `suggestedName`; the chosen absolute path,
   * or null when cancelled. Replacing an existing file is confirmed there.
   * e2e answers it in the main process, so no real dialog appears in tests.
   */
  chooseFile: (suggestedName: string) => Promise<string | null>;
  /** Writes the file through a temporary file and a rename (atomicFile.writeFileAtomic). */
  write: (file: string, text: string) => Promise<void>;
  now?: () => Date;
}

/** Why a write failed, in words, without any of the file's content. */
function writeFailureReason(e: unknown): string {
  switch ((e as NodeJS.ErrnoException)?.code) {
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return 'permission denied: the folder cannot be written to';
    case 'ENOSPC':
      return 'the disk is full';
    case 'EDQUOT':
      return 'the disk quota is exceeded';
    case 'ENOENT':
      return 'the folder does not exist';
    case 'EISDIR':
      return 'a folder has that name';
    default:
      return (e as NodeJS.ErrnoException)?.code ?? ((e as Error)?.message || 'it could not be written');
  }
}

/**
 * Export Markdown…: the Runway is read and written as Markdown first, so a
 * refusal (a locked workspace, a secret-shaped result) comes before any
 * dialog. Then Save As; cancelling writes nothing. The file is written to a
 * temporary file beside the destination and renamed over it, so a failed
 * write leaves no partial file and any existing file unchanged.
 */
export async function exportRunwayMarkdownToFile(deps: RunwayMarkdownSaveDeps, args: unknown): Promise<RunwayMarkdownExportResult> {
  const read = await readRunwayMarkdownExport(deps, args);
  if (!read.ok) return read;
  let file: string | null;
  try {
    file = await deps.chooseFile(runwayExportFileName(read.workspaceName, (deps.now ?? (() => new Date()))()));
  } catch (err) {
    return { ok: false, code: 'write-failed', error: `The Save dialog could not be shown: ${(err as Error)?.message ?? String(err)}` };
  }
  if (!file) return { ok: true, canceled: true };
  // A name typed without an extension gets .md; one the person chose is kept.
  if (!path.extname(path.basename(file))) file = `${file}.md`;
  try {
    await deps.write(file, read.document.markdown);
  } catch (err) {
    return { ok: false, code: 'write-failed', error: `${path.basename(file)} was not written: ${writeFailureReason(err)}. Any file already there is unchanged.` };
  }
  const { counts, omitted, issues, exceedsImportLimit } = read.document;
  return { ok: true, canceled: false, path: file, counts, omitted, issues, exceedsImportLimit };
}
