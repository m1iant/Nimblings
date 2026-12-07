import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupRetryInvalidations, retryInterruptCleanup } from "../../../../../webUI/conversations/input/conversationInputTransport";
afterEach(() => vi.unstubAllGlobals());
const input = {
	sessionId: "session_web",
	commandId: "interrupt_old",
	requestedBy: { actor_id: "actor_captain" },
};
const result = {
	status: "already_applied",
	current_ref: {
		kind: "command",
		session_id: input.sessionId,
		command_id: input.commandId,
	},
};
describe("cleanup retry client", () => {
	it("retries only the existing Command coordinate and requester without credentials or a new ID", async () => {
		const fetcher = vi
			.fn()
			.mockRejectedValueOnce(new Error("connection"))
			.mockResolvedValue(new Response(JSON.stringify(result)));
		vi.stubGlobal("fetch", fetcher);
		await expect(retryInterruptCleanup(input)).rejects.toMatchObject({
			failure: { disposition: "same_command" },
		});
		expect(await retryInterruptCleanup(input)).toEqual(result);
		expect(fetcher.mock.calls[0][0]).toBe(
			"/sessions/session_web/commands/interrupt_old/cleanup-retry",
		);
		expect(fetcher.mock.calls[0][1].body).toBe(fetcher.mock.calls[1][1].body);
		expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({
			requested_by: input.requestedBy,
		});
		expect(cleanupRetryInvalidations(input)).toContainEqual({
			queryKey: ["read", input.sessionId, "command", input.commandId],
			exact: false,
		});
	});
	it("keeps original safe failed reference and rejects added input/ID fields locally", async () => {
		const fetcher = vi
			.fn()
			.mockResolvedValue(
				new Response(
					JSON.stringify({
						status: "failed",
						command_id: input.commandId,
						command_type: "turn.interrupt_and_run",
						error: {
							code: "cleanup_retry_required",
							message: "internal {scope}",
							details: {
								command_ref: result.current_ref,
								scope: { private: true },
							},
						},
					}),
				),
			);
		vi.stubGlobal("fetch", fetcher);
		const error = await retryInterruptCleanup(input).catch((e) => e);
		expect(error.failure).toMatchObject({
			disposition: "same_command",
			commandId: input.commandId,
			result: { error: { details: { command_ref: result.current_ref } } },
		});
		expect(JSON.stringify(error)).not.toContain("scope");
		await expect(
			retryInterruptCleanup({
				...input,
				clientCommandId: "new",
				inputContent: {},
			} as never),
		).rejects.toMatchObject({ failure: { code: "input_invalid" } });
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
});
