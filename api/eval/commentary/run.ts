import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readShaulCheckout } from "../../src/services/knowledge/corpus.js";
import { indexFromDocuments, type Passage } from "../../src/services/knowledge/index.js";
import { BASELINE_FILE, loadQuestions, REWRITES_FILE, type RecordedRewrites } from "./questions.js";

const shaulDir = process.env.SHAUL_DIR;
if (!shaulDir) throw new Error("SHAUL_DIR is required");

const questions = await loadQuestions();
const recorded = (await Bun.file(REWRITES_FILE).json()) as RecordedRewrites;
const baseline = (await Bun.file(BASELINE_FILE).json()) as { recallAt8: number };

let started = performance.now();
const snapshot = await readShaulCheckout(shaulDir);
const readMs = performance.now() - started;
started = performance.now();
const indexDir = mkdtempSync(join(tmpdir(), "davar-knowledge-eval-"));
const index = indexFromDocuments(snapshot, indexDir, "eval");
const buildMs = performance.now() - started;

const hit = (gold: readonly string[], passages: readonly Passage[]) =>
	gold.some((needle) => passages.some((passage) => passage.source.sourceId.includes(needle)));

let graded = 0;
let recalled = 0;
let evidenceRecalled = 0;
for (const question of questions) {
	const rewrite = recorded.rewrites.find((row) => row.id === question.id);
	if (!rewrite) throw new Error(`no recorded rewrite for ${question.id}, run eval:commentary:record`);
	const passages = index.passages([question.q, ...rewrite.queries]);
	const evidence = index.evidence({ question: question.q, queries: rewrite.queries, reference: null });
	const top = passages.map((passage) => `${passage.source.kind[0]}:${passage.source.sourceId.split("/").pop()}`);
	if (!question.gold.length) {
		console.log(`${question.id.padEnd(16)} n/a   ${top.slice(0, 4).join(" | ")}`);
		continue;
	}
	graded += 1;
	const found = hit(question.gold, passages);
	if (found) recalled += 1;
	if (hit(question.gold, evidence)) evidenceRecalled += 1;
	console.log(`${question.id.padEnd(16)} ${found ? "HIT " : "miss"}  ${top.slice(0, 4).join(" | ")}`);
}

console.log(
	`recall@8 ${recalled}/${graded}  evidence recall ${evidenceRecalled}/${graded}  baseline ${baseline.recallAt8}/${graded}  rewrites ${recorded.model}`,
);
console.log(
	`documents ${snapshot.documents.length}  digest ${snapshot.digest.slice(0, 12)}  read ${Math.round(readMs)}ms  index ${Math.round(buildMs)}ms`,
);
rmSync(indexDir, { recursive: true, force: true });
if (recalled < baseline.recallAt8) {
	console.error(`recall@8 fell below the committed baseline of ${baseline.recallAt8}`);
	process.exit(1);
}
