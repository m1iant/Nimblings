import { mkdirSync, mkdtempSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { imageReadHandler } from "../../../../../tools";
import { it, expect, vi } from "vitest";
import { fileReadHandler } from "../../../../../tools";
import { attachmentContext } from "../../../../support/fixtures/attachmentTool";

it("reads attachment ranges with stable UTF-8 cursors and rejects binary input", async () => {
	const handler = fileReadHandler();
	const ctx = attachmentContext(Buffer.from("€\r\nabc"));
	const first = await handler.execute(await handler.validate!({ artifact_id: "a", max_lines: 1 }, ctx), ctx);
	expect(first.modelText).toBe("€\r\n");
	expect((await handler.execute(await handler.validate!({ artifact_id: "a", start_byte: 5, expected_sha256: ctx.attachments!.resolve("a")!.sha256 }, ctx), ctx)).modelText).toBe("abc");
	for (const bytes of [Buffer.from([0]), Buffer.from([255]), Buffer.from("%PDF-1.7")]) {
		const bad = await handler.execute(await handler.validate!({ artifact_id: "a" }, ctx), attachmentContext(bytes));
		expect(bad.error?.code).toBe("attachment_binary");
		expect(bad.summary).toContain("@scratch/");
	}
	expect(() => handler.validate!({ path: "x", artifact_id: "a" }, ctx)).toThrow();
	expect(() => handler.validate!({ cwd: ".", artifact_id: "a" }, ctx)).toThrow();
});

it("blocks direct and aliased runtime reads but preserves global and project skills", async () => {
	const root = mkdtempSync(join(tmpdir(),"runtime-read-"));
	const home = join(root,"private");
	vi.stubEnv("NIMBLINGS_HOME",home);
	const ctx = attachmentContext(Buffer.alloc(0));
	try {
		for (const name of ["workspaces/session.sqlite","workspaces/x.artifact","locks/key","credentials.json","attachment-sweep-status.json"]) {
			const secret = join(home,name), alias = join(root,name.replaceAll("/","-")+".png");
			mkdirSync(dirname(secret),{recursive:true});
			writeFileSync(secret,"secret");
			symlinkSync(secret,alias);
			for (const path of [secret,alias]) {
				const file = fileReadHandler(), image = imageReadHandler();
				expect((await file.execute(await file.validate!({path},ctx),ctx)).error?.code).toBe("file_read_denied");
				expect((await image.execute(await image.validate!({path},ctx),ctx)).error?.code).toBe("file_read_denied");
			}
		}
		for (const base of [home,join(root,".nimblings")]) {
			const path = join(base,"skills","a","SKILL.md");
			mkdirSync(dirname(path),{recursive:true}); writeFileSync(path,"skill");
			const file = fileReadHandler();
			expect((await file.execute(await file.validate!({path},ctx),ctx)).modelText).toBe("skill");
		}
	} finally { vi.unstubAllEnvs(); rmSync(root,{recursive:true,force:true}); }
});
