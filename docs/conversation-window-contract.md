# The conversation window: contract for recollections (P2) and the chat edge (P3)

2026-12-28. Built by P1 on `compute/window-rollover-20261228`. Plan: `COMPACTION.md` (hub,
`plans/2026-12-24-chat-on-matrix/`). Where this note and the code differ, the code wins and this note is wrong.

## How a conversation opts in

A field of `POST /api/agent-sessions`: `"conversation": {"continues": true, "members": ["@ana:home", ...]}`.
It is kept with the thread key from the first session opened with it: a later message need not repeat it. `members` is
optional, is read from every message that carries it, and is the only way Compute learns who is present. Without the
field nothing changes: a thread still ends at its budget. A key whose session is already open when the field first
comes is a conversation from that message on; what was said before it is not in the entries.

## Tables (`src/workflow/conversation-store.ts`, in the runtime store's database)

Every table starts with the key: `graph_owner_principal, graph_id, agent_key, thread_key`.

| Table | Columns after the key | Unique on |
|---|---|---|
| `conversation_entries` | `ordinal` (0, 1, ... per key), `entry_id`, `kind` (`said` `context` `did` `answered` `cut` `withdrawn`), `client_id`, `speaker_json`, `message_kind` (`prompt` `chime`), `event_id`, `command_id`, `session_id`, `text`, `size` (UTF-8 bytes), `at` (ms), `members_json`, `tool`, `ok` (0, 1), `code` | (key, `entry_id`), (key, `ordinal`) |
| `conversation_stretches` | `number`, `first_entry_id`, `first_ordinal`, `last_entry_id`, `last_ordinal`, `size`, `state` (`due` `written` `quiet` `refused`), `tries`, `closed_at` | (key, `first_entry_id`), (key, `number`) |
| `conversation_recollections` | `id`, `level`, `text`, `first_entry_id`, `last_entry_id`, `source_ids_json`, `room`, `members_json`, `model`, `request_digest`, `request_json`, `stop_reason`, `state` (`kept` `stale`), `created_at` | (key, `id`) |
| `conversation_sessions` | `session_id`, `opening_command_id`, `mode_iri`, `context_window`, `roll_mark` (`cut` `crashed` `compacted` `withdrawn`, or the reason it was replaced; `lost`: never bound), `closing_at`, `window_size`, `opening_size`, `opened_at` | (`session_id`) |

A store created by an earlier build of this branch lacks the later columns (`code`, `closing_at`, `window_size`,
`opening_size`) and is discarded; nothing migrates it.

The fourth table is an addition to the plan: it says which conversation a session belongs to, that the key opted in,
and that a session is to be replaced.

- Entry ids are derived: `said:<commandId>`, `context:<eventId>`, `did:<commandId>:<n>`, `answered:<commandId>`,
  `cut:<commandId>`. An entry is
  written in the transaction of the session event it records (`command.accepted`, the opening of the session,
  `message.completed`, `turn.failed`, `budget.exhausted`, `command.cancelled`, `tool.completed`, `tool.failed`).
- `did` is one tool call of a turn: `tool`, `ok`, and in `text` what it was used on, at most about 120 characters; never
  what it returned. `didLine(entry)` renders it as one line of her own turn, ahead of her words:
  `[you wrote the page glossary/maresia]`, `[you searched the graph: failed]`. The body's ending tools (`done`, `submit`)
  are not deeds. The events carry targets for writes only and no arguments, so a search's words and a read page's name
  are not known: the line says only that she searched or read. `<n>` counts the calls of that command, since the events
  carry no call id. P2's recollecting request should show these lines too.
- `cut` is any turn that ended without its whole answer: `code` is why (`session_ended` when a crash or a fault took
  the session), and `text` is what she had said by then, mostly nothing.
- **An entry's `session_id` may name a session that never answered it.** A message whose session was lost before it was
  bound moves, with its context, to the session that takes it next; one that ended with a `cut` stays where it was cut,
  and a message nobody sent again stays under the lost session. Join on `command_id`, never on `session_id`, to find
  what answered a message.
- An `answered` entry may have no `said`: a `follow_up`, a schedule or a goal gave that work, not the room. Pair the two
  by `command_id`. The compiler shows such an answer as her own words, after a line saying no message came from the room.
- The context of a message is stored once, by `eventId`, under the first message that carried it. When a cut try is
  left out of the window for the try that replaced it, the compiler shows that context with the second try.
