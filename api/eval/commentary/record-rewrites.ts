import { loadQuestions, REWRITES_FILE, type RecordedRewrite, type RecordedRewrites } from "./questions.js";

const REWRITE_SYSTEM = `You turn a user's Bible question into search queries for a Spanish-language Messianic/Hebraic corpus (articles and lesson transcripts by a Messianic teacher).
The corpus vocabulary: Yehoshua/Yeshua/Mashiaj (not "Jesús" only), Torá, Tanaj, Besorah, Elohim, YHWH/Adonai/HaShem, Aba, Ruaj HaKodesh, Shabat, mitzvot, kashrut, brit (pacto), emunah (fe), jesed (gracia), teshuvá, Shaul (Pablo), Kefa (Pedro), goyim/naciones, Bar Enash / Ben Adam (Hijo del Hombre). Book names in Spanish and Hebrew (Bereshit, Shemot, Vayikrá, Devarim, Mateo, Juan, Romanos, Gálatas, Colosenses, Hechos, Hebreos, Efesios).
Return JSON {"lang":"es|en|he|...","queries":[...4-6 queries...]}. Each query is 2-6 Spanish words or short quoted phrases. Include the Hebrew/Aramaic transliteration of key terms, and the Spanish name of any cited book and chapter (e.g. "Colosenses 2"). No explanation.`;

const MODEL = process.env.EVAL_REWRITE_MODEL ?? "openai/gpt-oss-120b";
const ATTEMPTS = 3;

async function rewrite(key: string, question: string): Promise<{ lang: string; queries: string[] }> {
	let failure = "";
	for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
		const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
			method: "POST",
			headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				model: MODEL,
				max_tokens: 4000,
				temperature: 0.2,
				reasoning: { effort: "low", exclude: true },
				response_format: { type: "json_object" },
				messages: [
					{ role: "system", content: REWRITE_SYSTEM },
					{ role: "user", content: question },
				],
			}),
		});
		const body = (await response.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
		const text = body.choices?.[0]?.message?.content;
		try {
			if (!response.ok || typeof text !== "string") throw new Error(`HTTP ${response.status}`);
			const parsed = JSON.parse(text.replace(/^```(json)?|```$/g, "")) as { lang?: unknown; queries?: unknown };
			const queries = Array.isArray(parsed.queries) ? parsed.queries.filter((q): q is string => typeof q === "string") : [];
			if (!queries.length) throw new Error("no queries in the reply");
			return { lang: typeof parsed.lang === "string" ? parsed.lang : "", queries };
		} catch (error) {
			failure = String(error);
			await Bun.sleep(3000 * (attempt + 1));
		}
	}
	throw new Error(`rewrite failed for ${JSON.stringify(question)}: ${failure}`);
}

const key = process.env.OPENROUTER_API_KEY;
if (!key) throw new Error("OPENROUTER_API_KEY is required");
const questions = await loadQuestions();
const rewrites: RecordedRewrite[] = await Promise.all(
	questions.map(async (question) => ({ id: question.id, ...(await rewrite(key, question.q)) })),
);
const recorded: RecordedRewrites = { model: MODEL, rewrites };
await Bun.write(REWRITES_FILE, `${JSON.stringify(recorded, null, "\t")}\n`);
console.log(`recorded ${rewrites.length} rewrites from ${MODEL} to ${REWRITES_FILE}`);
