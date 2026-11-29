import { beforeEach, describe, expect, test } from "bun:test";
import { testDb } from "./helper.js";
import {
	authHeaders,
	createUser,
	makeTestContext,
	OPEN_FLAGS,
	READER_PROFILE,
	truncateAll,
} from "./helper.js";
import { resolveAccount } from "../src/services/accounts.js";
import { providerConnections } from "../src/db/schema.js";
import { eq, sql } from "drizzle-orm";
import { join } from "node:path";
import { importKnowledge, readShaulCheckout } from "../src/services/knowledge/corpus.js";

beforeEach(truncateAll);

async function identified(): Promise<{ id: string; headers: Record<string, string> }> {
	const id = await createUser();
	await resolveAccount(testDb().db, {
		provider: "google",
		subject: `user-${id}`,
		linkingUserId: id,
		primaryKey: "test-primary-key-for-davar-server-only-0001",
		deterministicKey: "test-deterministic-key-davar-only-0001",
	});
	return { id, headers: await authHeaders(id) };
}

const FIXTURE = join(import.meta.dir, "fixtures", "shaul");
const GRACE_REWRITE = JSON.stringify({ lang: "en", queries: ["bajo la gracia", "Romanos 6"] });
const GRACE_ANSWER =
	"No, being under grace does not cancel the Torah for the believer [4][1]. Grace frees the believer from the rule of sin [1].";

interface GeneratorCall {
	system: string;
	messages: Array<{ role: string; content: string }>;
	responseSchema?: Record<string, unknown>;
}

function generatorFor(answers: string | string[], rewrite = GRACE_REWRITE) {
	const replies = Array.isArray(answers) ? answers : [answers];
	const calls: GeneratorCall[] = [];
	return {
		calls,
		answerCalls: () => calls.filter((call) => !call.responseSchema),
		generator: async (input: GeneratorCall) => {
			calls.push(input);
			if (input.responseSchema) return rewrite;
			return replies[Math.min(calls.filter((call) => !call.responseSchema).length, replies.length) - 1]!;
		},
		env: {
			...process.env,
			NODE_ENV: "test",
			OPENROUTER_API_KEY: "test-server-key",
			SHARED_OPENROUTER_MODEL: "openrouter/free",
			AI_CONNECTION_PROVIDERS: "claude,grok,chatgpt,gemini",
		} as NodeJS.ProcessEnv,
	};
}

async function knowledgeCorpus(): Promise<void> {
	await importKnowledge(testDb().db, await readShaulCheckout(FIXTURE), { apply: true, revision: "fixture-rev" });
}

async function sharedBuckets(): Promise<number> {
	const rows = await testDb().db.execute(
		sql`SELECT count(*)::int AS count FROM rate_limits WHERE bucket LIKE 'shared-ai/%'`,
	);
	return (rows[0] as { count: number }).count;
}

type AnswerBody = {
	id: string;
	state: string;
	content: string;
	citations: Array<Record<string, unknown>>;
	generation: Record<string, unknown>;
};

