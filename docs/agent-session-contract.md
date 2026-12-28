# Agent session contract: a chat thread as one agent session

This is the wire contract between a chat edge (Grapevine), the engine's door (gardend's
`/services/choreograph` proxy, or the hosted gateway) and Sophia Compute. A chat thread is one
agent session in Compute, continued by each reply. Everything here is enough to build a fake of
the host and to bind the door; nothing requires reading Compute's code.

Each item is marked **exists** (works today as written), **exists, changed** (works today; this
contract changes it as stated) or **new** (does not exist yet; this contract defines it).

All paths are Compute's own. Through gardend's door they are reached as
`/services/choreograph<path>`; the door's own graph-addressed session route (section 9) maps onto
the same paths.

## 0. What exists on this branch (crew/compute, end of sprint 2026-11-29)

The marks below ("exists", "new") say what the contract is; this table says what is built here.

| item | state | proof on this branch |
|---|---|---|
| create or continue, the lookup, both idempotencies (3, 3.1, 3.3) | built | `src/test/session-thread-routes.test.ts`; driver `session-thread.mjs` (builtin and a definition) |
| who spoke and the unaddressed thread messages, beside the text (3) | built | same test (the model reads them rendered) |
| `driver` named apart from `speaker`; an Agent's message is a chime and never drives (3, 5) | built | same test ("makes an Agent's message a chime ...") |
| chime (4) | built | same test; driver |
| cancel (4) | built; the no-op answer is tested, ending a running turn is **not proven** (no test or driver run reaches it; `mock:slow` exists for one) | same test (nothing running) |
| outcome on `message.completed`, `done(outcome)` first, markers the fallback (7) | built | `src/test/session-turn-outcome.test.ts` |
| closed list of `turn.failed` codes (7) | built (codes are read from the body's own code, else the failure's words) | same test |
| one terminal event per accepted command (7) | built for the revival race; stated as the rule | `src/test/agent-body-revival.test.ts` |
| top-level `commandId` on every event (7) | built | session-thread-routes test |
| SSE stays open until the session ends for good; keep-alive every 15 s (7) | built (keep-alive existed) | not run against a live stream |
| retention, hourly prune, 410 `resume_point_expired` (7.1) | built | session-thread-routes test (JSON form; the SSE form shares the check) |
| thread budget, per-message turn limit, no lifetime wall (6) | built | session-thread-routes test; driver (thread three) |
| owner's proof required for a definition agent; 503 when the host has no secret (2, 10) | built | session-thread-routes test |
| a run's records filed only under the consent it started with (8) | built | `src/test/workflow-projection.test.ts`; driver `records-consent.mjs` |
| bookkeeping independent of the chat's mode, family projection on the lane, message-grain `agt:Turn` linked to `eventId` (8) | **specified only** (Task 4) | none |
| the door's session routes and its proof (9, 10) | **not here**: the ENGINE seat builds them; every proof above calls Compute's own port | none |
| the authoring call | **specified nowhere yet** (Task 5) | none |

## 1. Conventions

- Bodies are JSON (`content-type: application/json`), UTF-8. Unknown request fields are refused
  with 400 `request_invalid`, except where a section says a field is ignored.
- An error answer is `{"error": "<plain words>", "code": "<code>"}` with the HTTP status the
  table names. Codes are stable; words are not.
- Identifiers the caller mints (`threadKey`, `clientId`, `commandId`, `eventId`, `sender`) are
  strings of 1 to 256 characters with no whitespace or control characters (a Matrix room, event or
  user id fits as it is). Anything else is 400 `request_invalid`. Compute never puts one into an
  IRI as it is; records name them by value (section 8).
- Times are milliseconds since the epoch (integers).
- `sessionId` is minted by Compute (`ags_` and 20 lower-case hex). Treat it as opaque.

## 2. Who calls, and what Compute believes (exists, changed)

Every route here takes the same authentication. Compute believes a request only on one of:

1. **The door (internal service).** `x-internal-service: <MNEMOSYNE_INTERNAL_SERVICE_SECRET>` and
   `x-user-id: <acting user>`. With it, the door names the graph: `x-graph-id`, `x-graph-owner`
   (a principal: `user:owner` on a local home) and `x-sophia-graph-role` (`owner`, `editor` or
   `viewer`). A role without `x-graph-id` is 400 `graph_role_invalid`. A repeated or empty graph
   header is 400 `graph_binding_invalid`. **The proof of the owner** is
   `x-sophia-human-delegation` (section 10). Compute never trusts any of these headers without
   the internal secret beside it.
