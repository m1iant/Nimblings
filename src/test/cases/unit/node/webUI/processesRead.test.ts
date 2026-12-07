import { describe, expect, it } from "vitest";

import type { SessionProcessDTO, SessionProcessesReadDTO } from "../../../../../server";
import { readProcessPages } from "../../../../../webUI/app";


const SERVER_MAX_LIMIT = 1000;

function entry(index: number, state: SessionProcessDTO["state"] = "exited"): SessionProcessDTO {
	return {
		process_ref: `process_${index}`, operation_id: `tool_${index}`, command: "npm run dev", state,
		runtime_owner: state === "running" ? "held" : "released", can_stop: state === "running", stops_with: "session",
		started_at: `2026-11-07T00:00:00.${String(1000 - (index % 1000)).padStart(3, "0")}Z`,
	};
}

/** A server with the real paging contract: running ones always, ended ones newest first by cursor. */
function server(endedCount: number, runningCount = 1) {
	const ended = Array.from({ length: endedCount }, (_, i) => entry(endedCount - i));
	const running = Array.from({ length: runningCount }, (_, i) => entry(100_000 + i, "running"));
	const limits: number[] = [];
	const read = async (page: { limit: number; before?: string }): Promise<SessionProcessesReadDTO> => {
		limits.push(page.limit);
		if (page.limit < 1 || page.limit > SERVER_MAX_LIMIT) return { status: "invalid_request", session_id: "s", code: "session_processes_query_invalid", message: "limit" };
		const from = page.before === undefined ? 0 : Number(page.before);
		const slice = ended.slice(from, from + page.limit);
		const more = from + page.limit < ended.length;
		return {
			status: "ok", session_id: "s", processes: [...running, ...slice], agents: [], running_count: runningCount,
			ended_total: endedCount, ...(more ? { next_before: String(from + page.limit) } : {}), latest_event_seq: 1,
		};
	};
	return { read, limits, ended, running };
}

describe("Processes list paging in the client (ASYNC-WORKFLOW-20261107 S5)", () => {
	it("expands past 1000 ended processes by cursor, never asks for more than a page, never repeats one", async () => {
		const fake = server(2_345);
		const full = await readProcessPages(fake.read, 1_000);
		if (full.status !== "ok") throw new Error("expected ok");
		expect(Math.max(...fake.limits)).toBeLessThanOrEqual(50);
		const refs = full.processes.map((process) => process.process_ref);
		expect(new Set(refs).size).toBe(refs.length);
		expect(refs).toHaveLength(2_345 + 1);
		expect(full.running_count).toBe(1);
		expect(full.processes[0]?.state).toBe("running");
		expect(full.next_before).toBeUndefined();
		// Same command, many processes: all stay.
		expect(new Set(full.processes.map((process) => process.command))).toEqual(new Set(["npm run dev"]));
	});

	it("shows the first ten, then fifty more per expansion, and a reload with the same count gives the same list", async () => {
		const fake = server(200);
		const first = await readProcessPages(fake.read, 0);
		if (first.status !== "ok") throw new Error("expected ok");
		expect(first.processes.filter((process) => process.state !== "running")).toHaveLength(10);
		expect(first.next_before).toBeDefined();
		const two = await readProcessPages(fake.read, 2);
		const again = await readProcessPages(fake.read, 2);
		if (two.status !== "ok" || again.status !== "ok") throw new Error("expected ok");
		expect(two.processes.filter((process) => process.state !== "running")).toHaveLength(110);
		expect(again.processes.map((process) => process.process_ref)).toEqual(two.processes.map((process) => process.process_ref));
	});

	it("does not list a process twice when it ends while paging", async () => {
		const fake = server(80);
		let calls = 0;
		const read: typeof fake.read = async (page) => {
			calls += 1;
			const body = await fake.read(page);
			// After the first page a running process ends and now appears among the ended ones.
			if (calls === 2 && body.status === "ok") {
				return { ...body, processes: [...body.processes.slice(1), entry(100_000, "exited"), ...[]] , running_count: 0 };
			}
			return body;
		};
		const full = await readProcessPages(read, 5);
		if (full.status !== "ok") throw new Error("expected ok");
		const refs = full.processes.map((process) => process.process_ref);
		expect(new Set(refs).size).toBe(refs.length);
	});

	it("stops cleanly when a later page cannot be read", async () => {
		const fake = server(100);
		let calls = 0;
		const read: typeof fake.read = async (page) => {
			calls += 1;
			return calls === 1 ? fake.read(page) : { status: "invalid_request", session_id: "s", code: "session_processes_query_invalid", message: "x" };
		};
		const result = await readProcessPages(read, 3);
		expect(result.status).toBe("ok");
	});
});
