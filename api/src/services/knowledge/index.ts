import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseOrTx } from "../../db/client.js";
import { repoRoot, type CommentaryReference } from "../context.js";
import {
	activeCorpus,
	ARTICLE_ATTRIBUTION,
	CHANNELS,
	corpusDocuments,
	type ArticleSourceId,
	type Channel,
	type CorpusDigest,
	type CorpusSnapshot,
	type KnowledgeDocument,
	type TranscriptSourceId,
} from "./corpus.js";

export const INDEX_FORMAT = 1;

export const RETRIEVAL = {
	columnWeights: { title: 6, heading: 3, tags: 4, text: 1 },
	articleWindow: { words: 350, overlap: 60 },
	transcriptWindow: { words: 300, overlap: 50 },
	articleBoost: 1.6,
	repeatHitBonus: 0.3,
	perQueryLimit: 60,
	perSource: 2,
	passages: 8,
	cardArticles: 3,
	passagesAfterCards: 6,
	card: { thesisWords: 140, conclusionWords: 110, pendingWords: 60 },
} as const;

export type SourceRef =
	| {
			kind: "article";
			sourceId: ArticleSourceId;
			title: string;
			url: string;
			attribution: string;
			section: string | null;
	  }
	| {
			kind: "transcript";
			sourceId: TranscriptSourceId;
			title: string;
			url: string;
			attribution: string;
			channel: Channel;
			startSeconds: number;
	  };

export interface Passage {
	source: SourceRef;
	text: string;
}

export interface EvidenceItem extends Passage {
	n: number;
	role: "card" | "passage";
}

export interface EvidenceRequest {
	question: string;
	queries: readonly string[];
	reference: CommentaryReference | null;
}

export interface KnowledgeIndex {
	readonly digest: CorpusDigest;
	readonly revision: string;
	passages(queries: readonly string[]): Passage[];
	evidence(request: EvidenceRequest): EvidenceItem[];
}

const SCHEMA = `
CREATE TABLE sources(source_id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, channel TEXT, thesis TEXT, conclusion TEXT, pending TEXT);
CREATE TABLE chunks(id INTEGER PRIMARY KEY, source_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, heading TEXT NOT NULL, tags TEXT NOT NULL, text TEXT NOT NULL, section TEXT, start_seconds INTEGER);
CREATE VIRTUAL TABLE fts USING fts5(title, heading, tags, text, content='chunks', content_rowid='id', tokenize="unicode61 remove_diacritics 2");
`;

function windows(words: readonly string[], size: number, overlap: number): Array<[number, string]> {
	const out: Array<[number, string]> = [];
	for (let i = 0; i < words.length; i += size - overlap) {
		out.push([i, words.slice(i, i + size).join(" ")]);
		if (i + size >= words.length) break;
	}
	return out;
}

