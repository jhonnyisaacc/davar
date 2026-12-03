import { DomainError } from "../lib/errors.js";
import type { ProviderHttp } from "./oauth.js";
import { fetchHttp } from "./oauth.js";

const SUPPORTED = new Set(["claude", "grok", "chatgpt", "gemini"]);

export function providerSupported(provider: string): boolean {
	return SUPPORTED.has(provider);
}

export function availableProviders(env: NodeJS.ProcessEnv = process.env): string[] {
	const raw = env.AI_CONNECTION_PROVIDERS ?? "";
	const seen = new Set<string>();
	for (const part of raw.split(",")) {
		const provider = part.trim();
		if (provider && providerSupported(provider) && !seen.has(provider)) {
			seen.add(provider);
		}
	}
	return [...seen];
}

export type OpenrouterTier = "free" | "sponsored";

const SPONSORED_MODELS: ReadonlySet<string> = new Set(["openai/gpt-oss-120b"]);

const OPENROUTER_MAX_PRICE: Record<OpenrouterTier, { prompt: number; completion: number }> = {
	free: { prompt: 0, completion: 0 },
	sponsored: { prompt: 0.2, completion: 1 },
};

export function openrouterTier(model: string): OpenrouterTier | null {
	if (model === "openrouter/free" || /^[A-Za-z0-9._/-]+:free$/.test(model)) return "free";
	return SPONSORED_MODELS.has(model) ? "sponsored" : null;
}

export function sharedModel(env: NodeJS.ProcessEnv = process.env): string {
	return env.SHARED_OPENROUTER_MODEL ?? "openai/gpt-oss-120b";
}

export function sharedOpenrouter(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return Boolean(env.OPENROUTER_API_KEY) && openrouterTier(sharedModel(env)) !== null;
}

export function developmentOpenrouter(
	env: NodeJS.ProcessEnv = process.env,
	nodeEnv: string = env.NODE_ENV ?? "development",
): boolean {
	const key = env.OPENROUTER_API_KEY ?? "";
	return (
		nodeEnv === "development" &&
		key.trim().length > 0 &&
		openrouterTier(env.OPENROUTER_MODEL ?? "") !== null
	);
}

export interface GenerateInput {
	provider: string;
	credential: string;
	model: string;
	system: string;
	messages: Array<{ role: string; content: string }>;
	responseSchema?: Record<string, unknown>;
	http?: ProviderHttp;
}

export async function generateCompletion(input: GenerateInput): Promise<string> {
	const tier = input.provider === "openrouter" ? openrouterTier(input.model) : null;
	if (!providerSupported(input.provider) && !tier) {
		throw new DomainError("provider_not_supported", 503);
	}
	const http = input.http ?? fetchHttp;
	try {
		if (input.provider === "claude") {
			const result = (await http.json("https://api.anthropic.com/v1/messages", {
				method: "post",
				headers: {
					"x-api-key": input.credential,
					"anthropic-version": "2023-06-01",
				},
				body: {
					model: input.model,
					max_tokens: 2000,
					system: input.system,
					messages: input.messages,
				},
			})) as { content: Array<{ type: string; text: string }> };
			return result.content
				.filter((item) => item.type === "text")
				.map((item) => item.text)
				.join("\n");
		}
		if (input.provider === "gemini") {
			const result = (await http.json(
				`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(input.model)}:generateContent`,
				{
					method: "post",
					headers: { "x-goog-api-key": input.credential },
					body: {
						systemInstruction: { parts: [{ text: input.system }] },
						contents: input.messages.map((message) => ({
							role: message.role === "assistant" ? "model" : "user",
							parts: [{ text: message.content }],
						})),
					},
				},
			)) as { candidates: Array<{ content: { parts: Array<{ text: string }> } }> };
			const candidate = result.candidates[0];
			if (!candidate) throw new DomainError("invalid_provider_response", 503);
			return candidate.content.parts.map((part) => part.text).join("\n");
		}
		const base =
			input.provider === "grok"
				? "https://api.x.ai/v1"
				: input.provider === "openrouter"
					? "https://openrouter.ai/api/v1"
					: "https://api.openai.com/v1";
		const body: Record<string, unknown> = {
			model: input.model,
			messages: [{ role: "system", content: input.system }, ...input.messages],
		};
		if (tier) {
			body.max_tokens = 2000;
			body.provider = { max_price: OPENROUTER_MAX_PRICE[tier] };
			if (tier === "sponsored") body.reasoning = { effort: "low", exclude: true };
		}
		if (input.provider === "openrouter" && input.responseSchema) {
			body.response_format = { type: "json_object" };
		}
		const result = (await http.json(`${base}/chat/completions`, {
			method: "post",
			headers: { Authorization: `Bearer ${input.credential}` },
			body,
		})) as { choices: Array<{ message: { content: string } }> };
		const choice = result.choices[0];
		if (!choice) throw new DomainError("invalid_provider_response", 503);
		return choice.message.content;
	} catch (error) {
		if (error instanceof DomainError) throw error;
		throw new DomainError("invalid_provider_response", 503);
	}
}
