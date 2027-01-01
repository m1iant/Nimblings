import {
	type TurnInterruptSummary,
} from "../../core";
import {
	type FactViewBoundary,
} from "../../core";
import type { ModelInputContentPart, StoredConversationInput } from "../../core";
import { readAcceptedInputContentSync } from "./acceptedInputContent";
import { listArtifactLinksForConversationItemSync } from "../operations/artifactFactReader";
import {
	conversationItemPublishedAtEventSync,
	readConversationTurnAtEventSync,
} from "../repositoryReaders/conversationHistoryAtEvent";
import {
	readConversationTurnSync,
	type ConversationTurnStatus,
} from "../repositoryReaders/conversations";
import type {
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	AcceptedMessageCommandFactError,
	type CommandDetailFacts,
	assertReaderInput,
	boundaryEventSeq,
	internalErrorMessage,
	readCommandDetailFactsSync,
} from "./acceptedMessageCommandFactReader";

export const ACCEPTED_MESSAGE_BODY_MAX_CHARS = 16_000;
export const ACCEPTED_MESSAGE_ARTIFACT_LIMIT = 64;

export type AcceptedMessageBodyFact =
	| {
			kind: "text";
			parts?: (ModelInputContentPart | StoredConversationInput["parts"][number])[];
			preview: string;
			source_chars: number;
			truncated: boolean;
			max_chars: number;
	  }
	| {
			kind: "json";
			preview: string;
			source_chars: number;
			truncated: boolean;
			max_chars: number;
	  }
	| { kind: "none" };

export type AcceptedMessageTurnFact = {
	turn_id: string;
	turn_ordinal: number;
	status: ConversationTurnStatus;
	created_at: string;
	started_at?: string;
	terminal_at?: string;
};

export type AcceptedMessageDetailFacts = {
	interrupt?:TurnInterruptSummary;
	view_boundary: FactViewBoundary;
	message_id: string;
	item_id: string;
	conversation_id: string;
	item_ordinal: number;
	body: AcceptedMessageBodyFact;
	artifacts: Array<{
		artifact_id: string;
		role: string;
		ordinal: number;
	}>;
	artifacts_truncated: boolean;
	publication_event_seq: number;
	command: CommandDetailFacts;
	turn?: AcceptedMessageTurnFact;
	created_at: string;
};

export function readAcceptedMessageDetailFactsSync(
	tx: StorageReader,
	messageId: string,
	viewBoundary: FactViewBoundary = { kind: "current_latest" },
): AcceptedMessageDetailFacts | null {
	try {
		assertReaderInput(messageId, viewBoundary);
		const row = readMessageItemRow(tx, messageId);
		if (!row) return null;
		// An existing item that is not user input accepted from outside a Turn is
		// not an accepted Message: the id names something else, not broken facts.
		if (row.item_kind !== "user_input" || row.producer_turn_id !== null) return null;
		assertAcceptedMessageItemRow(row);
		const throughEventSeq = boundaryEventSeq(tx, viewBoundary);
		const publication = conversationItemPublishedAtEventSync(
			tx,
			messageId,
			throughEventSeq,
		);
		if (!publication) return null;
		if (publication.occurred_at !== row.created_at) {
			throw new Error("accepted_message_publication_time_mismatch");
		}
		const commands = tx.sqlite
			.prepare(`
				SELECT command_id FROM commands
				WHERE input_item_id=? AND command_type<>'steer.retarget_as_queue'
				AND NOT EXISTS (SELECT 1 FROM events guided WHERE guided.subject_kind='command'
				 AND guided.subject_id=commands.command_id AND guided.event_type='steer.from_queue')
				ORDER BY command_id LIMIT 2
			`)
			.all(messageId) as Array<{ command_id: string }>;
		if (commands.length === 0) return null;
		if (commands.length !== 1) {
			throw new Error("accepted_message_command_cardinality");
		}
		const command = readCommandDetailFactsSync(
			tx,
			commands[0]!.command_id,
			viewBoundary,
		);
		if (!command) return null;
		if (
			(command.command_type !== "captain.send_message" &&
				command.command_type !== "ainode.send_message" && command.command_type !== "turn.steer" && command.command_type!=="turn.interrupt_and_run") ||
			(command.target.kind !== "conversation_send" && command.target.kind !== "turn_steer" && command.target.kind!=="turn_interrupt") ||
			command.target.input_item_id !== messageId ||
			command.target.conversation_id !== row.conversation_id
		) {
			throw new Error("accepted_message_command_target_mismatch");
		}
		let links = listArtifactLinksForConversationItemSync(tx, messageId, {
			limit: ACCEPTED_MESSAGE_ARTIFACT_LIMIT,
			view_boundary: viewBoundary,
		});
		while (links.has_more && links.next_after_artifact_link_id !== undefined) {
			const page = listArtifactLinksForConversationItemSync(tx, messageId, {
				after_artifact_link_id: links.next_after_artifact_link_id, view_boundary: viewBoundary,
			});
			links = { ...page, items: [...links.items, ...page.items] };
		}
		const turn = acceptedMessageTurn(tx, row, command, viewBoundary);
		const content = row.json_prefix !== null ? readAcceptedInputContentSync(tx, messageId) : null;
		return {
			view_boundary: viewBoundary,
			message_id: row.item_id,
			...(command.interrupt?{interrupt:command.interrupt}:{}),
			item_id: row.item_id,
			conversation_id: row.conversation_id,
			item_ordinal: row.item_ordinal,
			body: content ? { kind: "text", preview: content.text, source_chars: content.text.length, truncated: false, max_chars: content.text.length, parts: (content.stored_parts ?? content.parts).filter((part, ordinal) => (part.type !== "image" && part.type !== "file") || links.items.some((link) => link.artifact_id === part.artifact_id && link.ordinal === ordinal && link.role === "attachment")) } : messageBodyFromRow(row),
			artifacts: links.items.map((link) => ({
				artifact_id: link.artifact_id,
				role: link.role,
				ordinal: link.ordinal,
			})),
			artifacts_truncated: links.has_more,
			publication_event_seq: publication.event_seq,
			command,
			...(turn ? { turn } : {}),
			created_at: row.created_at,
		};
	} catch (error) {
		if (error instanceof AcceptedMessageCommandFactError) {
			throw new AcceptedMessageCommandFactError(
				"accepted_message_fact_invalid",
				`Accepted Message ${messageId} facts are contradictory: ${error.message}`,
			);
		}
		throw new AcceptedMessageCommandFactError(
			"accepted_message_fact_invalid",
			`Accepted Message ${messageId} facts are contradictory: ${internalErrorMessage(error)}`,
		);
	}
}

