import {
	DEFAULT_TOOL_MANUAL,
	TOOL_DESCRIPTION_WITH_MANUAL,
	TOOL_GUIDANCE_LINE,
} from "../prompts";
import type { ModelToolSpec } from "./types";

export function renderHostedToolGuidance(
	tools: readonly ModelToolSpec[],
): string {
	return tools
		.filter((tool) => tool.provider_execution)
		.sort((left, right) => left.id.localeCompare(right.id))
		.map((tool) => TOOL_GUIDANCE_LINE(tool.id, describeModelTool(tool)))
		.join("\n");
}

/** Full tool guidance, shared by native definitions and hosted-tool context. */
export function describeModelTool(spec: {
	id: string;
	display_name?: string;
	description: string;
	manual?: string;
}): string {
	const normalize = (text: string) => text.replace(/\s+/gu, " ").trim();
	const manual = spec.manual?.trim();
	if (!manual) return spec.description;
	if (
		normalize(manual) === normalize(spec.description) ||
		normalize(manual) ===
			normalize(
				DEFAULT_TOOL_MANUAL(spec.display_name ?? spec.id, spec.description),
			)
	)
		return spec.description;
	// A manual may already open with the entire description. Preserve its full
	// text once; never remove a merely similar or interior sentence.
	const prefixes = [
		spec.description,
		DEFAULT_TOOL_MANUAL(spec.display_name ?? spec.id, spec.description),
	];
	if (
		prefixes.some(
			(prefix) =>
				prefix.length > 0 &&
				manual.startsWith(prefix) &&
				/^\s/u.test(manual.slice(prefix.length)),
		)
	) {
		return manual;
	}
	return TOOL_DESCRIPTION_WITH_MANUAL(spec.description, manual);
}
