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
| `conversation_entries` | `ordinal` (0, 1, ... per key), `entry_id`, `kind` (`said` `context` `did` `answered` `cut` `withdrawn`), `client_id`, `speaker_json`, `message_kind` (`prompt` `chime`), `event_id`, `command_id`, `session_id`, `text`, `size` (UTF-8 bytes), `at` (ms), `members_json`, `tool`, `ok` (0, 1) | (key, `entry_id`), (key, `ordinal`) |
| `conversation_stretches` | `number`, `first_entry_id`, `first_ordinal`, `last_entry_id`, `last_ordinal`, `size`, `state` (`due` `written` `quiet` `refused`), `tries`, `closed_at` | (key, `first_entry_id`), (key, `number`) |
| `conversation_recollections` | `id`, `level`, `text`, `first_entry_id`, `last_entry_id`, `source_ids_json`, `room`, `members_json`, `model`, `request_digest`, `request_json`, `stop_reason`, `state` (`kept` `stale`), `created_at` | (key, `id`) |
| `conversation_sessions` | `session_id`, `opening_command_id`, `mode_iri`, `context_window`, `roll_mark` (`cut` `compacted` `withdrawn`, or the reason it was replaced), `opened_at` | (`session_id`) |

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
- `cut` is any turn that ended with no answer; its `text` is the failure's code.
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

## Answers and events

- `rolled: true` beside `created: true` in the answer of a message that opened a session in place of a spent one;
  (or in place of one that had ended); `rolled: false` on every other answer to a conversation's message; absent for a thread that did not opt in.
  `previousSessionId` names the replaced session. A retry of the same `commandId` gives the same answer.
- `rollover: true` in the payload value of `turn.failed` (`payload.value.rollover`, beside `commandId` and `code`) when
  the session's account cut the turn short. Send the same message once more under `<commandId>~2`; it is answered in a
  new session. If that one fails too, with or without the field, say the ordinary failure line. An empty credit
  balance is not a cut and does not carry the field.
- `spend_limit_reached`: HTTP 409, `{code, error, limit, spent, resetsAt}`. Nothing is recorded, so the same
  `commandId` may be sent again. It can come only when `CHOREOGRAPH_CONVERSATION_DAILY_TOKENS` is set. The day is UTC.
- `conversation_busy`: HTTP 503. Only after a withdrawal, when the running turn did not end within the wait. Retry.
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
| `rollWaitMs` | `CHOREOGRAPH_CONVERSATION_ROLL_WAIT_MS` | 20000 |
| `dailyTokens` | `CHOREOGRAPH_CONVERSATION_DAILY_TOKENS` | unset: no limit |

A session is replaced at the least of `rollAtTokens`, the share of the model's context window, and nine tenths of the
size at which pi would summarise it by itself (`contextWindow - 16384`).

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
