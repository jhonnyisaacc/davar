import { and, desc, eq, sql } from "drizzle-orm";
import type { DatabaseOrTx } from "../db/client.js";
import {
	conversations,
	messages,
	providerConnections,
	users,
} from "../db/schema.js";
import { DomainError } from "../lib/errors.js";
import { validateCommentaryContext, type CommentaryContextInput } from "./context.js";
import { dec, decJson, decryptionRing, enc, encJson, type PreviousKeys } from "./fields.js";
import { answer, simulatedAnswer, type ChatTurn, type Complete } from "./commentaryAnswer.js";
import { knowledgeIndex } from "./knowledge/index.js";
import { evaluateFlags, type FlagSet } from "./flags.js";
import { generateCompletion } from "./provider.js";
import {
	availableProviders,
	developmentOpenrouter,
	sharedModel,
	sharedOpenrouter,
} from "./provider.js";
import { sandboxEnabled, sandboxGenerate } from "./sandbox.js";
import { reserveShared } from "./capabilities.js";
import {
	answerInputHash,
	answerLocale,
	COMMENTARY_PROMPT_VERSION,
	coverageResponse,
	type AnswerLocale,
} from "./commentaryText.js";

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,100}$/;

export interface AnswerShape {
	id: string;
	role: string;
	content: string;
	context: CommentaryContextInput | null;
	citations: unknown[] | null;
	state: string;
	generation: Record<string, unknown>;
	createdAt: Date;
}

export interface AskDeps {
	env?: NodeJS.ProcessEnv;
	nodeEnv?: string;
	flags?: FlagSet | null;
	http?: import("./oauth.js").ProviderHttp;
	generator?: (input: {
		provider: string;
		credential: string;
		model: string;
		system: string;
		messages: Array<{ role: string; content: string }>;
		responseSchema?: Record<string, unknown>;
	}) => Promise<string>;
}

async function toAnswer(row: {
	id: string;
	role: string;
	content: string | null;
	context: string | null;
	citations: string | null;
	state: string;
	generation: Record<string, unknown>;
	createdAt: Date;
}, keys: readonly string[]): Promise<AnswerShape> {
	return {
		id: row.id,
		role: row.role,
		content: (await dec(row.content, keys)) ?? "",
		context: await decJson<CommentaryContextInput | null>(row.context, keys, null),
		citations: await decJson<unknown[] | null>(row.citations, keys, null),
		state: row.state,
		generation: row.generation ?? {},
		createdAt: row.createdAt,
	};
}

