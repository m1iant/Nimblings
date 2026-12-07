import { describe, expect, it } from "vitest";
import {
	graphWorkspaceStorageKey,
	readGraphWorkspaceState,
	storeGraphWorkspaceState,
} from "../../../../../webUI/navigation/workspaceState";

function memoryStorage(initial?: Record<string, string>) {
	const values = new Map(Object.entries(initial ?? {}));
	return {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		values,
	};
}

describe("browser-local Graph workspace", () => {
	it("round-trips multiple exact Graph tabs and the selected Graph per Session", () => {
		const storage = memoryStorage();
		storeGraphWorkspaceState(
			"session_42",
			[
				{
					id: "captain",
					kind: "captain",
					title: "Captain agent",
				},
				{
					id: "graph:graph_alpha",
					kind: "graph",
					title: "Alpha",
					graphId: "graph_alpha",
					graphVersionId: "graph_version_alpha",
					graphFlowRunId: "flow_run_alpha",
					graphMode: "run",
				},
				{
					id: "graph:graph_beta",
					kind: "graph",
					title: "Beta",
					graphId: "graph_beta",
					graphPreviewId: "preview_beta",
					graphMode: "version",
				},
			],
			"graph:graph_beta",
			["graph:graph_beta", "graph:graph_alpha", "captain"],
			storage,
		);

		expect(readGraphWorkspaceState("session_42", storage)).toEqual({
			activeGraphId: "graph_beta",
			recentTabIds: ["graph:graph_beta", "graph:graph_alpha", "captain"],
			tabs: [
				{
					id: "graph:graph_alpha",
					kind: "graph",
					title: "Alpha",
					graphId: "graph_alpha",
					graphVersionId: "graph_version_alpha",
					graphFlowRunId: "flow_run_alpha",
					graphMode: "run",
				},
				{
					id: "graph:graph_beta",
					kind: "graph",
					title: "Beta",
					graphId: "graph_beta",
					graphPreviewId: "preview_beta",
					graphMode: "version",
				},
			],
		});
		expect(storage.values.size).toBe(1);
	});

	it("fails closed for aliases, malformed coordinates, and a selected missing tab", () => {
		const key = graphWorkspaceStorageKey("session_42");
		const storage = memoryStorage({
			[key]: JSON.stringify({
				version: 1,
				active_graph_id: "graph_deleted",
				tabs: [
					{
						graph_id: "graph_kept",
						title: "Kept",
						graph_version_id: "graph_version_kept",
					},
					{
						graph_id: "graph_ambiguous",
						title: "Ambiguous",
						graph_preview_id: "preview_ambiguous",
						graph_version_id: "graph_version_ambiguous",
					},
					{
						graph_id: "graph_preview_with_flow",
						title: "Preview with FlowRun alias",
						graph_preview_id: "preview_with_flow",
						graph_flow_run_id: "flow_run_other_version",
					},
					{
						graph_id: "graph invalid",
						title: "Invalid",
						graph_preview_id: "preview_invalid",
					},
				],
			}),
		});

		expect(readGraphWorkspaceState("session_42", storage)).toEqual({
			recentTabIds: ["captain"],
			tabs: [
				{
					id: "graph:graph_kept",
					kind: "graph",
					title: "Kept",
					graphId: "graph_kept",
					graphVersionId: "graph_version_kept",
					graphMode: "version",
				},
			],
		});
	});
});
