# Feature: Work in ConTower

## Description

**Work in ConTower** is one explicit button on the YouTrack and Jira ticket detail panels. It asks
ConTower, a separate and optional desktop lane manager for Claude Code sessions running in tmux,
to work the ticket on this computer:

- if an agent is already working the ticket here, ConTower comes to the front with that lane
  selected, and nothing is typed into it;
- otherwise ConTower starts work in a lane Kevin has marked eligible;
- Vermilian asks Kevin to choose only when there is genuine ambiguity.

Resuming an ended session is milestone 2. It is version 2 of this contract (VERM-130); see
[Version 2: resume](#version-2-resume).

**Vermilian supplies the ticket's identity and shows the outcome. ConTower owns lane selection,
tmux and agent launch.** Vermilian works unchanged without ConTower. While ConTower is turned
off in Settings → ConTower (the default) the button is hidden, so a computer without ConTower
sees nothing new. Turned on but not reachable, the button reports that ConTower is unavailable
and what to do.

This is a separate feature from the Runway. `workspace-runway.md` keeps its rule that no Runway,
sort or import action starts an agent, sends input to tmux or invokes ConTower. The only action
that sends a request is a click on this button.

Epic: VERM-124. Contract: VERM-125. This spec uses synthetic keys, `*.example.test` hosts and a
synthetic Jira `cloudId` only.

## Transport

ConTower serves a local **HTTP API on an owner-only Unix domain socket**:

- the socket file is `0600` in a `0700` directory owned by the user, so only that account can
  connect. Nothing on the network or another account can reach it;
- there is no TCP or UDP port;
- endpoints are versioned: `GET /v1/health` and `POST /v1/work`. Later Vermilian-to-ConTower
  messages are added as further `/v1/...` endpoints or a new version;
- the answer to `POST /v1/work` returns on the same connection, as soon as ConTower has acted;
- bodies are JSON, at most 16 KiB each way;
- default socket paths are Linux `$XDG_RUNTIME_DIR/contower/api.sock` (falling back to
  `~/.local/state/contower/api.sock`) and macOS `~/Library/Application Support/ConTower/api.sock`.
  Vermilian's setting (Settings → ConTower, off by default) holds the path; empty means that
  default, and **Test connection** probes `/v1/health` on the path being edited (VERM-126).

Vermilian's main process makes the call with Node's `http` client over the socket. It starts no
child process for this feature, so the child-process boundary test is unchanged. Before
connecting it checks that the socket belongs to the user. On Windows, where ConTower does not
run, the button reports **unavailable**.

A click on the button counts as Kevin's click for ConTower's rule that it writes to a lane only
when he clicks. The API carries a ticket identity and, on a follow-up, a choice. It never carries
text to type.

## Ticket identity

A ticket is identified by **tracker + instance + native issue ID**. The readable key is shown,
never matched on, and a summary is display only.

| Tracker | `instance` | `nativeId` | Display | Navigation |
| --- | --- | --- | --- | --- |
| YouTrack | The workspace's server URL, normalised: lower-case scheme and host, default port dropped, path kept, no trailing slash | The internal entity ID, such as `2-45` | `idReadable`, such as `READ-12` | `url` |
| Jira Cloud | The site's `cloudId` | The numeric issue ID, such as `10042` | The issue key, such as `PLAT-7` | `url`, built from the workspace's `siteUrl` |

The same ticket can appear in several Vermilian workspaces. Because the identity does not include
the workspace or the site URL, two Jira workspaces that reach one site through different URL
aliases send the same identity (fixtures `request-jira-alias-a.json` and
`request-jira-alias-b.json`).

### A Jira workspace with no `cloudId` yet

The `cloudId` can be empty until it is detected (VERM-19). On a click:

1. If the existing detection flow can run without interaction, run it. On success, save the
   `cloudId` on that workspace and continue the original click.
2. If detection fails or needs Kevin's input, send nothing. Show the specific connection or
   detection step he needs to take (outcome `not-sent`, reason `jira-cloud-id-missing`).
3. Ordinary Jira browsing stays available either way.

Implemented in VERM-127. Detection reads the site's `/_edge/tenant_info`, which needs no
sign-in, so it never asks Kevin anything. The detected value is saved on the workspace's own
configuration and used for the click even if that save fails. When it cannot be detected, the
panel says so and asks him to check that the workspace's site URL is his Atlassian site and that
the site is reachable.

### The explicit Jira-to-YouTrack mapping

The request carries only the clicked ticket's own identity. **ConTower owns the mapping**, which
is the YouTrack issue's `Ticket` field holding a Jira key (implemented in CT-36):

| Case | What ConTower does | Fixture |
| --- | --- | --- |
| A YouTrack ticket whose `Ticket` field holds a Jira key | Resolves the key on the configured Jira site to its identity (`cloudId` + native ID). Clicking either the YouTrack ticket or the Jira ticket then finds the same live lane, reported as `focused` with `match.via = "mapping"` | `request-youtrack-mapped.json`, `request-jira.json`, `result-focused-via-mapping.json` |
| The Jira site is ambiguous, or more than one YouTrack issue names the key | Refuses with `mapping-ambiguous` **before** allocating any lane | `result-refused-mapping-ambiguous.json` |
| The lookup fails | Refuses with `mapping-lookup-failed` before allocating any lane | `result-refused-mapping-lookup-failed.json` |
| A YouTrack ticket with an empty `Ticket` field | The ordinary single-ticket flow | `request-youtrack-unmapped.json` |

A matching key or summary alone is never a match.

## Messages

Types and validators: `app/src/shared/contowerHandoff.ts`. Fixtures:
`app/src/shared/fixtures/contower/` (ConTower copies them; it never imports Vermilian).

**Request** (`POST /v1/work`): `contract: "vermilian-contower"`, `version: 1`, `requestId` (a UUID,
one per click and reused by a retry of that click), `createdAt`, `ticket` (identity, optional
`summary` and `url`), `client`. A follow-up adds `followsRequestId` and a `choice`: a chosen lane
(`{ kind: "lane", laneId }`) or `{ kind: "start-fresh" }`.

**Result**, with the same `requestId`, ConTower's `host` and one `outcome`:

| Outcome | Meaning | Vermilian shows |
| --- | --- | --- |
| `focused` | A live lane already works this ticket. ConTower is in front with it selected. Nothing was typed, so a question waiting for Kevin's answer is untouched | The host and lane, and whether the match came through the mapping |
| `started` | No live lane existed. ConTower claimed an eligible lane, rechecked it, and its Start work command was typed and confirmed on screen. The answer is sent at that point; the transcript is linked later inside ConTower | The host and lane |
| `choose-lane` | Several live lanes match | A chooser with each candidate's lane, state and ticket; the choice goes back as a follow-up |
| `no-capacity` | No eligible lane is free | That all eligible lanes are busy (and how many there are) |
| `ended-session-known` | No live lane, but an ended session for this ticket is known | **Start fresh** as an explicit choice (Resume arrives in milestone 2) |
| `refused` | ConTower would not act. It returns a reason code: `invalid-request`, `unsupported-version`, `mapping-ambiguous`, `mapping-lookup-failed`, `lane-changed`, `unknown-choice` or `not-implemented`. Unknown codes from a newer ConTower are shown as they come | The message |

Two outcomes exist on Vermilian's side only and are never sent on the wire:

- **`unavailable`** means there is no answer. ConTower is not configured, the socket is missing or
  not owned by the user, the connection is refused or times out, `/v1/health` does not list
  version 1, the response is malformed, or the platform is unsupported;
- **`not-sent`** means Vermilian sent nothing, because the ticket identity is incomplete (for
  example a missing `cloudId`).

**Health** (`GET /v1/health`): `{ contract, versions: [1], app: "contower", appVersion }`. Vermilian
calls it before `POST /v1/work` and reports `unavailable` (`incompatible-version`) if version 1 is
not listed.

## Version 2: resume

Version 2 (VERM-130) adds resuming an ended Claude Code session. It is a superset of version 1, on
the same endpoint: a version 2 request may carry everything a version 1 request can. The
validators accept both versions and refuse any other. Fixtures: the `*-v2-*`, `*resume*`,
`*session*` and `health-v2.json` files.

**Which version is sent.** `/v1/health` lists the versions ConTower accepts. A Vermilian that can
show the version 2 results sends the highest version both sides list (`negotiateVersion`), so a
ConTower that lists only version 1 never receives a resume choice. A result carries the version
of the request it answers. Vermilian reports any other version as `unavailable` (`bad-response`).
Since VERM-131 Vermilian sends version 2 to a ConTower that lists it, and version 1 to one that
lists only version 1. If ConTower stops listing version 2 between a `choose-session` question and
Kevin's answer, the resume choice is not sent: the panel reports `unavailable`
(`incompatible-version`).

**The panels (VERM-131).** Both detail panels show version 2 the same way:

- `resumed` appears below the button like `started`: "Resumed KEY in ConTower on HOST: lane NAME."
- `choose-session` opens **Resume a session in ConTower**. It lists each candidate in ConTower's
  order with its label and last activity, when it started and on which host, and its directory and
  branch. Times are shown as `YYYY-MM-DD HH:MM` in this computer's time zone. Each candidate has
  **Resume**; **Start fresh** and **Cancel** sit below the list.
- `session-unavailable` opens **The session cannot be resumed**. It names the host and the session
  label, lists every `missing` message as ConTower sent it, and offers **Start fresh** and
  **Cancel**.

As in version 1, Cancel and Escape close the dialog, leave the ticket open and send nothing.

**What ConTower answers to a version 2 request** when no live lane works the ticket, but an ended
session for it is known:

| Outcome | Meaning | Vermilian shows |
| --- | --- | --- |
| `resumed` | Exactly one recorded session was verified as resumable here (CT-43). ConTower claimed an eligible lane and resumed that session in it, with the same checks and one-launch rule as `started` (CT-44). Carries `lane` and `sessionId` | The host, the lane and that the session was resumed |
| `choose-session` | More than one session can be resumed. Carries at least two `candidates`, newest last activity first, each with `sessionId`, `startedAt`, `directory`, `branch` (absent when unknown or not in a repository), `lastActivityAt`, `host` and an optional `label` | A chooser listing each candidate, plus **Start fresh** |
| `session-unavailable` | A session is known, but it cannot be resumed here. Carries `missing`: at least one `{ code, message }` saying what is missing, and optionally that session's `sessionId` and `sessionLabel` | What is missing, and **Start fresh** |

`ended-session-known` is a version 1 result. A version 2 result never carries it; it uses one of
the three above. A version 1 result never carries any of the three.

The `missing` codes are CT-43's: `other-host`, `still-active`, `projects-unreadable`,
`transcript-missing`, `transcript-ambiguous`, `transcript-unreadable`, `transcript-empty`,
`session-mismatch`, `directory-unknown`, `directory-mismatch`, `directory-missing`,
`worktree-missing` and `worktree-broken`. An unknown code from a newer ConTower is kept, and the
message is always shown.

**Follow-ups.** Kevin's answer to `choose-session` is a version 2 follow-up with
`{ kind: "resume", sessionId }`, naming one of the candidates, or `{ kind: "start-fresh" }`. The
answer to `session-unavailable` is **Start fresh**. A resume choice is valid only in version 2, and
only with `followsRequestId`. ConTower refuses one that names a session it does not have for the
ticket with the new refusal code `session-unknown`. ConTower checks the session again just before
typing (CT-44): if it is no longer resumable, it answers `session-unavailable`, and if the lane
changed, it refuses with `lane-changed`.

## At most one launch

- A retry of the same click reuses the `requestId`. ConTower answers a repeated `requestId` with
  the stored result, without acting again.
- Separate clicks on the same ticket are serialised by ConTower's per-ticket claim. Concurrent
  clicks, or a retry after a delayed response, produce at most one launch for that ticket.

## Acceptance criteria

### Contract (VERM-125)

- [ ] Types, validators and fixtures are merged, and every outcome has a valid fixture.
- [ ] A Jira ticket is identified by `cloudId` + native ID. A Jira request identified by site URL
      is rejected, and the two alias fixtures produce the same identity.
- [ ] A key-only ticket, a YouTrack readable ID used as the native ID, an unknown version, and a
      choice without `followsRequestId` are all rejected.
- [ ] The types are pure: no Electron, Node or React imports.

### Contract version 2 (VERM-130)

- [ ] Fixtures validate for `resumed`, `choose-session` with candidates, and
      `session-unavailable` saying what is missing.
- [ ] Every version 1 fixture is still accepted, a resume choice in version 1 is rejected, and so
      is a version 2 outcome in a version 1 result.

### Implementation (other children of VERM-124)

- [ ] The button appears on both detail panels, and only a click sends a request (VERM-127).
- [ ] Opening a ticket, changing its Runway position, sorting and importing send no request.
      The VERM-106 boundary tests pass unchanged (VERM-126, VERM-127).
- [ ] ConTower serves the socket owner-only and opens no TCP or UDP listener (CT-35), and it
      answers `/v1/work` per this contract (CT-48).
- [ ] Ambiguity and Start fresh are explicit choices (VERM-128).
- [ ] On both panels, `resumed` shows the host and lane; the session chooser sends the picked
      session; `session-unavailable` explains what is missing and offers Start fresh; and the
      VERM-106 boundary spec still passes (VERM-131).

## Example (synthetic)

Kevin opens `PLAT-7` in a Jira workspace whose site is `https://jira.example.test`, an alias of
`https://example.atlassian.net`. Vermilian sends `request-jira-alias-b.json`. A lane is already
working `OPS-3`, the YouTrack issue whose `Ticket` field holds `PLAT-7`. ConTower answers
`focused` with `match.via = "mapping"`, and the panel shows: *"In ConTower on
workstation.example.test: lane OPS-3 (matched through OPS-3's Ticket field)."*

## Out of scope

Cross-host dispatch; Runway status badges; any change to the Runway's no-dispatch rule. Resuming
an ended session is milestone 2 (contract version 2 and the panels, above).

## Wireframe

None. The button (**Work in ConTower**) sits with the existing header actions on the YouTrack
panel and in a new actions area beside Close on the Jira panel. It is disabled while a request is
in flight, so a double-click sends one request. The outcome appears under the header and can be
dismissed (VERM-127).

Kevin is asked only on `choose-lane` and `ended-session-known` (VERM-128):

- **Choose a ConTower lane** lists each candidate's lane name, host, state and ticket, each with
  **Use this lane**.
- **Start fresh in ConTower?** names the ended session and says it is not resumed (milestone 2
  adds Resume beside Start fresh).

His choice goes back as a follow-up request with a new `requestId` and `followsRequestId` set to
the request that asked. Cancel, Escape or the close button sends nothing and leaves the ticket
open. Every other outcome opens no dialog.
