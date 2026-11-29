import type { Citation } from "./productContracts";

function timestamp(seconds: number): string {
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = String(seconds % 60).padStart(2, "0");
	return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

export function commentaryCitationLabel(citation: Citation): string {
	if (citation.kind === "transcript") {
		const moment = citation.start_seconds === undefined ? null : timestamp(citation.start_seconds);
		return [citation.title || citation.attribution, [citation.channel, moment].filter(Boolean).join(" · ")]
			.filter(Boolean)
			.join(" — ");
	}
	const sections = citation.section_labels?.filter(
		(label) => label !== "Introduction" && label !== "Metadata",
	);
	return [citation.title || citation.attribution, sections?.join(" · ")]
		.filter(Boolean)
		.join(" — ");
}

export function citationMarksLeftToRight(text: string): string {
	return text.replace(/‎?\[(\d+)\]/g, "‎[$1]");
}
