import { writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What stays out of git in a Workspace's .nimblings/ folder: Session databases, request artifacts and
 * stored blobs, one-off task files under work/, uploads, the local browser settings, and the
 * settings file (Settings can save API keys in it). Teammate definitions and project skills
 * stay versioned.
 */
export const NIMBLINGS_GITIGNORE = [
	"# Nimblings runtime state and one-off task files. Teammate definitions and project skills stay in git.",
	"sessions/",
	"artifacts/",
	"content_blobs/",
	"work/",
	"input-uploads/",
	"playwright.json",
	"config.json",
	"",
].join("\n");

/** Writes .nimblings/.gitignore when it is missing; an existing file, edited or not, is left alone. */
export function ensureNimblingsGitignore(nimblingsDir: string): void {
	try {
		writeFileSync(join(nimblingsDir, ".gitignore"), NIMBLINGS_GITIGNORE, { flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}
