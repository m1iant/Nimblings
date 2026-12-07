import { closeSync, fstatSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openFdSentinels } from "../../../../support/e2e/fdSentinels";

describe("worker FD sentinels", () => {
	it("checks live identities and names the fd and finished test on EBADF", () => {
		const root = mkdtempSync(join(tmpdir(), "nimblings-fd-sentinel-"));
		const pool = openFdSentinels(join(root, "pool"), 2);
		try {
			expect(() => pool.check("passing test")).not.toThrow();
			const { fd } = pool.descriptors[0];
			closeSync(fd);
			expect(() => pool.check("finished test title")).toThrow(`FD sentinel failure after finished test title: fd=${fd} EBADF`);
		} finally { pool.close(); rmSync(root, { recursive: true, force: true }); }
	});
	it("detects reuse and leaves the replacement descriptor open during cleanup", () => {
		const root = mkdtempSync(join(tmpdir(), "nimblings-fd-sentinel-"));
		const pool = openFdSentinels(join(root, "pool"), 1);
		const { fd } = pool.descriptors[0];
		closeSync(fd);
		const replacement = openSync(join(root, "other"), "w+");
		try {
			expect(replacement).toBe(fd);
			expect(() => pool.check("reused test")).toThrow(`fd=${fd} identity changed`);
			pool.close();
			expect(fstatSync(replacement).isFile()).toBe(true);
		} finally { closeSync(replacement); rmSync(root, { recursive: true, force: true }); }
	});
});
