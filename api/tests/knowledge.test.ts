import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testDb, truncateAll } from "./helper.js";
import { activeCorpus, importKnowledge, readShaulCheckout } from "../src/services/knowledge/corpus.js";
import { indexFromDocuments, knowledgeIndex } from "../src/services/knowledge/index.js";

const FIXTURE = join(import.meta.dir, "fixtures", "shaul");

function scratch(): string {
	return mkdtempSync(join(tmpdir(), "davar-knowledge-"));
}

function checkoutCopy(edit: (root: string) => void): string {
	const root = join(scratch(), "shaul");
	cpSync(FIXTURE, root, { recursive: true });
	edit(root);
	return root;
}

function editedArticle(root: string, text: string): void {
	writeFileSync(
		join(root, "content", "temas", "nueva_nota.md"),
		`---\ntitle: "Nueva nota"\ntags: []\n---\n\n# Tesis\n\n${text}\n`,
	);
}

describe("knowledge index", () => {
	test("this SQLite build has FTS5 with the unicode61 diacritics tokenizer", () => {
		const db = new Database(":memory:");
		db.exec(`CREATE VIRTUAL TABLE t USING fts5(text, tokenize="unicode61 remove_diacritics 2")`);
		db.run("INSERT INTO t(text) VALUES ('conclusión')");
		expect(db.query("SELECT count(*) AS n FROM t WHERE t MATCH 'conclusion'").get()).toEqual({ n: 1 });
	});

	test("a rewritten Spanish query finds the Spanish article an English question misses", async () => {
		const index = indexFromDocuments(await readShaulCheckout(FIXTURE), scratch(), "fixture");
		const question = "Are believers under grace instead of under the law?";
		expect(index.passages([question])).toEqual([]);
		const found = index.passages([question, "bajo la gracia", "Romanos 6"]);
		expect(found[0]?.source).toMatchObject({
			kind: "article",
			sourceId: "shaul:content/besorah/romanos_6_gracia",
			url: "https://shaul.vercel.app/besorah/romanos_6_gracia",
			attribution: "Shaul — original public study note",
		});
	});

	test("a transcript citation links to the moment the passage starts", async () => {
		const index = indexFromDocuments(await readShaulCheckout(FIXTURE), scratch(), "fixture");
		const [passage] = index.passages(["Bar Enash"]);
		expect(passage?.source).toMatchObject({
			kind: "transcript",
			sourceId: "youtube:fixtureVid01",
			url: "https://www.youtube.com/watch?v=fixtureVid01&t=125s",
			startSeconds: 125,
			channel: "ericdejes",
			attribution: "Eric de Jesús Rodríguez Mendoza — video lesson (automatic transcript)",
		});
		expect(passage?.text).toContain("Bar Enash");
	});

	test("evidence numbers the article card first, built from its Tesis and Conclusión", async () => {
		const index = indexFromDocuments(await readShaulCheckout(FIXTURE), scratch(), "fixture");
		const items = index.evidence({ question: "¿Estamos bajo la gracia?", queries: ["gracia Torá"], reference: null });
		expect(items.map((item) => item.n)).toEqual(items.map((_, i) => i + 1));
		const roles = items.map((item) => item.role);
		expect(roles.slice(0, roles.indexOf("passage"))).toEqual(roles.filter((role) => role === "card"));
		const card = items[0]!;
		expect(String(card.source.sourceId)).toBe("shaul:content/besorah/romanos_6_gracia");
		expect(card.text).toContain("Tesis: Estar bajo la gracia no anula la Torá");
		expect(card.text).toContain("Conclusión: La gracia libra del dominio del pecado");
		expect(card.text).toContain("Pendiente de verificar: Cotejar la traducción");
		expect(card.text).not.toContain("Shaul pregunta");
	});

	test("a reader reference adds the Spanish book and chapter to the search", async () => {
		const index = indexFromDocuments(await readShaulCheckout(FIXTURE), scratch(), "fixture");
		const reference = { system_id: "davar-v1", kind: "verse", book_id: "romans", chapter: 6, verse: 14 };
		expect(String(index.evidence({ question: "What does this verse mean?", queries: [], reference })[0]?.source.sourceId)).toBe(
			"shaul:content/besorah/romanos_6_gracia",
		);
	});

	test("drafts and folder notes stay out of the corpus", async () => {
		const snapshot = await readShaulCheckout(FIXTURE);
		expect(snapshot.documents.map((document) => String(document.sourceId)).sort()).toEqual([
			"shaul:content/besorah/romanos_6_gracia",
			"shaul:content/tanaj/shabat_descanso",
			"youtube:fixtureVid01",
			"youtube:fixtureVid02",
		]);
		expect(indexFromDocuments(snapshot, scratch(), "fixture").passages(["zafiroborrador"])).toEqual([]);
	});

	test("an unknown transcript channel directory fails the read", async () => {
		const root = checkoutCopy((dir) => mkdirSync(join(dir, "private", "transcripts", "otrocanal")));
		await expect(readShaulCheckout(root)).rejects.toThrow("otrocanal");
	});
});

