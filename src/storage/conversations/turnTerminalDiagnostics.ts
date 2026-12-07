import { z } from "zod";
import { jsonObjectSchema } from "../../core";

export const turnTerminalDiagnosticsSchema = z
	.object({
		code: z.string().min(1),
		message: z.string(),
		details: jsonObjectSchema.optional(),
	})
	.strict();

export type TurnTerminalDiagnostics = z.infer<
	typeof turnTerminalDiagnosticsSchema
>;

/**
 * Who stopped a Turn: a person on the page, Captain or a named Teammate through agent.stop, or the runtime ending a larger thing. Written on a
 * cancelled Turn, and on an interrupted one that a person stopped on its own page (a background round's Interrupt).
 *
 * `reason: "session_stop"` / `"session_kill"` (with the `stop_action_id`, kind user) says a Session-wide Stop or Kill ended
 * the Turn; a Kill's rounds are told in its summary and not reported to their callers, a Stop's are reported
 * later with the held-back notices.
 *
 * `reason: "ancestor"` (with kind `system`) says the Turn ended because a larger scope above it was stopped together with it (Send
 * now, a Stop of the Turn's whole subtree): the one thing a notify round's caller is not told about. Every other end of a round
 * (a restart's interruption, a stop by somebody on its own) is reported (agent-spawn-notice-rule.ts).
 *
 * `reason: "host_restart"` (with kind `system`) says startup recovery interrupted the Turn because the host stopped while it ran; its
 * caller is told it was a restart. An interrupted Turn with no `stopped_by` (older records) is told as interrupted, without a cause.
 */
export const turnStoppedBySchema = z
	.object({
		kind: z.enum(["user", "captain", "teammate", "system"]),
		reason: z.enum(["ancestor", "session_stop", "session_kill", "host_restart"]).optional(),
		stop_action_id: z.string().min(1).optional(),
		/** For kind `teammate`: the Teammate's actor and id, so the pages can name who stopped it. */
		actor_id: z.string().min(1).optional(),
		teammate_id: z.string().min(1).optional(),
	})
	.strict()
	.refine((value) => (value.kind === "teammate") === (value.actor_id !== undefined && value.teammate_id !== undefined) && (value.kind === "teammate" || (value.actor_id === undefined && value.teammate_id === undefined)), {
		message: "stopped_by kind teammate carries the Teammate's actor_id and teammate_id, and no other kind does.",
		path: ["kind"],
	})
	.refine((value) => value.reason !== "ancestor" || (value.kind === "system" && value.stop_action_id === undefined), {
		message: "stopped_by reason ancestor requires kind system and no stop_action_id.",
		path: ["reason"],
	})
	.refine((value) => value.reason !== "host_restart" || (value.kind === "system" && value.stop_action_id === undefined), {
		message: "stopped_by reason host_restart requires kind system and no stop_action_id.",
		path: ["reason"],
	})
	// A Session-wide Stop or Kill says which action ended the Turn; nothing else carries an action id.
	.refine((value) => (value.reason === "session_stop" || value.reason === "session_kill") === (value.stop_action_id !== undefined), {
		message: "stopped_by reason session_stop or session_kill requires a stop_action_id, and only they carry one.",
		path: ["stop_action_id"],
	})
	.refine((value) => !(value.reason === "session_stop" || value.reason === "session_kill") || value.kind === "user", {
		message: "stopped_by reason session_stop or session_kill names who asked: the user.",
		path: ["kind"],
	});

/** The mark of a Turn the runtime ended together with the scope above it. */
export const TURN_STOPPED_BY_ANCESTOR: TurnStoppedBy = { kind: "system", reason: "ancestor" };

/** The mark of a Turn startup recovery interrupted because the host stopped while it ran. */
export const TURN_STOPPED_BY_HOST_RESTART: TurnStoppedBy = { kind: "system", reason: "host_restart" };

export type TurnStoppedBy = z.infer<typeof turnStoppedBySchema>;

export const turnTerminalPayloadSchema = z
	.object({
		status: z.enum(["completed", "failed", "cancelled", "interrupted"]),
		diagnostics: turnTerminalDiagnosticsSchema.optional(),
		stopped_by: turnStoppedBySchema.optional(),
	})
	.strict()
	.superRefine((value, context) => {
		if (value.stopped_by !== undefined && value.status !== "cancelled" && value.status !== "interrupted") {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["stopped_by"],
				message: "Turn stopped_by requires cancelled or interrupted status.",
			});
		}
		if (value.diagnostics !== undefined && value.status !== "failed") {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["diagnostics"],
				message: "Turn terminal diagnostics require failed status.",
			});
		}
	});
