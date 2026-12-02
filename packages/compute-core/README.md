# @sophia-labs/compute-core

The host-independent core of Sophia Compute (lane C2 of *Compute on Cloudflare*, design
`plans/2026-11-11-cloud-4/design/compute-on-cloudflare.md` §2.4, §6.1, §6.5). Node Choreograph runs it today; the
Cloudflare-native `sophia-compute` Worker and its local Miniflare deployment (lanes C3, C4) run the same code.

It has no Node import, no Node global, no code evaluated from a string and no storage driver. Three checks hold it to
that: `tsconfig.json` type-checks the sources with no Node types; `test/no-node.test.ts` reads the sources and bundles
them for esbuild's neutral platform with nothing external; `test/workerd.test.ts` runs a graph plan in real workerd
(Miniflare `5.20261019.1-beta`, no `nodejs_compat`), where `new Function` is refused.

```sh
pnpm --filter @sophia-labs/compute-core test    # node --test via tsx: 6 files, 23 tests (the workerd one starts workerd)
pnpm --filter @sophia-labs/compute-core check   # tsc with no Node types
```

The package is TypeScript source (`exports` point at `src/*.ts`): tsx, esbuild (Choreograph's gardend bundle, a
Worker build) and `tsc` all read it directly. Its one dependency is `@sophia-labs/canonical-json`, through the
host-free subpath `@sophia-labs/canonical-json/canonical`.

## What is in it

