import { afterEach, describe, expect, it, vi } from "vitest";

import { createNodeRun, beginSessionRuntimeClose, completeSessionRuntimeClose, prepareSessionRuntimeStartup, recoverSessionStartup, type StorageTransaction } from "../../../../../storage";
import * as pauseFacts from "../../../../../storage/sessions/executionDependencyFactOwner";
import {
	openIdleWorld,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import { startRunningFlow } from "../../../../support/fixtures/storage/sessionStopFixture";

afterEach(() => vi.restoreAllMocks());

function flowFacts(world: IdleWorld, flowRunId: string) {
	return {
		flow: world.db.sqlite.prepare("SELECT * FROM flow_runs WHERE flow_run_id=?").get(flowRunId),
		nodes: world.db.sqlite.prepare("SELECT * FROM node_runs WHERE flow_run_id=? ORDER BY node_run_id").all(flowRunId),
		events: world.db.sqlite.prepare("SELECT * FROM events ORDER BY event_seq").all(),
	};
}

async function runningFlow() {
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	prepareSessionRuntimeStartup(world.db, world.tick());
	startRunningFlow(world, "flow_retry");
	createNodeRun(world.db, {
		node_run_id: "node_ready", flow_run_id: "flow_retry", graph_node_id: "start", status: "ready",
	});
	beginSessionRuntimeClose(world.db,world.tick()); completeSessionRuntimeClose(world.db,world.tick()); prepareSessionRuntimeStartup(world.db,world.tick());
	return world;
}

describe("startup recovery isolates a Flow pause failure", () => {
	it("rolls back partial pause facts and warns once without granting restart scheduling authority", async () => {
		const world = await runningFlow();
		const before = flowFacts(world, "flow_retry");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		// Inject the known failure at the settlement boundary, after the real pause
		// has changed the Flow and appended its pausing Event.
		const settle = vi.spyOn(pauseFacts, "settleFlowRunPauseWithParkedReadyNodesInTx").mockImplementationOnce(() => {
			expect(flowFacts(world, "flow_retry").flow).toMatchObject({ status: "pausing" });
			expect(flowFacts(world, "flow_retry").events).toHaveLength(before.events.length + 1);
			throw new Error("flow_pause_not_safe: flow_retry");
		});

		const recovered = recoverSessionStartup({ db: world.db, now: world.tick });

		expect(settle).toHaveBeenCalledOnce();
		expect(flowFacts(world, "flow_retry")).toEqual(before);
		expect(recovered.flowRunIds).toEqual([]);
		expect(warn).toHaveBeenCalledOnce();
		expect(warn.mock.calls[0]?.join(" ")).toContain("flow_pause_not_safe: flow_retry");

		// A later recovery can retry the unchanged Flow, proving no pause fact or
		// savepoint leaked from the failed attempt.
		const retry = recoverSessionStartup({ db: world.db, now: world.tick });
		expect(flowFacts(world, "flow_retry").flow).toMatchObject({ status: "paused" });
		expect(retry.flowRunIds).toEqual([]);
		expect(warn).toHaveBeenCalledOnce();
	});

	it("continues to the next Flow after a fenced candidate", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		prepareSessionRuntimeStartup(world.db,world.tick());
		startRunningFlow(world, "flow_already_ended");
		terminalizeFlowRun(world.db, { flow_run_id: "flow_already_ended", status: "succeeded", terminal_at: world.tick() });
		startRunningFlow(world, "flow_next");
		beginSessionRuntimeClose(world.db,world.tick()); completeSessionRuntimeClose(world.db,world.tick()); prepareSessionRuntimeStartup(world.db,world.tick());
		const endedBefore = world.db.sqlite.prepare("SELECT * FROM flow_runs WHERE flow_run_id=?").get("flow_already_ended");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		let injected = false;
		// The unique index permits one nonterminal Flow per Session. Keep that
		// invariant: inject only a stale enumeration entry for a genuinely ended
		// Flow, then let the real writer raise flow_pause_fenced and pause the next.
		const db = {
			...world.db,
			transactionImmediate: <T,>(work: (tx: StorageTransaction) => T): T => world.db.transactionImmediate!((tx) => work({
				...tx,
				sqlite: new Proxy(tx.sqlite, { get(target, key) {
					if (key !== "prepare") return Reflect.get(target, key);
					return ((sql, params) => {
						const statement = target.prepare(sql, params);
						if (!sql.includes("SELECT flow.flow_run_id, flow.status FROM flow_runs flow")) return statement;
						return { ...statement, all: (...bindings) => {
							injected = true;
							return [{ flow_run_id: "flow_already_ended", status: "running" }, ...statement.all(...bindings)];
						} };
					}) satisfies StorageTransaction["sqlite"]["prepare"];
				} }),
			})),
		};

		const recovered = recoverSessionStartup({ db, now: world.tick });

		expect(injected).toBe(true);
		expect(world.db.sqlite.prepare("SELECT * FROM flow_runs WHERE flow_run_id=?").get("flow_already_ended")).toEqual(endedBefore);
		expect(flowFacts(world, "flow_next").flow).toMatchObject({ status: "paused" });
		expect(recovered.flowRunIds).toEqual([]);
		expect(warn).toHaveBeenCalledOnce();
		expect(warn.mock.calls[0]?.join(" ")).toContain("flow_pause_fenced: flow_already_ended");
	});

	it.each([
		new Error("disk write failed"),
		new Error("unexpected flow_pause_not_safe: flow_retry"),
	])("rethrows unknown errors and rolls back the recovery: %s", async (error) => {
		const world = await runningFlow();
		const before = flowFacts(world, "flow_retry");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		vi.spyOn(pauseFacts, "settleFlowRunPauseWithParkedReadyNodesInTx").mockImplementationOnce(() => { throw error; });

		expect(() => recoverSessionStartup({ db: world.db, now: world.tick })).toThrow(error);
		expect(flowFacts(world, "flow_retry")).toEqual(before);
		expect(warn).not.toHaveBeenCalled();
	});
});