- `answered` with an empty text is a turn that chose to say nothing.
- **P2:** every stretch is closed `due`, a short one too: whether it is quiet is decided when it is written. P1 never
  updates a stretch and never writes a recollection. To withdraw a message, keep its `entry_id` and `ordinal`, set
  `kind` to `withdrawn` and blank `text`; the compiler puts "(A message was removed here.)" in its place.

## The compiler (`src/agent-runtime/conversation-window.ts`, pure)

```ts
compileConversationWindow(input: {
  entries: readonly ConversationEntry[];
  stretches: readonly ConversationStretch[];
  recollections?: readonly ConversationRecollection[]; // P2; ignored today
  settings: Pick<ConversationSettings, "headTokens" | "tailTokens" | "lateRawTokens">;
  openingCommandId: string;
  maxTokens?: number; // the three parts shrink together to fit
}): CompiledWindow // { window: { schema, turns: {role, text, at}[] }, lastAnsweredAt,
                   //   headEntryIds, olderEntryIds, tailEntryIds, lateEntryIds }
```

The unit is the exchange: a message, the context it carried, and what came of it. Turns alternate, a person's side
first. A person's side is rendered exactly as her sessions read it the first time. P2 replaces what stands between
head and tail; it may cover a stretch only when all its entries are outside `tailEntryIds` and `headEntryIds`.
`openingNote(now, lastAnsweredAt)` is the date line ahead of the new message; it is part of that message, not of the
window, so the window depends on rows alone.

## How large a window may be

`windowRoom` gives `maxTokens`, so that the new session can answer the message that opens it. From the size at which
the session is replaced it takes the prompt and tools and the new message with its context; from the token account it
also takes an answer (`outputReserveTokens`), and gives the window half of what then remains, so that a second turn has
room too. The size of prompt and tools is measured, not assumed: the newest session's first settled
call less the words that session opened on (`opening_size`); for the account as Compute estimates it (bytes), for the
context by the same share of what the provider reported. No call yet known: nothing is subtracted. A window whose opening
turn was cut by the account is followed by one of at most half its size, down to none. Under 1,000 tokens
of room no turn is given, and the note ahead of the message says that earlier words are kept but not shown. What this cannot promise: a turn that
calls many tools can still outgrow a small account; it is then cut, and says `rollover: true`.

**The floor.** A session is never replaced for its size before it has grown `minGrowthTokens` (8,000) past its prompt
and tools, even where that lies above `rollAtTokens` or the share of the model's window. Without it a 32,000-token model
would open a new session for every message. On such a model pi's own limit (`contextWindow - 16384`) can lie below that
floor; then pi may summarise first, and a session it summarised is still replaced at the next message.

**One large message.** The check on size looks at the last call and does not add the new message. A single large message
can therefore pass pi's limit; pi then summarises, and the session is replaced at the next message.

## One process per store

One Compute process per store is the only supported arrangement: message order in a conversation is kept in that
process's memory. Losing no message does not rest on it: a session is closed to new work in the one store transaction
that finds nothing pending in it, and a message that arrives after that is refused there without leaving a row. What two
processes would still lack is delivery: a message one of them takes for a session whose body the other holds stays
`queued`, for a body is fed only by its own process.

## Answers and events

- `rolled: true` beside `created: true` in the answer of a message that opened a session in place of a spent one (or of
  one that had ended); `rolled: false` on every other answer to a conversation's message; absent for a thread that did
  not opt in.
  `previousSessionId` names the replaced session. A retry of the same `commandId` gives the same answer.
- `rollover: true` in the payload value of `turn.failed` (`payload.value.rollover`, beside `commandId` and `code`) when
  the session's account cut the turn short. **This field is the signal, never `code`:** the codes of a cut are many and
  may change. Send the same message once more under `<commandId>~2`; it is answered in a new session.
  If that one fails too, with or without the field, say the ordinary failure line. An empty credit balance is not a cut
  and does not carry the field.
- `spend_limit_reached`: HTTP 409, `{code, error, limit, spent, resetsAt}`. Nothing is recorded, so the same
  `commandId` may be sent again. It can come only when `CHOREOGRAPH_CONVERSATION_DAILY_TOKENS` is set. The day is UTC.
  It counts what the budget ledgers have settled: a call still running is not in it, so a day can end one turn over.
