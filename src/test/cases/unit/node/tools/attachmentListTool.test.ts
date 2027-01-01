import { it, expect, vi } from "vitest";
import { attachmentListHandler } from "../../../../../tools";
import { attachmentContext } from "../../../../support/fixtures/attachmentTool";

it("forwards filters to the current session without reading bytes", async () => {
	const handler = attachmentListHandler();
	const ctx = attachmentContext();
	const list = vi.spyOn(ctx.attachments!, "list");
	const read = vi.spyOn(ctx.attachments!, "open");
	const query = { query: "t", mime_prefix: "text/", conversation_id: "c", source: "user", cursor: "p" };
	const result = await handler.execute(await handler.validate!(query, ctx), ctx);
	expect(result.ok).toBe(true);
	expect(list).toHaveBeenCalledWith({ ...query, limit: 20 });
	expect(read).not.toHaveBeenCalled();
	expect(() => handler.validate!({ limit: 101 }, ctx)).toThrow();
	expect(() => handler.validate!({ source: "private" }, ctx)).toThrow();
});
