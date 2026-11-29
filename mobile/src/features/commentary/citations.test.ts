import { expect, test } from "bun:test";
import { commentaryCitationLabel } from "@davar/shared/commentaryCitations";

test("Shaul citations support source titles and sections without article IDs", () => {
	expect(
		commentaryCitationLabel({
			source_id: "shaul:note",
			source_url: "https://example.test/note",
			revision: "pinned",
			attribution: "Author",
			title: "Original note",
			section_labels: ["Introduction", "Scope", "Cautions"],
		}),
	).toBe("Original note — Scope · Cautions");
});

test("existing article citations keep their attribution label", () => {
	expect(
		commentaryCitationLabel({
			article_id: "article",
			source_id: "old",
			source_url: "https://example.test/article",
			revision: "1",
			attribution: "Original author",
		}),
	).toBe("Original author");
});

test("transcript citations name the video, the channel and the moment", () => {
	expect(
		commentaryCitationLabel({
			kind: "transcript",
			source_id: "youtube:abc",
			source_url: "https://www.youtube.com/watch?v=abc&t=3725s",
			revision: "rev",
			attribution: "Channel — video lesson (automatic transcript)",
			title: "Clase sobre el Shabat",
			channel: "Somos El Cuerpo del Mesías",
			start_seconds: 3725,
		}),
	).toBe("Clase sobre el Shabat — Somos El Cuerpo del Mesías · 1:02:05");
});
