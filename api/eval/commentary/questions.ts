export interface EvalQuestion {
	id: string;
	q: string;
	locale: "en" | "es";
	gold: string[];
}

export interface RecordedRewrite {
	id: string;
	lang: string;
	queries: string[];
}

export interface RecordedRewrites {
	model: string;
	rewrites: RecordedRewrite[];
}

export const QUESTIONS_FILE = new URL("./questions.json", import.meta.url).pathname;
export const REWRITES_FILE = new URL("./rewrites.json", import.meta.url).pathname;
export const BASELINE_FILE = new URL("./baseline.json", import.meta.url).pathname;

export async function loadQuestions(): Promise<EvalQuestion[]> {
	return (await Bun.file(QUESTIONS_FILE).json()) as EvalQuestion[];
}