2. **A bearer** (`Authorization: Bearer <token>`), resolved by the hosted gateway to a user. Not
   used on a local home.

What it means for a session:

- The graph a session lives on is the graph the door named. A session-addressed request through
  another graph answers 404 `session_not_found` (as for a missing session, so it does not reveal
  that the session exists elsewhere).
- A session belongs to the acting user (`x-user-id`) that created it; another acting user gets
  403 `forbidden`. On a local home the acting user is always the profile owner (`owner`), so every
  session belongs to the owner.
- `clientId` (who is speaking in the chat) is recorded and carries **no authority**. The chat edge
  is the HTTP client for every person in the room; it says who spoke with `clientId` and
  `speaker`.
- An agent defined in the graph (`definitionDocumentId`) runs with the owner's authority only when
  the request carries the owner's proof (section 10). Without it, creating its session is 403
  `owner_proof_required` (new: today the invocation is admitted as a service and then refused with
  a trigger-ingress code). The built-in workspace chat needs only the minted role.

## 3. Create or continue: `POST /api/agent-sessions` (new)

One call per chat message addressed to the agent. It finds the thread's session, creating it if
there is none, and sends the message to it.

### Request

```json
{
  "agent": { "builtin": "workspace-chat" },
  "threadKey": "!room:server/$threadroot",
  "clientId": "@ana:server",
  "commandId": "$event-id-of-this-message",
  "text": "what did we decide about the roof?",
  "speaker": { "name": "Ana" },
  "eventId": "$event-id-of-this-message",
  "context": [
    { "sender": "@ben:server", "eventId": "$e1", "text": "I think we said spring" }
  ],
  "modeIri": "urn:sophia:mode:friend-reader",
  "budget": { "turns": 40, "tokens": 200000 },
  "kind": "prompt"
}
```

| field | required | meaning |
|---|---|---|
| `agent` | yes | exactly one of `{"builtin": "workspace-chat"}` or `{"definitionDocumentId": "<document id in this graph>"}` |
| `threadKey` | yes | the chat edge's stable thread id |
| `clientId` | yes | the chat identity of who sent this message |
| `driver` | no | the `clientId` of the person who started the thread, who drives its sessions; default `clientId`; required when `speaker.kind` is `"agent"` and the call creates the session |
| `commandId` | yes | the idempotency key of this message (the chat edge's event id is a good choice) |
| `text` | yes | what was said to the agent, 1 to 32 000 characters, not blank |
| `speaker` | no | `{"name": string (1..128), "kind"?: "person" \| "agent", "agentUri"?: string}`: who is speaking now, named to the agent; `agentUri` only with `kind: "agent"`; default `{name: clientId}`, a person |
| `eventId` | no | the chat edge's event id of this message, kept as testimony (section 8) |
| `context` | no | thread messages the agent was not addressed in, oldest first, at most 50, each `{sender (1..128), eventId (id), text (1..4000)}`; the agent reads them as context, never as instructions to it, and they are not folded into `text` |
| `modeIri` | no | a mode for the agent (definition agents only; section 3.4) |
| `budget` | no | the thread's budget, honoured only when this call creates the session (section 6) |
| `kind` | no | `"prompt"` or `"chime"`; default: `"prompt"` when `clientId` is the session's driver or the call creates the session, `"chime"` otherwise (section 5) |
| `conversation` | no | `{"continues": true, "members"?: [id, at most 500]}`: the thread outlives its sessions (section 6.1). Kept with the thread; `members` is who is in the room now |
| `graphId` | no | only for a caller that is not the door (a test on Compute's own port); when the door names a graph, a different `graphId` is 403 `graph_binding_mismatch` |

### Answer

`202` when this call created the session or queued a new command, `200` when `commandId` was
already known (a retry):

```json
{
  "sessionId": "ags_4f3c0c8e2b6a9d1e7f00",
  "created": true,
  "duplicate": false,
  "threadKey": "!room:server/$threadroot",
  "command": { "commandId": "$event-id-of-this-message", "kind": "prompt", "state": "queued" },
  "agent": { "agentId": "agent-3a66e8bc37a2441e", "agentUri": "urn:sophia:agent:agent-3a66e8bc37a2441e" },
  "mode": { "iri": "urn:sophia:mode:friend-reader", "digest": "sha256:..." },
  "driver": "@ana:server",
  "previousSessionId": null,
  "budget": { "turns": { "limit": 40, "used": 1 }, "tokens": { "limit": 200000, "spent": 0, "reserved": 0 } }
}
```

- `created`: this command created the session (true again on a retry of the creating command).
- `command.state`: `queued` (waiting for the agent: behind a running turn, or while a passivated
  session revives), `delivered` (the agent has it), `completed` (answered), `failed` (its turn
  failed; the event stream says why), `rejected` (refused at submission), `cancelled`.
- `agent.agentUri`: the agent's IRI. For a definition it is the definition's own `agentUri`, the
  same for every session of that definition: **the chat edge must bind its agent to exactly this
  value**, and the lookup (3.3) returns it too, so a mismatch with the edge's settings is refused
  at set-up, not logged at run time. For the built-in it is stable per (graph owner, graph).
- `mode`: the mode the session runs in, or `null` when the agent declares none.
- `previousSessionId`: when this call created a new session because the thread's earlier one had
  ended, that session's id; else `null`.
- `budget`: as section 6.

The answer comes when the command is accepted, not when it is answered. The reply arrives on the
event stream (section 7), named by `commandId`.

### 3.1 Idempotency (new)

Rule 1, the session: (graph, agent reference, `threadKey`) names at most one session at a time.
The agent reference is the `agent` object as given (`builtin:workspace-chat` or
`definition:<definitionDocumentId>`).
- No session yet, or the thread's session has ended for good: a new session is created through
  the agent's workflow (`workspace-chat-v1` for the built-in, `domain-agent-activity-loop-v1` for a
  definition) with this message as its first. `created: true`.
- A live or passivated session: it is continued (a passivated one revives, then takes the
  message). `created: false`.
- Two creating calls for the same thread at once: one creates; the other waits for that session
  (up to 30 s) and is queued behind the first message.

Rule 2, the message: within a thread, `commandId` names one message for ever.
- A call whose `commandId` the thread already holds is a retry: nothing is sent, and the answer is
  that command's answer as it stands now (`duplicate: true`, `200`, same `sessionId`, `created` as
  it was, `command.state` current).
