import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { ToolHandler, ToolResult } from "../../tools";

export const captainActor = {
	actor_id: "actor_captain",
	actor_kind: "captain" as const,
	captain_capability: true,
};

export function readFixture(relativePath: string): string {
	return readFileSync(new URL(`../data/${relativePath}`, import.meta.url), "utf8");
}

export function repeatLines(count: number): string {
	return `${Array.from(
		{ length: count },
		(_, index) => `line ${index + 1}`,
	).join("\n")}\n`;
}

export function findDuplicateTestTitles(rootDir: string): Array<{
	title: string;
	files: string[];
}> {
	const seen = new Map<string, string[]>();
	for (const file of listTestFiles(rootDir, join(rootDir, "test/test-results"))) {
		const relativeFile = file.replace(`${process.cwd()}/`, "");
		const source = readFileSync(file, "utf8");
		for (const match of source.matchAll(/\b(?:it|test)\(\s*([`'"])(.*?)\1/gs)) {
			const title = match[2]?.replace(/\s+/g, " ").trim();
			if (!title) continue;
			const files = seen.get(title) ?? [];
			files.push(relativeFile);
			seen.set(title, files);
		}
	}
	return [...seen.entries()]
		.filter(([, files]) => files.length > 1)
		.map(([title, files]) => ({ title, files }))
		.sort((a, b) => a.title.localeCompare(b.title));
}

function listTestFiles(dir: string, outputDir: string): string[] {
	if (dir === outputDir) return [];
	if (!existsSync(dir)) return [];
	return readdirSync(dir).flatMap((entry) => {
		const fullPath = join(dir, entry);
		const stat = statSync(fullPath);
		if (stat.isDirectory()) return listTestFiles(fullPath, outputDir);
		if (!stat.isFile()) return [];
		return /\.(test|spec|integration\.test|e2e(?:\.test)?)\.tsx?$/.test(
			fullPath,
		)
			? [fullPath]
			: [];
	});
}

export function captureEchoToolHandler(): ToolHandler<{ text: string }> {
	return {
		spec: {
			tool_id: "tool:fake.capture_echo",
			display_name: "Capture Echo",
			description: "Echo deterministic capture text.",
			input_schema: {
				type: "object",
				required: ["text"],
				properties: { text: { type: "string" } },
				additionalProperties: false,
			},
			kind: "builtin",
		},
		validate(input) {
			if (
				!input ||
				typeof input !== "object" ||
				Array.isArray(input) ||
				typeof input.text !== "string"
			) {
				throw new Error("Expected text.");
			}
			return { text: input.text };
		},
		async execute(input, context) {
			const contentRef = await context.writeArtifact?.({
				role: "tool.capture_echo.output",
				value: `captured ${input.text}`,
				mime: "text/plain",
			});
			const result: ToolResult = {
				ok: true,
				summary: input.text,
			};
			if (contentRef) {
				result.structured = { content_ref: contentRef };
				result.contentRefs = [contentRef];
			}
			return result;
		},
	};
}
