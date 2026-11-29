import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answer, type AnswerOutcome, type Complete } from "../../src/services/commentaryAnswer.js";
import { readShaulCheckout } from "../../src/services/knowledge/corpus.js";
import { indexFromDocuments } from "../../src/services/knowledge/index.js";
import { loadQuestions, type EvalQuestion } from "./questions.js";

const shaulDir = process.env.SHAUL_DIR;
if (!shaulDir) throw new Error("SHAUL_DIR is required");
const key = process.env.OPENROUTER_API_KEY;
if (!key) throw new Error("OPENROUTER_API_KEY is required");
const MODEL = process.env.EVAL_MODEL ?? "openai/gpt-oss-120b";
const CONCURRENCY = 4;
const ATTEMPTS = 3;

interface Row {
	id: string;
	outcome: AnswerOutcome["kind"];
	text: string;
	ms: number;
	cost: number;
	calls: number;
}

function openrouter(usage: { cost: number; calls: number }): Complete {
	return async (call) => {
		let failure = "";
		for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
			usage.calls += 1;
			const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
				method: "POST",
				headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
				body: JSON.stringify({
					model: MODEL,
					max_tokens: 4000,
					temperature: 0.2,
					reasoning: { effort: "low", exclude: true },
					usage: { include: true },
					messages: [{ role: "system", content: call.system }, ...call.messages],
					...(call.json ? { response_format: { type: "json_object" } } : {}),
				}),
			});
			const body = (await response.json().catch(() => ({}))) as {
				choices?: Array<{ message?: { content?: unknown } }>;
				usage?: { cost?: number };
			};
			usage.cost += body.usage?.cost ?? 0;
			const text = body.choices?.[0]?.message?.content;
			if (response.ok && typeof text === "string" && text.trim()) return text;
			failure = `HTTP ${response.status}`;
			await Bun.sleep(3000 * (attempt + 1));
		}
		throw new Error(`${call.purpose} call failed: ${failure}`);
	};
}

const questions = await loadQuestions();
const snapshot = await readShaulCheckout(shaulDir);
const indexDir = mkdtempSync(join(tmpdir(), "davar-knowledge-answers-"));
const index = indexFromDocuments(snapshot, indexDir, "eval");

const outcomes = new Map<string, AnswerOutcome>();
async function run(question: EvalQuestion): Promise<Row> {
	const usage = { cost: 0, calls: 0 };
	const started = performance.now();
	const outcome = await answer(
		{ question: question.q, locale: question.locale, reference: null, history: [] },
		{ index, complete: openrouter(usage) },
	);
	outcomes.set(question.id, outcome);
	return {
		id: question.id,
		outcome: outcome.kind,
		text: outcome.kind === "answered" ? outcome.text : "",
		ms: Math.round(performance.now() - started),
		...usage,
	};
}

const rows: Row[] = [];
const queue = [...questions];
await Promise.all(
	Array.from({ length: CONCURRENCY }, async () => {
		for (let question = queue.shift(); question; question = queue.shift()) rows.push(await run(question));
	}),
);
rows.sort((a, b) => a.id.localeCompare(b.id));

const totals = { sentences: 0, uncited: 0, badMarkers: 0, wrongLanguage: 0, retries: 0, words: 0, variants: 0, rejected: 0 };
for (const row of rows) {
	const outcome = outcomes.get(row.id)!;
	if (outcome.kind === "no_evidence") {
		console.log(`${row.id.padEnd(16)} no evidence`);
		continue;
	}
	const attempts = outcome.trace.attempts;
	const final = attempts.at(-1)!;
	totals.sentences += final.sentences;
	totals.uncited += final.uncitedSentences;
	totals.badMarkers += attempts.reduce((sum, check) => sum + check.badMarkers, 0);
	totals.wrongLanguage += final.defects.includes("wrong_language") ? 1 : 0;
	totals.retries += attempts.length - 1;
	totals.words += final.words;
	totals.variants += final.variants.length > 0 ? 1 : 0;
	totals.rejected += outcome.kind === "rejected" ? 1 : 0;
	console.log(
		[
			row.id.padEnd(16),
			outcome.kind.padEnd(8),
			outcome.trace.questionKind.padEnd(10),
			`uncited ${final.uncitedSentences}/${final.sentences}`,
			`words ${final.words}`,
			`attempts ${attempts.map((check) => check.defects.join("+") || "ok").join(" > ")}`,
			final.variants.length ? `variants ${final.variants.join(",")}` : "",
			`${row.ms}ms $${row.cost.toFixed(5)}`,
		].join("  "),
	);
}

const answered = rows.length - rows.filter((row) => row.outcome === "no_evidence").length;
const latencies = rows.map((row) => row.ms).sort((a, b) => a - b);
console.log(
	[
		`model ${MODEL}`,
		`answered ${rows.filter((row) => row.outcome === "answered").length}/${rows.length}`,
		`rejected ${totals.rejected}`,
		`uncited ${totals.uncited}/${totals.sentences} (${Math.round((100 * totals.uncited) / Math.max(totals.sentences, 1))}%)`,
		`badMarkers ${totals.badMarkers}`,
		`wrongLang ${totals.wrongLanguage}`,
		`retries ${totals.retries}`,
		`avgWords ${Math.round(totals.words / Math.max(answered, 1))}`,
		`variantAnswers ${totals.variants}`,
		`p50 ${latencies[Math.floor(latencies.length / 2)]}ms`,
		`cost $${rows.reduce((sum, row) => sum + row.cost, 0).toFixed(4)}`,
	].join("  "),
);
if (process.env.EVAL_OUT) await Bun.write(process.env.EVAL_OUT, `${JSON.stringify(rows, null, "\t")}\n`);
rmSync(indexDir, { recursive: true, force: true });
