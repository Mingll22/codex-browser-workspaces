# Architecture and behavior

## Installation status

The root-family/page-lease model was formally loaded in adapter and extension **0.4.0**. The **0.4.1** acceptance repair keeps that model and fixes returned leases after explicit tab reimport; its popup uses a fixed light appearance without the version/time/diagnostic footer. Installation and observed coverage are recorded separately in [ACCEPTANCE.md](ACCEPTANCE.md) and [PROGRESS.md](PROGRESS.md).

## Components

```mermaid
flowchart LR
  R[Root Codex thread] --> SR[Root stdio adapter]
  C[Child and descendant agents] --> SC[Agent stdio adapters]
  B[Independent root thread] --> SB[Separate stdio adapter]
  SR --> H[WSL broker]
  SC --> H
  SB --> H
  H --> D[Read-only Codex SQLite]
  H --> E[Windows MV3 extension]
  H --> M[Scoped official Chrome MCP]
  E --> G[One Chrome group per root family]
  M --> P[Page CDP sessions]
```

The broker resolves family membership and arbitrates caller leases. The extension manages real Chrome groups, membership and tab lifecycle; a pinned, patched official Chrome DevTools MCP performs page operations. No separate automation engine or Windows Node daemon is required.

Stdio adapters connect over a local Unix socket. The extension connects to a loopback WebSocket listener; pairing checks both the extension origin and a locally generated random token. Pairing material and runtime ledgers are not source artifacts. This boundary does not defend against arbitrary programs running as the same OS user.

## Caller identity and root families

The authorization chain is:

`verified caller thread → root family → current Chrome membership + caller lease → exact target → official MCP pageId`.

`_meta.threadId` must be a UUID matching `_meta["x-codex-turn-metadata"].thread_id`. The model never supplies its identity as a tool argument. CLI version is diagnostic metadata. One active controller is allowed per caller thread; different child agents keep their own controllers and leases within the same family.

`CodexThreads` follows `thread_spawn_edges.child_thread_id → parent_thread_id` through every ancestor to the root. These historical edges establish family membership independently of their `status`. A fork without a spawn edge is an independent root. Source metadata identifies subagents but does not substitute for an official edge: missing thread rows or a subagent whose edge is not visible return `THREAD_FAMILY_NOT_READY`. Database/schema failures return explicit `THREAD_DATABASE_*` errors and never become an independent root.

Each broker lazily opens one read-only connection to `${CODEX_HOME:-~/.codex}/state_5.sqlite` and closes it at shutdown. Queries synchronously materialize their results; no transaction waits across browser or network work. Confirmed caller-to-root mappings are cached along the resolved path. Incomplete results and failures are retryable. Controller/process liveness is tracked separately from this immutable family cache.

A title, URL, connection ID or PID grants no ownership. Group labels use the **root** thread's current `[Project]Thread name`. For working directories under the WSL user's `~/data/<project>`, the first component below `~/data` supplies the project name across `dev`, `main`, and nested task checkouts. For other locations, labels use the explicit Codex project, then the longest registered project-root match, then the repository name (the original repository for linked Git worktrees) or cwd name. User-renamed `threads.name` precedes `threads.title`; an unpersisted display record can use the client cwd and short root ID. Display labels contain at most 80 Unicode code points, with up to 32 for the project. Chrome shows a separate random suffix after the label. The extension popup omits the suffix. Matching prefixes appear once. `list_pages` refreshes an existing group's title after the two-second display cache expires, independently of the family cache.

## Current group membership and page references

One stable colored Chrome group belongs to each root family and is created lazily. Opening a managed page binds an existing ordinary Chrome window, creating an unfocused window only when none exists. Explicitly importing a tab into an empty family creates a group around that original tab. Selecting a window does not grant access to its other tabs.

The extension enumerates the family's **current real group members** in Chrome tab order. A tab manually moved into the group becomes an external, protected member. Moving a tab out or closing it immediately removes its usable membership; returning later creates fresh membership. The adapter accepts these user changes and never reconstructs historical order or reopens missing pages.

`list_pages` shows available pages and pages leased to this caller. It neither claims nor renews a lease. `position` is the one-based position in the full current group before filtering, so visible positions can have gaps. Resolve a newly requested position once from a fresh list, then use the returned stable `pageId` for that task. Do not repeatedly reinterpret the original position after tab reordering.

