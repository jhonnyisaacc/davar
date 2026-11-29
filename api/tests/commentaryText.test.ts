import { expect, test } from "bun:test";
import { checkAnswer } from "../src/services/commentaryAnswer.js";
import { answerLocale, answerSystem, classifyQuestion, termVariants, TERMS } from "../src/services/commentaryText.js";

test("answer prompts carry every preferred spelling from the terms table", () => {
	const system = answerSystem("objection", "en");
	for (const term of Object.values(TERMS)) expect(system).toContain(term.use);
});

test("non-preferred spellings, doubled consonants and missing accents are flagged", () => {
	expect(termVariants("Jesús habló de Abba, del Shabbat y de la Torá; Aba sin acento.")).toEqual([
		"Jesús",
		"Abba",
		"Aba",
		"Torá",
		"Shabbat",
	]);
	expect(termVariants("Yehoshua llamó Abá al Padre, guardó el Shabat y enseñó la Torah.")).toEqual([]);
});

test("a question about what a verse means is not answered as an objection", () => {
	expect(classifyQuestion("¿Qué significa Juan 3:16?")).toBe("definition");
	expect(classifyQuestion("What does Genesis 1:1 mean?")).toBe("definition");
	expect(classifyQuestion("¿Qué dice Romanos 14 sobre la comida?")).toBe("general");
	expect(classifyQuestion("Romans 6:14 says we are not under law but under grace.")).toBe("objection");
	expect(classifyQuestion("¿Jesús abolió la Torá en la cruz?")).toBe("objection");
});

test("the question's own language wins over the app language", () => {
	expect(answerLocale("en", "¿Estamos bajo la gracia?")).toBe("es");
	expect(answerLocale("es", "What is the Son of Man?")).toBe("en");
	expect(answerLocale("es", "שבת?")).toBe("he");
	expect(answerLocale("es", "Abá?")).toBe("es");
	expect(answerLocale("he", "Shabat?")).toBe("he");
});

test("a citation range becomes one marker per passage", () => {
	const check = checkAnswer("Yehoshua cumple la Torah y no la anula según la enseñanza [1-3].", 3, "es");
	expect(check.text).toContain("[1][2][3]");
	expect(check.badMarkers).toBe(0);
});
