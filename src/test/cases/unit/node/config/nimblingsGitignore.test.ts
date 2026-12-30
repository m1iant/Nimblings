import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
		writeFileSync(join(nimblingsDir, ".gitignore"), "sessions/\n", "utf8");
		ensureNimblingsGitignore(nimblingsDir);
		expect(readFileSync(join(nimblingsDir, ".gitignore"), "utf8")).toBe("sessions/\n");
	});
});

it("tracks only shared assets with the repository root guard", () => {
	const cwd = tempDir();
	execFileSync("git", ["init", "-q"], { cwd });
	writeFileSync(join(cwd, ".gitignore"), readFileSync(join(process.cwd(), ".gitignore")));
	const allowed = [".gitignore", "project.json", "skills/foo/scripts/bar.sh", "graphTemplates/a.yaml", "teammates/a.md"];
	const denied = ["config.json", "project.local.json", "graphTemplates.local/a.yaml", "teammates.local/a.md", "skills.local/a/SKILL.md", "sessions/db", "artifacts/a", "work/a", "playwright.json", "input-uploads/a", "unknown"];
	const paths = [...allowed, ...denied].map(name => ".nimblings/" + name);
	for (const path of paths.slice(1)) {
		mkdirSync(dirname(join(cwd, path)), { recursive: true });
		writeFileSync(join(cwd, path), "");
	}
	const ignored = () => execFileSync("git", ["check-ignore", "--no-index", "--", ...paths], { cwd, encoding: "utf8" }).trim().split("\n");
	expect(ignored()).toEqual(paths.slice(1));
	ensureNimblingsGitignore(join(cwd, ".nimblings"));
	expect(ignored()).toEqual(paths.slice(allowed.length));
});
