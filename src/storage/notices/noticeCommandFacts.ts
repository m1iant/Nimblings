import { isNoticeInputItemSync } from "../conversations/conversationInputBudget";
import type { SessionDbHandle } from "../types";

type Source = { sqlite: SessionDbHandle["sqlite"] };

/**
 * Whether a queued command is a runtime notice: the input the runtime queued for a Conversation to tell it a background
 * round, a command, a reminder or a Flow ended. It is known by the delivery record that points at its input Item, never
 * by its id or text. Every input entry refuses a command id with a reserved notice prefix (Captain's messages, Teammate
 * direct chat, AINode messages, Guide and its moves), so a command carries the prefix exactly when the runtime made it
 * and wrote its delivery. A command queued under a reserved id before those entries refused it exists only in an old
 * Session and is not supported.
 *
 * The one answer for every reader: a notice may be cancelled but not edited, is checked for a delivery elsewhere before
 * it is applied, does not count as a person speaking (it does not wake a wait), is folded into a Stop summary, and is
 * not an answer to a graph node (it stays owed while the Teammate is in a node's room).
 */
export function isRuntimeNoticeCommand(source: Source, command: { input_item_id: string | null }): boolean {
	return isNoticeInputItemSync(source, command.input_item_id);
}
