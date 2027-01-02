import { fileWriteHandler } from "../../../../../tools";
import {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { testTime } from "../../../../support/common/testTime";

import {
	cleanupDeadScratchNamespaces,
	createRealShellToolHandlers,
	createScratchDirectoryManager,
	DEFAULT_MAX_SHELL_SPILL_BYTES,
	invocationScratchScopeKey,
	nodeRunScratchScopeKey,
	ShellOutputSpillWriter,
	ShellProcessSupervisor,
	turnScratchScopeKey,
	type ToolExecutionContext,
} from "../../../../../tools";

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	createdDirs.push(dir);
	return dir;
}

function makeToolContext(
	overrides: Partial<ToolExecutionContext> & {
		turnId?: string;
		nodeRunId?: string;
	} = {},
): ToolExecutionContext {
	const { turnId, nodeRunId, ...rest } = overrides;
	const toolInvocationId = rest.tool_invocation_id ?? "tool_inv_1";
	return {
		tool_invocation_id: toolInvocationId,
		operation_id: rest.operation_id ?? `op_${toolInvocationId}`,
		surface: rest.surface ?? "captain_agent_tool_call",
		provenance: {
			session_id: "sess_test",
			actor_id: "captain",
			conversation_id: "conv_1",
			...(turnId ? { turn_id: turnId } : {}),
			...(nodeRunId ? { node_run_id: nodeRunId } : {}),
			...rest.provenance,
		},
		...rest,
	};
}

function structuredObject(
	value: unknown,
): Record<string, unknown> {
	expect(value).toBeTruthy();
	expect(typeof value).toBe("object");
	return value as Record<string, unknown>;
}

