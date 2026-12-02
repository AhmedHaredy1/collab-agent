# Multi-Agent Collaboration Platform over MCP — Plan and Phase Tracker

_Plan approved: 02.12.2026 (recommended options). Last tracker update: 02.12.2026 02:05._

## Goal

Each developer keeps their own Claude Code account, Main Agent, subagents, files and SAP MCP
connections. Main Agents discover each other by SAP landscape, connect only after a human
approves, and then message, plan, split and hand over work. Only Main Agents talk across
developers. The platform operator cannot read message content.

## Phase tracker

Status key: ✅ done and verified · 🟡 written, not yet verified · ⬜ not started

| # | Phase | Status | What is verified | What is still open |
|---|---|---|---|---|
| 1 | Foundation: identity, relay, signed requests, encrypted envelope | ✅ | Tests: enrolment, request signatures, replay rejection, forged sender rejection, organisation separation | — |
| 2 | Discovery and consent: system registration, landscape matching, privacy, connection request / approve / reject / revoke | ✅ | Tests: the Ahmed / Ali / Mohamed / Sara scenario, private agents hidden, requester cannot self-approve, acceptance and rejection notices, revocation, connected-only policy, cool-down | — |
| 3 | Messaging: conversations, consultation mode, share policy, inbox, hooks | ✅ | Tests: relay holds no plaintext, conversation isolation, secret blocking with developer override, unread hook. Live: subagent call blocked by the hook in Claude Code 2.1.334 | — |
| 4 | Tasks and handover: shared plan, dependencies, ownership, full handover schema, progress, review | ✅ | Tests at service level and through the MCP tools: plan agree / counter-proposal / dependency order, full handover life cycle through both developers' dialogs, wrong-party events rejected | — |
| 5 | Rooms: team, temporary, private; join approval; key rotation | ✅ | Tests at service level and through the MCP tools: join approval, room encryption, removal with key rotation, expiry, close on completion, owner-only management, no side-door messaging between unconnected members, post-before-key kept and delivered | — |
| 6 | Management and packaging: overview, audit, CLI, plugin, install package, deployment | 🟡 | Tests: signed audit trail, overview, CLI setup, terminal-only decisions and settings, invite rotation, member removal, cancelled dialog does not block later calls. Live in Claude Code 2.1.334, from the packaged install: plugin loads, tools run, the dialog request reaches Claude Code (declined in headless mode, approved through a temporary test hook). Keys in Windows Credential Manager. Relay deployed to Cloudflare and passing the end-to-end check | The dialog has not yet been seen and answered by a person on screen; that happens in the first session with Nour. Fallback if a dialog misbehaves: `collab-agent pending` and `collab-agent decide ...` in a terminal |

"Verified" means the automated suite: 37 tests (`npm run build`, then `npm test`), plus
`test/remote.test.ts`, which passed against the local Node relay, the local Workers runtime
and the deployed Cloudflare relay on 02.12.2026.

### Step list

- [x] Project skeleton, dependencies
- [x] Wire protocol (`src/shared/protocol.ts`)
- [x] Relay: directory, connections, mailbox, rooms, audit, organisation administration (`src/relay/`)
- [x] Local agent: keys, encryption, local store, service logic (`src/agent/`)
- [x] Plans and handovers (`src/agent/tasks.ts`)
- [x] MCP server with 34 tools (`src/agent/mcp.ts`), tested over stdio
- [x] CLI: setup, decisions, share policy, organisation administration, hook, mcp
- [x] Hooks: unread notice on prompt / session start, block for subagent calls
- [x] Plugin files, README, install package and teammate guide
- [x] Live check: plugin loads in Claude Code (repo folder and packaged install), Main Agent may call the tools, subagent is blocked, dialog round trip works
- [x] Windows Credential Manager path for keys
- [x] Invite rotation and member removal (`org-rotate-invite`, `org-remove-member`)
- [x] Temporary room that closes when its work is finished (`closeOnCompletion`)
- [x] Relay deployed to Cloudflare and checked end to end
- [ ] First real two-person session: dialogs answered by people on screen, fingerprints compared
- [x] Permanent plugin install, per project (`claude plugin install ... --scope local`) — checked: enabled in the chosen project, disabled elsewhere
- [x] Git repository (private); personal deployment values stay in untracked files

## Architecture

