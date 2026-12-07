import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("file.read descriptor ownership in Bun", () => {
	it("closes real descriptors on repeated successful and rejected reads", () => {
		// Isolate the process-wide fd count from Vitest workers and unrelated I/O. In particular,
		// spying on FileHandle.close would miss Bun 1.3.11's stream/FileHandle reference-count leak.
		const source = fileURLToPath(new URL("../../../../../tools/builtins/filesystemRead.ts", import.meta.url));
		const child = spawnSync(process.execPath, ["-e", `
import { mkdtempSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBoundedUtf8File } from ${JSON.stringify(source)};
if (!process.versions.bun) throw new Error("Run this regression with the repository's Bun test command.");
const root = mkdtempSync(join(tmpdir(), "nimblings-fileread-fd-"));
try {
  const path = join(root, "text"), invalid = join(root, "invalid");
  writeFileSync(path, "😀abc\\r\\n".repeat(20000));
  writeFileSync(invalid, Buffer.from([255]));
  const input = { path, start_line: 1, max_lines: 2000, max_bytes: 65536 };
  const cases = [
    [path, input, undefined],
    [path, { ...input, start_byte: 1 }, "file_read_invalid_cursor"],
    [path, { ...input, expected_sha256: "0".repeat(64) }, "file_hash_mismatch"],
    [invalid, input, "file_not_utf8"],
  ];
  const run = async () => {
    for (const [file, args, error] of cases) {
      const result = await readBoundedUtf8File(file, args);
      if (result.ok !== (error === undefined) || result.error?.code !== error) throw new Error(JSON.stringify(result));
    }
  };
  await run(); // Warm up module/runtime resources before taking the process-wide baseline.
  const count = () => readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length;
  const before = count();
  for (let i = 0; i < 64; i++) await run();
  const after = count();
  process.stdout.write(JSON.stringify({ before, after, reads: 256, bun: process.versions.bun }));
} finally { rmSync(root, { recursive: true, force: true }); }
`], { encoding: "utf8", timeout: 20_000 });
		expect(child.error, child.stderr).toBeUndefined();
		expect(child.status, child.stderr).toBe(0);
		const result = JSON.parse(child.stdout);
		console.info("Bun file.read descriptor check", result);
		expect(result.reads).toBe(256);
		expect(result.after, JSON.stringify(result)).toBe(result.before);
	});
});
