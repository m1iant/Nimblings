import { createHash } from "node:crypto";
import { mkdtempSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readCurrentFileReadPage } from "../../../../../server/operations/operationShell";

const owned: string[] = [];
afterEach(() => { for (const path of owned.splice(0)) rmSync(path, { recursive: true, force: true }); });

it("reads every character of an unchanged bounded File Read source", async () => {
	const root = mkdtempSync(join(tmpdir(), "nimblings-full-file-")); owned.push(root);
	const source = "a".repeat(63_999) + "😀" + "b".repeat(80_000);
	writeFileSync(join(root, "large.json"), source);
	const hash = createHash("sha256").update(source).digest("hex");
	let offset = 0, reconstructed = "";
	for (let page = 0; page < 5; page++) {
		const result = await readCurrentFileReadPage({ projectRoot: root, relativePath: "large.json", expectedHash: hash, offset });
		expect(result.status).toBe("unchanged");
		if (result.status !== "unchanged") break;
		reconstructed += result.text;
		if (result.next_offset === undefined) break;
		expect(result.text.at(-1)).not.toMatch(/[\uD800-\uDBFF]/);
		offset = result.next_offset;
	}
	expect(reconstructed).toBe(source);
	writeFileSync(join(root, "large.json"), "changed");
	expect((await readCurrentFileReadPage({ projectRoot: root, relativePath: "large.json", expectedHash: hash, offset: 0 })).status).toBe("changed");
});

it("keeps a symlink outside the Workspace unavailable", async () => {
	const root = mkdtempSync(join(tmpdir(), "nimblings-full-file-root-")); owned.push(root);
	const other = mkdtempSync(join(tmpdir(), "nimblings-full-file-other-")); owned.push(other);
	writeFileSync(join(other, "secret.txt"), "private");
	symlinkSync(join(other, "secret.txt"), join(root, "link.txt"));
	const hash = createHash("sha256").update("private").digest("hex");
	const result = await readCurrentFileReadPage({ projectRoot: root, relativePath: "link.txt", expectedHash: hash, offset: 0 });
	expect(result.status).toBe("unavailable");
});