function markdownSection(body: string, heading: RegExp): string {
	const lines = body.split("\n");
	const start = lines.findIndex((line) => heading.test(line));
	if (start < 0) return "";
	const end = lines.findIndex((line, i) => i > start && /^#{1,2} /.test(line));
	return lines
		.slice(start + 1, end < 0 ? undefined : end)
		.join("\n")
		.replace(/\s+/g, " ")
		.trim();
}

function clip(text: string, words: number): string {
	return text.split(" ").slice(0, words).join(" ");
}

function writeIndex(db: Database, documents: readonly KnowledgeDocument[]): void {
	const source = db.prepare(
		"INSERT INTO sources(source_id, kind, title, url, channel, thesis, conclusion, pending) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
	);
	const chunk = db.prepare(
		"INSERT INTO chunks(source_id, kind, title, heading, tags, text, section, start_seconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
	);
	const ordered = [...documents].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	for (const document of ordered) {
		if (document.kind === "article") {
			const { card } = RETRIEVAL;
			source.run(
				document.sourceId,
				"article",
				document.title,
				document.url,
				null,
				clip(markdownSection(document.body, /^# Tesis/), card.thesisWords),
				clip(markdownSection(document.body, /^## Conclusión/), card.conclusionWords),
				clip(markdownSection(document.body, /^## Pendiente de verificar/), card.pendingWords),
			);
			const tags = document.tags.join(" ");
			for (const section of document.body.split(/\n(?=## )/)) {
				const heading = section.match(/^##\s+(.*)/)?.[1] ?? "";
				const { words, overlap } = RETRIEVAL.articleWindow;
				for (const [, text] of windows(section.split(/\s+/).filter(Boolean), words, overlap)) {
					chunk.run(document.sourceId, "article", document.title, heading, tags, text, heading || null, null);
				}
			}
			continue;
		}
		source.run(document.sourceId, "transcript", document.title, document.url, document.channel, null, null, null);
		const words: string[] = [];
		const seconds: number[] = [];
		for (const line of document.body.split("\n")) {
			const match = line.match(/^\[(\d\d):(\d\d):(\d\d)\]\s*(.*)$/);
			if (!match) continue;
			const at = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
			for (const word of match[4]!.split(/\s+/).filter(Boolean)) {
				words.push(word);
				seconds.push(at);
			}
		}
		const { words: size, overlap } = RETRIEVAL.transcriptWindow;
		for (const [start, text] of windows(words, size, overlap)) {
			chunk.run(document.sourceId, "transcript", document.title, document.channel, "", text, null, seconds[start] ?? 0);
		}
	}
}

function buildIndexFile(documents: readonly KnowledgeDocument[], file: string): void {
	const partial = `${file}.${process.pid}-${crypto.randomUUID()}.partial`;
	try {
		const db = new Database(partial, { create: true });
		try {
			db.exec(SCHEMA);
			db.transaction(() => writeIndex(db, documents))();
			db.exec("INSERT INTO fts(fts) VALUES('rebuild')");
		} finally {
			db.close();
		}
		renameSync(partial, file);
	} catch (error) {
		rmSync(partial, { force: true });
		throw error;
	}
}

function ftsQuery(query: string): string {
	const phrases = query.match(/"[^"]+"|\S+/g) ?? [];
	return phrases
		.map((phrase) =>
			phrase
				.replace(/"/g, "")
				.normalize("NFKD")
				.replace(/[\u0300-\u036f]/g, "")
				.replace(/[^\p{L}\p{N}\s]/gu, " ")
				.trim(),
		)
		.filter((phrase) => phrase.length > 1)
		.map((phrase) => `"${phrase}"`)
		.join(" OR ");
}

let spanishBookNames: Map<string, string> | null = null;

function referenceQuery(reference: CommentaryReference | null): string | null {
	if (!reference?.book_id || !reference.chapter) return null;
	spanishBookNames ??= new Map(
		(
			JSON.parse(readFileSync(join(repoRoot(), "data", "knowledge", "registries", "books.json"), "utf8")) as Array<{
				id: string;
				spanish_name: string;
				ts2009?: { spanish?: string };
			}>
		).map((book) => [book.id, book.ts2009?.spanish ?? book.spanish_name]),
	);
	const name = spanishBookNames.get(reference.book_id);
	return name ? `"${name} ${reference.chapter}"` : null;
}

interface ChunkRow {
	source_id: string;
	kind: "article" | "transcript";
	title: string;
	url: string;
	channel: Channel | null;
	text: string;
	section: string | null;
	start_seconds: number | null;
}

function sourceRef(row: ChunkRow): SourceRef {
	if (row.kind === "article") {
		return {
			kind: "article",
			sourceId: row.source_id as ArticleSourceId,
			title: row.title,
			url: row.url,
			attribution: ARTICLE_ATTRIBUTION,
			section: row.section,
		};
	}
	const channel = row.channel as Channel;
	const startSeconds = row.start_seconds ?? 0;
	return {
		kind: "transcript",
		sourceId: row.source_id as TranscriptSourceId,
		title: row.title,
		url: `${row.url}&t=${startSeconds}s`,
		attribution: CHANNELS[channel].attribution,
		channel,
		startSeconds,
	};
}

function openIndex(file: string, digest: CorpusDigest, revision: string): KnowledgeIndex {
	const db = new Database(file, { readonly: true });
	const { title, heading, tags, text } = RETRIEVAL.columnWeights;
	const search = db.query<{ id: number; source_id: string; kind: string; score: number }, [string]>(
		`SELECT c.id, c.source_id, c.kind, bm25(fts, ${title}, ${heading}, ${tags}, ${text}) AS score
		 FROM fts JOIN chunks c ON c.id = fts.rowid WHERE fts MATCH ? ORDER BY score LIMIT ${RETRIEVAL.perQueryLimit}`,
	);
	const chunk = db.query<ChunkRow, [number]>(
		`SELECT c.source_id, c.kind, s.title, s.url, s.channel, c.text, c.section, c.start_seconds
		 FROM chunks c JOIN sources s ON s.source_id = c.source_id WHERE c.id = ?`,
	);
	const card = db.query<{ title: string; url: string; thesis: string; conclusion: string; pending: string }, [string]>(
		"SELECT title, url, thesis, conclusion, pending FROM sources WHERE source_id = ?",
	);

	function passages(queries: readonly string[]): Passage[] {
		const best = new Map<number, { id: number; sourceId: string; score: number }>();
		for (const query of queries) {
			const match = ftsQuery(query);
			if (!match) continue;
			for (const row of search.all(match)) {
				const score = row.kind === "article" ? row.score * RETRIEVAL.articleBoost : row.score;
				const previous = best.get(row.id);
				best.set(row.id, {
					id: row.id,
					sourceId: row.source_id,
					score: Math.min(previous?.score ?? 0, score) + (previous ? score * RETRIEVAL.repeatHitBonus : 0),
				});
			}
		}
		const perSource = new Map<string, number>();
		const out: Passage[] = [];
		for (const hit of [...best.values()].sort((a, b) => a.score - b.score)) {
			const taken = perSource.get(hit.sourceId) ?? 0;
			if (taken >= RETRIEVAL.perSource) continue;
			perSource.set(hit.sourceId, taken + 1);
			const row = chunk.get(hit.id)!;
			out.push({ source: sourceRef(row), text: row.text });
			if (out.length >= RETRIEVAL.passages) break;
		}
		return out;
	}

	function evidence({ question, queries, reference }: EvidenceRequest): EvidenceItem[] {
		const extra = referenceQuery(reference);
		const ranked = passages([question, ...queries, ...(extra ? [extra] : [])]);
		const articles = [
			...new Set(ranked.flatMap((passage) => (passage.source.kind === "article" ? [passage.source.sourceId] : []))),
		].slice(0, RETRIEVAL.cardArticles);
		const cards = articles.map((sourceId): Passage => {
			const row = card.get(sourceId)!;
			return {
				source: { kind: "article", sourceId, title: row.title, url: row.url, attribution: ARTICLE_ATTRIBUTION, section: null },
				text: [
					`Tesis: ${row.thesis}`,
					`Conclusión: ${row.conclusion}`,
					...(row.pending ? [`Pendiente de verificar: ${row.pending}`] : []),
				].join("\n"),
			};
		});
		return [
			...cards.map((passage, i) => ({ ...passage, n: i + 1, role: "card" as const })),
			...ranked.slice(0, RETRIEVAL.passagesAfterCards).map((passage, i) => ({
				...passage,
				n: cards.length + i + 1,
				role: "passage" as const,
			})),
		];
	}

	return { digest, revision, passages, evidence };
}

const RETRIEVAL_KEY = new Bun.CryptoHasher("sha256")
	.update(JSON.stringify(RETRIEVAL))
	.digest("hex")
	.slice(0, 12);

function indexFile(dir: string, digest: CorpusDigest): string {
	return join(dir, `knowledge-${digest}-f${INDEX_FORMAT}-${RETRIEVAL_KEY}.sqlite`);
}

export function indexFromDocuments(snapshot: CorpusSnapshot, dir: string, revision: string): KnowledgeIndex {
	mkdirSync(dir, { recursive: true });
	const file = indexFile(dir, snapshot.digest);
	if (!existsSync(file)) buildIndexFile(snapshot.documents, file);
	return openIndex(file, snapshot.digest, revision);
}

let current: { corpusId: string; index: Promise<KnowledgeIndex> } | null = null;

export async function knowledgeIndex(db: DatabaseOrTx, dir: string): Promise<KnowledgeIndex | null> {
	const corpus = await activeCorpus(db);
	if (!corpus) return null;
	if (current?.corpusId !== corpus.id) {
		const index = (async () => {
			const file = indexFile(dir, corpus.digest);
			if (existsSync(file)) return openIndex(file, corpus.digest, corpus.revision);
			return indexFromDocuments({ digest: corpus.digest, documents: await corpusDocuments(db, corpus) }, dir, corpus.revision);
		})();
		current = { corpusId: corpus.id, index };
		index.catch(() => {
			if (current?.index === index) current = null;
		});
	}
	return current.index;
}