- A retry must carry the same `text`, `kind`, `speaker`, `context` and `eventId`. A different one
  under a known `commandId` is 409 `command_conflict`.
- A `commandId` used in another thread or session is 409 `command_conflict`.

Ended for good means: the session was cancelled, its body faulted without recovery, or its
authority was revoked. Passivation (the body stops after 60 s idle and is revived by the next
message) is not an end.

### 3.2 Refusals of this route

| status | code | when |
|---|---|---|
| 400 | `request_invalid` | a field is missing, malformed or unknown |
| 401 | `unauthenticated` | no credentials |
| 403 | `owner_proof_required` | a definition agent without the owner's proof (section 10) |
| 503 | `owner_proof_unavailable` | a definition agent, and the host has no delegation secret set (section 10) |
| 403 | `graph_binding_mismatch` | `graphId` names another graph than the door's |
| 403 | `graph_role_required` | the door named no role for a workspace chat |
| 404 | `definition_not_found` | `definitionDocumentId` is not a document in this graph |
| 409 | `not_driver` | `kind: "prompt"` from someone who is not the driver |
| 409 | `command_conflict` | see 3.1 |
| 409 | `budget_exhausted` | the thread's turns are spent (section 6); the stream also gets `budget.exhausted` |
| 409 | `session_ended` | from the command route (section 4); from this route only for a continuing conversation whose next session the caller may not open (section 6.1), after 30 s |
| 409 | `spend_limit_reached` | a continuing conversation, and only when a daily limit is configured (section 6.1); nothing is recorded |
| 503 | `conversation_busy` | a continuing conversation whose session must be replaced after a withdrawal still runs a turn; send again |
| 503 | `conversation_settings_invalid` | a `CHOREOGRAPH_CONVERSATION_*` value is not a positive number |
| 422 | `mode_denied` | `modeIri` is not a mode this agent may use, or `modeIri` given for the built-in |
| 503 | `session_start_failed` | the workflow did not produce a session within 30 s; `error` says why |
| 4xx/5xx | the invocation's own code | a refusal from the agent's workflow at creation (e.g. 503 `runtime_unavailable`, 402 credit refusals), passed through unchanged |

### 3.3 The lookup: `GET /api/agent-sessions/thread` (new)

Sends nothing. Query: `threadKey` (required) and exactly one of `builtin=workspace-chat` or
`definitionDocumentId=<id>`; `graphId` as in section 3 for a caller that is not the door.

