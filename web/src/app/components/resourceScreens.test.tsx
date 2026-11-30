import { afterEach, expect, type Mock, spyOn, test } from "bun:test";
import type { Article } from "@davar/shared/productContracts";
import { translate } from "../hooks/useTranslation";
import { productApi } from "../services/productApi";
import { installTestDom } from "../testDom";
import { CommentarySourcesScreen } from "./CommentarySourcesScreen";
import { SupportScreen } from "./SupportScreen";

installTestDom("http://localhost:5300/support");
const { cleanup, render } = await import("@testing-library/react");

let request: Mock<typeof productApi.request> | null = null;

afterEach(() => {
	cleanup();
	request?.mockRestore();
	request = null;
});

const article: Article = {
	id: "note",
	source_id: "shaul",
	title: "A note",
	locale: "en",
	source_url: "https://shaul.vercel.app/a",
	attribution: "Shaul",
	references: [],
	revision: "1",
};

test("resource copy is translated in Spanish and Hebrew", () => {
	for (const language of ["es", "he"] as const) {
		for (const key of [
			"support.copyAddress",
			"commentarySources.open",
			"commentarySources.read",
		]) {
			expect(translate(language, key)).not.toBe(key);
		}
	}
});

test("support offers email as the only contact", async () => {
	const ui = render(<SupportScreen language="en" onBack={() => {}} />);
	expect(ui.getByRole("heading", { name: "Support" })).toBeTruthy();
	expect(ui.getByText("hi@davar.bible")).toBeTruthy();
	expect(
		ui.getByRole("link", { name: "Email support" }).getAttribute("href"),
	).toBe("mailto:hi@davar.bible");
	const copy = ui.getByRole("button", { name: "Copy address" });
	Object.defineProperty(navigator, "clipboard", {
		configurable: true,
		value: { writeText: async () => {} },
	});
	document.execCommand = () => false;
	copy.click();
	expect(await ui.findByRole("button", { name: "Copied" })).toBeTruthy();
	cleanup();
	const fallback = render(<SupportScreen language="en" onBack={() => {}} />);
	Object.defineProperty(navigator, "clipboard", {
		configurable: true,
		value: {
			writeText: async () => {
				throw new Error("denied");
			},
		},
	});
	document.execCommand = () => true;
	fallback.getByRole("button", { name: "Copy address" }).click();
	expect(await fallback.findByRole("button", { name: "Copied" })).toBeTruthy();
	expect(
		ui.getAllByRole("link").map((link) => link.getAttribute("href")),
	).toEqual(["mailto:hi@davar.bible"]);
});

test("commentary lists the source and a published article", async () => {
	request = spyOn(productApi, "request").mockResolvedValue({
		articles: [article],
	});
	const ui = render(
		<CommentarySourcesScreen language="en" onBack={() => {}} />,
	);
	expect(ui.getByRole("heading", { name: "Commentary Sources" })).toBeTruthy();
	expect(ui.getByRole("link", { name: /Shaul/ }).getAttribute("href")).toBe(
		"https://shaul.vercel.app/",
	);
	const note = await ui.findByRole("link", { name: /A note/ });
	expect(note.getAttribute("href")).toBe("https://shaul.vercel.app/a");
	expect(note.textContent).toContain("Read");
});

test("commentary offers retry when the catalog fails", async () => {
	request = spyOn(productApi, "request").mockRejectedValue(new Error("down"));
	const ui = render(
		<CommentarySourcesScreen language="en" onBack={() => {}} />,
	);
	expect(await ui.findByRole("button", { name: "Retry" })).toBeTruthy();
	expect(
		ui.getByText(
			"The article catalog is unavailable. You can still visit the source above.",
		),
	).toBeTruthy();
});
