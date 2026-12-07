import { createHash } from "node:crypto";

export function skillRevisionId(input: {
	skillName: string;
	contentHash?: string;
}): string {
	return `skill_revision_${digest([input.skillName, input.contentHash ?? "unresolved"])}`;
}

export function skillResourceRevisionId(input: {
	skillRevisionId: string;
	relativePath: string;
	contentHash: string;
}): string {
	return `skill_resource_revision_${digest([
		input.skillRevisionId,
		input.relativePath,
		input.contentHash,
	])}`;
}

function digest(parts: readonly string[]): string {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
