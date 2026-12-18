// Operation kinds of the operation journal (VERM-176, ADR-0014 §6).
//
// Every operation the journal records has a kind, and every kind records,
// before any operation of it can start:
//   - whether repeating it is safe (idempotent) or may duplicate its effect;
//   - how its effect is recognized in the tracker afterwards, and whether it
//     can be recognized at all.
//
// Reconciliation uses this after a crash or a restore: an effect that cannot
// be recognized is classified `unresolved` (`unobservable`) without asking
// the owner, and a repeat of a non-idempotent kind needs Kevin's explicit
// acknowledgement that it may duplicate the effect.
//
// The owning components (VERM-137, VERM-146, VERM-152, VERM-244) register
// their own kinds; the tracker-write kinds below are the shared vocabulary
// they build on, each with its recognition rule.

import type { OperationOwner } from './stateDb';

export type EffectRecognition =
  /** The effect is read back from the tracker and compared with the base state and the intended change. */
  | 'observable'
  /** The effect carries the operation's marker (its ID) and is found by it. */
  | 'marker'
  /** The effect cannot be reliably recognized afterwards. */
  | 'unobservable';

export interface OperationKindSpec {
  kind: string;
  owner: OperationOwner;
  /** Repeating the operation cannot duplicate its effect. */
  idempotent: boolean;
  recognition: EffectRecognition;
  /** How the effect is recognized, in words, for the documentation and Kevin's review. */
  recognizedBy: string;
  /**
   * A coordinated local operation (ADR-0015 D13, VERM-244): its steps change
   * local stores, never the tracker, and leave their own evidence. One that
   * is interrupted after any step applied waits for Kevin's Complete, Discard
   * or Leave unresolved, with its locks kept.
   */
  coordinated?: boolean;
  /**
   * The owner finishes it (VERM-252): an interrupted operation whose every
   * step is recorded as applied is NOT settled `completed` from the records
   * alone, because its last transaction does more than mark it (migration:
   * the workspaces flip to `ready` with the completion). It is left
   * `applied-unverified`, locks kept, for its owner to verify and finish.
   */
  ownerFinish?: boolean;
}

const KIND = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

/**
 * The tracker-write kinds. Owners use them, or register their own with the
 * same three facts recorded.
 */
export const TRACKER_OPERATION_KINDS: readonly OperationKindSpec[] = [
  {
    kind: 'tracker.field-set',
    owner: 'config',
    idempotent: true,
    recognition: 'observable',
    recognizedBy: "The field's current value, compared with the recorded base value and the intended value.",
  },
  {
    kind: 'tracker.article-write',
    owner: 'config',
    idempotent: true,
    recognition: 'observable',
    recognizedBy: "The article's current content, compared with the recorded base content and the intended content.",
  },
  {
    kind: 'tracker.issue-create',
    owner: 'import',
    idempotent: false,
    recognition: 'marker',
    recognizedBy: "An issue carrying the operation's marker (its ID) in its description; none means the original state.",
  },
  {
    kind: 'tracker.comment-append',
    owner: 'membership',
    idempotent: false,
    recognition: 'marker',
    recognizedBy: "A comment carrying the operation's marker (its ID); none means the original state. Comments can be edited or deleted by others, so this describes what is seen, not what was sent.",
  },
  {
    kind: 'tracker.worklog-add',
    owner: 'repair',
    idempotent: false,
    recognition: 'observable',
    recognizedBy: "The issue's work items with the operation's marker in their text when the tracker keeps it; otherwise the count and total compared with the recorded base. Another person's time logged meanwhile makes the result a conflict, never a success.",
  },
];

const LOCAL_EVIDENCE =
  "Each step's own evidence: a state-database step's recorded status, a Runway step's marker, a preference step's values against its after-image.";

/**
 * The coordinated local kinds of ADR-0015 D13. Their steps are idempotent:
 * every step writes recorded values and checks its marker first.
 */
export const LOCAL_OPERATION_KINDS: readonly OperationKindSpec[] = [
  { kind: 'local.workspace-migration', owner: 'workspace', idempotent: true, recognition: 'observable', recognizedBy: LOCAL_EVIDENCE, coordinated: true, ownerFinish: true },
  { kind: 'local.workspace-import', owner: 'workspace', idempotent: true, recognition: 'observable', recognizedBy: LOCAL_EVIDENCE, coordinated: true },
  { kind: 'local.workspace-delete', owner: 'workspace', idempotent: true, recognition: 'observable', recognizedBy: LOCAL_EVIDENCE, coordinated: true },
  { kind: 'local.membership-change', owner: 'membership', idempotent: true, recognition: 'observable', recognizedBy: LOCAL_EVIDENCE, coordinated: true },
  { kind: 'local.import-association', owner: 'import', idempotent: true, recognition: 'observable', recognizedBy: LOCAL_EVIDENCE, coordinated: true },
];

const registry = new Map<string, OperationKindSpec>();
for (const spec of [...TRACKER_OPERATION_KINDS, ...LOCAL_OPERATION_KINDS]) registry.set(spec.kind, spec);

/**
 * Registers a kind. A kind is registered once; registering it again with
 * different facts is refused, because recorded operations were judged by the
 * first.
 */
export function registerOperationKind(spec: OperationKindSpec): void {
  if (!KIND.test(spec.kind)) throw new Error(`Invalid operation kind "${spec.kind}": use dotted lower-case words, e.g. "membership.add"`);
  if (!spec.recognizedBy.trim()) throw new Error(`Operation kind ${spec.kind} must say how its effect is recognized`);
  const existing = registry.get(spec.kind);
  if (existing) {
    if (JSON.stringify(existing) !== JSON.stringify(spec)) throw new Error(`Operation kind ${spec.kind} is already registered differently`);
    return;
  }
  registry.set(spec.kind, { ...spec });
}

export function operationKind(kind: string): OperationKindSpec | undefined {
  const spec = registry.get(kind);
  return spec ? { ...spec } : undefined;
}

export function operationKinds(): OperationKindSpec[] {
  return [...registry.values()].map((s) => ({ ...s })).sort((a, b) => a.kind.localeCompare(b.kind));
}
