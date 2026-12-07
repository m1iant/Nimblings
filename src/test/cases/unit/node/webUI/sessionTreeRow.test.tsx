import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TreeRow } from "../../../../../webUI/sessions/sessionTreeRow";
import type { TreeItem } from "../../../../../webUI/sessions/sessionTree";

it.each([undefined, { state: "unset", marker: "unset" }] as const)("gives a variable's name room and keeps its type in the tooltip (%j)", watch => {
 const item = { id: "variable_long", kind: "graph_variable", label: "inventory_remaining_after_all_reservations", variableType: "number", variableWatchValue: watch } as TreeItem;
 const html = renderToStaticMarkup(<TreeRow item={item} depth={1} sessionId="session_x" expanded={new Set()} onToggle={() => undefined} onOpen={() => undefined} onEditDefinition={() => undefined} />);
 expect(html).not.toContain('class="tree-variable-type"');expect(html).toMatch(/title="inventory_remaining_after_all_reservations[^\"]*number/);expect(html).toContain("inventory_remaining_after_all_reservations");
 if (watch) expect(html).toContain('data-value-state="unset"');
});