function readMessageItemRow(
	tx: StorageReader,
	itemId: string,
): AcceptedMessageItemRow | null {
	return tx.sqlite
		.prepare(`
			SELECT item_id, conversation_id, item_ordinal, item_kind,
			       substr(text_body, 1, ?) AS text_prefix,
			       CASE WHEN text_body IS NULL THEN NULL ELSE length(text_body) END AS text_chars,
			       substr(json_body, 1, ?) AS json_prefix,
			       CASE WHEN json_body IS NULL THEN NULL ELSE length(json_body) END AS json_chars,
			       producer_turn_id, created_at
			FROM conversation_items WHERE item_id=?
		`)
		.get(
			ACCEPTED_MESSAGE_BODY_MAX_CHARS + 1,
			ACCEPTED_MESSAGE_BODY_MAX_CHARS + 1,
			itemId,
		) as AcceptedMessageItemRow | null;
}

function assertAcceptedMessageItemRow(row: AcceptedMessageItemRow): void {
	if (
		!row.item_id ||
		!row.conversation_id ||
		!Number.isSafeInteger(row.item_ordinal) ||
		row.item_ordinal < 1 ||
		row.item_kind !== "user_input" ||
		row.producer_turn_id !== null ||
		!row.created_at
	) {
		throw new Error("accepted_message_item_shape_invalid");
	}
	const hasText = row.text_prefix !== null && row.text_chars !== null;
	const hasJson = row.json_prefix !== null && row.json_chars !== null;
	if (hasText && hasJson) throw new Error("accepted_message_body_ambiguous");
	if ((row.text_prefix === null) !== (row.text_chars === null)) {
		throw new Error("accepted_message_text_shape_invalid");
	}
	if ((row.json_prefix === null) !== (row.json_chars === null)) {
		throw new Error("accepted_message_json_shape_invalid");
	}
}

function messageBodyFromRow(row: AcceptedMessageItemRow): AcceptedMessageBodyFact {
	if (row.text_prefix !== null && row.text_chars !== null) {
		return boundedMessageBody("text", row.text_prefix, row.text_chars);
	}
	if (row.json_prefix !== null && row.json_chars !== null) {
		return boundedMessageBody("json", row.json_prefix, row.json_chars);
	}
	return { kind: "none" };
}

function boundedMessageBody(
	kind: "text" | "json",
	prefix: string,
	sourceChars: number,
): Extract<AcceptedMessageBodyFact, { kind: typeof kind }> {
	if (!Number.isSafeInteger(sourceChars) || sourceChars < 0) {
		throw new Error("accepted_message_body_length_invalid");
	}
	return {
		kind,
		preview: prefix,
		source_chars: sourceChars,
		truncated: sourceChars > ACCEPTED_MESSAGE_BODY_MAX_CHARS,
		max_chars: ACCEPTED_MESSAGE_BODY_MAX_CHARS,
	} as Extract<AcceptedMessageBodyFact, { kind: typeof kind }>;
}

function acceptedMessageTurn(
	tx: StorageReader,
	item: AcceptedMessageItemRow,
	command: CommandDetailFacts,
	boundary: FactViewBoundary,
): AcceptedMessageTurnFact | undefined {
	if (command.status !== "applied" || command.effect?.kind !== "turn") {
		return undefined;
	}
	const turn =
		boundary.kind === "event_snapshot"
			? readConversationTurnAtEventSync(
					tx,
					command.effect.turn_id,
					boundary.event_seq,
				)
			: readConversationTurnSync(tx, command.effect.turn_id);
	const resumedReport = command.command_type === "captain.send_message" && command.target.kind === "conversation_send"
		&& command.target.captain_pending_choice === "resume_with_report" && turn?.retry_of_turn_id === command.target.turn_id;
	if (
		!turn ||
		turn.conversation_id !== item.conversation_id ||
		(turn.input_item_id !== item.item_id && !resumedReport)
	) {
		throw new Error("accepted_message_turn_target_mismatch");
	}
	return {
		turn_id: turn.turn_id,
		turn_ordinal: turn.turn_ordinal,
		status: turn.status,
		created_at: turn.created_at,
		...(turn.started_at ? { started_at: turn.started_at } : {}),
		...(turn.terminal_at ? { terminal_at: turn.terminal_at } : {}),
	};
}

type AcceptedMessageItemRow = {
	item_id: string;
	conversation_id: string;
	item_ordinal: number;
	item_kind: string;
	text_prefix: string | null;
	text_chars: number | null;
	json_prefix: string | null;
	json_chars: number | null;
	producer_turn_id: string | null;
	created_at: string;
};