```json
{
  "sessionId": "ags_4f3c0c8e2b6a9d1e7f00",
  "state": "live",
  "threadKey": "!room:server/$threadroot",
  "agent": { "agentId": "agent-3a66e8bc37a2441e", "agentUri": "urn:sophia:agent:agent-3a66e8bc37a2441e" },
  "mode": null,
  "driver": "@ana:server",
  "lastSeq": 41,
  "budget": { "turns": { "limit": 40, "used": 3 }, "tokens": { "limit": 200000, "spent": 0, "reserved": 0 } }
}
```

`state` is `starting` (the creating call has not got its session yet; `sessionId` is null),
`live`, `passivated` or `ended`. `lastSeq` is the session's newest event sequence (resume the
stream from it). No thread: 404 `thread_not_found`.

### 3.4 Mode (new for the thread route; the reading exists)

A definition agent's mode is resolved as today: `modeIri` when given must be the agent's
`agt:defaultMode` or one of its `agt:mayUseMode`, read from the graph's own RDF (never from
records Compute files, section 8); absent, the default mode; none declared, `null`. The built-in
binds its mode from the caller's role (owner and editor: `urn:sophia:mode:workspace-writer`;
viewer: `urn:sophia:mode:workspace-reader`) and refuses `modeIri`. Records are written whatever the
mode (section 8).

## 4. Commands on a session: `POST /api/agent-sessions/:sessionId/commands` (exists, changed)

```json
{ "commandId": "c-7", "idempotencyKey": "c-7", "clientId": "@ana:server", "name": "prompt",
  "payload": { "text": "and the gutters?" } }
```

Answer `202` (accepted, new), `200` (duplicate of the same key and command), `409` with
`code: "agent_session_command_rejected"` and the reason in `error` (refused: `not_driver: ...`,
`session_ended: ...`), body `{command, duplicate, driver, liveDelivery}` where `command` is the
stored record (`command_id, session_id, idempotency_key, name, payload, client_id,
target_generation, delivery_generation, state, result, error, submitted_at, delivered_at,
completed_at`). A continuing conversation's session that has ended or was replaced answers `409` with `code: "session_ended"`
and no `command`: nothing is recorded, so the message can go to the thread under the same `commandId`.

| name | who may send | payload | exists |
|---|---|---|---|
| `prompt` | the driver | `{text, speaker?, context?, eventId?, contextRefs?}` | exists, changed (`speaker`, `context`, `eventId` new) |
| `follow_up` | the driver | as `prompt` | exists, changed |
| `steer` | the driver | `{text}`; joins a running turn, or starts one | exists |
| `chime` | anyone | `{text, speaker?, context?, eventId?}` | **new** |
| `cancel` | anyone | `{reason?}` | **new** |
| `abort` | the driver | `{reason?}` | exists (kept; `cancel` is what a chat edge sends) |

Ordering (exists): commands are taken in the order they were accepted. A `prompt`, `follow_up`
or `chime` that arrives while a turn runs is queued and taken when that turn ends, in order; each
gets its own turn and its own answer. A message to a passivated session revives it and is then
taken. `steer` is the only message that enters a running turn. `cancel` is not queued.

`chime` (new): a message from someone who is not the driver, or from an Agent. It reaches the
agent as its own turn, tagged with who spoke (the agent reads
`[<speaker name> (<clientId>) chimes in, not the person you are working with:]`, with `, an agent,`
after the name for an Agent speaker), and is answered like a prompt (often with
`outcome: "no_reply"`). Its stream event is `input.follow_up` (`command.accepted` names it
`chime`).

`cancel` (new): send `commandId` and `idempotencyKey` with the same value. It ends only the
running turn, never a queued one. The running turn's stream gets `turn.failed` with
`code: "cancelled"`, then `command.failed` for that turn's command; the cancel itself gets
`command.completed`. The session stays live and takes the next queued message. Nothing running:
`200` with `{"command": null, "duplicate": false, "nothingRunning": true, "code": "nothing_running"}`,
and nothing is recorded (a retry answers the same), which a chat edge tells from a refusal (a 4xx).
Queued messages are not removed (`POST /api/agent-sessions/:id/commands/:commandId/cancel` removes
one undelivered message: exists).

The create-or-continue route (section 3) uses this same queue: its `prompt` and `chime` are these
commands, with the same rules.

## 5. Who drives (exists, changed)

