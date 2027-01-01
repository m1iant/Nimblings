import { it, expect } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, statSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachmentExportHandler, createScratchDirectoryManager } from "../../../../../tools";
import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import { attachmentContext } from "../../../../support/fixtures/attachmentTool";

it("publishes an independent file, never clobbers a competing create, and enforces managed writes", async () => {
	const root = mkdtempSync(join(tmpdir(), "attachments-"));
	const manager = createScratchDirectoryManager({ baseDir: join(root, "managed") });
	const ctx = attachmentContext(Buffer.alloc(300000, 42));
	ctx.scratchManager = manager;
	const handler = attachmentExportHandler({ defaultCwd: root });
	const save = async (path: string, overwrite = false) => handler.execute(await handler.validate!({ path, overwrite, artifact_id: "artifact_a" }, ctx), ctx);
	try {
		const results = await Promise.all([save("sub/data"), save("sub/data")]);
		expect(results.filter(r => r.ok)).toHaveLength(1);
		expect(results.find(r => !r.ok)?.error?.code).toBe("file_exists");
		expect(results.find(r => r.ok)?.structured).toMatchObject({ sha256: ctx.attachments!.resolve("artifact_a")!.sha256 });
		expect(readFileSync(join(root, "sub/data"))).toEqual(Buffer.alloc(300000, 42));
		expect(statSync(join(root, "sub/data")).nlink).toBe(1);
		if (process.platform !== "win32") expect(statSync(join(root, "sub/data")).mode & 0o777).toBe(0o644 & ~process.umask());
		chmodSync(join(root, "sub/data"), 0o600);
		expect((await save("sub/data", true)).ok).toBe(true);
		expect(statSync(join(root, "sub/data")).mode & 0o777).toBe(0o600);
		symlinkSync(join(root, "sub"), join(root, "alias"));
		for (const path of ["alias/unsafe", ".nimblings/settings", "../escape", "@run/in/new", "@run/out/new"])
			expect((await save(path)).ok).toBe(false);
		ctx.effectivePolicy = createCaptainEffectivePolicy({ id: "limited", profile: "custom", source: { kind: "session", ref: "test" }, files: { write: { allow: [] } } });
		expect((await save("sub/blocked")).error?.code).toBe("file_write_denied");
		const scratch = await save('@scratch/a$"\x60.txt');
		expect(scratch.structured).toMatchObject({ shell_path: '"$NIMBLINGS_SCRATCH_DIR/a\\$\\"\\\x60.txt"' });
		expect(scratch.modelText).toContain("shell.exec");
		const relative = await handler.execute({ artifact_id: "artifact_a", path: "child", cwd: "@scratch/", overwrite: false, create_dirs: true }, ctx);
		expect(relative.structured).toMatchObject({ path: "@scratch/child" });
		if (process.platform !== "win32") expect(statSync(join(manager.ensureScope("turn:owner").scratchDir, "child")).mode & 0o777).toBe(0o600 & ~process.umask());
		ctx.provenance = { node_run_id: "node" };
		expect((await save("@run/out/new")).ok).toBe(true);
		expect((await save("@run/in/new")).error?.code).toBe("virtual_path_denied");
		ctx.provenance = { turn_id: "owner" };
		ctx.cancellation = { aborted: true };
		expect((await save("@scratch/stopped")).ok).toBe(false);
		expect(readdirSync(join(root, "sub"))).toEqual(["data"]);
		expect(readdirSync(manager.ensureScope("turn:owner").scratchDir)).toHaveLength(2);
	} finally { manager.disposeAll(); rmSync(root, { recursive: true, force: true }); }
});
