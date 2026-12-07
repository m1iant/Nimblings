import { describe, expect, it } from "vitest";
import {
	createRealShellToolHandlers,
	ShellProcessSupervisor,
} from "../../../../../tools";
import type { ProcessSupervisorObservedChild } from "../../../../../tools/shell/processSupervisor";

describe("real Shell search Empty result", () => {
	it("classifies stdin searches, preserves real errors, and closes every owned process", async () => {
		const children: ProcessSupervisorObservedChild[] = [];
		const supervisor = new ShellProcessSupervisor({
			spawnObserver: {
				prepareSpawn: () => ({
					environment: { PATH: process.env.PATH ?? "/usr/bin:/bin", RIPGREP_CONFIG_PATH: "", GREP_OPTIONS: "" },
					spawned: (child) => children.push(child),
				}),
			},
		});
		const [handler] = createRealShellToolHandlers({ supervisor });
		try {
			for (const [command, empty, exit] of [
				["rg --no-config -n absent", true, 1],
				["grep -c absent", true, 1],
				["grep '['", false, 2],
				["grep absent | grep absent", false, 1],
			] as const) {
				const actual = await handler.execute(
					{
						command,
						mode: "foreground",
						stdin_text: "present\n",
						env: { RIPGREP_CONFIG_PATH: "", GREP_OPTIONS: "" },
						timeout_ms: 2_000,
						output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
					},
					{
						tool_invocation_id: `tool_search_${children.length}`,
						operation_id: `tool_search_${children.length}`,
						surface: "test",
						provenance: {},
					},
				);
				// A finished command is a result whatever its exit code; only an empty search is labelled as such.
				expect(actual.ok, JSON.stringify(actual)).toBe(true);
				expect(actual.modelText).toContain(`Exit code: ${exit}\n`);
				expect(actual.structured).toMatchObject({
					exit_code: exit,
					timed_out: false,
					signal: null,
				});
				if (empty)
					expect(actual.structured).toMatchObject({
						search_outcome: "empty",
						match_count: 0,
					});
				else expect(actual.structured).not.toHaveProperty("search_outcome");
			}
		} finally {
			for (const child of children) if (child.isTreeAlive()) await child.stop();
			for (const child of children) expect(child.isTreeAlive()).toBe(false);
			process.stdout.write(
				`Search fixture PIDs: ${children.map((child) => child.pid).join(", ")}; all process trees stopped.\n`,
			);
		}
	});
});