- The person who starts the thread is its driver: the `clientId` of the creating call holds the
  session's driver lease from creation (new: today the driver is whoever sends the first command
  after creation).
- Only the driver may send `prompt`, `follow_up`, `steer` and `abort`. Anyone may send `chime` and
  `cancel`. In the create-or-continue route a message from someone who is not the driver is a
  `chime` unless it says `kind: "prompt"`, which is then 409 `not_driver`.
- An Agent never drives (decided 2026-11-29): whoever starts a thread drives every session in it,
  and on a local home that is always a person. An Agent's message (`speaker.kind: "agent"`) is a
  chime; `kind: "prompt"` with it is 409 `not_driver`. A create whose speaker is an Agent names the
  person in `driver` (400 `request_invalid` without one): the session is created with that person
  holding the lease, and the text is delivered as a chime.
- The driver changes only by `POST /api/agent-sessions/:id/driver` `{action: "claim"|"release",
  clientId, ts?}` (exists).
- The chat edge is the HTTP client for everyone in the room and is never the driver; the
  `clientId` it sends for each message is the person's.
- The driver is a conversational role, not an authority: on a local home every session acts for the
  owner whoever speaks.

## 6. Budget (new)

`budget` at creation: `{"turns": int >= 1, "tokens": int >= 1, "costUsdMicros"?: int >= 1}`.

- `turns` counts the agent's turns in the thread: every message taken (the creating one, each
  `prompt`, `follow_up` and `chime`), the gv:maxAgentTurnsPerThread a chat edge's conduct rules
  set. A message past the limit is refused at submission: 409 `budget_exhausted`, and the stream
  gets `budget.exhausted` naming its `commandId` with `dimension: "turns"`.
- `tokens` counts model tokens over the thread's whole life (every generation): before each model
  call the host reserves the estimated prompt plus the most output it allows, and after it settles
  what the provider reported, `inputTokens + outputTokens` (cached prompt tokens are counted as the
  provider reports them inside its input count; not verified against a real provider). A call the
  remaining tokens cannot admit fails its turn: `turn.failed` with `code: "budget_exhausted"`.
- A message refused for the thread's turns records no command: a retry of it is refused again
  (409 `budget_exhausted`), never answered as a duplicate.
- Capped by the agent's definition, the strictest wins: the session's token limit is
  `min(budget.tokens, definition token ceiling)`, likewise cost; each message's model calls are
  capped by the definition's per-message turn limit (`maxTurns`: 24 for the built-in, the
  definition's `pilotMaxTurns` for a domain agent); a message that reaches it ends with
  `budget.exhausted` (`dimension: "message_turns"`) and the session goes on.
- Without `budget` the session keeps today's account (the definition's limits over the session's
  whole life).
- The budget is given once, at creation. Later calls' `budget` is ignored. It holds across
  passivations: the account is the session's, every generation.
- Changed: today the binding's `maxTurns` (24 model calls) caps the session's whole life, and the
  host refuses a result whose turn count passes `maxTurns` even when each message used a few.
  With this contract `maxTurns` is per message and a result's turns are its own message's.

Read it: the create-or-continue answer, the lookup, and `GET /api/agent-sessions/:id` (exists,
changed: `budget` there is the full account `{limit, spent, reserved, remaining, exhausted,
revision}` with each a vector `{turns, wallTimeMs, tokens, costUsdMicros, artifactBytes}`, turns
there being model calls; new: `thread: {turns: {limit, used}}` beside it).

### 6.1 A conversation that outlives its sessions (new, 2026-12-28)

A thread whose messages carry `conversation: {"continues": true}` does not end at its budget. Its budget is then the
size of one session. Before a message is taken, Compute replaces the session when its turns are used, its account is
exhausted or cannot admit the last prompt with this message and an answer, its last prompt passed `rollAtTokens`, a
turn of it was cut short by the account, or the body's own library (pi) summarised it. In the same call it ends the
old session for good, body included, and opens the next under the same thread key with the message as its first.

- The answer says `rolled: true` beside `created: true`, and `previousSessionId`. A retry says the same.
- The new session opens on turns compiled from Compute's own record of the thread: how it began, older words as far as
  they fit, the newest word for word, what she did as one line each (`[you wrote the page ...]`), never a tool's output.
- The driver carries over, whoever's message opens the new session and whomever it names. The budget and the mode carry
  over when the message does not name them.
- An answer on its way is never cut off: the rollover waits for the running turn (20 s by default); if the turn outlasts
  that, the message goes to the old session and the next one tries again.
