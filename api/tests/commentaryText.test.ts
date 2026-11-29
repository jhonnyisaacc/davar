import { expect, test } from "bun:test";
import { answerSystem, termVariants, TERMS } from "../src/services/commentaryText.js";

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
