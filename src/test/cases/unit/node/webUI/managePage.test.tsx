import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import ManagePage, { DeleteDialog } from "../../../../../webUI/manage/managePage";

const hooks = vi.hoisted(() => ({ state: [] as unknown[], cursor: 0 }));
vi.mock("react", async original => ({
	...await original<typeof import("react")>(),
	useCallback: (fn: unknown) => fn,
	useRef: () => ({ current: null }), useEffect: () => {},
	useState(initial: unknown) {
		const i = hooks.cursor++;
		if (!(i in hooks.state)) hooks.state[i] = initial;
		return [hooks.state[i], (value: unknown) => { hooks.state[i] = value; }];
	},
}));
afterEach(() => { vi.unstubAllGlobals(); hooks.state = []; });

function nodes(tree: ReactNode): ReactElement<{ children?: ReactNode; onClick?(): Promise<void> }>[] {
	if (Array.isArray(tree)) return tree.flatMap(nodes);
	if (!isValidElement<{ children?: ReactNode }>(tree)) return [];
	return [tree, ...nodes(tree.props.children)];
}

function page() {
	hooks.cursor = 0;
	return ManagePage();
}

function click(label: string) {
	const button = nodes(page()).find(node => node.type === "button" && renderToStaticMarkup(node).includes(label));
	if (!button?.props.onClick) throw new Error("Missing button " + label);
	return button.props.onClick();
}

it("disables artifact selection and deletion for an active session", () => {
	const workspace = { workspace_id: "active", sessions: [{ session_id: "s", active_lock: true }] };
	const item = { session_id: "s", artifact_id: "a", filename: "active.txt", size_bytes: 1 };
	hooks.state = [{ workspaces: [workspace], scratch_dir: {} }, "All", "active", { items: [item] }];
	const html = renderToStaticMarkup(page());
	expect(html.match(/title="Active in another window" disabled=""/g)).toHaveLength(2);
});

it("filters missing projects, deletes old sessions, cleans temp files and confirms optional credential removal", async () => {
	const id = "ws_aaaaaaaaaaaaaaaa";
	const base = "/api/manage/workspaces";
	const workspace = { workspace_id: id, project_root: "/missing", indexed: true, project_exists: false, has_data_dir: true,
		has_credentials: true, total_bytes: 123, artifact_bytes: 0, session_count: 1, unopenable_session_count: 1,
		sessions: [{ session_id: "old", title: "Legacy", openable: false, schema_error: "Old schema", total_bytes: 123 }] };
	const report = { nimblings_home: "/home", scratch_dir: { path: "/tmp", total_bytes: 42 }, total_bytes: 123, free_disk_bytes: 999,
		workspaces: [workspace, { ...workspace, workspace_id: "ws_bbbbbbbbbbbbbbbb", project_root: "/present", project_exists: true }] };
	const fetcher = vi.fn(async (url: string) => Response.json(url === base ? report : url.endsWith("/storage") ? { items: [] }
		: url.endsWith("/cleanup") ? { removedNamespaces: ["a"], freedBytes: 42, errors: [] } : { status: "ok" }));
	vi.stubGlobal("fetch", fetcher);
	vi.stubGlobal("window", { confirm: () => true });
	await click("Refresh");
	expect(renderToStaticMarkup(page())).toContain("/present");
	await click("Missing Projects");
	expect(renderToStaticMarkup(page())).not.toContain("/present");
	expect(renderToStaticMarkup(page())).toContain("/missing");
	await click("Sessions &amp; files");
	expect(renderToStaticMarkup(page())).toContain("Old schema");
	await click("Delete session");
	expect(fetcher).toHaveBeenCalledWith(base + "/" + id + "/sessions/old", { method: "DELETE" });
	await click("Clean Dead Temp Dirs");
	expect(fetcher).toHaveBeenCalledWith("/api/manage/scratch/cleanup", { method: "POST" });
	expect(renderToStaticMarkup(page())).toContain("Removed 1 temp directory. Freed 42 B");
	await click("Delete Workspace Data");
	const dialog = nodes(page()).find(node => node.type === DeleteDialog)!;
	expect(renderToStaticMarkup(dialog)).toContain("Also remove saved credentials");
	expect(renderToStaticMarkup(dialog)).not.toContain("checked=");
	await (dialog.props as Parameters<typeof DeleteDialog>[0]).submit(true);
	expect(fetcher).toHaveBeenCalledWith(base + "/" + id, expect.objectContaining({ method: "DELETE", body: '{"delete_credentials":true}' }));
});
