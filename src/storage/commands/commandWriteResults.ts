import { CommandAdmissionRejectedError } from "./commandStore";
import type {
	CommandRecord,
	SubmitCommandResult,
} from "./commandTypes";
import { sha256Hex, stableJson } from "../utils";

/**
 * Small command-result helpers shared by the Interrupt, Steer and queue
 * management write owners. Storage-internal: not on the storage barrel.
 */
export function hashStableJson(value: unknown): string {
	return sha256Hex(new TextEncoder().encode(stableJson(value)));
}
export function rejectCommand(code: string, message: string): never {
	throw new CommandAdmissionRejectedError(code, message);
}
export function rejectedCommandResult(code: string, message: string): SubmitCommandResult {
	return { kind: "rejected", code, message };
}
export function commandConflict(command: CommandRecord): SubmitCommandResult {
	return {
		kind: "conflict",
		existing_command_id: command.command_id,
		existing_request_hash: command.request_hash,
	};
}