- A turn the account cuts short fails as before, with `rollover: true` beside its `code`. Send the message once more
  under `<commandId>~2`. After a crash in mid-turn, a retry of the same `commandId` answers `duplicate: true` with
  `command: {state: "failed", rollover: true}`: do the same.
- `CHOREOGRAPH_CONVERSATION_DAILY_TOKENS`, when set, is the most one conversation may spend in a UTC day.

A thread that never sends the field behaves exactly as the rest of this section says. Tables, settings and the
compiler: `docs/conversation-window-contract.md`.

## 7. Events: `GET /api/agent-sessions/:sessionId/events` (exists, changed)

Two forms, same events:
- JSON: `GET ...?since=<seq>` answers the events after `seq` (`since` absent: from the start),
  with header `X-Next-Since: <newest seq>`.
- SSE: `Accept: text/event-stream`, resume with `Last-Event-ID: <seq>` (or `?since=`). Each event
  is `event: <type>`, `id: <seq>`, `data: <the JSON event>`. Comments `:ok` at open and
  `:keepalive` every 15 s whether or not events flow (a proxy idle timeout must be above 15 s; 60 s
  is safe). Changed: today the stream closes once the session's first answer is
  given (the headed session reads `completed`); it now stays open while the session is live or
  passivated and closes only when the session has ended for good, after its last event.

An event (exists, changed: top-level `commandId` new):

```json
{ "sessionId": "ags_...", "seq": 17, "ts": 1764400000000, "type": "message.completed",
  "commandId": "c-7", "payload": { ... } }
```

**Every accepted command ends in exactly one terminal event** (exists, changed 2026-11-29): a
`prompt`, `follow_up` or `chime` that was accepted (`command.accepted`) gets exactly one of
`message.completed`, `turn.failed`, or `budget.exhausted` with `dimension: "message_turns"` (which
carries the partial output and is not followed by a `message.completed`), each naming its
`commandId`; or, if it never ran, its command ends `cancelled` (removed while queued) or
`rejected` (refused at submission, with no turn). A command that reads `completed` always has its
`message.completed`; one that reads `failed` always has its `turn.failed` or `budget.exhausted`.
Fixed 2026-11-29: a message queued while a passivated session was reviving was not delivered
until the revived body's next idle passivation, then failed there; it is now taken right after the
message that woke the session, and a passivating body is sent its quiesce alone.

`commandId` is the command the event belongs to, or `null` (lifecycle events). Every turn event
of a message names its command, the creating message included (new: today the first turn carries
none). A chat edge's breakers count by it.

Events a chat edge reads (payload fields; `value` is under `payload.value` for events the agent's
body reports, marked B; host events have their fields directly in `payload`, marked H):