describe("knowledge corpus import", () => {
	beforeEach(truncateAll);

	test("a dry run reports the corpus without activating it", async () => {
		const { db } = testDb();
		const outcome = await importKnowledge(db, await readShaulCheckout(FIXTURE), { apply: false, revision: "a" });
		expect(outcome).toMatchObject({ status: "dry_run", articles: 2, transcripts: 2, existing: null });
		expect(await activeCorpus(db)).toBeNull();
		expect(await knowledgeIndex(db, scratch())).toBeNull();
	});

	test("importing the same checkout twice leaves it active once", async () => {
		const { db } = testDb();
		const snapshot = await readShaulCheckout(FIXTURE);
		const first = await importKnowledge(db, snapshot, { apply: true, revision: "a" });
		expect(first).toMatchObject({ status: "activated", articles: 2, transcripts: 2, pruned: 0 });
		const second = await importKnowledge(db, snapshot, { apply: true, revision: "a" });
		expect(second).toMatchObject({ status: "already_active" });
		expect((await activeCorpus(db))?.digest).toBe(snapshot.digest);
		const index = await knowledgeIndex(db, scratch());
		expect(index?.digest).toBe(snapshot.digest);
		expect(index?.passages(["Bar Enash"])[0]?.source.url).toBe("https://www.youtube.com/watch?v=fixtureVid01&t=125s");
	});

	test("re-importing the previous checkout reactivates it, and older corpora are pruned", async () => {
		const { db } = testDb();
		const older = await readShaulCheckout(FIXTURE);
		const newer = await readShaulCheckout(checkoutCopy((root) => editedArticle(root, "Palabra nueva cuarzorevisado.")));
		const newest = await readShaulCheckout(checkoutCopy((root) => editedArticle(root, "Palabra final ambarfinal.")));

		await importKnowledge(db, older, { apply: true, revision: "a" });
		await importKnowledge(db, newer, { apply: true, revision: "b" });
		expect(await importKnowledge(db, older, { apply: true, revision: "a" })).toMatchObject({ status: "reactivated" });
		expect((await activeCorpus(db))?.digest).toBe(older.digest);
		expect((await knowledgeIndex(db, scratch()))?.passages(["cuarzorevisado"])).toEqual([]);

		await importKnowledge(db, newer, { apply: true, revision: "b" });
		expect(await importKnowledge(db, newest, { apply: true, revision: "c" })).toMatchObject({ status: "activated", pruned: 1 });
		expect(await importKnowledge(db, older, { apply: true, revision: "a" })).toMatchObject({ status: "activated" });
		const index = await knowledgeIndex(db, scratch());
		expect(index?.digest).toBe(older.digest);
	});

	test("a note saved with Windows line endings and a byte order mark still imports", async () => {
		const root = checkoutCopy((dir) =>
			writeFileSync(
				join(dir, "content", "temas", "nota_windows.md"),
				'\uFEFF---\r\ntitle: "Nota de Windows"\r\ntags: []\r\n---\r\n\r\n# Tesis\r\n\r\nLa nota usa saltos de línea de Windows.\r\n',
			),
		);
		const snapshot = await readShaulCheckout(root);
		expect(snapshot.documents.some((document) => document.title === "Nota de Windows")).toBe(true);
	});

});
