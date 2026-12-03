import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { eq, inArray, not, sql } from "drizzle-orm";
import type { DatabaseOrTx } from "../../db/client.js";
import { knowledgeCorpora, knowledgeDocuments } from "../../db/schema.js";

type Brand<T, B extends string> = T & { readonly __brand: B };

export type ArticleSourceId = Brand<string, "ArticleSourceId">;
export type TranscriptSourceId = Brand<string, "TranscriptSourceId">;
export type SourceId = ArticleSourceId | TranscriptSourceId;
export type CorpusDigest = Brand<string, "CorpusDigest">;

export const CHANNELS = {
	ericdejes: {
		name: "Eric de Jesús Rodríguez Mendoza",
		attribution: "Eric de Jesús Rodríguez Mendoza — video lesson (automatic transcript)",
	},
	somoselcuerpodelmesias: {
		name: "Somos El Cuerpo del Mesías",
		attribution: "Somos El Cuerpo del Mesías — video lesson (automatic transcript)",
	},
} as const;
export type Channel = keyof typeof CHANNELS;

export const ARTICLE_ATTRIBUTION = "Shaul — original public study note";
export const ARTICLE_DIRS = ["content/tanaj", "content/besorah", "content/temas"] as const;
const TRANSCRIPTS_DIR = "private/transcripts";
const SHAUL_SITE = "https://shaul.vercel.app/";
const YOUTUBE_WATCH = "https://www.youtube.com/watch?v=";
const CORPUS_FORMAT = 1;
const INSERT_BATCH = 500;

export type KnowledgeDocument =
	| {
			kind: "article";
			sourceId: ArticleSourceId;
			path: string;
			title: string;
			url: string;
			tags: readonly string[];
			references: readonly string[];
			body: string;
			sha256: string;
	  }
	| {
			kind: "transcript";
			sourceId: TranscriptSourceId;
			path: string;
			title: string;
			url: string;
			channel: Channel;
			body: string;
			sha256: string;
	  };

export interface CorpusSnapshot {
	digest: CorpusDigest;
	documents: readonly KnowledgeDocument[];
}

export type CorpusState = "staged" | "active" | "retired";

export interface CorpusIdentity {
	id: string;
	digest: CorpusDigest;
	revision: string;
}

export type ImportOutcome =
	| { status: "dry_run"; digest: CorpusDigest; articles: number; transcripts: number; existing: CorpusState | null }
	| { status: "already_active"; corpus: CorpusIdentity }
	| { status: "activated" | "reactivated"; corpus: CorpusIdentity; articles: number; transcripts: number; pruned: number };

