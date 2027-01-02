import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionAttachmentItemDTO, WorkspaceStorage } from "../../../../../server";
import { SessionPicker } from "../../../../../webUI/sessions/sessionHistory";
import { StorageWarning, WorkspaceStorageModal } from "../../../../../webUI/sessions/workspaceStorageModal";
import { SessionAttachmentsSection } from "../../../../../webUI/files/sessionAttachments";
import { DeleteAttachmentButton } from "../../../../../webUI/files/deleteAttachmentButton";
import { qk } from "../../../../../webUI/data/queryKeys";
import { fetchWorkspaceStorage } from "../../../../../webUI/navigation/workspaceClient";

const scene = vi.hoisted(() => ({
	state: [] as unknown[], cursor: 0, data: undefined as WorkspaceStorage | undefined, invalidateQueries: vi.fn(),
}));
vi.mock("@tanstack/react-query", async original => ({
	...await original<typeof import("@tanstack/react-query")>(),
	useQueryClient: () => scene, useQuery: () => ({ data: scene.data }),
}));
vi.mock("react", async original => ({
	...await original<typeof import("react")>(),
	useRef: () => ({ current: null }), useEffect: () => {}, useMemo: (fn: () => unknown) => fn(),
	useState(initial: unknown) {
		const index = scene.cursor++;
		if (!(index in scene.state)) scene.state[index] = initial;
		return [scene.state[index], (value: unknown) => { scene.state[index] = value; }];
	},
}));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); scene.state = []; scene.cursor = 0; });

function elements(tree: ReactNode): ReactElement<{ children?: ReactNode; onClick?(): Promise<void> }>[] {
	if (Array.isArray(tree)) return tree.flatMap(elements);
	if (!isValidElement<{ children?: ReactNode }>(tree)) return [];
	return [tree, ...elements(tree.props.children)];
}

function click(tree: ReactNode, text: string) {
	const button = elements(tree).find(node => node.type === "button" && renderToStaticMarkup(node).includes(text));
	if (!button?.props.onClick) throw new Error("Button missing " + text);
	return button.props.onClick();
}

it.each(["age_over_20_days", "low_disk_space"])("opens storage from %s and refreshes after confirmed batch deletion", async reason => {
	const item = { session_id: "s", artifact_id: "a", category: "attachment" as const, session_title: "Notes",
		artifact_kind: "user_input_file", filename: "old.txt", age_days: 25, size_bytes: 42, in_use: false };
	const data = { items: [item, { ...item, artifact_id: "b", filename: "new.txt", age_days: 2 },
		{ ...item, artifact_id: "c", filename: "busy.txt", in_use: true, in_use_reason: "Queued command" }],
		age_warning_days: 20, old_artifact_count: 2, old_artifact_bytes: 84, total_artifact_bytes: 126, free_disk_bytes: 120,
		age_warning: reason === "age_over_20_days", low_disk_warning: reason === "low_disk_space", warning_reasons: [reason] };
	const fetcher = vi.fn().mockResolvedValueOnce(Response.json(data))
		.mockResolvedValueOnce(Response.json({ deleted: [item], failed: [], freed_bytes: 42 }))
		.mockResolvedValueOnce(Response.json({ ...data, items: data.items.slice(1), total_artifact_bytes: 84, old_artifact_count: 1, old_artifact_bytes: 42 }));
	vi.stubGlobal("fetch", fetcher);
	const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
	vi.stubGlobal("window", { confirm });
	scene.data = await fetchWorkspaceStorage();
	scene.invalidateQueries.mockImplementation(async () => { scene.data = await fetchWorkspaceStorage(); });
	function home() {
		scene.cursor = 0;
		return SessionPicker({ sessions: [], loading: false, error: null, onChoose: vi.fn(), onNew: vi.fn(),
			onOpenTeammates: vi.fn(), onRefresh: vi.fn(), onOpenSettings: vi.fn() });
	}
	const warning = elements(home()).find(node => node.type === StorageWarning)!;
	expect(renderToStaticMarkup(warning)).toContain(data.age_warning ? "older than 20 days" : "half of available disk space");
	await click(StorageWarning(warning.props as Parameters<typeof StorageWarning>[0]), "Review &amp; clean up");
	expect(elements(home()).some(node => node.type === WorkspaceStorageModal)).toBe(true);
	scene.state = [];
	function modal() {
		scene.cursor = 0;
		return WorkspaceStorageModal({ data: scene.data, error: false, close: vi.fn(), retry: vi.fn() });
	}
	expect(renderToStaticMarkup(modal())).toContain("new.txt");
	await click(modal(), ">&gt; 20 days");
	expect(renderToStaticMarkup(modal())).not.toContain("new.txt");
	await click(modal(), "Select all deletable");
	await click(modal(), "Delete selected (1 item");
	expect(fetcher).toHaveBeenCalledTimes(1);
	await click(modal(), "Delete selected (1 item");
	expect(confirm).toHaveBeenCalledWith(expect.stringContaining("cannot be undone"));
	expect(fetcher).toHaveBeenCalledWith("/workspace/storage/delete", expect.objectContaining({
		method: "POST", body: JSON.stringify({ items: [{session_id:"s",artifact_id:"a"}] }),
	}));
	expect(scene.invalidateQueries).toHaveBeenCalledWith({ queryKey: qk.workspaceStorage });
	const html = renderToStaticMarkup(modal());
	expect(html).toContain("42 B freed.");
	expect(html).not.toContain("old.txt");
	expect(html).toContain("busy.txt");
	expect(html).toContain("84 B");
});

it("confirms sidebar deletion and replaces the action with a Deleted badge", async () => {
	const item: SessionAttachmentItemDTO = { artifact_id: "a", filename: "memo.txt", artifact_kind: "user_input_file",
		available: true, created_at: "2026-01-01", size_bytes: 10, mime: "text/plain", content_url: "/sessions/s/artifacts/a/content" };
	const fetcher = vi.fn().mockResolvedValue(Response.json({ status: "ok", freed_bytes: 10 }));
	vi.stubGlobal("fetch", fetcher);
	vi.stubGlobal("window", { confirm: vi.fn().mockReturnValueOnce(false).mockReturnValue(true) });
	function sidebar() {
		scene.cursor = 0;
		return SessionAttachmentsSection({ sessionId: "s", items: [item], loading: false, loadingMore: false, hasMore: false,
			error: "", onSelect: vi.fn(), onRetry: vi.fn(), onLoadMore: vi.fn(), onDeleted: id => {
				expect(id).toBe("a"); item.available = false; item.unavailable_reason = "deleted";
			} });
	}
	const action = elements(sidebar()).find(node => node.type === DeleteAttachmentButton)!;
	const button = DeleteAttachmentButton(action.props as Parameters<typeof DeleteAttachmentButton>[0]);
	await click(button, "Delete memo.txt");
	expect(fetcher).not.toHaveBeenCalled();
	await click(button, "Delete memo.txt");
	expect(fetcher).toHaveBeenCalledWith("/sessions/s/artifacts/a", expect.objectContaining({ method: "DELETE" }));
	const html = renderToStaticMarkup(sidebar());
	expect(html).toContain("Deleted");
	expect(html).not.toMatch(/Expired|Delete memo.txt/);
});