- `conversation_busy`: HTTP 503. Only after a withdrawal, when the running turn did not end within the wait. Retry.
- **After a crash** no event names the message: its session's stream says `runtime.fault`, some 20 s after Compute is
  back, and may end in `session.faulted`. Send the same `commandId` again.
  The answer is 200 with `duplicate: true` and `command: {state: "failed", rollover: true}`: Compute has recorded the
  message as cut, and it is to be sent once more under `<commandId>~2`, as above. Until the fault is known the retry
  says `delivered`, which then means "not known yet": keep resending for at least 30 s. The session is not grown again to answer it: it is replaced before the next
  message. (Other work queued in it wakes it instead; then it answers for itself, and the retry says `delivered`.)
  The answer to a retry of a message the account cut says the same.
- **`session_ended`**, HTTP 409: a conversation's message does not meet it in ordinary use, since Compute gives it to
  the next session itself. It comes at once, with nothing recorded, to a caller who may not open that session (a
  graph's agent without the owner's proof), and to a command sent straight to a replaced session's `/commands` or
  `/steer`. Send the message to `POST /api/agent-sessions` under the same `commandId`; it is not a duplicate there.
- The driver is the conversation's: whoever's message opens the next session, and whatever `driver` it names, it does
  not change.
- **Match answers by `commandId`,** never by the order they come in: after a crash they may arrive out of order.
- **To stop a turn, send the `cancel` command** to the session's `/commands`. The `/cancel` route ends the session, and
  lets the running turn finish. If Compute dies in between, the message is cut with the code `cancelled`; its retry
  answers `state: "cancelled"` and never `rollover: true`, so nothing a person stopped is sent again.
- `budget_exhausted` for turns does not come for a conversation: the session is replaced.

## Settings (read at each use)

| Setting | Environment | Default |
|---|---|---|
| `rollAtTokens` | `CHOREOGRAPH_CONVERSATION_ROLL_AT_TOKENS` | 100000 |
| `rollAtContextShare` | `CHOREOGRAPH_CONVERSATION_ROLL_AT_CONTEXT_SHARE` | 0.6 |
| `headTokens` | `CHOREOGRAPH_CONVERSATION_HEAD_TOKENS` | 4000 |
| `tailTokens` | `CHOREOGRAPH_CONVERSATION_TAIL_TOKENS` | 30000 |
| `stretchTokens` | `CHOREOGRAPH_CONVERSATION_STRETCH_TOKENS` | 4000 |
| `stretchPauseMinutes` | `CHOREOGRAPH_CONVERSATION_STRETCH_PAUSE_MINUTES` | 30 |
| `lateRawTokens` | `CHOREOGRAPH_CONVERSATION_LATE_RAW_TOKENS` | 16000 |
| `outputReserveTokens` | `CHOREOGRAPH_CONVERSATION_OUTPUT_RESERVE_TOKENS` | 4096 |
| `minGrowthTokens` | `CHOREOGRAPH_CONVERSATION_MIN_GROWTH_TOKENS` | 8000 |
| `rollWaitMs` | `CHOREOGRAPH_CONVERSATION_ROLL_WAIT_MS` | 20000 |
| `dailyTokens` | `CHOREOGRAPH_CONVERSATION_DAILY_TOKENS` | unset: no limit |

A session is replaced at the least of `rollAtTokens`, the share of the model's context window, and nine tenths of the
size at which pi would summarise it by itself (`contextWindow - 16384`), but see the floor above. It is not replaced
while anything it accepted is unanswered, by whatever route it came (`follow_up`, `steer` and goal commands too).

P2 adds, in the same object and naming: `recollectionTargetTokens` 400, `recollectionCapTokens` 20000, `mergeCount` 6,
`quietChars` 200, `recollectionModel` unset, `recollectionTries` 3.

`CHOREOGRAPH_INFERENCE_CAPTURE_DIR` (unset: nothing is written): each model request as sent, one JSON file per call,
`<dir>/<sessionId>/<NNNNNN>.json`, `{sessionId, generation, requestId, model, context}`. For tests; it holds the words.

## The withdrawal route (P2 builds it)

`POST /api/agent-sessions/thread/withdrawn`, authenticated and addressed as `POST /api/agent-sessions`:

```json
{"agent": {"builtin": "workspace-chat"}, "threadKey": "!room", "eventId": "$redacted", "text": "the new words, for an edit"}
```

Answer 200 `{withdrawn: <entries changed>, rolls: <bool>}`; 404 `thread_not_found`; 200 with `withdrawn: 0` for an event
Compute never held. It marks the session with `markConversationRoll(sessionId, "withdrawn")`. An entry is found by
`event_id`; the edge must therefore send `eventId` with every message.
