import { beforeEach, describe, expect, test } from "bun:test";
import { createUser, testDb, truncateAll } from "./helper.js";
import { reserveShared, sharedAvailable } from "../src/services/capabilities.js";
import { generateCompletion, sharedModel, sharedOpenrouter } from "../src/services/provider.js";
import type { ProviderHttp } from "../src/services/oauth.js";

beforeEach(truncateAll);

function recordingHttp(): { http: ProviderHttp; bodies: Array<Record<string, unknown>> } {
	const bodies: Array<Record<string, unknown>> = [];
	const http: ProviderHttp = {
		async json(_url, options) {
			bodies.push(options?.body as Record<string, unknown>);
			return { choices: [{ message: { content: "ok" } }] };
		},
	};
	return { http, bodies };
}

async function complete(model: string, http: ProviderHttp): Promise<string> {
	return generateCompletion({
		provider: "openrouter",
		credential: "server-key",
		model,
		system: "system",
		messages: [{ role: "user", content: "question" }],
		http,
	});
}

describe("shared OpenRouter model", () => {
	test("defaults to gpt-oss-120b and enables shared answers with a server key", () => {
		expect(sharedModel({})).toBe("openai/gpt-oss-120b");
		expect(sharedOpenrouter({ OPENROUTER_API_KEY: "server-key" })).toBe(true);
		expect(sharedOpenrouter({})).toBe(false);
	});

	test("free and sponsored models are accepted, other paid models are refused", async () => {
		expect(sharedOpenrouter({ OPENROUTER_API_KEY: "k", SHARED_OPENROUTER_MODEL: "openrouter/free" })).toBe(true);
		expect(sharedOpenrouter({ OPENROUTER_API_KEY: "k", SHARED_OPENROUTER_MODEL: "anthropic/claude-opus-5.5" })).toBe(false);
		const { http } = recordingHttp();
		await expect(complete("anthropic/claude-opus-5.5", http)).rejects.toMatchObject({
			code: "provider_not_supported",
			status: 503,
		});
	});

	test("a sponsored request caps price and asks for low reasoning", async () => {
		const { http, bodies } = recordingHttp();
		expect(await complete("openai/gpt-oss-120b", http)).toBe("ok");
		expect(bodies[0]).toMatchObject({
			model: "openai/gpt-oss-120b",
			max_tokens: 2000,
			provider: { max_price: { prompt: 0.2, completion: 1 } },
			reasoning: { effort: "low", exclude: true },
		});
	});

	test("a free request still refuses any paid route", async () => {
		const { http, bodies } = recordingHttp();
		await complete("openrouter/free", http);
		expect(bodies[0]).toMatchObject({ provider: { max_price: { prompt: 0, completion: 0 } } });
		expect(bodies[0]?.reasoning).toBeUndefined();
	});

	test("each user has a daily limit of shared answers", async () => {
		const env = { SHARED_AI_USER_DAILY_LIMIT: "2", SHARED_AI_DAILY_LIMIT: "1000" } as NodeJS.ProcessEnv;
		const first = await createUser();
		const second = await createUser();
		const { db } = testDb();
		await reserveShared(db, first, env);
		await reserveShared(db, first, env);
		await expect(reserveShared(db, first, env)).rejects.toMatchObject({ status: 429 });
		expect(await sharedAvailable(db, env, first)).toBe(false);
		expect(await sharedAvailable(db, env, second)).toBe(true);
		await reserveShared(db, second, env);
	});

	test("a reader refused by the global limit keeps their own daily answers", async () => {
		const reader = await createUser();
		const { db } = testDb();
		const crowded = { SHARED_AI_USER_DAILY_LIMIT: "1", SHARED_AI_DAILY_LIMIT: "1" } as NodeJS.ProcessEnv;
		await reserveShared(db, await createUser(), crowded);
		await expect(reserveShared(db, reader, crowded)).rejects.toMatchObject({ status: 429 });
		const quiet = { SHARED_AI_USER_DAILY_LIMIT: "1", SHARED_AI_DAILY_LIMIT: "1000" } as NodeJS.ProcessEnv;
		await reserveShared(db, reader, quiet);
	});
});
