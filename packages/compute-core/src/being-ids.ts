/**
 * Being ids and the IRIs minted from them: the stable registered agent id (`agent-<hex16>` from a registered name) and
 * the `urn:sophia:agent:…` subject IRIs that byte-match gardend's `observer_iri`.
 *
 * Moved from Choreograph's `src/agent-subject/agent-ontology.ts` into `compute-core` (lane C2, 2026-12-02) unchanged but
 * for the digest, which no longer needs `node:crypto`; that module re-exports these.
 */

import { sha256Hex } from "./sha256.js";

/**
 * The coarse access posture. MIRRORS `MnemosyneToolAccess`
 * (the packaged Prime host-tool surface) — `read | write` ONLY. We do not
 * invent a "dangerous" / "admin" value; the toolset enum is the source of truth.
 */
export type ToolAccess = "read" | "write";

// ─── Stable registered agent id ─────────────────────────────────────────────

/**
 * Stable production identity for a registered agent. It is minted from the
 * registered name and therefore survives model swaps and prompt promotion. The
 * complete Agent Meaningful Object is the runtime authority; this deterministic
 * mint is the graph-seed validation rule for its subject id.
 */
export const STANDALONE_AGENT_IDENTITY_ALGORITHM = "agent-identity-v1-registered-name";

export function mintStandaloneAgentId(config: { name: string }): string {
	const name = config.name.trim();
	if (!name) throw new Error("mintStandaloneAgentId: a non-empty registered agent name is required");
	const digest = sha256Hex(`agent-name:${name}`).slice(0, 16);
	return `agent-${digest}`;
}

// ─── URI minting ─────────────────────────────────────────────────────────────

/** Slug a label for a URI suffix: collapse non `[A-Za-z0-9_-]` to `-`, trim, preserve case. */
export function slug(label: string): string {
	return label.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * The `agt:Agent` subject IRI. §4 identity unification: the stem is
 * `urn:sophia:agent:` (NOT the old `urn:sophia:agt:agent:` infix) so it
 * BYTE-MATCHES L0's `observer_iri` (`rdf_authority.rs::observer_iri`, the witness
 * IRI already baked into stored `mem:observedBy` + `<graph> prov:wasAttributedTo`
 * triples). For a clean token `agent-<hex16>`, `slug` is a no-op, so
 * `mintAgentUri("agent-deadbeef") === "urn:sophia:agent:agent-deadbeef"` ===
 * `observer_iri("agent-deadbeef")`. The agent now IS its own memory-witness.
 */
export const CANONICAL_AGENT_ID = /^agent-[0-9a-f]+$/;
export const CANONICAL_IRI_SEGMENT = /^[A-Za-z0-9_-]+$/;

function assertCanonicalIriSegment(label: string, value: string): void {
	if (!CANONICAL_IRI_SEGMENT.test(value)) {
		throw new Error(
			`${label}: non-canonical IRI segment ${JSON.stringify(value)} — segments must match [A-Za-z0-9_-] so L1 slug and L0 observer_segment remain byte-identical.`,
		);
	}
}

export function mintAgentUri(agentId: string): string {
	// §4 witness-identity guard: the agt:Agent IRI must byte-match L0's observer_iri,
	// but L1 `slug` and L0 `observer_segment` sanitize DIVERGENTLY off the canonical
	// charset (different replacement char + collapse + trim). A canonical `agent-<hex>`
	// token is a no-op for both → they agree; a non-canonical token would silently
	// split the subject from its own witness, so fail loudly instead. The registered
	// identity mint emits a canonical token; this fires if another id source leaks in.
	if (!CANONICAL_AGENT_ID.test(agentId)) {
		throw new Error(
			`mintAgentUri: non-canonical agent id ${JSON.stringify(agentId)} — must be agent-<hex> so the agt:Agent IRI byte-matches L0's observer_iri (L1 slug vs L0 observer_segment diverge off this charset). Fix the id source, not the guard.`,
		);
	}
	return `urn:sophia:agent:${slug(agentId)}`;
}

export function mintSessionUri(sessionId: string): string {
	return `urn:sophia:agt:session:${slug(sessionId)}`;
}

export function mintTurnUri(sessionId: string, ordinal: number): string {
	return `urn:sophia:agt:session:${slug(sessionId)}:turn:${ordinal}`;
}

/** WS-7 run-grain agt:Session IRI, nested under the canonical agent witness. */
export function mintRunSessionUri(agentId: string, runId: string): string {
	assertCanonicalIriSegment("mintRunSessionUri(runId)", runId);
	return `${mintAgentUri(agentId)}:session:${slug(runId)}`;
}

/** WS-7 node-grain agt:Turn IRI, nested under the run-grain agt:Session. */
export function mintRunTurnUri(agentId: string, runId: string, ordinal: number): string {
	return `${mintRunSessionUri(agentId, runId)}:turn:${ordinal}`;
}

/** Graph-persistent episode subject for the relevelled Agent ⊃ Session hierarchy. */
export function mintAgentSessionUri(agentId: string, sessionId: string): string {
	assertCanonicalIriSegment("mintAgentSessionUri(sessionId)", sessionId);
	return `${mintAgentUri(agentId)}:session:${sessionId}`;
}

/** One bounded workflow execution within a graph-persistent agent session. */
export function mintAgentRunEpisodeUri(agentId: string, sessionId: string, runId: string): string {
	assertCanonicalIriSegment("mintAgentRunEpisodeUri(runId)", runId);
	return `${mintAgentSessionUri(agentId, sessionId)}:run:${runId}`;
}

/** One node/turn within a bounded workflow execution. */
export function mintAgentRunTurnUri(agentId: string, sessionId: string, runId: string, ordinal: number): string {
	return `${mintAgentRunEpisodeUri(agentId, sessionId, runId)}:turn:${ordinal}`;
}

/** WS-7 URN-safe agt:Voice IRI, nested under the canonical agent witness. */
export function mintVoiceUri(agentId: string, voiceId: string): string {
	assertCanonicalIriSegment("mintVoiceUri(voiceId)", voiceId);
	return `${mintAgentUri(agentId)}:voice:${voiceId}`;
}

/**
 * A tool subject IRI, DERIVED from {@link mintAgentUri} so it tracks the unified
 * agent stem (a sub-path of the agent's IRI) instead of re-inlining the stem.
 */
export function mintToolUri(agentId: string, toolName: string): string {
	return `${mintAgentUri(agentId)}:tool:${slug(toolName)}`;
}

/**
 * A capability subject IRI, DERIVED from {@link mintAgentUri} (a sub-path of the
 * agent's IRI) so it tracks the unified agent stem.
 */
export function mintCapabilityUri(agentId: string, access: ToolAccess): string {
	return `${mintAgentUri(agentId)}:cap:${access}`;
}
