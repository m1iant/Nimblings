import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { DeleteSessionButton } from "../../../../../webUI/sessions/deleteSessionButton";
import { qk } from "../../../../../webUI/data/queryKeys";
import { composerDraftStorageKey } from "../../../../../webUI/conversations/input/draftStorage";

const scene = vi.hoisted(() => ({
	state: [] as unknown[], cursor: 0, deleted: vi.fn(), invalidateQueries: vi.fn(), removeQueries: vi.fn(),
}));
vi.mock("@tanstack/react-query", async original => ({
	...await original<typeof import("@tanstack/react-query")>(),
	useQueryClient: () => scene,
}));
vi.mock("react", async original => ({
	...await original<typeof import("react")>(),
	useRef: () => ({ current: null }),
	useEffect: () => {},
	useContext: (context: { _currentValue: unknown }) => typeof context._currentValue === "function" ? scene.deleted : null,
	useState(initial: unknown) {
		const index = scene.cursor++;
		if (!(index in scene.state)) scene.state[index] = initial;
		return [scene.state[index], (value: unknown) => { scene.state[index] = value; }];
	},
}));

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); scene.state = []; });

function render() {
	scene.cursor = 0;
	const [trigger, confirmation] = DeleteSessionButton({ sessionId: "a" }).props.children;
	const dialog = confirmation && confirmation.type(confirmation.props);
	const [cancel, confirm] = dialog ? dialog.props.children.at(-1).props.children : [];
	return { open: trigger.props.onClick, cancel: cancel?.props.onClick, confirm: confirm?.props.onClick,
		html: dialog ? renderToStaticMarkup(dialog) : "" };
}

it("requires confirmation, permits cancellation, reports a conflict and refreshes history after retry", async () => {
	const fetcher = vi.fn()
		.mockResolvedValueOnce(Response.json({ code: "session_in_use", message: "Close the other host." }, { status: 409 }))
		.mockResolvedValueOnce(Response.json({ status: "ok", session_id: "a", freed_bytes: 42 }));
	vi.stubGlobal("fetch", fetcher);
	const keys = ["a", "a.b"].map(id => composerDraftStorageKey(JSON.stringify([id, "composer"])));
	const removeItem = vi.fn();
	vi.stubGlobal("localStorage", { length: keys.length, key: (index: number) => keys[index], removeItem });
	expect(render().html).toBe("");
	render().open();
	expect(render().html).toContain("This cannot be undone.");
	render().cancel();
	expect(render().html).toBe("");
	expect(fetcher).not.toHaveBeenCalled();
	render().open();
	const pending = render().confirm();
	expect(render().html.match(/disabled/g)).toHaveLength(2);
	await pending;
	expect(fetcher).toHaveBeenCalledWith("/sessions/a", expect.objectContaining({ method: "DELETE" }));
	expect(render().html).toContain("Close the other host.");
	expect(scene.invalidateQueries).not.toHaveBeenCalled();
	expect(removeItem).not.toHaveBeenCalled();
	await render().confirm();
	expect(scene.invalidateQueries).toHaveBeenCalledWith({ queryKey: qk.sessions, exact: true });
	expect(scene.deleted).toHaveBeenCalledWith("a", 42);
	expect(removeItem).toHaveBeenCalledExactlyOnceWith(keys[0]);
	expect(render().html).toBe("");
});