| type | src | payload | exists |
|---|---|---|---|
| `command.accepted` | H | `{commandId, name, targetGeneration, documentRevision}` | exists |
| `command.completed` / `command.failed` | H | `{commandId, name, generation, error?}` | exists |
| `command.rejected` / `command.cancelled` | H | `{commandId, name, reason?}` | exists |
| `input.prompt` / `input.follow_up` / `input.steer` | B | `{text, commandId, clientId?}` | exists |
| `turn.started` / `turn.completed` | B | `{turn, commandId, model, provider}` (`turn` counts model calls within the message) | exists, changed (per message) |
| `message.delta` | B | `{delta}` | exists |
| `message.completed` | B | `{output, outcome, outcomeSource, commandId, model, provider, usage}` | exists, changed (`outcome` new) |
| `turn.failed` | B | `{message, code, commandId, usage, rollover?}` | exists, changed (`code` new; `rollover: true` only in a continuing conversation, section 6.1) |
| `budget.exhausted` | B or H | `{commandId, code: "budget_exhausted", dimension, output?, turns?, usage?}`; `dimension` is `"turns"` (H, the thread's turns, refused at submission) or `"message_turns"` (B, a message reached its per-message limit; `output` is the partial answer and no `message.completed` follows) | exists, changed |
| `runtime.passivated` / `runtime.bound` | H | `{generation, ...}` | exists |

`usage` (exists): `{inputTokens, outputTokens, costUsdMicros, calls}`, the model calls settled for
that message.

`outcome` on `message.completed` (new), one of:
- `reply`: say `output` in the thread;
- `no_reply`: the agent chose not to speak (its answer was empty or the marker `<no-reply/>`);
  `output` is `""`;
- `needs_person`: the agent asks for a person (its answer began with the marker `<needs-person/>`);
  `output` is the rest, to be said, and the chat edge then waits for a person.
How the outcome is carried, and which wins:
1. A structured field wins. A body that ends its turn through a host tool call (the `done` tool:
   `done({result, outcome})`, with `outcome` one of the three) carries the outcome in that call.
   The local agent body offers `done` with an `outcome` argument to every headed session; the mock
   model `mock:done` ends through it.
2. Markers are the fallback, for a turn that ends in plain text (a model that answers without
   calling `done`): an answer that is empty or exactly `<no-reply/>` is `no_reply`; one that begins
   with `<needs-person/>` is `needs_person`; anything else is `reply`.
3. When both appear, the structured field decides; the markers are stripped from `output` either
   way, so a marker quoted from the room never reaches the thread as text.
The agent is told both ways in its instructions for a headed session. A marker is text anyone in
the room could make the agent repeat; a chat edge that needs certainty reads `outcomeSource`
(`"call"` or `"marker"`, beside `outcome`).

`code` on `turn.failed` (new), a closed list:

| code | plain words for the chat edge |
|---|---|
| `model_key_missing` | no model key is set up on this computer |
| `model_refused` | the model would not answer (the provider refused or failed the call) |
| `budget_exhausted` | this thread's budget is spent |
| `tool_not_served` | the agent needs a tool this graph does not offer |
| `session_ended` | this conversation has ended; a new message starts a new one |
| `cancelled` | stopped, as asked |
| `internal` | something went wrong in Sophia Compute |

### 7.1 Retention and an expired resume point (new)

- Rule: Compute keeps each event for `CHOREOGRAPH_SESSION_EVENT_RETENTION_MS` after it was
  written (default 7 days), and always keeps a session's newest event. Older events are pruned
  hourly. The session itself (its transcript, commands and budget) is not pruned with its events.
- A resume point is expired when an event after it has been pruned: `since=<seq>` or
  `Last-Event-ID: <seq>` with `seq + 1 <` the oldest kept seq.
- The answer, both forms, before any event: `410` with
  `{"error": "...", "code": "resume_point_expired", "oldestSeq": <oldest kept>, "headSeq": <newest>, "retentionMs": <ms>}`.
  The chat edge rebuilds, then resumes from `headSeq`:
  - every continuing message: `GET /api/agent-sessions/:id/commands` answers
    `{"commands": [{"command_id", "name", "client_id", "state", "error", "result", "submitted_at", "completed_at", ...}]}`;
    a `completed` command's `result` holds `output` (what to say) and `outcome`; a `failed` one's
    `error` holds the turn's words;
  - the opening message (it is not a command row): `GET /api/agent-sessions/:id` answers
    `{"session": {"result": {"output", "outcome", "status"}, ...}, ...}` once it is answered;
  - the conversation as a whole: the same read's `document` (`document.transcript`, the messages and
    replies in order).
- `since=-1` or absent: from the oldest kept event (never 410).

### 7.2 A turn that needs a person (new)

On `outcome: "needs_person"` the host does nothing more: the session stays live and takes the next
message as usual. Holding the thread until a person speaks is the chat edge's rule (its conduct
rules), not the host's.

## 8. What is recorded where

Compute's own store (exists): the session, its commands (with `clientId`, `speaker`, `context`,
`eventId` as given), its events, its budget account and ledger, its transcript.

The graph (changed; the shapes are proposed in `docs/session-records.md`, which the engine must
admit): Compute files bookkeeping about each session through its consented ingest lane, whatever
the chat's mode, never as the person and never through the agent's own tools:
- one `agt:Session` per session, its `agt:Run`s, and one `agt:Turn` per message (message grain),
  each turn linked to the chat message that caused it (`eventId`) as testimony about an execution,
  never as a grant;
- these go to the graph's `:projection:session` named graph only when the owner has consented to
  the lane (`gardend service enable choreograph --grant compute --graph <id>`); without consent
  nothing is filed and the chat works the same.
The agent's own authority (what it may read and write with its tools) stays what its mode says.

**Consent is decided at a run's start, never later (exists, changed 2026-11-29).** A run's records
are filed only if the run started while Compute held the consented lane, and only by that same
Compute process. Each Compute process that holds the lane mints a records epoch when it first sees
it; every run's `run_started` journal event is stamped with the epoch it started under (or with
none). The run record, the session-projection window (which files the owner's recent runs on the
graph together) and any retry file only runs stamped with the current process's epoch. So:
- a run that started while records were declined is never filed, not by its own finish and not
  by a later run's window after consent;