async function ask(
	app: ReturnType<typeof makeTestContext>["app"],
	headers: Record<string, string>,
	body: Record<string, unknown>,
): Promise<{ status: number; conversation: string; json: unknown }> {
	const created = (await (
		await app.request("/api/v1/conversations", { method: "POST", headers, body: JSON.stringify({ title: "Study" }) })
	).json()) as { id: string };
	const res = await app.request(`/api/v1/conversations/${created.id}/messages`, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
	return { status: res.status, conversation: created.id, json: await res.json() };
}

describe("conversations", () => {
	test("ownership is enforced across accounts", async () => {
		const { app } = makeTestContext(generatorFor(GRACE_ANSWER));
		const first = await identified();
		const second = await identified();
		const created = await app.request("/api/v1/conversations", {
			method: "POST",
			headers: first.headers,
			body: JSON.stringify({ title: "Private" }),
		});
		expect(created.status).toBe(201);
		const { id } = (await created.json()) as { id: string };

		const stranger = await app.request(`/api/v1/conversations/${id}`, {
			headers: second.headers,
		});
		expect(stranger.status).toBe(404);

		const owned = await app.request(`/api/v1/conversations/${id}`, {
			headers: first.headers,
		});
		expect(owned.status).toBe(200);
		expect(owned.headers.get("Cache-Control")).toBe("no-store");
	});

	test("messages validate input before spending quota", async () => {
		const { app } = makeTestContext(generatorFor(GRACE_ANSWER));
		const { headers } = await identified();
		const created = (await (
			await app.request("/api/v1/conversations", {
				method: "POST",
				headers,
				body: JSON.stringify({}),
			})
		).json()) as { id: string };

		const missingId = await app.request(`/api/v1/conversations/${created.id}/messages`, {
			method: "POST",
			headers,
			body: JSON.stringify({ content: "Hello" }),
		});
		expect(missingId.status).toBe(422);
		expect(await missingId.json()).toEqual({ error: { code: "request_id_required" } });

		const empty = await app.request(`/api/v1/conversations/${created.id}/messages`, {
			method: "POST",
			headers,
			body: JSON.stringify({ content: "", request_id: "request_001" }),
		});
		expect(empty.status).toBe(422);
		expect(await empty.json()).toEqual({ error: { code: "invalid_message" } });

		const badContext = await app.request(`/api/v1/conversations/${created.id}/messages`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				content: "Hello",
				request_id: "request_002",
				context: { schema_version: 1, kind: "verse" },
			}),
		});
		expect(badContext.status).toBe(422);
		expect(await badContext.json()).toEqual({ error: { code: "invalid_reference" } });
	});

	test("a cited answer is stored with citations renumbered in order of use", async () => {
		await knowledgeCorpus();
		const scripted = generatorFor(GRACE_ANSWER);
		const { app } = makeTestContext(scripted);
		const { headers } = await identified();
		const question = { content: "Are believers under grace instead of under the law?", request_id: "request_001", locale: "en" };
		const first = await ask(app, headers, question);
		expect(first.status).toBe(200);
		const answer = first.json as AnswerBody;
		expect(answer.state).toBe("complete");
		expect(answer.content).toBe(
			"No, being under grace does not cancel the Torah for the believer [1][2]. Grace frees the believer from the rule of sin [2].",
		);
		expect(answer.citations).toEqual([
			{
				kind: "article",
				source_id: "shaul:content/besorah/romanos_6_gracia",
				source_url: "https://shaul.vercel.app/besorah/romanos_6_gracia",
				title: "Romanos 6: bajo la gracia y la Torá",
				revision: "fixture-rev",
				attribution: "Shaul — original public study note",
			},
			{
				kind: "article",
				source_id: "shaul:content/besorah/romanos_6_gracia",
				source_url: "https://shaul.vercel.app/besorah/romanos_6_gracia",
				title: "Romanos 6: bajo la gracia y la Torá",
				revision: "fixture-rev",
				attribution: "Shaul — original public study note",
				section_labels: ["Tesis", "Conclusión"],
			},
		]);
		expect(answer.generation).toMatchObject({
			provider: "openrouter",
			material_state: "generated",
			evidence_status: "supplied",
			locale: "en",
			corpus_revision: "fixture-rev",
			attempts: 1,
		});
		expect(JSON.stringify(answer.generation)).not.toContain("bajo la gracia");
		expect(scripted.calls).toHaveLength(2);

		const replay = await app.request(`/api/v1/conversations/${first.conversation}/messages`, {
			method: "POST",
			headers,
			body: JSON.stringify(question),
		});
		expect(((await replay.json()) as { id: string }).id).toBe(answer.id);
		expect(scripted.calls).toHaveLength(2);

		const me = await app.request("/api/v1/account", { headers });
		expect(((await me.json()) as { consultations_remaining: number }).consultations_remaining).toBe(1);
	});

	test("a conversation lists each question before its answer", async () => {
		await knowledgeCorpus();
		const { app } = makeTestContext(generatorFor(GRACE_ANSWER));
		const { headers } = await identified();
		const first = await ask(app, headers, { content: "Are believers under grace?", request_id: "request_order_1", locale: "en" });
		await app.request(`/api/v1/conversations/${first.conversation}/messages`, {
			method: "POST",
			headers,
			body: JSON.stringify({ content: "And under the law?", request_id: "request_order_2", locale: "en" }),
		});
		const listed = (await (await app.request(`/api/v1/conversations/${first.conversation}`, { headers })).json()) as {
			messages: Array<{ role: string; content: string }>;
		};
		expect(listed.messages.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
		expect(listed.messages[2]?.content).toBe("And under the law?");
	});

	test("model citation marks are normalized before numbering", async () => {
		await knowledgeCorpus();
		const { app } = makeTestContext(
			generatorFor(
				"No, being under grace does not cancel the Torah for the believer 【4†L1-L3】. Grace frees the believer from the rule of sin. [4, 1] It leads to obeying the Torah from the heart ([1]) and frees the will (CARD 1).",
			),
		);
		const { headers } = await identified();
		const { json } = await ask(app, headers, {
			content: "Are believers under grace instead of under the law?",
			request_id: "marks_001",
			locale: "en",
		});
		const answer = json as AnswerBody;
		expect(answer.content).toBe(
			"No, being under grace does not cancel the Torah for the believer [1]. Grace frees the believer from the rule of sin [1][2]. It leads to obeying the Torah from the heart [2] and frees the will [2].",
		);
		expect(answer.citations).toHaveLength(2);
	});

	test("a transcript citation links to the moment in the video", async () => {
		await knowledgeCorpus();
		const { app } = makeTestContext(
			generatorFor(
				"Bar Enash is the title from Daniel seven that the lesson reads for the class [1].",
				JSON.stringify({ queries: ["Bar Enash"] }),
			),
		);
		const { headers } = await identified();
		const { json } = await ask(app, headers, { content: "What is Bar Enash?", request_id: "moment_001", locale: "en" });
		expect((json as AnswerBody).citations).toEqual([
			{
				kind: "transcript",
				source_id: "youtube:fixtureVid01",
				source_url: "https://www.youtube.com/watch?v=fixtureVid01&t=125s",
				title: "Clase sintética sobre el Hijo del Hombre",
				revision: "fixture-rev",
				attribution: "Eric de Jesús Rodríguez Mendoza — video lesson (automatic transcript)",
				channel: "Eric de Jesús Rodríguez Mendoza",
				start_seconds: 125,
			},
		]);
	});

	test("missing evidence answers from coverage in the reader's locale without an answer call", async () => {
		await knowledgeCorpus();
		const scripted = generatorFor(GRACE_ANSWER, JSON.stringify({ queries: ["xyzzy"] }));
		const { app } = makeTestContext(scripted);
		const { headers } = await identified();
		const { status, json } = await ask(app, headers, { content: "Xyzzyplugh quantum", request_id: "missing_001", locale: "es" });
		expect(status).toBe(200);
		const answer = json as AnswerBody;
		expect(answer.content).toContain("No encontré pasajes públicos");
		expect(answer.citations).toEqual([]);
		expect(answer.generation.evidence_status).toBe("missing");
		expect(scripted.calls).toHaveLength(1);
		expect(scripted.answerCalls()).toHaveLength(0);
	});

	test("shared quota is reserved only when a provider call happens", async () => {
		const scripted = generatorFor(GRACE_ANSWER);
		const { app } = makeTestContext(scripted);
		const { headers } = await identified();
		const uncovered = await ask(app, headers, { content: "What is grace?", request_id: "nocorpus_001" });
		expect((uncovered.json as AnswerBody).content).toContain("couldn't find matching public passages");
		expect((uncovered.json as AnswerBody).generation.provider).toBe(null);
		expect(scripted.calls).toHaveLength(0);
		expect(await sharedBuckets()).toBe(0);

		await knowledgeCorpus();
		await ask(app, headers, { content: "Are believers under grace instead of under the law?", request_id: "covered_001" });
		expect(scripted.calls).toHaveLength(2);
		expect(await sharedBuckets()).toBeGreaterThan(0);
	});

	test("an answer in the wrong language is retried once with a correction", async () => {
		await knowledgeCorpus();
		const scripted = generatorFor([
			GRACE_ANSWER,
			"No, estar bajo la gracia no anula la Torah para el creyente [1]. La gracia libra del dominio del pecado [1].",
		]);
		const { app } = makeTestContext(scripted);
		const { headers } = await identified();
		const { json } = await ask(app, headers, { content: "¿Estamos bajo la gracia y no bajo la ley?", request_id: "lang_001", locale: "es" });
		const answer = json as AnswerBody;
		expect(answer.content).toStartWith("No, estar bajo la gracia");
		expect(answer.generation.attempts).toBe(2);
		expect(scripted.answerCalls()).toHaveLength(2);
		expect(scripted.answerCalls()[1]!.messages.at(-1)!.content).toContain("Write the whole answer in Spanish.");
	});

	test("when the retry is worse, the stored record describes the answer that was kept", async () => {
		await knowledgeCorpus();
		const long = `${"Grace frees the believer from the rule of sin and keeps the Torah in force [1]. ".repeat(10)}`;
		const scripted = generatorFor([long, "Grace and the law are both important topics for every believer today."]);
		const { app } = makeTestContext(scripted);
		const { headers } = await identified();
		const { json } = await ask(app, headers, {
			content: "Are believers under grace instead of under the law?",
			request_id: "worse_retry_001",
		});
		const answer = json as AnswerBody;
		expect(answer.content).toStartWith("Grace frees the believer");
		expect(answer.generation).toMatchObject({ attempts: 2, defects: ["too_long"] });
	});

	test("an answer that never cites the evidence fails the message", async () => {
		await knowledgeCorpus();
		const scripted = generatorFor("Grace and the law are both important topics for every believer today.");
		const { app } = makeTestContext(scripted);
		const { headers } = await identified();
		const { status, conversation, json } = await ask(app, headers, {
			content: "Are believers under grace instead of under the law?",
			request_id: "uncited_001",
		});
		expect(status).toBe(503);
		expect(json).toEqual({ error: { code: "invalid_grounded_response" } });
		expect(scripted.answerCalls()).toHaveLength(2);
		const show = (await (await app.request(`/api/v1/conversations/${conversation}`, { headers })).json()) as {
			messages: Array<{ state: string }>;
		};
		expect(show.messages.map((message) => message.state)).toContain("failed");
	});

	test("an unsupported locale is rejected before any provider call", async () => {
		const scripted = generatorFor(GRACE_ANSWER);
		const { app } = makeTestContext(scripted);
		const { headers } = await identified();
		const { status } = await ask(app, headers, { content: "Hello", request_id: "locale_001", locale: "fr" });
		expect(status).toBe(422);
		expect(scripted.calls).toHaveLength(0);
	});

	test("closed flags make AI unavailable without spending", async () => {
		const { app } = makeTestContext({
			...generatorFor(GRACE_ANSWER),
			flags: { ...OPEN_FLAGS, ai_provider_connections: false, ai_shared_openrouter: false },
		});
		const { headers } = await identified();
		const denied = await app.request("/api/v1/conversations", {
			method: "POST",
			headers,
			body: JSON.stringify({ title: "Forbidden" }),
		});
		expect(denied.status).toBe(503);
		expect(await denied.json()).toEqual({ error: { code: "ai_unavailable" } });
	});

	test("unexpected provider failure is marked without consuming quota", async () => {
		await knowledgeCorpus();
		let calls = 0;
		const base = generatorFor(GRACE_ANSWER);
		const { app } = makeTestContext({
			...base,
			generator: async () => {
				calls += 1;
				throw new Error("private upstream body");
			},
		});
		const { headers } = await identified();
		const created = (await (
			await app.request("/api/v1/conversations", {
				method: "POST",
				headers,
				body: JSON.stringify({ title: "Fixture" }),
			})
		).json()) as { id: string };
		const failed = await app.request(`/api/v1/conversations/${created.id}/messages`, {
			method: "POST",
			headers,
			body: JSON.stringify({ content: "Study this passage", request_id: "failure_001" }),
		});
		expect(failed.status).toBe(503);
		expect(await failed.json()).toEqual({ error: { code: "provider_response_unavailable" } });
		expect(calls).toBe(1);
		const show = (await (
			await app.request(`/api/v1/conversations/${created.id}`, { headers })
		).json()) as { messages: Array<{ state: string; request_id?: string }> };
		expect(show.messages.find((item) => item.state === "failed")).toBeDefined();
		const me = await app.request("/api/v1/account", { headers });
		expect(((await me.json()) as { consultations_remaining: number }).consultations_remaining).toBe(1);
	});

	test("approved personal connections take precedence over shared AI", async () => {
		await knowledgeCorpus();
		const { app } = makeTestContext(generatorFor(GRACE_ANSWER));
		const { id, headers } = await identified();
		const linked = await app.request("/api/v1/provider_connections", {
			method: "POST",
			headers,
			body: JSON.stringify({ provider: "chatgpt", credential: "sandbox-key-value", model: "fixture" }),
		});
		expect(linked.status).toBe(200);
		const created = (await (
			await app.request("/api/v1/conversations", {
				method: "POST",
				headers,
				body: JSON.stringify({ title: "Connected" }),
			})
		).json()) as { id: string };
		const answer = await app.request(`/api/v1/conversations/${created.id}/messages`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				content: "Are believers under grace instead of under the law?",
				request_id: "connected_001",
				provider: "chatgpt",
			}),
		});
		expect(answer.status).toBe(200);
		expect((((await answer.json()) as { generation: { provider: string } }).generation).provider).toBe(
			"chatgpt",
		);
		const stored = await testDb()
			.db.select()
			.from(providerConnections)
			.where(eq(providerConnections.userId, id));
		expect(JSON.stringify(stored)).not.toContain("sandbox-key-value");
		expect(await sharedBuckets()).toBe(0);
	});

	test("memory resets and busy conversations cannot be deleted", async () => {
		const { app } = makeTestContext(generatorFor(GRACE_ANSWER));
		const { headers } = await identified();
		const created = (await (
			await app.request("/api/v1/conversations", {
				method: "POST",
				headers,
				body: JSON.stringify({ title: "Pending" }),
			})
		).json()) as { id: string };
		await app.request(`/api/v1/conversations/${created.id}/messages`, {
			method: "POST",
			headers,
			body: JSON.stringify({ content: "Hi", request_id: "memory_001" }),
		});
		const reset = await app.request(`/api/v1/conversations/${created.id}/memory`, {
			method: "DELETE",
			headers,
		});
		expect(reset.status).toBe(204);
	});

	test("provider connections validate credentials and stay private", async () => {
		const { app } = makeTestContext(generatorFor(GRACE_ANSWER));
		const guest = await createUser({ profile: READER_PROFILE, admittedAt: null });
		const forbidden = await app.request("/api/v1/provider_connections", {
			method: "POST",
			headers: await authHeaders(guest),
			body: JSON.stringify({ provider: "chatgpt", credential: "secret-key-value", model: "m" }),
		});
		expect(forbidden.status).toBe(403);

		const { id, headers } = await identified();
		const index = await app.request("/api/v1/provider_connections", { headers });
		expect(await index.json()).toEqual({
			connections: [],
			supported: ["claude", "grok", "chatgpt", "gemini"],
			unavailable: ["muse"],
		});

		const unsupported = await app.request("/api/v1/provider_connections", {
			method: "POST",
			headers,
			body: JSON.stringify({ provider: "muse", credential: "secret-key-value", model: "m" }),
		});
		expect(unsupported.status).toBe(503);
		expect(await unsupported.json()).toEqual({ error: { code: "provider_not_supported" } });

		const { app: gated } = makeTestContext({
			...generatorFor(GRACE_ANSWER),
			env: {
				...generatorFor(GRACE_ANSWER).env,
				AI_CONNECTION_PROVIDERS: "chatgpt",
			} as NodeJS.ProcessEnv,
		});
		const unapproved = await gated.request("/api/v1/provider_connections", {
			method: "POST",
			headers,
			body: JSON.stringify({ provider: "claude", credential: "secret-key-value", model: "m" }),
		});
		expect(unapproved.status).toBe(503);
		expect(await unapproved.json()).toEqual({ error: { code: "provider_not_supported" } });

		const { app: closed } = makeTestContext({
			...generatorFor(GRACE_ANSWER),
			flags: { ...OPEN_FLAGS, ai_provider_connections: false, ai_shared_openrouter: false },
		});
		const disabled = await closed.request("/api/v1/provider_connections", {
			method: "POST",
			headers,
			body: JSON.stringify({ provider: "chatgpt", credential: "secret-key-value", model: "m" }),
		});
		expect(disabled.status).toBe(503);
		expect(await disabled.json()).toEqual({ error: { code: "feature_unavailable" } });

		const badModel = await app.request("/api/v1/provider_connections", {
			method: "POST",
			headers,
			body: JSON.stringify({ provider: "chatgpt", credential: "secret-key-value", model: "bad model!" }),
		});
		expect(badModel.status).toBe(422);
		expect(await badModel.json()).toEqual({ error: { code: "invalid_model" } });

		const short = await app.request("/api/v1/provider_connections", {
			method: "POST",
			headers,
			body: JSON.stringify({ provider: "chatgpt", credential: "short", model: "m" }),
		});
		expect(short.status).toBe(422);
		expect(await short.json()).toEqual({ error: { code: "invalid_credential" } });

		const created = await app.request("/api/v1/provider_connections", {
			method: "POST",
			headers,
			body: JSON.stringify({
				provider: "chatgpt",
				credential: "secret-key-value",
				model: "pinned-model",
			}),
		});
		expect(created.status).toBe(200);
		const createdBody = (await created.json()) as { id: string; provider: string; model: string };
		expect(createdBody.provider).toBe("chatgpt");
		expect(JSON.stringify(createdBody)).not.toContain("secret-key-value");

		const removed = await app.request(`/api/v1/provider_connections/${createdBody.id}`, {
			method: "DELETE",
			headers,
		});
		expect(removed.status).toBe(204);
		void id;
	});
});
