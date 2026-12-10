# Architecture Decision Records

ADRs capture significant design decisions, their context, and their consequences.

## Index

| # | Title | Status |
| --- | ------- | -------- |
| [0001](_0001-template.md) | ADR template | — |
| [0002](0002-state-management.md) | State management — TanStack Query + Zustand | Accepted |
| [0003](0003-styling.md) | Styling approach — monday.com Vibe Design System | Accepted |
| [0004](0004-credential-storage.md) | Credential storage — Electron safeStorage | Accepted |
| [0005](0005-youtrack-rest-api.md) | YouTrack REST API namespace and version policy | Accepted |
| [0006](0006-claude-model-selection.md) | Claude model defaults for AI features | Accepted |
| [0007](0007-priority-desk-field-model.md) | Priority Desk field model — dedicated Focus fields | Accepted |
| [0008](0008-master-plan-storage.md) | Master Plan storage — YouTrack Knowledge Base article | Accepted |
| [0009](0009-priority-desk-rank-controls.md) | Priority Desk ranks use explicit controls, not drag-and-drop | Accepted |
| [0010](0010-human-directed-operational-console.md) | Vermilian is a human-directed operational console | Proposed |
| [0011](0011-workspace-isolation-and-tracker-providers.md) | Workspaces as the isolation boundary, with per-workspace tracker and AI account | Proposed; superseded in part by 0015 |
| [0012](0012-workspace-runways.md) | Workspace Runways — a numbered ticket order per workspace | Accepted; amended by 0015 |
| [0013](0013-non-exclusive-project-membership.md) | Non-exclusive project membership | Proposed; superseded in part by 0015 |
| [0014](0014-local-storage-policy.md) | Local storage policy and the state database | Accepted; amended by 0015 |
| [0015](0015-machine-local-workspaces.md) | Machine-local workspaces (Vermilian v2.0.0) | Accepted |

## Process

1. Copy `_0001-template.md` to `NNNN-<short-slug>.md` (zero-padded, next available number).
2. Fill in all sections. Leave **Status** as `Proposed` until discussed.
3. Open a PR with branch `adr/NNNN-<slug>`. Resolve discussion in the PR before merging.
4. Once merged, update the index table above.
5. If a decision is superseded, update the old ADR's Status field and link to the new one — do not delete it.
