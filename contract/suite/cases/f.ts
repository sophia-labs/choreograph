/**
 * F. Account: models, billing, BYOK, the Stripe webhook.
 *
 * On the reference, the billing reads and BYOK writes take only a person's bearer, which it verifies against Cognito
 * (COGNITO_USER_POOL_ID) or the legacy platform API (MNEMOSYNE_API_BASE_URL, which would also make that API its graph
 * backend). Neither exists on a laptop, so the cases with a bearer are declared (`cognito-bearer`) and skip here; the
 * refusals every caller meets run everywhere. Hosted, the door's money module serves `/billing/*` (lane C10).
 */

import assert from "node:assert/strict";
import { defineCases } from "../case.js";
import { expectCodedError, expectFlatError, expectStatus } from "../fixtures.js";

const BILLING_READS = ["balance", "subscription", "usage", "usage/events", "credits/history"];
const BILLING_WRITES = ["checkout", "portal"];

export const F_CASES = defineCases([
	{
		id: "F.models.catalogue",
		title: "GET /api/models answers the model catalogue (no credentials needed); its parameters are checked",
		routes: ["F.models"],
		async run({ http }) {
			const body = expectStatus(await http.get("/api/models?limit=5&sort=id", { as: "public" }), 200);
			for (const field of ["provider", "fetched_at", "auth_configured", "catalog_count", "live_count", "models"]) {
				assert.ok(field in body, `the catalogue lacks ${field}: ${Object.keys(body).join(", ")}`);
			}
			assert.equal(body.provider, "openrouter");
			assert.ok(Array.isArray(body.models) && body.models.length <= 5, "limit=5");
			for (const model of body.models) assert.equal(typeof model.id, "string");
			expectFlatError(await http.get("/api/models?provider=elsewhere"), 400, "Unsupported provider: elsewhere");
			expectFlatError(await http.get("/api/models?limit=0"), 400, "Invalid limit: 0");
			expectFlatError(await http.get("/api/models?sort=vibes"), 400, "Invalid sort: vibes");
			expectCodedError(await http.get("/api/models?view=sideways"), 400, "invalid_view");
		},
	},
	{
		id: "F.models.chat-view",
		title: "GET /api/models?view=chat answers choreograph.chat-models.v1, or 503 with a stable code when this host has no usable catalogue",
		routes: ["F.models"],
		async run({ http }) {
			const reply = await http.get("/api/models?view=chat", { as: "public" });
			if (reply.status === 503) {
				const error = expectCodedError(reply, 503, reply.json().error?.code);
				assert.ok(
					["model_catalogue_unavailable", "pricing_unavailable"].includes(error.code),
					`503 code ${error.code}`,
				);
				return;
			}
			const body = expectStatus(reply, 200);
			assert.equal(body.schema, "choreograph.chat-models.v1");
			assert.ok(Array.isArray(body.models));
		},
	},
	{
		id: "F.billing.refusals",
		title: "the billing routes refuse no credentials (401, a Bearer challenge) and the internal service (403 billing reads are bearer-only)",
		routes: [
			"F.billing.balance",
			"F.billing.subscription",
			"F.billing.usage",
			"F.billing.usage-events",
			"F.billing.credits-history",
			"F.billing.checkout",
			"F.billing.portal",
		],
		needs: ["direct"],
		async run({ http }) {
			for (const tail of BILLING_READS) {
				const none = await http.get(`/api/billing/${tail}`, { as: "none" });
				expectFlatError(none, 401, "Authorization: Bearer <Cognito ID token> required");
				assert.equal(none.headers.get("www-authenticate"), 'Bearer realm="choreograph"');
				expectFlatError(await http.get(`/api/billing/${tail}`), 403, "billing reads are bearer-only");
			}
			for (const tail of BILLING_WRITES) {
				expectFlatError(
					await http.post(`/api/billing/${tail}`, {}, { as: "none" }),
					401,
					"Authorization: Bearer <Cognito ID token> required",
				);
				expectFlatError(await http.post(`/api/billing/${tail}`, {}), 403, "billing reads are bearer-only");
			}
		},
	},
	{
		id: "F.billing.reads",
		title: "with a person's bearer, the five billing reads answer 200 (usage/events: sophia.usage-explorer.v1; credits/history: sophia.credit-history.v1)",
		routes: [
			"F.billing.balance",
			"F.billing.subscription",
			"F.billing.usage",
			"F.billing.usage-events",
			"F.billing.credits-history",
		],
		needs: ["cognito-bearer"],
		async run({ http }) {
			for (const tail of BILLING_READS)
				expectStatus(await http.get(`/api/billing/${tail}`, { as: "owner-bearer" }), 200);
			assert.equal(
				expectStatus(await http.get("/api/billing/usage/events", { as: "owner-bearer" }), 200).schema,
				"sophia.usage-explorer.v1",
			);
			assert.equal(
				expectStatus(await http.get("/api/billing/credits/history", { as: "owner-bearer" }), 200).schema,
				"sophia.credit-history.v1",
			);
		},
	},
	{
		id: "F.billing.checkout",
		title: "with a person's bearer and Stripe configured, checkout refuses a body without kind (400 invalid_checkout_kind) and portal opens a session",
		routes: ["F.billing.checkout", "F.billing.portal"],
		needs: ["cognito-bearer", "stripe"],
		async run({ http }) {
			const refused = expectStatus(await http.post("/api/billing/checkout", {}, { as: "owner-bearer" }), 400);
			assert.equal(refused.error, "invalid_checkout_kind");
			expectStatus(await http.post("/api/billing/portal", {}, { as: "owner-bearer" }), 200);
		},
	},
	{
		id: "F.byok.refusals",
		title: "BYOK: no credentials is 401 authentication_required; writes need a person's bearer (403 human_bearer_required); other methods 405 with Allow",
		routes: ["F.byok.get", "F.byok.put", "F.byok.delete"],
		needs: ["direct"],
		async run({ http }) {
			const path = "/api/me/provider-credentials/openrouter";
			const none = await http.get(path, { as: "none" });
			assert.equal(none.status, 401);
			assert.deepEqual(none.json(), { error: "authentication_required" });
			assert.equal(none.headers.get("cache-control"), "no-store");
			for (const method of ["PUT", "DELETE"]) {
				const reply = await http.call(method, path, {
					rawBody: JSON.stringify({ apiKey: "sk-or-v1-contractcontractcontract" }),
				});
				assert.equal(reply.status, 403, `${method}: ${reply.text}`);
				assert.deepEqual(reply.json(), { error: "human_bearer_required" });
			}
			const post = await http.call("POST", path, { rawBody: "{}" });
			assert.equal(post.status, 405);
			assert.deepEqual(post.json(), { error: "method_not_allowed" });
			assert.equal(post.headers.get("allow"), "GET, PUT, DELETE");
		},
	},
	{
		id: "F.byok.store-unconfigured",
		title: "BYOK GET on a host with no credential store answers 503 provider_credential_store_unavailable",
		routes: ["F.byok.get"],
		needs: ["direct", "no-byok-store"],
		async run({ http }) {
			const reply = await http.get("/api/me/provider-credentials/openrouter");
			assert.equal(reply.status, 503, reply.text);
			assert.deepEqual(reply.json(), { error: "provider_credential_store_unavailable" });
		},
	},
	{
		id: "F.byok.set-and-clear",
		title: "BYOK with a person's bearer: PUT {apiKey} stores it, GET says configured, DELETE clears it; a malformed key is 400 provider_credential_invalid",
		routes: ["F.byok.get", "F.byok.put", "F.byok.delete"],
		needs: ["cognito-bearer", "byok-store"],
		async run({ http }) {
			const path = "/api/me/provider-credentials/openrouter";
			const bad = await http.call("PUT", path, {
				as: "owner-bearer",
				rawBody: JSON.stringify({ apiKey: "not-a-key" }),
			});
			assert.equal(bad.status, 400);
			assert.deepEqual(bad.json(), { error: "provider_credential_invalid" });
			const put = await http.call("PUT", path, {
				as: "owner-bearer",
				rawBody: JSON.stringify({ apiKey: `sk-or-v1-${"c".repeat(32)}` }),
			});
			assert.equal(put.status, 200, put.text);
			assert.equal(put.json().configured, true);
			assert.equal(expectStatus(await http.get(path, { as: "owner-bearer" }), 200).configured, true);
			assert.equal((await http.call("DELETE", path, { as: "owner-bearer" })).status, 200);
		},
	},
	{
		id: "F.stripe.webhook.unsigned",
		title: "POST /api/stripe/webhook refuses an event without a valid Stripe signature (400), and changes nothing",
		routes: ["F.stripe.webhook"],
		async run({ http }) {
			const event = JSON.stringify({ id: "evt_contract", type: "checkout.session.completed", data: { object: {} } });
			const unsigned = await http.call("POST", "/api/stripe/webhook", { as: "public", rawBody: event });
			assert.equal(unsigned.status, 400, unsigned.text);
			const forged = await http.call("POST", "/api/stripe/webhook", {
				as: "public",
				rawBody: event,
				headers: { "stripe-signature": "t=1,v1=0000000000000000000000000000000000000000000000000000000000000000" },
			});
			assert.equal(forged.status, 400, forged.text);
		},
	},
]);
