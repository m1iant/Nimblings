import { describe, expect, it } from "vitest";

import { readFlowRunVariableValues } from "../../../../../execution/flowRuns/nodes/flowVariableValues";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	createCurrentTestFlowServices,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("reading a Flow's variable values", () => {
	it("returns set values by name in name order, leaves unset ones out, keeps null, and filters by allowed names", async () => {
		const db = await openTempSessionDb();
		// Declared out of name order; `mid` has no initial value; `beta` is written back to null.
		await persistCompiledGraph(
			db,
			"graph_version_variable_values",
			createGraphFixtureBuilder({
				contract: {
					variables: [
						{ name: "zeta", type: "json", initial: { b: 1, a: [2, 3] } },
						{ name: "alpha", type: "string", initial: "x" },
						{ name: "mid", type: "string" },
						{ name: "beta", type: "json", initial: 1 },
						{ name: "Gamma", type: "boolean", initial: false },
						{ name: "constructor", type: "string", initial: "c" },
					],
					teammate_refs: [],
				},
			})
				.start("start")
				.typeScriptNode("write", {
					code: 'ctx.variables.set("beta", null); return "written";',
					writes_variables: ["beta"],
				})
				.end("end")
				.edge("s", "start", "write")
				.edge("e", "write", "end")
				.build(),
		);
		const clock = createDeterministicClock({ now: "2026-05-24T00:05:00.000Z", step_ms: 1 });
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("flow-variable-values"),
			now: () => clock.tick(),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_variable_values",
			clientCommandId: "client_command_variable_values",
			requestedBy: { actorId: "actor_captain" },
		});
		const drained = await services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
		expect(drained.terminalStatus).toBe("succeeded");

		const all = readFlowRunVariableValues(db, started.flowRunId);
		expect(JSON.stringify(all)).toBe(
			'{"Gamma":false,"alpha":"x","beta":null,"constructor":"c","zeta":{"a":[2,3],"b":1}}',
		);
		expect(Object.hasOwn(all, "constructor")).toBe(true);
		expect(readFlowRunVariableValues(db, started.flowRunId, new Set())).toEqual({});
		expect(JSON.stringify(readFlowRunVariableValues(db, started.flowRunId, new Set(["zeta", "mid", "missing", "alpha"])))).toBe(
			'{"alpha":"x","zeta":{"a":[2,3],"b":1}}',
		);
		expect(readFlowRunVariableValues(db, "flow_run_missing")).toEqual({});
	});
});
