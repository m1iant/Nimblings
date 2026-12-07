import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ensureNimblingsGitignore, NIMBLINGS_GITIGNORE } from "../../../../../config";
import { tempDir } from "../../../../support/harnesses/toolsHarness";

describe(".nimblings/.gitignore", () => {
	it("keeps runtime state, one-off task files and settings out of git, and leaves an existing file alone", () => {
		const nimblingsDir = join(tempDir(), ".nimblings");
		mkdirSync(nimblingsDir);
		ensureNimblingsGitignore(nimblingsDir);
		const written = readFileSync(join(nimblingsDir, ".gitignore"), "utf8");
		expect(written).toBe(NIMBLINGS_GITIGNORE);
		expect(written.split("\n").filter((line) => line && !line.startsWith("#"))).toEqual([
			"sessions/", "artifacts/", "content_blobs/", "work/", "input-uploads/", "playwright.json", "config.json",
		]);
		writeFileSync(join(nimblingsDir, ".gitignore"), "sessions/\n", "utf8");
		ensureNimblingsGitignore(nimblingsDir);
		expect(readFileSync(join(nimblingsDir, ".gitignore"), "utf8")).toBe("sessions/\n");
	});
});