function sha256(text: string): string {
	return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function splitFrontmatter(path: string, raw: string): { meta: Record<string, unknown>; body: string } {
	const src = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
	const match = src.match(/^---\n([\s\S]*?)\n---\n?/);
	if (!match) throw new Error(`${path}: missing frontmatter`);
	const meta = Bun.YAML.parse(match[1]!);
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new Error(`${path}: frontmatter is not a mapping`);
	return { meta: meta as Record<string, unknown>, body: src.slice(match[0].length) };
}

function strings(value: unknown): string[] {
	if (value == null) return [];
	return (Array.isArray(value) ? value : [value]).map(String);
}

function requiredString(path: string, meta: Record<string, unknown>, key: string): string {
	const value = meta[key];
	if (typeof value !== "string" || !value.trim()) throw new Error(`${path}: frontmatter ${key} is required`);
	return value;
}

function markdownFiles(root: string, dir: string): string[] {
	return [...new Glob("**/*.md").scanSync({ cwd: join(root, dir) })]
		.filter((file) => !file.split("/").pop()!.startsWith("_folder"))
		.map((file) => join(dir, file))
		.sort();
}

function readArticle(path: string, src: string): KnowledgeDocument | null {
	const { meta, body } = splitFrontmatter(path, src);
	const tags = strings(meta.tags);
	if (meta.draft === true || meta.draft === "true" || meta.publish === false || meta.publish === "false") return null;
	if (tags.includes("guia") && tags.includes("agente")) return null;
	const slug = path.replace(/\.md$/, "");
	return {
		kind: "article",
		sourceId: `shaul:${slug}` as ArticleSourceId,
		path,
		title: requiredString(path, meta, "title"),
		url: SHAUL_SITE + slug.replace(/^content\//, ""),
		tags,
		references: strings(meta.references),
		body,
		sha256: sha256(src),
	};
}

function readTranscript(path: string, channel: Channel, src: string): KnowledgeDocument {
	const { meta, body } = splitFrontmatter(path, src);
	const videoId = requiredString(path, meta, "video_id");
	const source = requiredString(path, meta, "source");
	if (source !== YOUTUBE_WATCH + videoId) throw new Error(`${path}: source ${source} does not match video_id ${videoId}`);
	if (meta.channel !== CHANNELS[channel].name) {
		throw new Error(`${path}: channel ${String(meta.channel)} does not match directory ${channel}`);
	}
	return {
		kind: "transcript",
		sourceId: `youtube:${videoId}` as TranscriptSourceId,
		path,
		title: requiredString(path, meta, "title"),
		url: source,
		channel,
		body: body
			.split("\n")
			.filter((line) => /^\[\d\d:\d\d:\d\d\]/.test(line))
			.join("\n"),
		sha256: sha256(src),
	};
}

function isChannel(name: string): name is Channel {
	return Object.hasOwn(CHANNELS, name);
}

export async function readShaulCheckout(root: string): Promise<CorpusSnapshot> {
	const documents: KnowledgeDocument[] = [];
	for (const dir of ARTICLE_DIRS) {
		for (const path of markdownFiles(root, dir)) {
			const article = readArticle(path, await Bun.file(join(root, path)).text());
			if (article) documents.push(article);
		}
	}
	const transcriptsRoot = join(root, TRANSCRIPTS_DIR);
	const channelDirs = readdirSync(transcriptsRoot).filter((entry) => statSync(join(transcriptsRoot, entry)).isDirectory());
	for (const entry of channelDirs) {
		if (!isChannel(entry)) throw new Error(`${TRANSCRIPTS_DIR}/${entry}: unknown channel directory, add it to CHANNELS`);
	}
	for (const channel of Object.keys(CHANNELS) as Channel[]) {
		if (!channelDirs.includes(channel)) throw new Error(`${TRANSCRIPTS_DIR}/${channel}: channel directory is missing`);
		for (const path of markdownFiles(root, join(TRANSCRIPTS_DIR, channel))) {
			documents.push(readTranscript(path, channel, await Bun.file(join(root, path)).text()));
		}
	}
	const seen = new Set<string>();
	for (const document of documents) {
		if (seen.has(document.sourceId)) throw new Error(`${document.path}: duplicate source id ${document.sourceId}`);
		seen.add(document.sourceId);
	}
	const pairs = documents.map((document) => `${document.path}\t${document.sha256}`).sort();
	return { digest: sha256([`format ${CORPUS_FORMAT}`, ...pairs].join("\n")) as CorpusDigest, documents };
}

function counts(documents: readonly KnowledgeDocument[]): { articles: number; transcripts: number } {
	const articles = documents.filter((document) => document.kind === "article").length;
	return { articles, transcripts: documents.length - articles };
}

function identity(row: { id: string; digest: string; revision: string }): CorpusIdentity {
	return { id: row.id, digest: row.digest as CorpusDigest, revision: row.revision };
}

export async function importKnowledge(
	db: DatabaseOrTx,
	snapshot: CorpusSnapshot,
	options: { apply: boolean; revision: string },
): Promise<ImportOutcome> {
	const { articles, transcripts } = counts(snapshot.documents);
	if (!options.apply) {
		const [stored] = await db.select().from(knowledgeCorpora).where(eq(knowledgeCorpora.digest, snapshot.digest));
		return { status: "dry_run", digest: snapshot.digest, articles, transcripts, existing: stored?.state ?? null };
	}
	return db.transaction(async (tx) => {
		await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('knowledge-import'))`);
		const [existing] = await tx.select().from(knowledgeCorpora).where(eq(knowledgeCorpora.digest, snapshot.digest));
		if (existing?.state === "active") return { status: "already_active", corpus: identity(existing) };
		const target =
			existing ??
			(
				await tx
					.insert(knowledgeCorpora)
					.values({ digest: snapshot.digest, revision: options.revision, state: "staged", articles, transcripts })
					.returning()
			)[0]!;
		if (!existing) {
			for (let start = 0; start < snapshot.documents.length; start += INSERT_BATCH) {
				await tx.insert(knowledgeDocuments).values(
					snapshot.documents.slice(start, start + INSERT_BATCH).map((document) => ({
						corpusId: target.id,
						sourceId: document.sourceId,
						kind: document.kind,
						path: document.path,
						title: document.title,
						url: document.url,
						channel: document.kind === "transcript" ? document.channel : null,
						tags: document.kind === "article" ? [...document.tags] : [],
						references: document.kind === "article" ? [...document.references] : [],
						body: document.body,
						sha256: document.sha256,
					})),
				);
			}
		}
		const retired = await tx
			.update(knowledgeCorpora)
			.set({ state: "retired" })
			.where(eq(knowledgeCorpora.state, "active"))
			.returning({ id: knowledgeCorpora.id });
		const activated = await tx
			.update(knowledgeCorpora)
			.set({ state: "active", activatedAt: sql`now()` })
			.where(eq(knowledgeCorpora.id, target.id))
			.returning({ id: knowledgeCorpora.id });
		if (activated.length !== 1) throw new Error(`corpus ${snapshot.digest} vanished during import`);
		const keep = [target.id, ...retired.map((row) => row.id)];
		const pruned = await tx
			.delete(knowledgeCorpora)
			.where(not(inArray(knowledgeCorpora.id, keep)))
			.returning({ id: knowledgeCorpora.id });
		return {
			status: existing ? "reactivated" : "activated",
			corpus: identity(target),
			articles,
			transcripts,
			pruned: pruned.length,
		};
	});
}

export async function activeCorpus(db: DatabaseOrTx): Promise<CorpusIdentity | null> {
	const [row] = await db
		.select({ id: knowledgeCorpora.id, digest: knowledgeCorpora.digest, revision: knowledgeCorpora.revision })
		.from(knowledgeCorpora)
		.where(eq(knowledgeCorpora.state, "active"));
	return row ? identity(row) : null;
}

export async function corpusDocuments(db: DatabaseOrTx, corpus: CorpusIdentity): Promise<KnowledgeDocument[]> {
	const rows = await db
		.select()
		.from(knowledgeDocuments)
		.where(eq(knowledgeDocuments.corpusId, corpus.id));
	return rows.map((row): KnowledgeDocument => {
		if (row.kind === "article") {
			return {
				kind: "article",
				sourceId: row.sourceId as ArticleSourceId,
				path: row.path,
				title: row.title,
				url: row.url,
				tags: row.tags,
				references: row.references,
				body: row.body,
				sha256: row.sha256,
			};
		}
		if (!row.channel || !isChannel(row.channel)) throw new Error(`${row.path}: unknown channel ${row.channel}`);
		return {
			kind: "transcript",
			sourceId: row.sourceId as TranscriptSourceId,
			path: row.path,
			title: row.title,
			url: row.url,
			channel: row.channel,
			body: row.body,
			sha256: row.sha256,
		};
	});
}