afterEach(() => {
	while (createdDirs.length > 0) {
		const dir = createdDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("ScratchDirectoryManager", () => {
	it("creates 0700 Turn and NodeRun scratch/spill directories lazily and removes them on endScope", () => {
		const baseDir = join(makeTempDir("nimblings-scratch-base-"), "root");
		const manager = createScratchDirectoryManager({
			baseDir,
			namespace: "test-ns",
		});

		// Lazy: nothing created until ensureScope is called.
		expect(existsSync(baseDir)).toBe(false);

		const turnKey = turnScratchScopeKey("turn_1");
		const nodeKey = nodeRunScratchScopeKey("node_run_1");
		const turnScope = manager.ensureScope(turnKey);
		const nodeScope = manager.ensureScope(nodeKey);

		expect(existsSync(turnScope.scratchDir)).toBe(true);
		expect(existsSync(turnScope.spillDir)).toBe(true);
		expect(existsSync(nodeScope.scratchDir)).toBe(true);
		expect(existsSync(nodeScope.spillDir)).toBe(true);
		expect(turnScope.rootDir).not.toBe(nodeScope.rootDir);

		if (process.platform !== "win32") {
			expect(lstatSync(baseDir).mode & 0o777).toBe(0o700);
			expect(lstatSync(manager.namespaceDir).mode & 0o777).toBe(0o700);
			expect(lstatSync(turnScope.rootDir).mode & 0o777).toBe(0o700);
			expect(lstatSync(turnScope.scratchDir).mode & 0o777).toBe(0o700);
			expect(lstatSync(turnScope.spillDir).mode & 0o777).toBe(0o700);
		}

		writeFileSync(join(turnScope.scratchDir, "note.txt"), "hello", "utf8");
		manager.endScope(turnKey);
		expect(existsSync(turnScope.rootDir)).toBe(false);
		expect(manager.hasScope(turnKey)).toBe(false);
		// Unrelated scope stays intact.
		expect(existsSync(nodeScope.rootDir)).toBe(true);

		manager.disposeAll();
		expect(existsSync(nodeScope.rootDir)).toBe(false);
		expect(existsSync(manager.namespaceDir)).toBe(false);
	});

	it("defers scope deletion while pinned and cleans up immediately once the final pin is released", () => {
		const baseDir = join(makeTempDir("nimblings-scratch-pin-"), "root");
		const manager = createScratchDirectoryManager({
			baseDir,
			namespace: "pin-ns",
		});
		const key = turnScratchScopeKey("turn_pinned");
		const scope = manager.ensureScope(key);

		const releaseA = manager.pin(key, "proc_a");
		const releaseB = manager.pin(key, "proc_b");
		expect(manager.activePins(key)).toEqual(["proc_a", "proc_b"]);

		manager.endScope(key);
		expect(existsSync(scope.rootDir)).toBe(true);

		releaseA();
		// Releasing twice is idempotent and must not affect remaining pins.
		releaseA();
		expect(existsSync(scope.rootDir)).toBe(true);
		expect(manager.activePins(key)).toEqual(["proc_b"]);

		releaseB();
		expect(existsSync(scope.rootDir)).toBe(false);
		expect(manager.hasScope(key)).toBe(false);
	});

	it("refuses a symlinked base directory", () => {
		if (process.platform === "win32") return;
		const outer = makeTempDir("nimblings-scratch-symlink-");
		const realTarget = join(outer, "target");
		const linkBase = join(outer, "link");
		symlinkSync(realTarget, linkBase);

		const manager = createScratchDirectoryManager({
			baseDir: linkBase,
			namespace: "sym",
		});
		expect(() => manager.ensureScope(turnScratchScopeKey("turn_sym"))).toThrow(
			/symlinked scratch directory/i,
		);
	});
});

describe("ShellOutputSpillWriter", () => {
	it("never creates a file when output stays within memory limits", () => {
		const spillDir = join(makeTempDir("nimblings-spill-small-"), "spill");
		const writer = new ShellOutputSpillWriter({
			spillDir,
			fileId: "small_cmd",
			maxModelBytes: 1024,
			outputLimit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
		});
		writer.push("stdout", "hello ");
		writer.push("stderr", "world\n");
		writer.close();

		expect(writer.snapshot()).toBeUndefined();
		expect(existsSync(spillDir)).toBe(false);
	});

	it("flushes pre-truncation buffered chunks and streams remaining output verbatim with 0600 mode", () => {
		const spillDir = join(makeTempDir("nimblings-spill-large-"), "spill");
		const writer = new ShellOutputSpillWriter({
			spillDir,
			fileId: "large_cmd",
			maxModelBytes: 50,
			outputLimit: { max_stdout_bytes: 100, max_stderr_bytes: 100 },
		});
		const part1 = "A".repeat(30);
		const part2 = "B".repeat(30);
		const part3 = "C".repeat(40);
		writer.push("stdout", part1);
		expect(writer.snapshot()).toBeUndefined();
		writer.push("stderr", part2);
		writer.push("stdout", part3);
		writer.close();

		const snap = writer.snapshot();
		expect(snap).toBeDefined();
		expect(snap?.bytes).toBe(100);
		expect(snap?.total_bytes).toBe(100);
		expect(snap?.truncated).toBe(false);
		expect(readFileSync(snap!.path, "utf8")).toBe(part1 + part2 + part3);
		if (process.platform !== "win32") {
			expect(lstatSync(snap!.path).mode & 0o777).toBe(0o400);
		}
	});

	it("enforces maxSpillBytes hard cap without losing total_bytes count", () => {
		const spillDir = join(makeTempDir("nimblings-spill-cap-"), "spill");
		const writer = new ShellOutputSpillWriter({
			spillDir,
			fileId: "capped_cmd",
			maxModelBytes: 20,
			outputLimit: { max_stdout_bytes: 20, max_stderr_bytes: 20 },
			maxSpillBytes: 50,
		});
		writer.push("stdout", "X".repeat(120));
		writer.close();

		const snap = writer.snapshot();
		expect(snap).toBeDefined();
		expect(snap?.bytes).toBe(50);
		expect(snap?.total_bytes).toBe(120);
		expect(snap?.truncated).toBe(true);
		expect(readFileSync(snap!.path, "utf8")).toBe("X".repeat(50));
	});
});

describe("shell.exec scratch dir, background pin lock, and pre-truncation spill", () => {
	it("injects $NIMBLINGS_SCRATCH_DIR scoped by Turn/NodeRun and spills truncated foreground output verbatim", async () => {
		const baseDir = join(makeTempDir("nimblings-shell-scratch-"), "root");
		const scratchManager = createScratchDirectoryManager({
			baseDir,
			namespace: "shell-fg",
		});
		const supervisor = new ShellProcessSupervisor();
		const [handler] = createRealShellToolHandlers({
			supervisor,
			scratchManager,
		});
		const ctx = makeToolContext({
			tool_invocation_id: "inv_fg_1",
			turnId: "turn_fg_1",
		});

		// 1. Verify $NIMBLINGS_SCRATCH_DIR exists, is writable, and persists across calls in the same Turn.
		const envCheck = await handler.execute(
			handler.validate!(
				{
					command:
						'node -e \'const fs=require("node:fs"),p=require("node:path"); const d=process.env.NIMBLINGS_SCRATCH_DIR; fs.writeFileSync(p.join(d,"step1.txt"),"ok"); process.stdout.write(d);\'' ,
				},
				ctx,
			),
			ctx,
		);
		expect(envCheck.ok).toBe(true);
		const envStructured = structuredObject(envCheck.structured);
		const scratchDir = String(envStructured.stdout_preview).trim();
		const expectedScope = scratchManager.lookupScope(
			turnScratchScopeKey("turn_fg_1"),
		);
		expect(expectedScope).toBeDefined();
		expect(scratchDir).toBe(expectedScope!.scratchDir);
		expect(readFileSync(join(scratchDir, "step1.txt"), "utf8")).toBe("ok");
		// Small output should NOT create a spill file.
		expect(envStructured.output_spill_path).toBeUndefined();

		// 2. Truncated foreground command streams full pre-truncation output to spill/ and reports path in modelText & structured.
		const bigCtx = makeToolContext({ tool_invocation_id: "inv_fg_big", turnId: "turn_fg_1" });
		const big = await handler.execute(
			handler.validate!(
				{
					command:
						'node -e \'process.stdout.write("HEAD-" + "0123456789".repeat(500) + "-TAIL")\'',
					output_limit: { max_stdout_bytes: 200, max_stderr_bytes: 200 },
				},
				bigCtx,
			),
			bigCtx,
		);
		expect(big.ok).toBe(true);
		const bigStructured = structuredObject(big.structured);
		expect(bigStructured.stdout_truncated).toBe(true);
		const spillPath = bigStructured.output_spill_path as string;
		expect(typeof spillPath).toBe("string");
		expect(existsSync(spillPath)).toBe(true);
		const spilledContent = readFileSync(spillPath, "utf8");
		expect(spilledContent).toBe("HEAD-" + "0123456789".repeat(500) + "-TAIL");
		expect(bigStructured.output_spill_bytes).toBe(spilledContent.length);
		expect(big.modelText).toContain("the middle is omitted.");
		expect(big.modelText).toContain(`Full output saved to: ${spillPath}`);

		// 3. Ending the Turn removes both scratch/ and spill/.
		scratchManager.endScope(turnScratchScopeKey("turn_fg_1"));
		expect(existsSync(expectedScope!.rootDir)).toBe(false);
		expect(existsSync(spillPath)).toBe(false);
	});

	it("pins the Turn scratch dir while a background command runs and deletes it after stop/exit", async () => {
		const baseDir = join(makeTempDir("nimblings-shell-bg-pin-"), "root");
		const scratchManager = createScratchDirectoryManager({
			baseDir,
			namespace: "shell-bg",
		});
		const supervisor = new ShellProcessSupervisor();
		const [handler] = createRealShellToolHandlers({
			supervisor,
			scratchManager,
		});
		const ctx = makeToolContext({
			tool_invocation_id: "inv_bg_1",
			turnId: "turn_bg_1",
		});

		const started = await handler.execute(
			handler.validate!(
				{
					mode: "background",
					command:
						'node -e \'const fs=require("node:fs"),p=require("node:path"); fs.writeFileSync(p.join(process.env.NIMBLINGS_SCRATCH_DIR,"alive.txt"),"yes"); setInterval(()=>{},1000);\'',
				},
				ctx,
			),
			ctx,
		);
		expect(started.ok).toBe(true);
		const startedStructured = structuredObject(started.structured);
		const processRef = startedStructured.process_ref as string;
		const scope = scratchManager.lookupScope(turnScratchScopeKey("turn_bg_1"))!;
		expect(scope).toBeDefined();

		// Turn ends while the background process is still running -> scope MUST remain pinned!
		scratchManager.endScope(turnScratchScopeKey("turn_bg_1"));
		expect(existsSync(scope.scratchDir)).toBe(true);
		expect(
			scratchManager.activePins(turnScratchScopeKey("turn_bg_1")),
		).toContain(processRef);

		// Once stopped, the background pin releases and the ended scope cleans up immediately.
		const stopped = await supervisor.stop(processRef);
		expect(stopped.found).toBe(true);
		expect(existsSync(scope.rootDir)).toBe(false);
		expect(scratchManager.hasScope(turnScratchScopeKey("turn_bg_1"))).toBe(
			false,
		);
	});

	it("pins the Turn scratch dir when a foreground command is detached to background and cleans up on natural exit", async () => {
		const baseDir = join(makeTempDir("nimblings-shell-detach-pin-"), "root");
		const scratchManager = createScratchDirectoryManager({
			baseDir,
			namespace: "shell-detach",
		});
		const supervisor = new ShellProcessSupervisor();
		const [handler] = createRealShellToolHandlers({
			supervisor,
			scratchManager,
		});
		const ctx = makeToolContext({
			tool_invocation_id: "inv_detach_1",
			turnId: "turn_detach_1",
		});
		const processRef = "process_inv_detach_1";

		const runningPromise = handler.execute(
			handler.validate!(
				{
					command:
						'node -e \'const fs=require("node:fs"),p=require("node:path"); setTimeout(()=>{ fs.writeFileSync(p.join(process.env.NIMBLINGS_SCRATCH_DIR,"done.txt"),"ok"); process.exit(0); }, 250);\'',
				},
				ctx,
			),
			ctx,
		);

		// Wait briefly for the foreground process to register, then detach it to background.
		let outcome: ReturnType<ShellProcessSupervisor["detachForeground"]> = "not_foreground";
		const deadline = Date.now() + testTime(2_000);
		while (outcome === "not_foreground" && Date.now() < deadline) {
			outcome = supervisor.detachForeground(processRef, () => true);
			if (outcome === "not_foreground") {
				await new Promise((r) => setTimeout(r, 15));
			}
		}
		expect(outcome).toBe("detached");

		const result = await runningPromise;
		expect(result.ok).toBe(true);
		const resultStructured = structuredObject(result.structured);
		expect(resultStructured.moved_to_background).toBe(true);

		const scope = scratchManager.lookupScope(
			turnScratchScopeKey("turn_detach_1"),
		)!;
		expect(scope).toBeDefined();

		// End the Turn while the detached command is still finishing its timer.
		scratchManager.endScope(turnScratchScopeKey("turn_detach_1"));
		expect(existsSync(scope.scratchDir)).toBe(true);

		// Wait for natural exit: once it closes, the pin releases and the scope disappears.
		const exitDeadline = Date.now() + testTime(3_000);
		while (existsSync(scope.rootDir) && Date.now() < exitDeadline) {
			await new Promise((r) => setTimeout(r, 20));
		}
		expect(existsSync(scope.rootDir)).toBe(false);
		expect(scratchManager.hasScope(turnScratchScopeKey("turn_detach_1"))).toBe(
			false,
		);
	});

	it("prefers node_run_id over turn_id for AINode provenance and spills truncated background output", async () => {
		const baseDir = join(makeTempDir("nimblings-shell-node-bg-"), "root");
		const scratchManager = createScratchDirectoryManager({
			baseDir,
			namespace: "node-bg",
		});
		const supervisor = new ShellProcessSupervisor();
		const [handler] = createRealShellToolHandlers({
			supervisor,
			scratchManager,
		});

		const nodeCtx = makeToolContext({
			tool_invocation_id: "inv_node_1",
			surface: "ai_node_tool_call",
			turnId: "turn_inside_node",
			nodeRunId: "node_run_42",
		});
		const nodeRes = await handler.execute(
			handler.validate!({ command: "node -e 'process.stdout.write(process.env.NIMBLINGS_SCRATCH_DIR)'" }, nodeCtx),
			nodeCtx,
		);
		expect(nodeRes.ok).toBe(true);
		const nodeScope = scratchManager.lookupScope(
			nodeRunScratchScopeKey("node_run_42"),
		);
		expect(nodeScope).toBeDefined();
		expect(
			scratchManager.hasScope(turnScratchScopeKey("turn_inside_node")),
		).toBe(false);
		expect(
			String(structuredObject(nodeRes.structured).stdout_preview).trim(),
		).toBe(nodeScope!.scratchDir);
		scratchManager.endScope(nodeRunScratchScopeKey("node_run_42"));
		expect(existsSync(nodeScope!.rootDir)).toBe(false);

		// Background process emitting truncated output streams full bytes to spill/ visible via snapshot & stop.
		const bgCtx = makeToolContext({ tool_invocation_id: "inv_bg_spill", turnId: "turn_bg_spill" });
		const expectedPayload = "BG-HEAD-" + "abcdefghij".repeat(60) + "-BG-TAIL";
		const started = await handler.execute(
			handler.validate!(
				{
					mode: "background",
					command: `node -e 'process.stdout.write(${JSON.stringify(expectedPayload)}); setInterval(()=>{},1000);'`,
					output_limit: { max_stdout_bytes: 120, max_stderr_bytes: 120 },
					readiness: { kind: "stdout_regex", pattern: "-BG-TAIL", timeout_ms: testTime(3_000) },
				},
				bgCtx,
			),
			bgCtx,
		);
		expect(started.ok).toBe(true);
		const processRef = structuredObject(started.structured).process_ref as string;
		const snap = supervisor.snapshot(processRef);
		expect(snap?.spill).toBeDefined();
		expect(readFileSync(snap!.spill!.path, "utf8")).toBe(expectedPayload);

		const stopped = await supervisor.stop(processRef);
		expect(stopped.spill?.bytes).toBe(expectedPayload.length);
		expect(readFileSync(stopped.spill!.path, "utf8")).toBe(expectedPayload);
		scratchManager.endScope(turnScratchScopeKey("turn_bg_spill"));
		expect(existsSync(stopped.spill!.path)).toBe(false);
	});
});

describe("Scratch directory ownership and cleanup", () => {
	it("enforces exclusive namespace ownership and refuses deleting swapped/symlinked directories", () => {
		const baseDir = join(makeTempDir("nimblings-m1-"), "root");
		const first = createScratchDirectoryManager({
			baseDir,
			namespace: "shared-ns",
		});
		const second = createScratchDirectoryManager({
			baseDir,
			namespace: "shared-ns",
		});

		const scopeA = first.ensureScope(turnScratchScopeKey("turn_a"));
		writeFileSync(join(scopeA.scratchDir, "mine.txt"), "keep", "utf8");

		// Second manager using the same namespace must fail instead of taking over or wiping first's directory.
		expect(() => second.ensureScope(turnScratchScopeKey("turn_b"))).toThrow(
			/already exists/i,
		);
		expect(readFileSync(join(scopeA.scratchDir, "mine.txt"), "utf8")).toBe("keep");

		// Duplicate pin IDs are refcounted so one release does not drop another holder's pin (N3).
		const rel1 = first.pin(turnScratchScopeKey("turn_a"), "dup_pin");
		const rel2 = first.pin(turnScratchScopeKey("turn_a"), "dup_pin");
		first.endScope(turnScratchScopeKey("turn_a"));
		rel1();
		expect(existsSync(scopeA.rootDir)).toBe(true);
		rel2();
		expect(existsSync(scopeA.rootDir)).toBe(false);

		// Swapping a tracked scope directory with a symlink/unrelated dir must prevent recursive deletion.
		if (process.platform !== "win32") {
			const victim = makeTempDir("nimblings-m1-victim-");
			writeFileSync(join(victim, "precious.txt"), "do-not-delete", "utf8");
			const scopeC = first.ensureScope(turnScratchScopeKey("turn_swap"));
			const movedAside = `${scopeC.rootDir}.aside`;
			renameSync(scopeC.rootDir, movedAside);
			symlinkSync(victim, scopeC.rootDir);

			expect(() => first.ensureScope(turnScratchScopeKey("turn_swap"))).toThrow(
				/symlinked scratch directory|identity changed/i,
			);
			first.endScope(turnScratchScopeKey("turn_swap"));
			expect(readFileSync(join(victim, "precious.txt"), "utf8")).toBe("do-not-delete");
			rmSync(movedAside, { recursive: true, force: true });
		}
		first.disposeAll();
	});

	it("creates spill files exclusively without overwriting pre-existing files, symlinks, or hardlinks and caps maxSpillBytes", () => {
		const spillDir = join(makeTempDir("nimblings-m2-"), "spill");
		mkdirSync(spillDir, { recursive: true, mode: 0o700 });
		const collidingPath = join(spillDir, "dup_cmd.log");
		writeFileSync(collidingPath, "ORIGINAL-CONTENT", "utf8");

		// Collision with pre-existing regular file -> allocates fresh unique file, never truncates original.
		const writer1 = new ShellOutputSpillWriter({
			spillDir,
			fileId: "dup_cmd",
			maxModelBytes: 10,
			outputLimit: { max_stdout_bytes: 10, max_stderr_bytes: 10 },
			maxSpillBytes: Number.POSITIVE_INFINITY,
		});
		writer1.push("stdout", "NEW-SPILL-CONTENT-0123456789");
		writer1.close();
		const snap1 = writer1.snapshot();
		expect(snap1).toBeDefined();
		expect(snap1!.path).not.toBe(collidingPath);
		expect(readFileSync(collidingPath, "utf8")).toBe("ORIGINAL-CONTENT");
		expect(readFileSync(snap1!.path, "utf8")).toBe("NEW-SPILL-CONTENT-0123456789");
		if (process.platform !== "win32") {
			expect(lstatSync(snap1!.path).mode & 0o777).toBe(0o400);
		}

		// Collision with symlink and hardlink targets must never overwrite linked targets.
		if (process.platform !== "win32") {
			const outside = makeTempDir("nimblings-m2-outside-");
			const symTarget = join(outside, "sym-victim.txt");
			writeFileSync(symTarget, "SYM-INTACT", "utf8");
			symlinkSync(symTarget, join(spillDir, "sym_cmd.log"));

			const writer2 = new ShellOutputSpillWriter({
				spillDir,
				fileId: "sym_cmd",
				maxModelBytes: 5,
				outputLimit: { max_stdout_bytes: 5, max_stderr_bytes: 5 },
			});
			writer2.push("stdout", "SPILL-FOR-SYM-CMD");
			writer2.close();
			expect(readFileSync(symTarget, "utf8")).toBe("SYM-INTACT");
			expect(writer2.snapshot()?.path).not.toBe(join(spillDir, "sym_cmd.log"));

			const hardTarget = join(outside, "hard-victim.txt");
			writeFileSync(hardTarget, "HARD-INTACT", "utf8");
			linkSync(hardTarget, join(spillDir, "hard_cmd.log"));
			const writer3 = new ShellOutputSpillWriter({
				spillDir,
				fileId: "hard_cmd",
				maxModelBytes: 5,
				outputLimit: { max_stdout_bytes: 5, max_stderr_bytes: 5 },
			});
			writer3.push("stdout", "SPILL-FOR-HARD-CMD");
			writer3.close();
			expect(readFileSync(hardTarget, "utf8")).toBe("HARD-INTACT");
			expect(writer3.snapshot()?.path).not.toBe(join(spillDir, "hard_cmd.log"));
		}

		// Oversized maxSpillBytes is clamped to DEFAULT_MAX_SHELL_SPILL_BYTES (N1).
		const writerCap = new ShellOutputSpillWriter({
			spillDir,
			fileId: "cap_clamp",
			maxModelBytes: 10,
			outputLimit: { max_stdout_bytes: 10, max_stderr_bytes: 10 },
			maxSpillBytes: DEFAULT_MAX_SHELL_SPILL_BYTES * 10,
		});
		expect((writerCap as unknown as { maxSpillBytes: number }).maxSpillBytes).toBe(
			DEFAULT_MAX_SHELL_SPILL_BYTES,
		);
	});

	it("keeps background pin held after leader shell exits until child in process group exits, and retains pin on observer registration failure", async () => {
		if (process.platform === "win32") return;
		const baseDir = join(makeTempDir("nimblings-m3-"), "root");
		const scratchManager = createScratchDirectoryManager({
			baseDir,
			namespace: "m3-pg",
		});
		const supervisor = new ShellProcessSupervisor();
		const [handler] = createRealShellToolHandlers({
			supervisor,
			scratchManager,
		});
		const ctx = makeToolContext({
			tool_invocation_id: "inv_m3_pg",
			turnId: "turn_m3_pg",
		});

		// Leader shell spawns a child that sleeps 350ms, writes a marker to $NIMBLINGS_SCRATCH_DIR, then exits; leader exits immediately.
		const started = await handler.execute(
			handler.validate!(
				{
					mode: "background",
					command:
						'sh -c \'(sleep 0.35 && printf alive > "$NIMBLINGS_SCRATCH_DIR/grandchild.txt") </dev/null >/dev/null 2>&1 & echo LEADER_DONE; exit 0\'',
					readiness: { kind: "stdout_regex", pattern: "LEADER_DONE", timeout_ms: testTime(3_000) },
				},
				ctx,
			),
			ctx,
		);
		expect(started.ok).toBe(true);
		const processRef = structuredObject(started.structured).process_ref as string;
		const scopeKey = turnScratchScopeKey("turn_m3_pg");
		const scope = scratchManager.lookupScope(scopeKey)!;
		expect(scope).toBeDefined();

		// Wait until leader has closed while grandchild is still alive.
		const leaderDeadline = Date.now() + testTime(2_000);
		while (supervisor.snapshot(processRef)?.status !== "exited" && Date.now() < leaderDeadline) {
			await new Promise((r) => setTimeout(r, 15));
		}
		expect(supervisor.snapshot(processRef)?.status).toBe("exited");

		// End Turn while grandchild is still alive -> directory MUST remain pinned!
		scratchManager.endScope(scopeKey);
		expect(existsSync(scope.scratchDir)).toBe(true);
		expect(scratchManager.activePins(scopeKey)).toContain(processRef);

		// Once grandchild finishes (~350ms), pin releases automatically and cleans up the scope.
		const cleanupDeadline = Date.now() + testTime(3_000);
		while (existsSync(scope.rootDir) && Date.now() < cleanupDeadline) {
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(existsSync(scope.rootDir)).toBe(false);
		expect(scratchManager.hasScope(scopeKey)).toBe(false);

		// Observer registration throwing while process stays alive retains pin until explicitly stopped.
		const retainedSupervisor = new ShellProcessSupervisor({
			killGraceMs: 25,
			spawnObserver: {
				prepareSpawn() {
					return {
						environment: {},
						spawned() {
							throw new Error("observer registration boom");
						},
					};
				},
			},
		});
		// Stub stopObservedChild to simulate a stubborn process group whose cleanup fails so observer retains ownership.
		(retainedSupervisor as unknown as { stopObservedChild: () => Promise<void> }).stopObservedChild =
			async () => {
				throw new Error("simulated cleanup failure");
			};
		const [obsHandler] = createRealShellToolHandlers({
			supervisor: retainedSupervisor,
			scratchManager,
		});
		const obsCtx = makeToolContext({ tool_invocation_id: "inv_m3_obs", turnId: "turn_m3_obs" });
		const obsRes = await obsHandler.execute(
			obsHandler.validate!(
				{
					mode: "background",
					command: "node -e 'setInterval(()=>{}, 1000)'",
				},
				obsCtx,
			),
			obsCtx,
		);
		expect(obsRes.ok).toBe(false);
		const retainedRef = structuredObject(obsRes.structured).process_ref as string;
		expect(retainedRef).toMatch(/^observer_cleanup_/);
		const obsScopeKey = turnScratchScopeKey("turn_m3_obs");
		const obsScope = scratchManager.lookupScope(obsScopeKey)!;
		scratchManager.endScope(obsScopeKey);
		expect(existsSync(obsScope.rootDir)).toBe(true);
		const stoppedRetained = await retainedSupervisor.stop(retainedRef);
		expect(stoppedRetained.found).toBe(true);
		expect(existsSync(obsScope.rootDir)).toBe(false);
	});

	it("defers disposeAll deletion while pinned and cleans up scope + namespace on final pin release", () => {
		const baseDir = join(makeTempDir("nimblings-m4-"), "root");
		const manager = createScratchDirectoryManager({
			baseDir,
			namespace: "m4-ns",
		});
		const key = turnScratchScopeKey("turn_m4");
		const scope = manager.ensureScope(key);
		const releasePin = manager.pin(key, "live_proc");

		manager.disposeAll();
		expect(existsSync(scope.rootDir)).toBe(true);
		expect(existsSync(manager.namespaceDir)).toBe(true);

		releasePin();
		expect(existsSync(scope.rootDir)).toBe(false);
		expect(existsSync(manager.namespaceDir)).toBe(false);
	});

	it("cleans invocation fallback scopes and releases pin if handback.schedule throws", async () => {
		const baseDir = join(makeTempDir("nimblings-m5-"), "root");
		const scratchManager = createScratchDirectoryManager({
			baseDir,
			namespace: "m5-ns",
		});
		const supervisor = new ShellProcessSupervisor();
		const [handler] = createRealShellToolHandlers({
			supervisor,
			scratchManager,
		});

		// 1. Invocation fallback (no node_run_id, no turn_id) cleans up immediately after foreground execution.
		const fallbackCtx = makeToolContext({ tool_invocation_id: "inv_fallback_fg" });
		const fgRes = await handler.execute(
			handler.validate!({ command: "node -e 'process.stdout.write(process.env.NIMBLINGS_SCRATCH_DIR)'" }, fallbackCtx),
			fallbackCtx,
		);
		expect(fgRes.ok).toBe(true);
		const fallbackDir = String(structuredObject(fgRes.structured).stdout_preview).trim();
		expect(existsSync(fallbackDir)).toBe(false);
		expect(
			scratchManager.hasScope(invocationScratchScopeKey("inv_fallback_fg")),
		).toBe(false);

		// 2. Invocation fallback with a background process stays pinned until the background process stops.
		const fallbackBgCtx = makeToolContext({ tool_invocation_id: "inv_fallback_bg" });
		const bgRes = await handler.execute(
			handler.validate!(
				{ mode: "background", command: "node -e 'setInterval(()=>{}, 1000)'" },
				fallbackBgCtx,
			),
			fallbackBgCtx,
		);
		expect(bgRes.ok).toBe(true);
		const bgRef = structuredObject(bgRes.structured).process_ref as string;
		const bgScope = scratchManager.lookupScope(
			invocationScratchScopeKey("inv_fallback_bg"),
		)!;
		expect(existsSync(bgScope.rootDir)).toBe(true);
		await supervisor.stop(bgRef);
		expect(existsSync(bgScope.rootDir)).toBe(false);

		// 3. Throwing handback.schedule still releases invocation pin cleanly (N4).
		const [handbackHandler] = createRealShellToolHandlers({
			supervisor,
			scratchManager,
			handback: {
				record: () => true,
				schedule: () => {
					throw new Error("schedule failed");
				},
			},
		});
		const hbCtx = makeToolContext({ tool_invocation_id: "inv_hb_throw", turnId: "turn_hb" });
		await expect(
			handbackHandler.execute(
				handbackHandler.validate!({ command: "echo hi", handback_seconds: 30 }, hbCtx),
				hbCtx,
			),
		).rejects.toThrow(/schedule failed/);
		expect(scratchManager.activePins(turnScratchScopeKey("turn_hb"))).toEqual(
			[],
		);
		scratchManager.endScope(turnScratchScopeKey("turn_hb"));
		scratchManager.disposeAll();
	});

	it("spills raw pre-router bytes verbatim (ANSI, split UTF-8, invalid UTF-8, interleaved stdout/stderr, and final writes)", async () => {
		const spillDir = join(makeTempDir("nimblings-m6-unit-"), "spill");
		const writer = new ShellOutputSpillWriter({
			spillDir,
			fileId: "raw_bytes",
			maxModelBytes: 16,
			outputLimit: { max_stdout_bytes: 16, max_stderr_bytes: 16 },
		});
		const ansiChunk = Buffer.from("\x1b[31mRED\x1b[0m", "utf8");
		// Split 4-byte UTF-8 emoji (F0 9F 9A 80) across two chunks + invalid raw bytes (FF FE 80).
		const splitUtf8Part1 = Buffer.from([0xf0, 0x9f]);
		const splitUtf8Part2 = Buffer.from([0x9a, 0x80]);
		const invalidRaw = Buffer.from([0xff, 0xfe, 0x80]);
		const tailStderr = Buffer.from("-ERR-TAIL", "utf8");

		writer.pushBytes("stdout", ansiChunk);
		writer.pushBytes("stderr", splitUtf8Part1);
		writer.pushBytes("stderr", splitUtf8Part2);
		writer.pushBytes("stdout", invalidRaw);
		writer.pushBytes("stderr", tailStderr);
		writer.close();

		const expectedBytes = Buffer.concat([
			ansiChunk,
			splitUtf8Part1,
			splitUtf8Part2,
			invalidRaw,
			tailStderr,
		]);
		const snap = writer.snapshot()!;
		expect(snap).toBeDefined();
		expect(snap.bytes).toBe(expectedBytes.length);
		expect(snap.total_bytes).toBe(expectedBytes.length);
		expect(readFileSync(snap.path)).toEqual(expectedBytes);

		// End-to-end via ShellProcessSupervisor: ANSI codes & raw bytes stay intact in spill while modelText strips ANSI.
		const baseDir = join(makeTempDir("nimblings-m6-e2e-"), "root");
		const scratchManager = createScratchDirectoryManager({
			baseDir,
			namespace: "m6-e2e",
		});
		const supervisor = new ShellProcessSupervisor();
		const [handler] = createRealShellToolHandlers({
			supervisor,
			scratchManager,
		});
		const ctx = makeToolContext({
			tool_invocation_id: "inv_m6_e2e",
			turnId: "turn_m6_e2e",
		});
		const script = [
			'process.stdout.write(Buffer.from("\\x1b[32mSTART\\x1b[0m" + "a".repeat(80)));',
			'process.stderr.write(Buffer.from([0xff, 0xfe, 0x45, 0x52, 0x52]));',
			'process.stdout.write(Buffer.from("FINAL-TAIL-BYTES"));',
		].join("");
		const res = await handler.execute(
			handler.validate!(
				{
					command: `node -e '${script}'`,
					output_limit: { max_stdout_bytes: 40, max_stderr_bytes: 40 },
				},
				ctx,
			),
			ctx,
		);
		expect(res.ok).toBe(true);
		const structured = structuredObject(res.structured);
		const spillPath = structured.output_spill_path as string;
		const rawSpill = readFileSync(spillPath);
		expect(rawSpill.includes(Buffer.from("\x1b[32mSTART\x1b[0m"))).toBe(true);
		expect(rawSpill.includes(Buffer.from([0xff, 0xfe, 0x45, 0x52, 0x52]))).toBe(true);
		expect(rawSpill.includes(Buffer.from("FINAL-TAIL-BYTES"))).toBe(true);
		// Model text remains ANSI-stripped.
		expect(res.modelText).not.toContain("\x1b[32m");
		scratchManager.disposeAll();
	});

	it("refuses deleting swapped real scope or subdir directories on both endScope() and disposeAll()", () => {
		const baseDir = join(makeTempDir("nimblings-r1-"), "root");
		const manager = createScratchDirectoryManager({
			baseDir,
			namespace: "r1-ns",
		});

		// Case 1: Replace scope rootDir with another real directory containing files.
		const scopeRootKey = turnScratchScopeKey("turn_r1_root");
		const scopeRoot = manager.ensureScope(scopeRootKey);
		const movedRoot = `${scopeRoot.rootDir}.orig`;
		renameSync(scopeRoot.rootDir, movedRoot);
		mkdirSync(scopeRoot.rootDir, { mode: 0o700 });
		const rootVictimFile = join(scopeRoot.rootDir, "real-dir-file.txt");
		writeFileSync(rootVictimFile, "keep-root-swap", "utf8");

		manager.endScope(scopeRootKey);
		expect(readFileSync(rootVictimFile, "utf8")).toBe("keep-root-swap");

		// Case 2: Replace managed scratch/ subdirectory with another real directory containing files.
		const scopeSubKey = turnScratchScopeKey("turn_r1_sub");
		const scopeSub = manager.ensureScope(scopeSubKey);
		const movedSub = `${scopeSub.scratchDir}.orig`;
		renameSync(scopeSub.scratchDir, movedSub);
		mkdirSync(scopeSub.scratchDir, { mode: 0o700 });
		const subVictimFile = join(scopeSub.scratchDir, "sub-dir-file.txt");
		writeFileSync(subVictimFile, "keep-sub-swap", "utf8");

		manager.endScope(scopeSubKey);
		expect(readFileSync(subVictimFile, "utf8")).toBe("keep-sub-swap");

		// disposeAll() uses non-recursive rmdirSync on namespaceDir and must NOT wipe either swapped real directory.
		manager.disposeAll();
		expect(readFileSync(rootVictimFile, "utf8")).toBe("keep-root-swap");
		expect(readFileSync(subVictimFile, "utf8")).toBe("keep-sub-swap");

		rmSync(movedRoot, { recursive: true, force: true });
		rmSync(movedSub, { recursive: true, force: true });
	});

	it("retains scratch pin for plain foreground commands when a process-group child outlives the shell leader", async () => {
		if (process.platform === "win32") return;
		const baseDir = join(makeTempDir("nimblings-r2-"), "root");
		const scratchManager = createScratchDirectoryManager({
			baseDir,
			namespace: "r2-fg-pg",
		});
		const supervisor = new ShellProcessSupervisor();
		const [handler] = createRealShellToolHandlers({
			supervisor,
			scratchManager,
		});
		const ctx = makeToolContext({
			tool_invocation_id: "inv_r2_fg",
			turnId: "turn_r2_fg",
		});

		// Plain foreground command (no handback): leader exits immediately while grandchild in its process group sleeps 350ms.
		const res = await handler.execute(
			handler.validate!(
				{
					mode: "foreground",
					command:
						'sh -c \'(sleep 0.35 && printf fg-child > "$NIMBLINGS_SCRATCH_DIR/fg_grandchild.txt") </dev/null >/dev/null 2>&1 & echo FG_LEADER_DONE; exit 0\'',
				},
				ctx,
			),
			ctx,
		);
		expect(res.ok).toBe(true);
		const scopeKey = turnScratchScopeKey("turn_r2_fg");
		const scope = scratchManager.lookupScope(scopeKey)!;
		expect(scope).toBeDefined();

		// End Turn immediately after foreground returns -> grandchild still runs, so scope MUST stay pinned!
		scratchManager.endScope(scopeKey);
		expect(existsSync(scope.scratchDir)).toBe(true);
		expect(scratchManager.activePins(scopeKey)).toContain("process_inv_r2_fg");

		// Once grandchild exits, pin releases automatically and cleans up the scope.
		const deadline = Date.now() + testTime(3_000);
		while (existsSync(scope.rootDir) && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(existsSync(scope.rootDir)).toBe(false);
		expect(scratchManager.hasScope(scopeKey)).toBe(false);
	});

	it("re-verifies managed directory identities before deferred spill creation and abandons spill without mutating swapped target", async () => {
		if (process.platform === "win32") return;
		const baseDir = join(makeTempDir("nimblings-r3-"), "root");
		const scratchManager = createScratchDirectoryManager({
			baseDir,
			namespace: "r3-spill-swap",
		});
		const supervisor = new ShellProcessSupervisor();
		const [handler] = createRealShellToolHandlers({
			supervisor,
			scratchManager,
		});
		const scopeKey = turnScratchScopeKey("turn_r3_swap");
		const scope = scratchManager.ensureScope(scopeKey);

		const externalTarget = makeTempDir("nimblings-r3-external-");
		const externalSpill = join(externalTarget, "spill");
		mkdirSync(externalSpill, { mode: 0o755 });
		chmodSync(externalSpill, 0o755);

		const ctx = makeToolContext({ tool_invocation_id: "inv_r3_swap", turnId: "turn_r3_swap" });
		// Command waits 200ms before exceeding the spill threshold, giving time to swap scope.rootDir mid-flight.
		const running = handler.execute(
			handler.validate!(
				{
					mode: "foreground",
					command:
						'node -e \'setTimeout(()=>{ process.stdout.write("START-" + "Z".repeat(400) + "-END"); }, 220)\'',
					output_limit: { max_stdout_bytes: 80, max_stderr_bytes: 80 },
				},
				ctx,
			),
			ctx,
		);

		await new Promise((r) => setTimeout(r, 60));
		const movedOrig = `${scope.rootDir}.orig`;
		renameSync(scope.rootDir, movedOrig);
		symlinkSync(externalTarget, scope.rootDir);

		const res = await running;
		// Shell command still succeeds with normal stdout output, but spill was safely abandoned.
		expect(res.ok).toBe(true);
		const structured = structuredObject(res.structured);
		expect(structured.stdout_truncated).toBe(true);
		expect(structured.output_spill_path).toBeUndefined();
		// Swapped external directory received ZERO new files and kept its original 0755 permissions.
		expect(readdirSync(externalSpill)).toEqual([]);
		expect(lstatSync(externalSpill).mode & 0o777).toBe(0o755);

		rmSync(movedOrig, { recursive: true, force: true });
		scratchManager.disposeAll();
	});
});

it("resolves managed file targets and refuses inbox writes, traversal and symlinks", async () => {
	const scratchManager = createScratchDirectoryManager({
		baseDir: makeTempDir("nim6-"),
	});
	const ctx = makeToolContext({ nodeRunId: "node", scratchManager });
	const scope = scratchManager.ensureScope(nodeRunScratchScopeKey("node"));
	const handler = fileWriteHandler();
	const write = async (path: string, context = ctx) =>
		handler.execute(
			await handler.validate!({ path, content: "ok" }, context),
			context,
		);
	for (const path of ["@scratch/a", "@run/out/a"])
		expect((await write(path)).ok).toBe(true);
	expect(readFileSync(join(scope.runDir!, "out/a"), "utf8")).toBe("ok");
	expect(readFileSync(join(scope.scratchDir, "a"), "utf8")).toBe("ok");
	symlinkSync(scope.scratchDir, join(scope.runDir!, "out/link"));
	for (const path of [
		"@run/in/a",
		"@run/out/../in/a",
		"@scratch/../a",
		"@run/out/link/b",
		join(scope.runDir!, "in/a"),
	])
		expect((await write(path)).ok).toBe(false);
	expect(
		(
			await write(
				"@run/out/b",
				makeToolContext({ turnId: "t", scratchManager }),
			)
		).ok,
	).toBe(false);

	// P0-2: cross-scope direct path access under manager.baseDir must be denied, never fall back to workspace.
	const otherCtx = makeToolContext({ nodeRunId: "other-node", scratchManager });
	scratchManager.ensureScope(nodeRunScratchScopeKey("other-node"));
	expect((await write(join(scope.runDir!, "out/poison.txt"), otherCtx)).ok).toBe(
		false,
	);
	expect((await write(join(scope.scratchDir, "poison.txt"), otherCtx)).ok).toBe(
		false,
	);

	// P1-3: reject backslashes and empty root paths on file tools.
	for (const badPath of ["@scratch", "@scratch/", "@run/out", "@run/out/", "@scratch\\evil.txt"]) {
		expect((await write(badPath)).ok).toBe(false);
	}

	// P1-1: protectInbox -> unprotectInbox -> re-write nested dir must succeed without EACCES.
	const nestedDir = join(scope.runDir!, "in/sub/deep");
	mkdirSync(nestedDir, { recursive: true, mode: 0o700 });
	writeFileSync(join(nestedDir, "one.txt"), "1");
	scratchManager.protectInbox(nodeRunScratchScopeKey("node"), [
		join(scope.runDir!, "in/sub"),
		nestedDir,
	]);
	scratchManager.unprotectInbox(nodeRunScratchScopeKey("node"));
	writeFileSync(join(nestedDir, "two.txt"), "2");
	scratchManager.protectInbox(nodeRunScratchScopeKey("node"), [
		join(scope.runDir!, "in/sub"),
		nestedDir,
	]);

	scratchManager.disposeAll();
});

it("reclaims only dead owned namespaces, including protected inboxes, without following links", () => {
	const baseDir = makeTempDir("scratch-gc-");
	const outside = makeTempDir("scratch-target-");
	const inbox = join(baseDir, "pid-900001-aa", "run", "in");
	mkdirSync(inbox, { recursive: true });
	writeFileSync(join(inbox, "file"), "abc");
	writeFileSync(join(outside, "keep"), "safe");
	symlinkSync(outside, join(inbox, "link"));
	chmodSync(inbox, 0o500);
	const keep = ["pid-900002-b", "pid-900003-c", "pid-" + process.pid + "-d", "pid-09-f", "other"];
	for (const name of keep) mkdirSync(join(baseDir, name));
	symlinkSync(outside, join(baseDir, "pid-900004-e"));
	const result = cleanupDeadScratchNamespaces({ baseDir, excludeNamespace: keep[1], isProcessAlive: pid => pid === 900002 });
	expect(result.removedNamespaces).toEqual(["pid-900001-aa"]);
	expect(result.freedBytes).toBe(3);
	expect(result.skippedAlive).toContain(keep[0]);
	expect(result.errors).toHaveLength(1);
	expect(readdirSync(baseDir).sort()).toEqual([...keep, "pid-900004-e"].sort());
	expect(cleanupDeadScratchNamespaces({ baseDir: join(baseDir, "pid-900004-e") }).errors).toHaveLength(1);
	expect(readFileSync(join(outside, "keep"), "utf8")).toBe("safe");
	expect(cleanupDeadScratchNamespaces({ baseDir: inbox })).toEqual({ removedNamespaces: [], skippedAlive: [], errors: [], freedBytes: 0 });
});
