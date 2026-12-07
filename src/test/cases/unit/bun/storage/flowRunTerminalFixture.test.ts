import { describe, expect, it } from "vitest";

import { createNodeRun } from "../../../../../storage";
import { openIdleWorld, type IdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { interruptSettledFlowRun, terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import { startRunningFlow } from "../../../../support/fixtures/storage/sessionStopFixture";

// Two test fixtures end a settled Flow: one `interrupted`, one (`terminalizeFlowRun`) `succeeded` or `failed`. These
// checks keep them in step: two worlds built the same way, one ended `interrupted` and one ended `failed`, must hold
// the same Flow row and the same Events but for the status, and refuse the same way.
const FLOW = "flow_terminal_fixture";
const CLOCK = "2030-01-01T00:00:00.000Z";

type Row = Record<string, unknown>;
type Ender = (world: IdleWorld, terminalAt: string) => void;

const byFixture: Ender = (world, at) => interruptSettledFlowRun(world.db, { flow_run_id: FLOW, terminal_at: at });
const byFailedWriter: Ender = (world, at) => terminalizeFlowRun(world.db, { flow_run_id: FLOW, status: "failed", terminal_at: at });

async function runningWorld(): Promise<IdleWorld> {
	const world = await openIdleWorld(CLOCK);
	startRunningFlow(world, FLOW);
	return world;
}

function facts(world: IdleWorld): { flow: Row; events: Row[] } {
	return {
		flow: world.db.sqlite.prepare("SELECT * FROM flow_runs WHERE flow_run_id=?").get(FLOW) as Row,
		events: world.db.sqlite.prepare("SELECT * FROM events ORDER BY event_seq").all() as Row[],
	};
}

/** The facts with the terminal status replaced, so an `interrupted` end can be compared with a `failed` one. */
function withStatus(value: { flow: Row; events: Row[] }, from: string, to: string): { flow: Row; events: Row[] } {
	return {
		flow: { ...value.flow, status: value.flow.status === from ? to : value.flow.status },
		events: value.events.map((event) =>
			event.event_type === "flow_run.terminal"
				? { ...event, payload_json: String(event.payload_json).replace(`"status":"${from}"`, `"status":"${to}"`) }
				: event),
	};
}

async function ended(end: Ender): Promise<{ flow: Row; events: Row[] }> {
	const world = await runningWorld();
	end(world, world.tick());
	return facts(world);
}

async function refusal(end: Ender, setUp: (world: IdleWorld) => void): Promise<{ error: string; unchanged: boolean }> {
	const world = await runningWorld();
	setUp(world);
	const before = facts(world);
	let error = "";
	try {
		end(world, world.tick());
	} catch (thrown) {
		error = thrown instanceof Error ? thrown.message : String(thrown);
	}
	return { error, unchanged: JSON.stringify(facts(world)) === JSON.stringify(before) };
}

const nodeStillOpen = (world: IdleWorld) => {
	createNodeRun(world.db, { node_run_id: "node_open", flow_run_id: FLOW, graph_node_id: "start", status: "ready", created_at: world.tick() });
};
const alreadyEnded = (world: IdleWorld) => byFailedWriter(world, world.tick());

describe("the fixture that ends a settled Flow interrupted", () => {
	it("writes the same Flow row and Events as the storage writer that ends a settled Flow failed, but for the status", async () => {
		const fixture = await ended(byFixture);
		expect(fixture.flow).toMatchObject({ status: "interrupted" });
		expect(fixture.events.filter((event) => event.event_type === "flow_run.terminal")).toHaveLength(1);
		expect(withStatus(fixture, "interrupted", "failed")).toEqual(await ended(byFailedWriter));
	});

	it.each([
		{ label: "a node under the Flow is still open", setUp: nodeStillOpen },
		{ label: "the Flow has already ended", setUp: alreadyEnded },
	])("refuses like the storage writers when $label, and changes nothing", async ({ setUp }) => {
		const fixture = await refusal(byFixture, setUp);
		expect(fixture.error).not.toBe("");
		expect(fixture.unchanged).toBe(true);
		expect(await refusal(byFailedWriter, setUp)).toEqual(fixture);
	});
});
