import { describe, expect, it, vi } from "vitest";

import {
	ReplayResourceObservationError,
	type ReplayResourceProcessRoot,
} from "../../../tooling/replay/engine/replayResourceContract";
import {
	DarwinReplayResourceObserver,
	darwinReplayResourceCapabilityReport,
} from "../../../tooling/replay/engine/replayResourceDarwin";
import {
	classifyLsofFailure,
	filterLsofSnapshot,
	parseLsofFieldOutput,
} from "../../../tooling/replay/engine/replayResourceLsof";

describe("RESOURCE-001 Darwin replay resource observation", () => {
	it("skips lsof for an empty release batch", async () => {
		const runLsof = vi.fn();
		await expect(new DarwinReplayResourceObserver({ runLsof }).arePortsReleased([])).resolves.toEqual([]);
		expect(runLsof).not.toHaveBeenCalled();
	});

	it("retries one transient lsof failure but rejects two consecutive failures", async () => {
		let transientCalls = 0;
		const receivedRoots: ReplayResourceProcessRoot[][] = [];
		const transientObserver = new DarwinReplayResourceObserver({
			runLsof: async (roots = []) => {
				transientCalls += 1;
				receivedRoots.push([...roots]);
				if (transientCalls === 1) throw new Error("transient fixture failure");
				return "p120\0g120\0R1\0cnode\0";
			},
		});

		await expect(
			transientObserver.snapshot([{ pid: 120, process_group_id: 120 }]),
		).resolves.toMatchObject({ processes: [{ pid: 120 }] });
		expect(transientCalls).toBe(2);
		expect(receivedRoots).toEqual([
			[{ pid: 120, process_group_id: 120 }],
			[{ pid: 120, process_group_id: 120 }],
		]);

		let persistentCalls = 0;
		const persistentObserver = new DarwinReplayResourceObserver({
			runLsof: async () => {
				persistentCalls += 1;
				throw new Error("persistent fixture failure");
			},
		});
		await expect(persistentObserver.snapshot([])).rejects.toThrow(
			"persistent fixture failure",
		);
		expect(persistentCalls).toBe(2);
	});

	it("classifies only a closed Darwin command-failure vocabulary", () => {
		expect(classifyLsofFailure({
			code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
			killed: true,
			signal: "SIGKILL",
		})).toBe("command_max_buffer");
		expect(classifyLsofFailure({ code: "ETIMEDOUT" })).toBe(
			"command_timeout",
		);
		expect(classifyLsofFailure({
			killed: true,
			signal: "SIGKILL",
		})).toBe("command_timeout");
		expect(classifyLsofFailure({ code: 2 })).toBe(
			"command_exit_status",
		);
		expect(classifyLsofFailure({ code: "EAGAIN" })).toBe(
			"command_spawn_error",
		);
		expect(classifyLsofFailure({})).toBe("unknown");
	});

	it("retains the bounded final reason after the existing retry is exhausted", async () => {
		let calls = 0;
		const observer = new DarwinReplayResourceObserver({
			runLsof: async () => {
				calls += 1;
				throw new ReplayResourceObservationError(
					calls === 1 ? "command_timeout" : "command_exit_status",
				);
			},
		});

		await expect(observer.snapshot([])).rejects.toMatchObject({
			name: "ReplayResourceObservationError",
			message: "Replay resource observation failed.",
			reason: "command_exit_status",
		});
		expect(calls).toBe(2);
	});

	it("starts the existing retry when a raw lsof attempt does not settle by its command boundary", async () => {
		vi.useFakeTimers();
		try {
			let calls = 0;
			const observer = new DarwinReplayResourceObserver({
				runLsof: () => {
					calls += 1;
					if (calls === 1) return new Promise(() => undefined);
					return Promise.resolve("");
				},
			});
			const snapshot = observer.snapshot([]);
			expect(vi.getTimerCount()).toBe(1);

			await vi.advanceTimersByTimeAsync(2_001);

			await expect(snapshot).resolves.toEqual({
				processes: [],
				files: [],
				sockets: [],
			});
			expect(calls).toBe(2);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("fails closed after exactly two raw lsof attempts miss their command boundaries", async () => {
		vi.useFakeTimers();
		try {
			let calls = 0;
			const observer = new DarwinReplayResourceObserver({
				runLsof: () => {
					calls += 1;
					return new Promise(() => undefined);
				},
			});
			const snapshot = observer.snapshot([]);
			const rejected = expect(snapshot).rejects.toMatchObject({
				name: "ReplayResourceObservationError",
				message: "Replay resource observation failed.",
				reason: "command_timeout",
			});

			await vi.advanceTimersByTimeAsync(4_001);

			await rejected;
			expect(calls).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("accepts the existing retry when it settles inside its own command boundary", async () => {
		vi.useFakeTimers();
		try {
			let calls = 0;
			const observer = new DarwinReplayResourceObserver({
				runLsof: () => {
					calls += 1;
					if (calls === 1) {
						return Promise.reject(
							new ReplayResourceObservationError("command_timeout"),
						);
					}
					return new Promise((resolve) => {
						setTimeout(() => resolve(""), 1_900);
					});
				},
			});
			const snapshot = observer.snapshot([]);

			await vi.advanceTimersByTimeAsync(1_901);

			await expect(snapshot).resolves.toEqual({
				processes: [],
				files: [],
				sockets: [],
			});
			expect(calls).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("checks a port batch from one parsed snapshot, including wildcard binds, while retaining singular checks", async () => {
		let calls = 0;
		const selections: unknown[] = [];
		const observer = new DarwinReplayResourceObserver({
			runLsof: async (roots, ports) => {
				calls += 1;
				selections.push({ roots, ports });
				return [
					"p120\0g120\0R1\0cnode\0",
					"f7\0au\0tIPv4\0n*:43120 (LISTEN)\0TST=LISTEN\0",
					"f8\0au\0tIPv6\0n[::]:43121 (LISTEN)\0TST=LISTEN\0",
				].join("\n");
			},
		});

		await expect(
			observer.arePortsReleased([
				{ host: "127.0.0.1", port: 43_120 },
				{ host: "::1", port: 43_121 },
				{ host: "127.0.0.1", port: 43_122 },
			]),
		).resolves.toEqual([false, false, true]);
		expect(calls).toBe(1);

		await expect(
			observer.isPortReleased("127.0.0.1", 43_122),
		).resolves.toBe(true);
		expect(calls).toBe(2);
		expect(selections).toEqual([
			{ roots: undefined, ports: [43_120, 43_121, 43_122] },
			{ roots: undefined, ports: [43_122] },
		]);
	});

	it("retries one transient listener-query failure for a port batch", async () => {
		let calls = 0;
		const observer = new DarwinReplayResourceObserver({
			runLsof: async () => {
				calls += 1;
				if (calls === 1) throw new Error("transient batch fixture failure");
				return "";
			},
		});

		await expect(
			observer.arePortsReleased([
				{ host: "127.0.0.1", port: 43_123 },
				{ host: "127.0.0.1", port: 43_124 },
			]),
		).resolves.toEqual([true, true]);
		expect(calls).toBe(2);
	});

	it("parses machine-readable lsof -F0 process, file, and socket records", () => {
		const parsed = parseLsofFieldOutput([
			"p120\0g120\0R1\0cnode\0",
			"f3\0aw\0tREG\0n/tmp/replay-workspace/output.txt\0",
			"f7\0au\0tIPv4\0n127.0.0.1:43120 (LISTEN)\0TST=LISTEN\0",
			"p121\0g120\0R120\0cnode\0",
			"f9\0ar\0tREG\0n/tmp/replay-workspace/input.txt\0",
			"f11\0au\0tIPv6\0n[::1]:43121->[::1]:53100 (ESTABLISHED)\0TST=ESTABLISHED\0",
		].join("\n"));

		expect(parsed.processes).toEqual([
			{ pid: 120, parent_pid: 1, process_group_id: 120, command: "node" },
			{ pid: 121, parent_pid: 120, process_group_id: 120, command: "node" },
		]);
		expect(parsed.files).toEqual([
			{
				pid: 120,
				fd: "3",
				access: "w",
				type: "REG",
				path: "/tmp/replay-workspace/output.txt",
			},
			{
				pid: 121,
				fd: "9",
				access: "r",
				type: "REG",
				path: "/tmp/replay-workspace/input.txt",
			},
		]);
		expect(parsed.sockets).toEqual([
			{
				pid: 120,
				fd: "7",
				family: "IPv4",
				local_host: "127.0.0.1",
				local_port: 43120,
				remote_host: null,
				remote_port: null,
				state: "LISTEN",
				listening: true,
			},
			{
				pid: 121,
				fd: "11",
				family: "IPv6",
				local_host: "::1",
				local_port: 43121,
				remote_host: "::1",
				remote_port: 53100,
				state: "ESTABLISHED",
				listening: false,
			},
		]);
	});

	it("retains only exact roots and their recursive descendants", () => {
		const parsed = parseLsofFieldOutput([
			"p10\0g10\0R1\0croot\0f1\0tREG\0n/tmp/root.txt\0",
			"p11\0g10\0R10\0cchild\0f2\0tIPv4\0n127.0.0.1:4100 (LISTEN)\0TST=LISTEN\0",
			"p12\0g10\0R11\0cgrandchild\0f3\0tREG\0n/tmp/grandchild.txt\0",
			"p99\0g99\0R1\0cunrelated\0f4\0tREG\0n/tmp/unrelated.txt\0",
		].join("\n"));

		const filtered = filterLsofSnapshot(parsed, [
			{ pid: 10, process_group_id: 10 },
		]);

		expect(filtered.processes.map((entry) => entry.pid)).toEqual([10, 11, 12]);
		expect(filtered.files.map((entry) => entry.pid)).toEqual([10, 12]);
		expect(filtered.sockets.map((entry) => entry.pid)).toEqual([11]);
	});

	it("retains reparented members only through an explicitly observed root process group", () => {
		const parsed = parseLsofFieldOutput([
			"p21\0g20\0R1\0corphaned-child\0f2\0tIPv4\0n127.0.0.1:4121 (LISTEN)\0TST=LISTEN\0",
			"p22\0R1\0cgroup-unknown\0f3\0tREG\0n/tmp/unknown.txt\0",
			"p23\0g23\0R1\0cunrelated\0f4\0tREG\0n/tmp/unrelated.txt\0",
		].join("\n"));

		const filtered = filterLsofSnapshot(parsed, [
			{ pid: 20, process_group_id: 20 },
		]);

		expect(parsed.processes).toEqual([
			{
				pid: 21,
				parent_pid: 1,
				process_group_id: 20,
				command: "orphaned-child",
			},
			{
				pid: 22,
				parent_pid: 1,
				process_group_id: null,
				command: "group-unknown",
			},
			{
				pid: 23,
				parent_pid: 1,
				process_group_id: 23,
				command: "unrelated",
			},
		]);
		expect(filtered.processes.map((entry) => entry.pid)).toEqual([21]);
		expect(filtered.sockets.map((entry) => entry.pid)).toEqual([21]);
		expect(filtered.files).toEqual([]);
	});

	it("labels portable Darwin evidence truthfully without claiming syscall or packet enforcement", () => {
		expect(darwinReplayResourceCapabilityReport()).toEqual({
			schema_version: 1,
			adapter: "darwin_lsof_snapshot",
			capabilities: {
				structured_file_mutation_boundary: "enforce",
				process_spawn_registration: "continuous",
				process_descendants: "snapshot",
				open_files: "snapshot",
				sockets: "snapshot",
				port_release_verification: "snapshot",
				workspace_manifest: "snapshot",
				protected_root_manifest: "snapshot",
				syscall_history: "unsupported",
				network_pre_packet_denial: "unsupported",
				hostile_code_confinement: "unsupported",
			},
		});
	});
});
