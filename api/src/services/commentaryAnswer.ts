import { sha256Hex } from "../lib/crypto.js";
import type { CommentaryReference } from "./context.js";
import { CHANNELS } from "./knowledge/corpus.js";
import type { EvidenceItem, KnowledgeIndex } from "./knowledge/index.js";
import {
	ANSWER_LIMIT_WORDS,
	answerSystem,
	classifyQuestion,
	correctionTurn,
	detectLanguage,
	parseRewrite,
	REWRITE_SYSTEM,
	stripMarkers,
	termVariants,
	type AnswerDefect,
	type AnswerLocale,
	type QuestionKind,
} from "./commentaryText.js";

export interface ChatTurn {
	role: "user" | "assistant";
	content: string;
}

export interface CompletionCall {
	purpose: "rewrite" | "answer";
	system: string;
	messages: ChatTurn[];
	json: boolean;
}

export type Complete = (call: CompletionCall) => Promise<string>;

export interface AnswerRequest {
	question: string;
	locale: AnswerLocale;
	reference: CommentaryReference | null;
	history: readonly ChatTurn[];
}

export interface Citation {
	kind: "article" | "transcript";
	source_id: string;
	source_url: string;
	title: string;
	revision: string;
	attribution: string;
	section_labels?: string[];
	channel?: string;
	start_seconds?: number;
}

const HARD_DEFECTS: ReadonlySet<AnswerDefect> = new Set(["no_citations", "bad_marker"]);

export interface AnswerCheck {
	text: string;
	defects: AnswerDefect[];
	words: number;
	sentences: number;
	uncitedSentences: number;
	badMarkers: number;
	variants: string[];
}

export interface AnswerTrace {
	questionKind: QuestionKind;
	evidence: Array<{ source_id: string; anchor: string; sha256: string }>;
	attempts: AnswerCheck[];
	chosen: AnswerCheck | null;
	prompt: { system: string; messages: ChatTurn[] };
}

export type AnswerOutcome =
	| { kind: "no_evidence" }
	| { kind: "answered"; text: string; citations: Citation[]; trace: AnswerTrace }
	| { kind: "rejected"; trace: AnswerTrace };

function hardFailure(check: AnswerCheck): boolean {
	return check.defects.some((defect) => HARD_DEFECTS.has(defect));
}

function normalizeMarkers(raw: string): string {
	return raw
		.trim()
		.replace(/^```\w*\n?|\n?```$/g, "")
		.replace(/【(\d+)[^】]*】/g, "[$1]")
		.replace(/\[(\d+)†[^\]]*\]/g, "[$1]")
		.replace(/[([]CARD\s*(\d+)[)\]]/g, "[$1]")
		.replace(/\[(\d+)\s*[-–]\s*(\d+)\]/g, (match, from: string, to: string) => {
			const [a, b] = [Number(from), Number(to)];
			return b > a && b - a < 10 ? Array.from({ length: b - a + 1 }, (_, i) => `[${a + i}]`).join("") : match;
		})
		.replace(/\[(\d+(?:\s*,\s*\d+)+)\]/g, (_, list: string) =>
			list
				.split(",")
				.map((n) => `[${n.trim()}]`)
				.join(""),
		)
		.replace(/\(\s*((?:\[\d+\]\s*)+)\)/g, (_, group: string) => group.replace(/\s+/g, ""))
		.replace(/([.!?])[ \t]*((?:\[\d+\])+)/g, " $2$1")
		.trim();
}

export function checkAnswer(raw: string, evidenceCount: number, locale: AnswerLocale): AnswerCheck {
	const text = normalizeMarkers(raw);
	const markers = [...text.matchAll(/\[(\d+)\]/g)].map((match) => Number(match[1]));
	const badMarkers = markers.filter((n) => n < 1 || n > evidenceCount).length;
	const words = stripMarkers(text).split(/\s+/).filter(Boolean).length;
	const sentences = text
		.replace(/\*\*/g, "")
		.split(/(?<=[.!?])\s+|\n+/)
		.map((sentence) => sentence.trim())
		.filter((sentence) => sentence.split(/\s+/).length >= 5 && !/:$/.test(sentence));
	const language = detectLanguage(text);
	const defects: AnswerDefect[] = [];
	if (markers.length === 0) defects.push("no_citations");
	if (badMarkers > 0) defects.push("bad_marker");
	if (language !== "unknown" && language !== locale) defects.push("wrong_language");
	if (words > ANSWER_LIMIT_WORDS) defects.push("too_long");
	return {
		text,
		defects,
		words,
		sentences: sentences.length,
		uncitedSentences: sentences.filter((sentence) => !/\[\d+\]/.test(sentence)).length,
		badMarkers,
		variants: termVariants(text),
	};
}

function anchor(item: EvidenceItem): string {
	if (item.source.kind === "transcript") return `moment:${item.source.startSeconds}`;
	return item.role === "card" ? "card" : `section:${item.source.section ?? ""}`;
}

