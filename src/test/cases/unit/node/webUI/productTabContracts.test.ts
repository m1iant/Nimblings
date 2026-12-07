import { openTreeItem } from "../../../../../webUI/navigation/openTreeItem";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
	productTabIdForRuntimeRef,
} from "../../../../../webUI/navigation/productTabContracts";
import { mergeWebTab } from "../../../../../webUI/app";
import { type WebTab } from "../../../../../webUI/navigation/tab";
import { aiNodeExecutionTab, tabFromRuntimeRef } from "../../../../../webUI/navigation/openTab";

describe("product Tab identity", () => {
	it("opens Shell and Agent background work by one normalized launching operation identity", () => {
		const opened: WebTab[] = [];
		openTreeItem({ id: "process:spawn_42", kind: "process", label: "Shell", processOperationId: "spawn_42" }, tab => opened.push(tab), () => {});
		openTreeItem({ id: "agent_spawn:spawn_42", kind: "background_agent", label: "Agent", backgroundAgent: { agentSpawnId: "spawn_42", conversationId: "child", turnId: "exact", title: "Agent", canStop: true } }, tab => opened.push(tab), () => {});
		expect(opened.map(tab => [tab.id, tab.kind, tab.operationId])).toEqual([["operation:spawn_42", "operation", "spawn_42"], ["operation:spawn_42", "operation", "spawn_42"]]);
	});
	it("derives the exact browser-local IDs used by supported product targets", () => {
		expect([
			productTabIdForRuntimeRef({
				kind: "graph_preview",
				graph_id: "graph_alpha",
				graph_preview_id: "preview_42",
			}),
			productTabIdForRuntimeRef(
				{
					kind: "graph_version",
					graph_version_id: "graph_version_42",
				},
				"graph_beta",
			),
			productTabIdForRuntimeRef({
				kind: "flow_run",
				flow_run_id: "flow_run_42",
			}),
			productTabIdForRuntimeRef({
				kind: "operation",
				operation_id: "operation_42",
			}),
			productTabIdForRuntimeRef({
				kind: "conversation",
				conversation_id: "conversation_42",
			}),
		]).toEqual([
			"graph:graph_alpha",
			"graph:graph_beta",
			"flow:flow_run_42",
			"operation:operation_42",
			"conversation:conversation_42",
		]);
	});

	it("fails closed for unsupported or incomplete RuntimeRefs", () => {
		expect(
			productTabIdForRuntimeRef({
				kind: "node_run",
				flow_run_id: "flow_run_42",
			}),
		).toBeUndefined();
		expect(
			productTabIdForRuntimeRef({
				kind: "graph_version",
				graph_version_id: "graph_version_42",
			}),
		).toBeUndefined();
	});

	it("separates latest and fixed-S identities for every normalized detail domain", () => {
		const domains = [
			["operation", "operation_id", "operation_42"],
			["artifact", "artifact_id", "artifact_42"],
			["message", "message_id", "message_42"],
			["command", "command_id", "command_42"],
		] as const;
		for (const [kind, field, id] of domains) {
			const latest = productTabIdForRuntimeRef({ kind, [field]: id });
			const fixed = productTabIdForRuntimeRef({
				kind,
				[field]: id,
				snapshot_event_seq: 19,
			});
			expect(latest).toBe(`${kind}:${id}`);
			expect(fixed).toBe(`${kind}:${id}:event:19`);
			expect(fixed).not.toBe(latest);
		}
		for (const snapshotEventSeq of [
			-1,
			Number.NaN,
			Number.MAX_SAFE_INTEGER + 1,
		]) {
			expect(
				productTabIdForRuntimeRef({
					kind: "operation",
					operation_id: "operation_42",
					snapshot_event_seq: snapshotEventSeq,
				}),
			).toBeUndefined();
		}
	});

	it("rejects malformed product IDs before deriving runtime Tab identity", () => {
		const malformedIds = [
			"",
			" ",
			"id with space",
			"/leading-slash",
			"!leading-punctuation",
			"nul\0id",
		];
		for (const id of malformedIds) {
			for (const ref of [
				{ kind: "graph_preview", graph_id: "graph_42", graph_preview_id: id },
				{ kind: "graph_version", graph_version_id: id },
				{ kind: "flow_run", flow_run_id: id },
				{ kind: "operation", operation_id: id },
				{ kind: "conversation", conversation_id: id },
			]) {
				expect(
					productTabIdForRuntimeRef(
						ref,
						ref.kind === "graph_version" ? "graph_42" : undefined,
					),
					JSON.stringify(ref),
				).toBeUndefined();
			}
			for (const ref of [
				{
					kind: "graph_preview",
					session_id: id,
					graph_id: "graph_42",
					graph_preview_id: "preview_42",
				},
				{
					kind: "graph_version",
					session_id: id,
					graph_version_id: "graph_version_42",
				},
				{ kind: "flow_run", session_id: id, flow_run_id: "flow_run_42" },
				{ kind: "operation", session_id: id, operation_id: "operation_42" },
				{
					kind: "conversation",
					session_id: id,
					conversation_id: "conversation_42",
				},
			]) {
				expect(
					productTabIdForRuntimeRef(
						ref,
						ref.kind === "graph_version" ? "graph_42" : undefined,
					),
					JSON.stringify(ref),
				).toBeUndefined();
			}
		}
	});

	it("keeps caller titles for FlowRun and Operation tabs", () => {
		const flowRunRef = {
			kind: "flow_run",
			flow_run_id: "flow_run_42",
		} as const;
		const operationRef = {
			kind: "operation",
			operation_id: "operation_42",
		} as const;
		expect(tabFromRuntimeRef(flowRunRef, { title: "X · FlowRun 1" })?.title).toBe(
			"X · FlowRun 1",
		);
		expect(tabFromRuntimeRef(flowRunRef)?.title).toBe("FlowRun");
		expect(
			tabFromRuntimeRef(operationRef, { title: "Shell: bun test" })?.title,
		).toBe("Shell: bun test");
		expect(tabFromRuntimeRef(operationRef)?.title).toBe("Operation");
	});

	it("never lets a default tab title overwrite a real one on merge", () => {
		const flowRunRef = {
			kind: "flow_run",
			flow_run_id: "flow_run_42",
		} as const;
		const named = tabFromRuntimeRef(flowRunRef, { title: "X · FlowRun 1" });
		const renamed = tabFromRuntimeRef(flowRunRef, { title: "Y · FlowRun 1" });
		const fallback = tabFromRuntimeRef(flowRunRef);
		if (!named || !renamed || !fallback)
			throw new Error("expected FlowRun tabs");

		expect(mergeWebTab(named, fallback).title).toBe("X · FlowRun 1");
		expect(mergeWebTab(named, renamed).title).toBe("Y · FlowRun 1");
		expect(mergeWebTab(fallback, named).title).toBe("X · FlowRun 1");
		expect(mergeWebTab(fallback, fallback).title).toBe("FlowRun");
		expect(mergeWebTab({ ...named, title: "" }, fallback).title).toBe("FlowRun");
		for (const title of [
			"Operation",
			"Graph",
			"Artifact",
			"Message",
			"Command",
		]) {
			expect(mergeWebTab(named, { ...fallback, title }).title).toBe("X · FlowRun 1");
		}
		// A Session tree re-click passes its generic "Run N" label, marked as a default title.
		const treeLabel: WebTab = { ...fallback, title: "FlowRun 2", titleIsDefault: true };
		expect(mergeWebTab(named, treeLabel).title).toBe("X · FlowRun 1");
		expect(mergeWebTab(named, treeLabel).titleIsDefault).not.toBe(true);
		expect(mergeWebTab(fallback, treeLabel).titleIsDefault).toBe(true);
		expect(mergeWebTab(fallback, treeLabel).title).toBe("FlowRun 2");
		expect(mergeWebTab(treeLabel, fallback).title).toBe("FlowRun");
		expect(mergeWebTab(treeLabel, named).title).toBe("X · FlowRun 1");
		// Without the mark, a "Run N" title is a real title like any other.
		expect(mergeWebTab(named, { ...fallback, title: "FlowRun 2" }).title).toBe("FlowRun 2");
	});

	it("the tab openers import the shared product tab mapping", () => {
		const navigationSource = readFileSync(
			new URL("../../../../../webUI/navigation/openTab.ts", import.meta.url),
			"utf8",
		);

		expect(navigationSource).toMatch(
			/from\s+["']\.\/productTabContracts["']/,
		);
		expect(navigationSource).not.toMatch(
			/id:\s*`(?:flow|operation|conversation):/,
		);
	});
});

describe("Independent AINode execution tabs", () => {
	const request: WebTab = { id: "legacy-node", kind: "ai-node", title: "Build original", graphId: "gallery", graphVersionId: "snapshot_old", graphNodeId: "build_original", flowRunId: "flow_old", nodeRunId: "node_old" };
	it("retains exact coordinates and reuses only the same execution", () => {
		const tab = aiNodeExecutionTab(request);
		expect(tab).toMatchObject({ ...request, id: "ai-node:gallery:flow_old:node_old" });
		expect(aiNodeExecutionTab({ ...request, id: "another-entry" })).toEqual(tab);
		for (const change of [{nodeRunId: "node_retry"}, {flowRunId: "flow_new"}, {graphId: "other_graph"}]) expect(aiNodeExecutionTab({ ...request, ...change })?.id).not.toBe(tab?.id);
	});
	it("does not guess missing execution coordinates", () => {
		for (const key of ["graphId", "graphVersionId", "graphNodeId", "flowRunId", "nodeRunId"] as const) expect(aiNodeExecutionTab({ ...request, [key]: undefined })).toBeUndefined();
	});
});