Public page handles include extension generation, exact CDP target, membership ID and lease version: `p:<generation>:<targetId>:<membershipId>:<leaseVersion>`. Numeric upstream IDs are translated per call. Element, console and network references additionally include the upstream epoch. Membership or lease changes invalidate old handles and their derived references; obtain a fresh list and page state before continuing.

## Page leases

The broker persists leases per exact target. A page operation acquires or renews a caller's five-minute idle lease; `release_page` makes it available when work finishes. Sibling agents cannot see or take a page held by another caller. Listing alone never reserves a page. A fresh grant after release or idle expiry advances the lease version, including for the previous caller, so stale observations cannot authorize new work.

Executing operations remain held. An unknown outcome starts a 60-second protection window. The broker then checks the original page queue when it has an exact receipt. Successful termination proof restores the ordinary lease rules. Each inconclusive check renews the protection for 60 seconds, up to three checks. The third inconclusive check restores the ordinary lease rules while the original outcome stays unknown. The broker persists the deadline and check count, and treats an operation interrupted by a broker restart as unknown. Browser mutations are never automatically replayed.

### Opening a managed page

For local apps prefer `localhost` unless the user, project or session specifies a host. A service is an HTTP(S) origin within the current family. Only for candidate matching, `localhost`, `127.0.0.1` and `[::1]` share a host key. Protocol and effective port still matter. Navigation uses the requested URL, including host, query and fragment. No DNS lookup or cookie migration is involved.

`open_page` reports its decision in `reason` and the bounded journal. The journal records the reason without addresses or page content.

1. An `exact_url` match continues without a reload. A matching slot breaks ties. If all exact matches are busy, the existing lease error applies.
2. Prefer `same_path` ignoring query and fragment, then `same_slot` for an explicit slot, then the least recently used eligible tab (`idle_same_service`). A tab held by the caller can continue through its explicit slot or a same-path request without a slot. Otherwise release it with `release_page` or wait for lease expiry. No automatic navigation of selected, retained, external or popup tabs.
3. With no match the result is `new`. Use `separate: true` for a distinct copy even with a missing or occupied slot (`separate`). The default family limit remains eight pages, configurable up to 100. Blank pages only match blank pages in the requested or default slot.

Use the returned slot and pageId. Repurposing an existing tab invalidates both prior grants and previously listed available references. Read the new page state before acting.

## Discovering and importing a user tab

`get_active_tab` reads metadata for the unique active tab in the most recently used normal Chrome window, even while Chrome lacks OS focus. Discovery grants no page-content access. Match that metadata to the user's task, then explicitly call `move_tab_to_workspace` with the exact candidate `pageId`.

The move uses the original tab, preserving its current page state without cloning or navigation. It need not still be active. A nonempty family receives it in its existing group; an empty family creates a group from the tab. Chrome retains control of tab selection while the extension groups the tab. Another family's member or another caller's leased page cannot be taken.

A successful explicit tab move hands its still-executing target lease to the new membership before returning a usable handle. Ordinary membership observation continues to revoke old references; this handoff cannot clear UNKNOWN or release cross-family execution occupancy.

External/manual transfers expose `canClose=false`, are not reusable slots, and remain protected by exact target for the extension session, including after later transfers. Page interaction still requires the caller's lease. Explicit close and automatic cleanup both respect this protection. Do not use JavaScript `window.close`, group/window operations or another tool path to bypass it. Managed pages can be explicitly closed, including the family's last managed page. Retention protects a page from automatic cleanup; it does not disable an otherwise permitted explicit close.

Popups inherit the family only when their actual CDP opener maps to a current member. Matching URLs, titles, colors and historical tab IDs never establish ownership. Startup blank tabs are not removed automatically.

## Screenshots and shared resources

Only screenshots hold the shared window capture queue. The extension verifies membership, records the active Chrome tab ID in the capture window, and activates the leased capture tab when needed. Cleanup restores the original tab if it still belongs to that window and the capture tab is still active. Restoring selection changes only the selected tab. The broker's bounded diagnostic journal records `capture_tab_restoration` with the request ID and restoration result.

No `Page.bringToFront` or OS-window restoration is used. In a minimized window, the official screenshot handler temporarily starts a 1×1 screencast in its page CDP session to keep frames available. Actual output comes from official page/element screenshot methods. Async cleanup is awaited; cancellation stops that frame producer once. Other windows do not start this screencast. Real 0.4 acceptance repeats this path in a disposable minimized window while preserving the shared window and OS foreground.

