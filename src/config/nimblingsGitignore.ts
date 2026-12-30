import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const NIMBLINGS_GITIGNORE = `/*
!/.gitignore
!/project.json
!/graphTemplates/
!/teammates/
!/skills/
`;

/** Writes .nimblings/.gitignore when it is missing; an existing file, edited or not, is left alone. */
export function ensureNimblingsGitignore(nimblingsDir: string): void {
	mkdirSync(nimblingsDir, { recursive: true });
	if (!lstatSync(nimblingsDir).isDirectory()) throw new Error("Unsafe .nimblings directory.");
	try {
		writeFileSync(join(nimblingsDir, ".gitignore"), NIMBLINGS_GITIGNORE, { flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		if (!lstatSync(join(nimblingsDir, ".gitignore")).isFile()) throw new Error("Unsafe .nimblings/.gitignore.");
	}
}
