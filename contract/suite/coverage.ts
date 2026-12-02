/**
 * The coverage gate: every class-1 route and class-1 built-in workflow of `routes.json` must have at least one case.
 * A case that a target skips for a need it lacks still counts (it exists, and runs where the need is met); a route
 * with no case at all fails the gate. `--families` narrows the gate to those families.
 */

import type { Case } from "./case.js";

export interface InventoryRoute {
	readonly id: string;
	readonly method: string;
	readonly path: string;
	readonly family: string;
	readonly class: 1 | 2 | 3;
	readonly server: string;
	readonly matcher?: string;
	readonly streaming: string;
	readonly needs?: readonly string[];
	readonly disposition?: string;
}

export interface InventoryWorkflow {
	readonly id: string;
	readonly name: string;
	readonly family: string;
	readonly class: 1 | 2 | 3;
}

export interface Inventory {
	readonly reference: { readonly tag: string; readonly commit: string };
	readonly routes: readonly InventoryRoute[];
	readonly workflows: readonly InventoryWorkflow[];
}

export interface GateResult {
	readonly scope: string;
	readonly required: number;
	readonly covered: number;
	readonly uncovered: ReadonlyArray<{ id: string; what: string; family: string }>;
	/** Class-2 routes with a case (they are not required, but are counted). */
	readonly class2Covered: number;
	readonly class2Total: number;
	readonly ok: boolean;
}

export function validateCaseReferences(cases: readonly Case[], inventory: Inventory): string[] {
	const problems: string[] = [];
	const routeIds = new Set(inventory.routes.map((route) => route.id));
	const workflowIds = new Set(inventory.workflows.map((workflow) => workflow.id));
	const caseIds = new Set<string>();
	for (const testCase of cases) {
		if (caseIds.has(testCase.id)) problems.push(`duplicate case id ${testCase.id}`);
		caseIds.add(testCase.id);
		for (const id of testCase.routes)
			if (!routeIds.has(id)) problems.push(`${testCase.id} names route ${id}, not in routes.json`);
		for (const id of testCase.workflows ?? []) {
			if (!workflowIds.has(id)) problems.push(`${testCase.id} names workflow ${id}, not in routes.json`);
		}
	}
	return problems;
}

export function coverageGate(cases: readonly Case[], inventory: Inventory, families?: ReadonlySet<string>): GateResult {
	const inScope = (family: string) => !families || families.has(family);
	const coveredIds = new Set(cases.flatMap((testCase) => [...testCase.routes, ...(testCase.workflows ?? [])]));
	const required = [
		...inventory.routes
			.filter((route) => route.class === 1 && inScope(route.family))
			.map((route) => ({
				id: route.id,
				what: `${route.method} ${route.path} (${route.server})`,
				family: route.family,
			})),
		...inventory.workflows
			.filter((workflow) => workflow.class === 1 && inScope(workflow.family))
			.map((workflow) => ({ id: workflow.id, what: `workflow ${workflow.name}`, family: workflow.family })),
	];
	const uncovered = required.filter((entry) => !coveredIds.has(entry.id));
	const class2 = inventory.routes.filter((route) => route.class === 2 && inScope(route.family));
	return {
		scope: families ? [...families].sort().join(",") : "all families",
		required: required.length,
		covered: required.length - uncovered.length,
		uncovered,
		class2Covered: class2.filter((route) => coveredIds.has(route.id)).length,
		class2Total: class2.length,
		ok: uncovered.length === 0,
	};
}