| Module | Lines | What | From Choreograph |
|---|---:|---|---|
| `graph-plan.ts` | 528 | `graph-plan-v1` grammar, `compileGraphPlan`, `graphPlanDigest` (sync) and `graphPlanDigestAsync` (WebCrypto), `stepOutputSchema` | `src/workflow/graph-plan.ts`, unchanged but the digest |
| `graph-plan-workflow.ts` | 191 | `GRAPH_PLAN_SCRIPT` (the registered definition text, byte for byte), `GRAPH_PLAN_SCRIPT_SHA256`, `GRAPH_PLAN_META` | `src/workflow/script-graph-plan.ts` |
| `graph-plan-interpreter.ts` | 339 | `interpretGraphPlan(host, args, {concurrency})`: the interpreter as a plain function | new (the script's control flow) |
| `graph-plan-run.ts` | 351 | the request, `loadApprovedGraphPlan` over a reader port, each step's system prompt, host facts, the run record (SPARQL and Turtle), `finalizeGraphPlanRun` over a writer port | `src/workflow/script-graph-plan.ts` |
| `being-ids.ts` | 133 | `mintStandaloneAgentId`, `mintAgentUri` and the other `urn:sophia:agent:…` IRIs | `src/agent-subject/agent-ontology.ts` |
| `being-geist.ts` | 141 | Geist tools, witness graphs, `beingGeistRef`, the memory prompt line | `src/workflow/being-geist.ts` (pure half) |
| `meaningful-object.ts`, `ontology-binding.ts`, `agent-mode.ts`, `profile.ts` | 1,366 | refs, bindings and their digests | `src/agent-runtime/*`, unchanged but the digests |
| `observer.ts` | 43 | `bindObserver`, `HOST_BOUND_OBSERVER_TOOLS` | `src/mnemosyne.ts` |
| `faults.ts` | 93 | `InvocationFault`, `WorkflowPausedError`, `WorkflowStoppedError`, `WorkflowFrontier` | `src/workflow/invocation.ts`, `runtime-control.ts` |
| `journal.ts` | 225 | the journal model (`RunEventType`, `RunHeader`, `RunEvent`, inputs), the `RunJournal` contract, `MemoryRunJournal` | `src/workflow/journal-store.ts` (types); the memory store is new |
| `telemetry.ts` | 209 | Contract A: `toTelemetryEventType`, `TelemetryEvent`, `projectJournalEvent` | `src/workflow/run-telemetry.ts` |
| `run-records.ts`, `run-projections.ts` | 465 | the rows the run API reads, and its projections (`projectRuntimeInstance`, `projectAgentSession`, …, `agentSessionSseFrame`) | `src/workflow/runtime-store.ts` (types), `runtime-api.ts` |
| `submit-schema.ts` | 310 | `validateSubmit(schema, value)`: strict JSON Schema, no coercion, no code generation | new (§6.5 item 1) |
| `workflow-names.ts` | 35 | `workflowSafeName(parts)`, `isWorkflowSafeName` | new (§6.5 item 8) |
| `sha256.ts` | 112 | `sha256Hex` (pure, sync), `sha256HexAsync` (WebCrypto) | new |

About 3,200 of the 4,568 lines moved from Choreograph; the rest is new. Choreograph's old modules are now one-line
re-exports (`src/agent-runtime/{meaningful-object,ontology-binding,agent-mode,profile}.ts`, `src/workflow/graph-plan.ts`)
or keep only their Node half and re-export the rest (`agent-ontology.ts`, `being-geist.ts`, `script-graph-plan.ts`,
`runtime-api.ts`, `run-telemetry.ts`, `journal-store.ts`, `runtime-store.ts`, `runtime-control.ts`, `invocation.ts`,
`mnemosyne.ts`), so every import in Choreograph is unchanged and every class is one class (`instanceof` holds).

Every digest keeps its bytes: `sha256Hex` answers what `createHash("sha256")` answers (`test/sha256.test.ts`), so being
ids, Meaningful Object refs, binding digests and the plan digest are what they were.

## The interpreter and its host (C4)

```ts
interface GraphPlanInterpreterHost {
	enterPhase(phase: { index: number; title: string; iri: string }): void | Promise<void>;
	sit(sitting: GraphPlanSitting): Promise<GraphPlanSittingAnswer>;
}
interpretGraphPlan(host, { plan, inputs }, { concurrency? }): Promise<GraphPlanOutput>
```

- `GraphPlanSitting` carries `key` (`<phase>:<step id>:<item|once>:<attempt>`, stable and unique within a run),
  `eventType` (the same key as a Workflow event type), `phase`, `step`, `item`, `attempt` (1, or 2 for the " again"
  sitting), `prompt`, and `options`, exactly what the reference passed to `agent()`: label, agent id, model, provider,
  system prompt, tools, graph access, turn cap, the runtime and ontology bindings, and `schema` (what `submit()` must
  answer).
- `GraphPlanSittingAnswer` is `{structured?, output?, stopped?}`: what `submit()` handed back (already validated by the
  host), the sitting's words, and the host's words when it ended the sitting itself (wall clock, the run's stop). A
  stopped sitting gets no second chance; one with no `structured` and not stopped gets one.
- The output is `{collections, sittings, refused, unfit, steps}`, the shape `meta.outputs` declares and the run record
  serializes (`serializeGraphPlanRun`, `finalizeGraphPlanRun`).
- What `sit` throws propagates unchanged. A host pauses or stops a run by throwing at the safe point (before a sitting
  starts), as Choreograph's runtime node runner throws `WorkflowPausedError` / `WorkflowStoppedError`.
- Decisions come only from what `sit` returns: no clock, no randomness. `steps` is in finishing order, as the
  reference's is.

**Node** (`src/workflow/script-graph-plan.ts`, `workflowContextGraphPlanHost`): `enterPhase` is `ctx.phase(title)`,
`sit` is `ctx.agent(prompt, options)`. The orchestrator registers `nativeWorkflow(GRAPH_PLAN_SCRIPT, graphPlanBody)`: the
meta is parsed from the text as before, the text is still the definition (`scriptSha256`, `sourceSha256`), and nothing is
evaluated. `src/test/graph-plan.test.ts` runs the recorded Sophia.app run of 2026-10-20 through the registered body and
through the script text side by side and requires the same `agent()` calls in the same order and the same `RunRecord`.

**A Cloudflare Workflow** (sketch for C4; the C1 spike's `workflow.mjs` is the working shape):

```ts
async run(event, step) {
	const { runId, plan, inputs } = event.payload;   // plan: compiled, digest re-checked in a step, steps bound to beings
	return interpretGraphPlan({
		enterPhase: (p) => step.do(`phase:${p.index}:start`, () => runDO(runId).append("phase_entered", p)),
		async sit(s) {
			await step.do(`${s.key}:start`, () => sittingDO(`${runId}:${s.key}`).start(s));   // idempotent on the key
			const done = await step.waitForEvent(`${s.key}:wait`, { type: s.eventType, timeout: "15 minutes" });
			return step.do(`${s.key}:answer`, () => readAnswer(done.payload));             // a ref, not the items
		},
	}, { plan, inputs }, { concurrency: 8 });
}
```

The Sitting DO validates `submit` with `validateSubmit(spec.options.schema, args)`; on failure it returns `isError`
without `terminate`, which counts as the " again". On a wait timeout, stop the sitting and answer `{stopped: "…"}`
(§6.5 item 2). A finished sitting re-sends `s.eventType` when started again (item 3).

## Other ports

- **Graph:** `GraphPlanReader` (`sparqlQuery`) for `loadApprovedGraphPlan`; `GraphPlanRecordWriter` (`sparqlUpdate`,
  optional `recordWorkflowRun`) for `finalizeGraphPlanRun`. Choreograph's MCP `GraphWriter` satisfies both.
- **Observer:** call `bindObserver(beingAgentId, tool, args)` on every graph call a sitting makes.
- **Journal:** a Run DO implements `RunJournal`; `MemoryRunJournal` is the reference. One deliberate difference from
  Choreograph's libSQL store: `createRun` keeps the first header instead of refusing a second, since a Workflow may
  retry the step that opened it. `GET …/runs/{id}` answers `readRun`'s `{header, events}`; events are projected with
  `projectJournalEvent` for SSE and the poll transport.
- **Definition digest:** serve `GRAPH_PLAN_SCRIPT_SHA256` wherever Choreograph serves `scriptSha256` for
  `graph-plan-v1` (`definitionDigest` in `GET /api/workflows`, `sourceSha256` in a run's projection).

## What is still Choreograph's (C3/C4 work, with sizes)

- **Binding steps to beings:** `buildGraphPlanInputs` and `graphPlanRuntimeConstraints` (~200 lines in
  `src/workflow/script-graph-plan.ts`). They read the workspace chat's Reader tool lists and runtime constraints
  (`workspace-chat.ts`, 941 lines, and `workspace-chat-contract.ts`, 542, which reach the Mnemosyne tool tables, the
  Prime baseline and `process.env`) and the being's mode and fence (`being-geist.ts`, Node half, ~95 lines). Next step:
  move the Reader's frozen tool list and the constraints into core as data and take the environment as a parameter.
- **Input and output schema checks** of a run (`assertJsonSchema` in `invocation.ts`, Ajv). A Worker can use
  `validateSubmit`, which agrees with Ajv on the draft-07 vocabulary (`test/submit-schema.test.ts`, 2,000+ cases).
- **The run fold** in `harness.ts` `runWorkflow` (status from the node states, synthesis document, ~60 lines), and the
  reference's known stop behaviour (`contract/known.json`: a run stopped in its last sitting ends `failed`); C4 implements
  the documented `stopped`.
- **Not started from the C2 row:** the beat controller for amendments and journeys (in `interpreter-primitives.ts`
  `journey` and the runtime store, ~400 lines), the script-workflow primitives as an RPC surface for the Worker Loader
  (C8), and the domain-agent resolver behind a graph-reader port (`domain-agent-config.ts`, 1,252 lines; 8,896 with its
  closure). Shrubbery's twin of `graph-plan.ts` can now import this package (C13).
- **Node only, by design:** the libSQL journal and runtime stores, the spawner, run-node, with-journal, the SSE writers
  over `ServerResponse`, the telemetry `EventEmitter`.