function citationFor(item: EvidenceItem, revision: string): Citation {
	const { source } = item;
	if (source.kind === "transcript") {
		return {
			kind: "transcript",
			source_id: source.sourceId,
			source_url: source.url,
			title: source.title,
			revision,
			attribution: source.attribution,
			channel: CHANNELS[source.channel].name,
			start_seconds: source.startSeconds,
		};
	}
	const labels = item.role === "card" ? ["Tesis", "Conclusión"] : source.section ? [source.section] : undefined;
	return {
		kind: "article",
		source_id: source.sourceId,
		source_url: source.url,
		title: source.title,
		revision,
		attribution: source.attribution,
		...(labels ? { section_labels: labels } : {}),
	};
}

export function citeAnswer(
	text: string,
	items: readonly EvidenceItem[],
	revision: string,
): { text: string; citations: Citation[] } {
	const numbers = new Map<string, number>();
	const citations: Citation[] = [];
	const renumbered = text.replace(/\[(\d+)\]/g, (_, n: string) => {
		const item = items[Number(n) - 1]!;
		const identity = `${item.source.sourceId}|${anchor(item)}`;
		let k = numbers.get(identity);
		if (k === undefined) {
			citations.push(citationFor(item, revision));
			k = citations.length;
			numbers.set(identity, k);
		}
		return `[${k}]`;
	});
	return { text: renumbered.replace(/(\[\d+\])(?:\s*\1)+/g, "$1"), citations };
}

function evidenceTrace(items: readonly EvidenceItem[]): Promise<AnswerTrace["evidence"]> {
	return Promise.all(
		items.map(async (item) => ({ source_id: item.source.sourceId, anchor: anchor(item), sha256: await sha256Hex(item.text) })),
	);
}

function evidenceBlock(items: readonly EvidenceItem[]): string {
	return items
		.map((item) => {
			const { source } = item;
			const tag = item.role === "card" ? "[CARD]" : source.kind === "article" ? "[A]" : "[T]";
			const heading = source.kind === "article" && source.section ? ` :: ${source.section}` : "";
			return `[${item.n}] ${tag} ${source.title}${heading}\n${item.text}`;
		})
		.join("\n\n");
}

function referenceLine(reference: CommentaryReference | null): string {
	if (!reference?.book_id || !reference.chapter) return "";
	return `Reader is at: ${reference.book_id} ${reference.chapter}${reference.verse ? `:${reference.verse}` : ""}\n`;
}

function rewriteTurn(request: AnswerRequest): string {
	const previous = [...request.history].reverse().find((turn) => turn.role === "user");
	return previous ? `Previous question: ${previous.content}\nQuestion: ${request.question}` : request.question;
}

export async function answer(
	request: AnswerRequest,
	io: { index: KnowledgeIndex | null; complete: Complete },
): Promise<AnswerOutcome> {
	if (!io.index) return { kind: "no_evidence" };
	const queries = parseRewrite(
		await io.complete({
			purpose: "rewrite",
			system: REWRITE_SYSTEM,
			messages: [{ role: "user", content: rewriteTurn(request) }],
			json: true,
		}),
	);
	const items = io.index.evidence({ question: request.question, queries, reference: request.reference });
	if (items.length === 0) return { kind: "no_evidence" };
	const questionKind = classifyQuestion(request.question);
	const system = answerSystem(questionKind, request.locale);
	const messages: ChatTurn[] = [
		...request.history.slice(-4).map((turn) => ({ role: turn.role, content: stripMarkers(turn.content) })),
		{
			role: "user",
			content: `${referenceLine(request.reference)}Question: ${request.question}\n\nEvidence:\n${evidenceBlock(items)}`,
		},
	];
	const first = await io.complete({ purpose: "answer", system, messages, json: false });
	const attempts = [checkAnswer(first, items.length, request.locale)];
	let prompt = { system, messages };
	if (attempts[0]!.defects.length > 0) {
		const retry: ChatTurn[] = [
			...messages,
			{ role: "assistant", content: first },
			{ role: "user", content: correctionTurn(attempts[0]!.defects, request.locale, items.length) },
		];
		prompt = { system, messages: retry };
		attempts.push(checkAnswer(await io.complete({ purpose: "answer", system, messages: retry, json: false }), items.length, request.locale));
	}
	const prompts = [{ system, messages }, prompt];
	const chosenIndex = attempts.findLastIndex((check) => !hardFailure(check));
	const chosen = attempts[chosenIndex];
	const trace: AnswerTrace = {
		questionKind,
		evidence: await evidenceTrace(items),
		attempts,
		chosen: chosen ?? null,
		prompt: prompts[chosenIndex === -1 ? attempts.length - 1 : chosenIndex]!,
	};
	if (!chosen) return { kind: "rejected", trace };
	return { kind: "answered", ...citeAnswer(chosen.text, items, io.index.revision), trace };
}

export async function simulatedAnswer(
	request: AnswerRequest,
	index: KnowledgeIndex | null,
	fixture: string,
): Promise<AnswerOutcome> {
	const items = index?.evidence({ question: request.question, queries: [], reference: request.reference }) ?? [];
	const text = [fixture, ...items.map((item) => `[${item.n}]`)].join(" ");
	return {
		kind: "answered",
		...citeAnswer(text, items, index?.revision ?? ""),
		trace: {
			questionKind: classifyQuestion(request.question),
			evidence: await evidenceTrace(items),
			attempts: [],
			chosen: null,
			prompt: { system: "", messages: [] },
		},
	};
}
