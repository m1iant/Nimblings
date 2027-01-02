import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TreeRow } from "../../../../../webUI/sessions/sessionTreeRow";
import type { TreeItem } from "../../../../../webUI/sessions/sessionTree";

it.each([undefined, { state: "unset", marker: "unset" }] as const)("gives a variable's name room and keeps its type in the tooltip (%j)", watch => {
 const item = { id: "variable_long", kind: "graph_variable", label: "inventory_remaining_after_all_reservations", variableType: "number", variableWatchValue: watch } as TreeItem;
 const html = renderToStaticMarkup(<TreeRow item={item} depth={1} sessionId="session_x" expanded={new Set()} onToggle={() => undefined} onOpen={() => undefined} onEditDefinition={() => undefined} />);
	expect(html).not.toContain('class="tree-variable-type"');expect(html).toMatch(/title="inventory_remaining_after_all_reservations[^\"]*number/);expect(html).toContain("inventory_remaining_after_all_reservations");
	expect(html).toContain('tree-variable-icon');
	expect(html).toContain('data-variable-type="number"');
	if (watch) expect(html).toContain('data-value-state="unset"');
});

it("renders distinct icons for Graph, FlowRun, and every variable type", () => {
	const graphItem = {
		id: "graph:g1",
		kind: "graph",
		label: "Project planner",
		badge: "V3",
		children: [
			{ id: "flow:f1", kind: "flow", label: "FlowRun 1", status: "completed" },
			{ id: "var:s", kind: "graph_variable", label: "project", variableType: "string", variableWatchValue: { state: "current", preview: { text: "Sample Project", truncated: false } } },
			{ id: "var:n", kind: "graph_variable", label: "index", variableType: "number", variableWatchValue: { state: "current", preview: { text: "4", truncated: false } } },
			{ id: "var:b", kind: "graph_variable", label: "ready", variableType: "boolean", variableWatchValue: { state: "current", preview: { text: "true", truncated: false } } },
			{ id: "var:j", kind: "graph_variable", label: "routes", variableType: "json", variableWatchValue: { state: "current", preview: { text: "[...]", truncated: false } } },
		],
	} as TreeItem;
	const html = renderToStaticMarkup(<TreeRow item={graphItem} depth={1} sessionId="session_x" expanded={new Set(["graph:g1"])} onToggle={() => undefined} onOpen={() => undefined} onEditDefinition={() => undefined} />);
	expect(html).toContain("tree-graph-icon");
	expect(html).toContain("tree-flow-icon");
	expect(html).toContain('data-variable-type="string"');
	expect(html).toContain('data-variable-type="number"');
	expect(html).toContain('data-variable-type="boolean"');
	expect(html).toContain('data-variable-type="json"');
});

it("renders person rows with left-aligned two-row avatar, right-side expand caret, and three-column model row", () => {
 const teammateWithChildren = {
  id: "teammate_researcher",
  kind: "teammate",
  label: "Data Collector",
  status: "running",
  modelSelection: {
   status: "available",
   source: "current_configuration",
   scope: "agent",
   provider_id: "sample-gateway",
   model_id: "sample/catalog/demo-gemini-pro",
   reasoning_effort: null,
   effort_source: "provider_default",
   default_reasoning_effort: "medium",
  },
  children: [{ id: "nimbling_1", kind: "nimbling", label: "Nimbling 1" }],
 } as TreeItem;
 const teammateWithoutChildren = {
  ...teammateWithChildren,
  id: "teammate_planner",
  label: "Project Planner",
  children: undefined,
 } as TreeItem;
 const withChildrenHtml = renderToStaticMarkup(<TreeRow item={teammateWithChildren} depth={0} sessionId="session_x" expanded={new Set(["teammate_researcher"])} onToggle={() => undefined} onOpen={() => undefined} onEditDefinition={() => undefined} />);
 const withoutChildrenHtml = renderToStaticMarkup(<TreeRow item={teammateWithoutChildren} depth={0} sessionId="session_x" expanded={new Set()} onToggle={() => undefined} onOpen={() => undefined} onEditDefinition={() => undefined} />);
 // Both rows keep identical left padding so avatars align vertically regardless of children.
 expect(withChildrenHtml).toContain('style="padding-left:6px"');
 expect(withoutChildrenHtml).toContain('style="padding-left:6px"');
 // Caret sits on the right inside tree-person-top, after the title button (not before the avatar).
 expect(withChildrenHtml.indexOf("tree-person-avatar")).toBeLessThan(withChildrenHtml.indexOf("Data Collector"));
 expect(withChildrenHtml.indexOf("Data Collector")).toBeLessThan(withChildrenHtml.indexOf("tree-person-caret"));
 // Row 2 carries provider, leaf model name, and effort without "Default (...)".
 expect(withChildrenHtml).toContain('class="agent-model-provider" title="sample-gateway">sample-gateway');
 expect(withChildrenHtml).toContain('class="agent-model-name" title="sample/catalog/demo-gemini-pro">demo-gemini-pro');
 expect(withChildrenHtml).toContain('class="agent-model-effort is-default" title="Default (Medium)">Medium');
 // Child Nimbling renders indented beneath the parent.
 expect(withChildrenHtml).toContain("Nimbling 1");
});

it.each([true, false])("labels the archive action independently of opening the row (%s)", archived => {
	const item: TreeItem = { kind: "graph", id: "graph:g", label: "Planner", archiveAction: { kind: "graph", id: "g", archived } };
	const html = renderToStaticMarkup(<TreeRow item={item} depth={1} sessionId="session_x" expanded={new Set()} onToggle={() => {}} onOpen={() => {}} onArchive={() => {}} onEditDefinition={() => {}} />);
	expect(html).toContain(`aria-label="${archived ? "Archive" : "Restore"} Planner"`);
});
