import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { CaptainProjectContextProvider } from "../../turnLoop";

export type CaptainGraphGeneratorProjectContextFileProviderInput = {
	fileName?: string;
	maxCharacters?: number;
};

export function createCaptainGraphGeneratorProjectContextFileProvider(
	input: CaptainGraphGeneratorProjectContextFileProviderInput = {},
): CaptainProjectContextProvider {
	const readProjectContext = createProjectContextFileReader(input);
	return ({ projectRoot }) => readProjectContext(projectRoot);
}

export function createProjectContextFileReader(
	input: CaptainGraphGeneratorProjectContextFileProviderInput = {},
): (projectRoot: string) => { title: string; text: string } | undefined {
	const fileNames = input.fileName === undefined ? ["AGENTS.md", "nimblings.md"] : [input.fileName];
	for (const fileName of fileNames) assertSafeProjectContextFileName(fileName);
	const maxCharacters = Math.max(
		0,
		Math.floor(input.maxCharacters ?? 32 * 1024),
	);
	return (projectRoot) => {
		for (const fileName of fileNames) {
			const filePath = join(projectRoot, fileName);
			try {
				if (!statSync(filePath).isFile()) continue;
				const text = readFileSync(filePath, "utf8");
				return {
					title: fileName,
					text: text.length > maxCharacters ? text.slice(0, maxCharacters) : text,
				};
			} catch (error) {
				if (isNotFoundError(error)) continue;
				throw error;
			}
		}
		return undefined;
	};
}

function assertSafeProjectContextFileName(fileName: string): void {
	if (
		!fileName ||
		fileName.includes("/") ||
		fileName.includes("\\") ||
		fileName === "." ||
		fileName === ".."
	) {
		throw new Error(`Invalid project context file name: ${fileName}`);
	}
}

function isNotFoundError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: string }).code === "ENOENT"
	);
}
