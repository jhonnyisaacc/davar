import { eq } from "drizzle-orm";
import type { DatabaseOrTx } from "../db/client.js";
import { providerConnections } from "../db/schema.js";
import { DomainError } from "../lib/errors.js";
import { checkRateLimit, rateLimitAvailable } from "./rateLimit.js";
import { evaluateFlags, type FlagSet, type FlagsDeps } from "./flags.js";
import {
	availableProviders,
	developmentOpenrouter,
	sharedModel,
	sharedOpenrouter,
} from "./provider.js";
import { sandboxEnabled } from "./sandbox.js";

export interface Capabilities {
	flags: FlagSet;
	ai: { available: boolean; shared_openrouter: boolean; providers: string[] };
}

export interface CapabilitiesDeps extends FlagsDeps {
	sandbox?: boolean;
}

export function dailySharedLimit(env: NodeJS.ProcessEnv = process.env): number {
	const parsed = Number(env.SHARED_AI_DAILY_LIMIT ?? "50");
	if (!Number.isFinite(parsed)) return 50;
	return Math.min(1000, Math.max(1, Math.floor(parsed)));
}

export function userDailySharedLimit(env: NodeJS.ProcessEnv = process.env): number {
	const parsed = Number(env.SHARED_AI_USER_DAILY_LIMIT ?? "20");
	if (!Number.isFinite(parsed)) return 20;
	return Math.min(200, Math.max(1, Math.floor(parsed)));
}

type SharedBucket = { bucket: string; limit: number; period: number };

function sharedBuckets(userId: string | null, env: NodeJS.ProcessEnv): SharedBucket[] {
	const global = [
		{ bucket: "shared-ai/minute", limit: 20, period: 60 },
		{ bucket: "shared-ai/day", limit: dailySharedLimit(env), period: 86400 },
	];
	if (!userId) return global;
	return [
		{ bucket: `shared-ai/user/${userId}`, limit: 3, period: 60 },
		{ bucket: `shared-ai/user-day/${userId}`, limit: userDailySharedLimit(env), period: 86400 },
		...global,
	];
}

export async function sharedAvailable(
	db: DatabaseOrTx,
	env: NodeJS.ProcessEnv = process.env,
	userId: string | null = null,
): Promise<boolean> {
	for (const { bucket, limit, period } of sharedBuckets(userId, env)) {
		if (!(await rateLimitAvailable(db, bucket, limit, period))) return false;
	}
	return true;
}

export async function productCapabilities(
	db: DatabaseOrTx,
	input: {
		userId?: string | null;
		env?: NodeJS.ProcessEnv;
		nodeEnv?: string;
		flags?: FlagSet | null;
		http?: CapabilitiesDeps["http"];
	},
): Promise<Capabilities> {
	const env = input.env ?? process.env;
	const flags = await evaluateFlags(input.userId ?? null, {
		env,
		http: input.http,
		flags: input.flags,
	});
	const providers = flags.ai_provider_connections ? availableProviders(env) : [];
	const shared =
		flags.ai_shared_openrouter && sharedOpenrouter(env) && (await sharedAvailable(db, env, input.userId ?? null));
	const sandbox = sandboxEnabled(env, input.nodeEnv ?? env.NODE_ENV ?? "development");
	const development =
		flags.ai_shared_openrouter && (developmentOpenrouter(env, input.nodeEnv ?? env.NODE_ENV ?? "development") || sandbox);
	let connected = false;
	if (input.userId && providers.length > 0) {
		const owned = await db
			.select({ provider: providerConnections.provider })
			.from(providerConnections)
			.where(eq(providerConnections.userId, input.userId));
		connected = owned.some((row) => providers.includes(row.provider));
	}
	return {
		flags,
		ai: {
			available: Boolean(shared || development || connected),
			shared_openrouter: Boolean(shared || development),
			providers,
		},
	};
}

export async function reserveShared(
	db: DatabaseOrTx,
	userId: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	if (!(await sharedAvailable(db, env, userId))) throw new DomainError("rate_limited", 429);
	for (const { bucket, limit, period } of sharedBuckets(userId, env)) {
		await checkRateLimit(db, bucket, limit, period);
	}
}
