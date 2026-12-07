import type { ShellConsoleOutputState } from "../../core";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";

/**
 * Saves a finished Shell command's console output (stdout and stderr in
 * arrival order, color codes kept) for the page. It is display data only: no
 * Event refers to it and no model request reads it. A Tool call that no longer
 * exists is ignored.
 */
export function saveShellConsoleOutput(
	db: SessionDbHandle,
	input: { tool_invocation_id: string; console: ShellConsoleOutputState },
): boolean {
	const transact = db.transactionImmediate
		? db.transactionImmediate.bind(db)
		: db.transaction.bind(db);
	return transact((tx) => {
		const exists = tx.sqlite
			.prepare("SELECT 1 FROM tool_invocations WHERE tool_invocation_id=?")
			.get(input.tool_invocation_id);
		if (!exists) return false;
		tx.sqlite
			.prepare(`INSERT INTO shell_console_outputs
				(tool_invocation_id, head_text, tail_text, total_bytes, truncated, next_sequence)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(tool_invocation_id) DO UPDATE SET
					head_text=excluded.head_text, tail_text=excluded.tail_text,
					total_bytes=excluded.total_bytes, truncated=excluded.truncated,
					next_sequence=excluded.next_sequence`)
			.run(
				input.tool_invocation_id,
				input.console.head,
				input.console.tail,
				input.console.bytes,
				input.console.truncated ? 1 : 0,
				input.console.next_sequence,
			);
		return true;
	});
}

export function readShellConsoleOutput(
	db: StorageReader,
	toolInvocationId: string,
): ShellConsoleOutputState | undefined {
	const row = db.sqlite
		.prepare(`SELECT head_text, tail_text, total_bytes, truncated, next_sequence
			FROM shell_console_outputs WHERE tool_invocation_id=?`)
		.get(toolInvocationId) as
		| {
				head_text: string;
				tail_text: string;
				total_bytes: number;
				truncated: number;
				next_sequence: number;
		  }
		| null
		| undefined;
	if (!row) return undefined;
	return {
		head: row.head_text,
		tail: row.tail_text,
		bytes: row.total_bytes,
		truncated: row.truncated === 1,
		next_sequence: row.next_sequence,
	};
}