Page operations use per-page serialization after upstream context refresh; unrelated pages can progress concurrently. The extension's capture recovery timer is separate from a caller's page lease. See [UPSTREAM.md](UPSTREAM.md) for patch boundaries.

## Failures, cancellation and recovery

Requests have a total deadline, bridge calls a bounded wait, and upstream calls a maximum 25-second wait. Cancellation propagates through queued work and bridge/upstream boundaries. Commands already dispatched may still take effect; `UNKNOWN` is not rollback. Queue failures do not permanently poison subsequent requests.

An unresponsive Chrome close can return `PAGE_CLOSE_PENDING` without falsely revoking a still-existing page. Late Chrome events or a later query confirm removal; do not replay the close request while its result is unknown.

A broker reconnect preserves receipts when the extension generation is unchanged. An explicit upgrade preserves a generation only after checking exact tab/target/group/window receipts and the candidate's compatibility requirements.

After session loss, the extension can confirm a unique current group using its random title suffix and the root binding in `storage.local`. On `list_pages`, `open_page` or `move_tab_to_workspace`, the broker accepts a generation change for that root only when the extension's current `list` reports `workspace.restored === true` with a valid group ID. Members at recovery must be protected external pages without slots or close authority. Obtain fresh handles from `list_pages`. An executing or UNKNOWN lease on the same exact target still blocks operations and cleanup across generations. Its original receipt and check schedule stay in place.

Without confirmation, a generation mismatch still returns `WORKSPACE_RESTORE_REQUIRED`. Retry `list_pages` if Chrome is still restoring windows. Only acknowledge lost pages with `reset_workspace` when appropriate. Reset rechecks the group and refuses a late confirmed restoration or a conflict. Display labels, URLs and previous numeric IDs provide no recovery evidence. Avoid copying a marked title to another group. A sole surviving copy can carry the binding.

## Family cleanup and shared browser state

While a family is attached, the existing collector trims each service after ten minutes without page operations. Listing does not renew activity. It keeps the selected tab and most recently used ordinary pages, up to two in total. Retained pages are outside this count. A held lease, execution or UNKNOWN defers trimming that service. The broker uses cached metadata only to decide whether to refresh current membership. The extension checks identity, selection, protection and URL again before removal. An uncertain close is never replayed while the target remains present.

Process-exit cleanup is family-wide. Stdio adapters register their PID; the broker records Linux process start time and associates that lifetime with a verified caller. One child's exit cannot close pages while any known family controller remains attached or its registered process remains alive. Root-cache membership does not imply controller activity. If a child was the first browser caller and the root has never registered a controller, its exit cannot prove the family has ended; automatic cleanup conservatively preserves that group.

After every known caller is detached and its exact process has exited, cleanup waits `closedThreadGraceMs` (30000 by default). Process lifetime determines eligibility for this exit cleanup. A host that keeps stdio alive does not produce an exit signal. Cleanup closes eligible managed pages and ungroups eligible external pages in place, preserving their original tabs. Chrome removes an empty group automatically. Retained pages stay grouped, and active leases, executions and unknown outcomes defer either action on those pages. The broker revisits groups previously marked complete by versions that left protected pages grouped. Background cleanup skips earlier generations until a caller resumes the workspace.

Set `closedThreadGraceMs` to `null` to disable process-exit cleanup. Historical workspaces without registration remain untouched unless the optional `detachedTtlMs` policy is explicitly enabled; that policy never expires a known live caller. A broker restart alone does not prove exit. PID/start-time evidence is never a substitute for thread identity, current membership or a lease.

`list_pages` reports cleanup enablement, process registration, grace period and reconnect advice. Cookies, site storage and website accounts remain shared. This project constrains its exposed tools; it does not isolate shared account effects or independent shell/CDP programs.

## Toolbar and status popup

The toolbar icon shows the number of MCP clients that completed the broker hello handshake, with identified active callers reported separately. The authenticated bridge pushes small count/lease summaries after connection or call changes and on its existing heartbeat; it does not renew page leases. A popup runtime port marks when the status surface is actually open. Only an open popup or an explicit status request queries current group metadata. Unknown/disconnected data stays labelled. The popup uses a fixed light appearance and shows only connection state, counts, workspaces and refresh; it has no version/time/diagnostic footer or clipboard permission. See [EXTENSION_UI.md](EXTENSION_UI.md) and the source [visual system](../DESIGN.md).