export async function askCommentary(
	db: DatabaseOrTx,
	input: {
		conversationId: string;
		userId: string;
		content: unknown;
		context: unknown;
		requestId: unknown;
		provider?: string | null;
		locale?: AnswerLocale | null;
		knowledgeIndexDir: string;
		primaryKey: string;
	} & PreviousKeys,
	deps: AskDeps = {},
): Promise<AnswerShape> {
	const env = deps.env ?? process.env;
	const keys = decryptionRing(input.primaryKey, input.previousKeys);
	const nodeEnv = deps.nodeEnv ?? env.NODE_ENV ?? "development";
	if (typeof input.requestId !== "string" || !REQUEST_ID_PATTERN.test(input.requestId)) {
		throw new DomainError("request_id_required");
	}
	if (
		typeof input.content !== "string" ||
		input.content.length < 1 ||
		input.content.length > 16000
	) {
		throw new DomainError("invalid_message");
	}
	const context = validateCommentaryContext(
		input.context as Record<string, unknown> | null,
	);
	const flags = await evaluateFlags(input.userId, {
		env,
		http: deps.http,
		flags: deps.flags,
	});
	const sandbox = sandboxEnabled(env, nodeEnv);
	const development = flags.ai_shared_openrouter && developmentOpenrouter(env, nodeEnv);
	const sharedAvailable = flags.ai_shared_openrouter && sharedOpenrouter(env) && !development;
	const simulation = flags.ai_shared_openrouter && sandbox && !development;
	const state: {
		answerId: string;
		sponsored: boolean;
		shared: boolean;
		connection: { provider: string; credential: string | null; model: string } | null;
	} = { answerId: "", sponsored: false, shared: false, connection: null };

	await db.transaction(async (tx) => {
		await tx.execute(sql`SELECT id FROM users WHERE id = ${input.userId} FOR UPDATE`);
		const convo = await tx.execute(
			sql`SELECT id FROM conversations WHERE id = ${input.conversationId} AND user_id = ${input.userId} FOR UPDATE`,
		);
		if (!convo[0]) throw new DomainError("not_found", 404);
		const prior = await tx
			.select()
			.from(messages)
			.where(
				and(
					eq(messages.conversationId, input.conversationId),
					eq(messages.requestId, input.requestId as string),
				),
			)
			.limit(1);
		if (prior[0]) {
			state.answerId = prior[0].id;
			return;
		}
		const pending = await tx
			.select({ id: messages.id })
			.from(messages)
			.where(
				and(
					eq(messages.conversationId, input.conversationId),
					eq(messages.role, "assistant"),
					eq(messages.state, "pending"),
				),
			)
			.limit(1);
		if (pending[0]) throw new DomainError("conversation_busy", 409);
		const approved =
			flags.ai_provider_connections && !development ? availableProviders(env) : [];
		const owned = await tx
			.select()
			.from(providerConnections)
			.where(eq(providerConnections.userId, input.userId));
		const match = input.provider
			? owned.find((row) => row.provider === input.provider && approved.includes(row.provider))
			: owned.find((row) => approved.includes(row.provider));
		state.connection = match
			? {
					provider: match.provider,
					credential: await dec(match.credential, keys),
					model: match.model,
				}
			: null;
		const connection = state.connection;
		const shared = sharedAvailable && !connection;
		state.shared = shared;
		if (!connection && !development && !shared && !simulation) {
			throw new DomainError("ai_unavailable", 503);
		}
		const sponsored = simulation && !connection;
		state.sponsored = sponsored;
		if (sponsored) {
			const owner = await tx
				.select({ freeConsultations: users.freeConsultations })
				.from(users)
				.where(eq(users.id, input.userId))
				.limit(1);
			if ((owner[0]?.freeConsultations ?? 0) >= 1) {
				throw new DomainError("provider_connection_required", 402);
			}
		}
		await tx.insert(messages).values({
			conversationId: input.conversationId,
			role: "user",
			content: await enc(input.content as string, input.primaryKey),
			context: input.context ? await encJson(input.context, input.primaryKey) : null,
			state: "complete",
			createdAt: sql`clock_timestamp()`,
		});
		const created = await tx
			.insert(messages)
			.values({
				conversationId: input.conversationId,
				role: "assistant",
				content: await enc("Pending", input.primaryKey),
				requestId: input.requestId as string,
				state: "pending",
				generation: { sponsored },
				createdAt: sql`clock_timestamp()`,
			})
			.returning({ id: messages.id });
		const row = created[0];
		if (!row) throw new Error("Message insert failed");
		state.answerId = row.id;
		if (sponsored) {
			await tx.execute(
				sql`UPDATE users SET free_consultations = free_consultations + 1, updated_at = now() WHERE id = ${input.userId}`,
			);
		}
	});

	const answerId = state.answerId;
	const connection = state.connection;
	const sponsored = state.sponsored;
	const shared = state.shared;
	if (answerId) {
		const existing = await db
			.select()
			.from(messages)
			.where(eq(messages.id, answerId))
			.limit(1);
		const row = existing[0];
		if (row && row.state !== "pending") {
			return toAnswer(row, keys);
		}
	}

	try {
		const question = input.content as string;
		const locale = answerLocale(input.locale, question);
		const historyRows = await db
			.select()
			.from(messages)
			.where(and(eq(messages.conversationId, input.conversationId), eq(messages.state, "complete")))
			.orderBy(desc(messages.createdAt), desc(messages.id))
			.limit(20);
		const turns: ChatTurn[] = await Promise.all(
			historyRows.reverse().map(async (message) => ({
				role: message.role === "assistant" ? ("assistant" as const) : ("user" as const),
				content: (await dec(message.content, keys)) ?? "",
			})),
		);
		const history = turns.at(-1)?.role === "user" ? turns.slice(0, -1) : turns;
		let providerId: string;
		let model: string;
		let credential: string;
		if (development) {
			providerId = "openrouter";
			model = env.OPENROUTER_MODEL ?? "";
			credential = env.OPENROUTER_API_KEY ?? "";
		} else if (connection) {
			providerId = connection.provider;
			model = connection.model;
			credential = connection.credential ?? "";
		} else if (simulation) {
			providerId = "chatgpt";
			model = "development-fixture-v1";
			credential = "development-only";
		} else {
			providerId = "openrouter";
			model = sharedModel(env);
			credential = env.OPENROUTER_API_KEY ?? "";
		}
		let calls = 0;
		const complete: Complete = async (call) => {
			calls += 1;
			if (shared && calls === 1) await reserveShared(db, input.userId, env);
			const request = {
				provider: providerId,
				credential,
				model,
				system: call.system,
				messages: call.messages,
				...(call.json ? { responseSchema: { type: "object" } } : {}),
			};
			return (deps.generator ? await deps.generator(request) : await generateCompletion(request)) ?? "";
		};
		const index = await knowledgeIndex(db, input.knowledgeIndexDir);
		const request = { question, locale, reference: (context as CommentaryContextInput | null)?.reference ?? null, history };
		const outcome = simulation
			? await simulatedAnswer(request, index, sandboxGenerate([{ content: question }]))
			: await answer(request, { index, complete });
		if (outcome.kind === "rejected") throw new DomainError("invalid_grounded_response", 503);
		const missing = outcome.kind === "no_evidence";
		const text = missing ? coverageResponse(locale) : outcome.text;
		const citations = missing ? [] : outcome.citations;
		const called = calls > 0 || simulation;
		const updated = await db.transaction(async (tx) => {
			if (missing && sponsored) {
				await tx.execute(sql`SELECT id FROM users WHERE id = ${input.userId} FOR UPDATE`);
			}
			const locked = await tx.execute(
				sql`SELECT state FROM messages WHERE id = ${answerId} FOR UPDATE`,
			);
			const current = locked[0] as { state: string } | undefined;
			if (!current || current.state !== "pending") {
				throw new DomainError("consultation_expired", 409);
			}
			await tx
				.update(messages)
				.set({
					content: await enc(text, input.primaryKey),
					state: "complete",
					citations: await encJson(citations, input.primaryKey),
					generation: {
						provider: called ? providerId : null,
						model: called ? model : null,
						prompt_version: COMMENTARY_PROMPT_VERSION,
						input_hash: missing ? null : await answerInputHash(outcome.trace.prompt.system, outcome.trace.prompt.messages),
						material_state: "generated",
						development_simulation: simulation,
						evidence_status: missing ? "missing" : "supplied",
						locale,
						corpus_revision: index?.revision ?? null,
						...(missing
							? {}
							: {
									question_kind: outcome.trace.questionKind,
									attempts: outcome.trace.attempts.length,
									defects: (outcome.trace.chosen ?? outcome.trace.attempts.at(-1))?.defects ?? [],
									evidence: outcome.trace.evidence,
								}),
					},
					updatedAt: new Date(),
				})
				.where(eq(messages.id, answerId));
			const recent = await tx
				.select()
				.from(messages)
				.where(and(eq(messages.conversationId, input.conversationId), eq(messages.state, "complete")))
				.orderBy(desc(messages.createdAt), desc(messages.id))
				.limit(6);
			const summary = (
				await Promise.all(
					recent.reverse().map(async (message) => {
						const content = (await dec(message.content, keys)) ?? "";
						return `${message.role}: ${content.slice(0, 600)}`;
					}),
				)
			).join("\n");
			await tx
				.update(conversations)
				.set({ memory: await enc(summary, input.primaryKey), updatedAt: new Date() })
				.where(eq(conversations.id, input.conversationId));
			if (missing && sponsored) {
				await tx.execute(
					sql`UPDATE users SET free_consultations = free_consultations - 1, updated_at = now() WHERE id = ${input.userId}`,
				);
			}
			const rows = await tx.select().from(messages).where(eq(messages.id, answerId)).limit(1);
			return rows[0];
		});
		if (!updated) throw new Error("Answer update failed");
		return toAnswer(updated, keys);
	} catch (error) {
		await db.transaction(async (tx) => {
			await tx.execute(sql`SELECT id FROM users WHERE id = ${input.userId} FOR UPDATE`);
			const locked = await tx.execute(
				sql`SELECT state FROM messages WHERE id = ${answerId} FOR UPDATE`,
			);
			const current = locked[0] as { state: string } | undefined;
			if (current && current.state === "pending") {
				await tx
					.update(messages)
					.set({
						state: "failed",
						content: await enc("Response unavailable. Please try again.", input.primaryKey),
						updatedAt: new Date(),
					})
					.where(eq(messages.id, answerId));
				if (sponsored) {
					await tx.execute(
						sql`UPDATE users SET free_consultations = free_consultations - 1, updated_at = now() WHERE id = ${input.userId}`,
					);
				}
			}
		});
		if (error instanceof DomainError) throw error;
		console.error(`Commentary generation failed: ${(error as Error).constructor.name}`);
		throw new DomainError("provider_response_unavailable", 503);
	}
}