- the engine changes consent only by restarting Compute, so a withdrawal ends the process, and the
  runs in flight end with it: no later process files them (its epoch differs), including after a
  re-consent;
- what the engine already accepted before a withdrawal stays in the graph: Compute cannot recall
  an accepted batch, and the owner removes it with the engine's own tools if they wish;
- a run from before this rule (no stamp) is never filed again.

## 9. The door's graph-addressed session route (for the ENGINE seat)

The engine binds, under a graph address, routes that forward to Compute's paths unchanged:

| door | Compute |
|---|---|
| `POST /o/{owner}/g/{graph}/agent-sessions` | `POST /api/agent-sessions` |
| `GET /o/{owner}/g/{graph}/agent-sessions/thread?...` | `GET /api/agent-sessions/thread?...` |
| `GET /o/{owner}/g/{graph}/agent-sessions/{id}` (and `/events`, `/commands`) | `GET /api/agent-sessions/{id}...` |
| `POST /o/{owner}/g/{graph}/agent-sessions/{id}/commands` | `POST /api/agent-sessions/{id}/commands` |

(the owner-addressed form; the engine rewrites it to its internal `/g/{graph}` form) behind a narrow scope the owner consents to for the chat edge, with the graph and actor pinned
by the door (never taken from the body) and `Accept`/`Last-Event-ID` passed through for SSE.

## 10. What the door must carry (for the ENGINE seat)

On every forwarded request, the door drops the caller's own copies of these headers and sets:

| header | value |
|---|---|
| `x-internal-service` | the per-spawn secret it gave Compute as `MNEMOSYNE_INTERNAL_SERVICE_SECRET` |
| `x-user-id` | `owner` (the profile owner; a consented service acting for the owner is the owner here) |
| `x-graph-id` | the graph of the route |
| `x-graph-owner` | `user:owner` |
| `x-sophia-graph-role` | `owner` |
| `x-sophia-human-delegation` | the delegation secret (below), only when the caller is the profile owner or a service the owner consented to act for the owner on this graph |

and never sets `x-sophia-trigger-adapter` on these routes.

The proof Compute checks (`resolveWorkflowCallerContext`, exists): the request is the owner's when
all hold:
1. the internal secret matched (section 2);
2. `x-sophia-human-delegation` equals `CHOREOGRAPH_GATEWAY_HUMAN_DELEGATION_SECRET` from Compute's
   environment, compared as SHA-256 digests in constant time; either one absent or empty fails;
3. no `x-sophia-trigger-adapter` header;
4. the actor and the graph owner are the canonical form of `x-user-id` (`user:` + the id when it
   has no `user:` prefix): Compute sets the invocation's `actorRef` to that itself, so with
   `x-user-id: owner` and `x-graph-owner: user:owner` this holds.

It is a shared secret presented as is, not a signature: nothing is computed per request. The
secret: at least 32 random bytes, encoded base64url, minted by the engine for each Compute spawn
(or kept in the profile and rotated with the internal secret), handed to Compute only in its
environment as `CHOREOGRAPH_GATEWAY_HUMAN_DELEGATION_SECRET` (an engine-owned variable that
`service env set` cannot set, as `WORKFLOW_EMPORIUM_INGEST_*` are), and never logged or returned.
Compute learns it from its environment at start; a change needs a restart.

Unset is not "no proof needed": when `CHOREOGRAPH_GATEWAY_HUMAN_DELEGATION_SECRET` is unset or
empty, Compute refuses to create a headed session for a definition agent through the thread route
with 503 `owner_proof_unavailable` (the host is not set up to receive the owner's proof), whatever
headers the request carries. The built-in workspace chat is unaffected.

## 11. What a chat edge should do (summary)

1. On a message for agent A in thread T: `POST /api/agent-sessions` with `commandId` = the
   message's event id, `clientId` = its sender, `context` = what was said since the agent last
   spoke that was not addressed to it. Retry freely with the same body.
2. Read `/api/agent-sessions/{sessionId}/events` (SSE, resume with `Last-Event-ID`); attribute
   every event by `commandId`.
3. On `message.completed`: say `output` when `outcome` is `reply` or `needs_person`; on
   `turn.failed`: map `code` to words; on `budget.exhausted`: stop answering in the thread.
4. On "stop": `POST .../commands` `{name: "cancel"}`.
5. On restart: `GET /api/agent-sessions/thread` to find the session and `lastSeq`.
