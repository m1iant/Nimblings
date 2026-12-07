import {
	type ShellConsoleOutputText,
	shellConsoleOutputText,
} from "../../core";
import {
	readShellConsoleOutput,
	saveShellConsoleOutput,
	type SessionDbHandle,
	type StorageTransaction,
	type StorageReader,
} from "../../storage";
import {
	type ShellProcessSupervisor,
	toolInvocationIdForShellProcessRef,
} from "../../tools";

/** Saves every finished command's console output of this supervisor into the Session database. */
export function saveShellConsoleOutputsTo(
	supervisor: ShellProcessSupervisor,
	db: SessionDbHandle,
): void {
	supervisor.setConsoleOutputSink((record) => {
		const toolInvocationId = toolInvocationIdForShellProcessRef(record.process_ref);
		if (!toolInvocationId) return;
		saveShellConsoleOutput(db, {
			tool_invocation_id: toolInvocationId,
			console: record.console,
		});
	});
}

/** The saved console text of a finished command; older records have none and keep their separate streams. */
export function savedShellConsoleOutputDTO(
	db: StorageReader,
	toolInvocationId: string,
): ShellConsoleOutputText | undefined {
	const state = readShellConsoleOutput(db, toolInvocationId);
	return state ? shellConsoleOutputText(state) : undefined;
}