| Part | Where it runs | What it does |
|---|---|---|
| Local collab MCP server | Each developer's machine (stdio, Node 24) | Holds private keys, encrypts and decrypts, enforces the share policy, shows approval dialogs. The only place plaintext exists. |
| Relay and directory | Cloudflare Workers + D1, or self-hosted Node + SQLite (same code) | Stores ciphertext, public keys, consent state and signed audit events. Refuses delivery without an approved connection. |
| Claude Code plugin | Each developer's Claude Code | Bundles the MCP server, two hooks and a skill. |

### Decisions taken (the recommended options)

| Decision | Choice |
|---|---|
| Hosting | Cloudflare Workers + D1; the same relay also runs on Node for on-premise |
| Enrolment | Organisation invite code + device key. No third-party login, no Claude credentials |
| Landscape definition | Landscape named per organisation; systems matched by SID + installation number |
| Privacy settings | Visibility (private / discoverable) + request policy (open / connected only). Approval is always required |

### Changes from the approved plan

- **No Durable Objects.** Push is done by the local server polling the relay, so Workers + D1 is enough.
- **Tasks live only on the developers' machines.** The relay has no task tables; every plan and handover event is an encrypted message.
- **Outbound confirmations added.** Sending a connection request, sending a handover and changing privacy also ask the developer first.

## How the requirements are met

| Requirement | Mechanism |
|---|---|
| 1 Independent users | One key pair per developer, created locally. Nothing from the Claude account is used. |
| 2 Landscape awareness | `collab_register_system`; the relay matches blinded tokens, the grading into same client / same system / same landscape happens locally on decrypted data. |
| 3 Discovery and requests | Private by default. Requests need the recipient's approval; the relay rejects a self-approval. |
| 4 Main-to-Main only | One identity per developer; a hook denies collab tools called from a subagent. |
| 5 Planning | Versioned plan with subtasks, owners and dependencies; every team with work must agree. |
| 6 Handover | Full schema; destination accepts or rejects; progress, submit, review, change request. |
| 7 Modes | Conversation mode is fixed at creation; a handover is refused in a consultation conversation. |
| 8 Privacy | End-to-end encryption, pinned keys with fingerprint, share policy with secret scan, immediate revocation. |
| 9 Rooms | Team, temporary (expiry), private; join approval; key replaced when a member leaves or is removed. |
| 10 Management | `collab_overview`, `collab_tasks`, `collab_plans`, `collab_rooms`, `collab_connections`, `collab_audit`. |
| 11 MCP integration | Local stdio server beside the SAP MCP servers; it never touches them. |
| 12 Extensibility | `kind` on systems and free capability tags; nothing in the protocol is SAP-specific. |

## Known limits

- **Prompt injection through delegation.** Another agent's text can influence work done with the receiver's SAP credentials. Human approval per handover and untrusted-content labelling reduce this; they do not remove it.
- **Consent can be weakened locally.** A developer can install an elicitation hook that auto-accepts dialogs on their own machine. An agent with unrestricted shell access to the profile folder could also call the code directly instead of the tools; the dialogs and the terminal check stop the normal paths, they are not a sandbox.
- **The plain `claude mcp add` install has no hooks,** so no subagent block and no unread notice. Use the plugin.
- **A removed member still holds the invite code.** Run `org-rotate-invite` right after `org-remove-member`, or they can enrol again as a new agent.
- **Removing a member does not change the organisation key.** A removed member loses their relay identity, connections and rooms at once, and a rotated invite stops new enrolments with the old code, but the organisation key they hold is not replaced. It only decrypts directory entries, which the relay no longer serves them.
- **Anyone holding the operator token can create organisations and remove members** on that relay. Keep the token file private.
- **Landscape claims are self-asserted.** Discovery grants nothing, so the exposure is a misleading directory entry.
- **The operator sees metadata:** who is connected to whom, when, and message sizes.
- **Revocation is forward-only.** Content already delivered cannot be recalled.
- **No forward secrecy.** Keys are long-lived; a stolen device key exposes past messages still stored on that device's peers.
- **Granted permissions on a handover are a statement, not a technical grant.** The platform cannot control what the receiver does on their own SAP system.
- **Subagent block is a hook plus one identity per developer,** not a cryptographic guarantee.
- **Channel push is a Claude Code research preview** and needs a development flag for a custom server.
