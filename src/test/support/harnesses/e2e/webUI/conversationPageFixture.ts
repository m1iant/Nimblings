import type {
	ConversationOwnerDTO,
	ConversationPageDTO,
} from "../../../../../server/conversations/conversationContracts";

export type ConversationFixtureMessage = {
	message_id: string;
	kind?: string;
	author_kind?: string;
	content_preview?: { text?: string };
	queue_status?: "queued" | "running" | "consumed" | "cancelled";
	queue_position?: number;
	created_at?: string;
	node_run_id?: string;
};

export function buildFreshConversationPageFixture(input: {
	sessionId: string;
	conversationId: string;
	title: string;
	status: "open" | "closed";
	owner: ConversationOwnerDTO;
	now: string;
	messages: readonly unknown[];
	relatedRefs?: ConversationPageDTO["related_refs"];
	pendingInputRequests?: ConversationPageDTO["pending_input_requests"];
	retryableInterruptedTurnId?: string;
	/** Captain Conversation only: the Interrupt beside the Send box (see ConversationPageDTO.turn_interrupt). */
	turnInterrupt?: ConversationPageDTO["turn_interrupt"];
	currentTurn?: {
		turnId: string;
		status: ConversationPageDTO["recent_turns"][number]["status"];
		text: string;
		itemId?: string;
	};
}): ConversationPageDTO {
	const messages = input.messages.filter(isConversationFixtureMessage);
	const recentTurns = conversationTurns(input, messages);
	if (input.currentTurn) {
		recentTurns.push(
			turnFixture(input, {
				turnId: input.currentTurn.turnId,
				turnOrdinal: recentTurns.length + 1,
				status: input.currentTurn.status,
				input: itemFixture(input, {
					itemId:
						input.currentTurn.itemId ?? `item_${input.currentTurn.turnId}`,
					itemOrdinal: recentTurns.length * 2 + 1,
					itemKind: "user_input",
					text: input.currentTurn.text,
				}),
			}),
		);
	}
	const targetRef = {
		kind: "conversation" as const,
		session_id: input.sessionId,
		conversation_id: input.conversationId,
	};
	return {
		status: "ok",
		kind: "conversation",
		session_id: input.sessionId,
		conversation_id: input.conversationId,
		title: input.title,
		conversation_status: input.status,
		target_ref: targetRef,
		read_model_hints: [],
		related_refs: input.relatedRefs ?? [],
		conversation: {
			conversation_id: input.conversationId,
			owner: input.owner,
			title: input.title,
			status: input.status,
			created_at: input.now,
			...(input.status === "closed" ? { closed_at: input.now } : {}),
			target_ref: targetRef,
		},
		recent_turns: recentTurns,
		queued_inputs: queuedInputs(input, messages),
		...(input.retryableInterruptedTurnId
			? { retryable_interrupted_turn_id: input.retryableInterruptedTurnId }
			: {}),
		...(input.turnInterrupt ? { turn_interrupt: input.turnInterrupt } : {}),
		pending_input_requests: input.pendingInputRequests ?? [],
		has_older_turns: false,
		has_more_queued_inputs: false,
		limits: {
			turns: 40,
			queued_inputs: 40,
			item_preview_chars: 16_384,
		},
	};
}

function isConversationFixtureMessage(
	value: unknown,
): value is ConversationFixtureMessage {
	return Boolean(
		value &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			typeof (value as { message_id?: unknown }).message_id === "string",
	);
}

function conversationTurns(
	input: Parameters<typeof buildFreshConversationPageFixture>[0],
	messages: readonly ConversationFixtureMessage[],
): ConversationPageDTO["recent_turns"] {
	const turns: ConversationPageDTO["recent_turns"] = [];
	let pendingInput: ConversationFixtureMessage | undefined;
	for (const message of messages) {
		if (message.queue_status === "queued" || message.queue_status === "cancelled") {
			continue;
		}
		const assistant =
			message.author_kind === "assistant" ||
			message.kind === "assistant" ||
			message.kind === "assistant_output";
		if (!assistant) {
			if (pendingInput) {
				turns.push(
					turnFromMessages(input, pendingInput, undefined, turns.length),
				);
			}
			pendingInput = message;
			if (message.queue_status === "running") {
				turns.push(turnFromMessages(input, message, undefined, turns.length));
				pendingInput = undefined;
			}
			continue;
		}
		turns.push(turnFromMessages(input, pendingInput, message, turns.length));
		pendingInput = undefined;
	}
	if (pendingInput) {
		turns.push(turnFromMessages(input, pendingInput, undefined, turns.length));
	}
	return turns;
}

function turnFromMessages(
	input: Parameters<typeof buildFreshConversationPageFixture>[0],
	inputMessage: ConversationFixtureMessage | undefined,
	assistantMessage: ConversationFixtureMessage | undefined,
	index: number,
): ConversationPageDTO["recent_turns"][number] {
	const turnId = `turn_fixture_${input.conversationId}_${index + 1}`;
	const inputItem = itemFixture(input, {
		itemId: inputMessage?.message_id ?? `item_fixture_input_${index + 1}`,
		itemOrdinal: index * 2 + 1,
		itemKind: "user_input",
		text: inputMessage?.content_preview?.text ?? "Initial AINode task",
	});
	const assistant = assistantMessage
		? itemFixture(input, {
				itemId: assistantMessage.message_id,
				itemOrdinal: index * 2 + 2,
				itemKind: "assistant_output",
				text: assistantMessage.content_preview?.text ?? "",
				producerTurnId: turnId,
			})
		: undefined;
	return turnFixture(input, {
		turnId,
		turnOrdinal: index + 1,
		status: inputMessage?.queue_status === "running" ? "running" : "completed",
		input: inputItem,
		items: assistant ? [assistant] : [],
		nodeRunId: assistantMessage?.node_run_id ?? inputMessage?.node_run_id,
	});
}

function turnFixture(
	input: Parameters<typeof buildFreshConversationPageFixture>[0],
	turn: {
		turnId: string;
		turnOrdinal: number;
		status: ConversationPageDTO["recent_turns"][number]["status"];
		input: NonNullable<ConversationPageDTO["recent_turns"][number]["input_item"]>;
		items?: ConversationPageDTO["recent_turns"][number]["items"];
		nodeRunId?: string;
	},
): ConversationPageDTO["recent_turns"][number] {
	return {
		turn_id: turn.turnId,
		conversation_id: input.conversationId,
		turn_ordinal: turn.turnOrdinal,
		status: turn.status,
		actor: input.owner,
		input_item_id: turn.input.item_id,
		input_item: turn.input,
		retry_captain_turn_id: turn.turnId,
		retry_ordinal: 0,
		...(turn.nodeRunId ? { node_run_id: turn.nodeRunId } : {}),
		ready_event_seq: turn.turnOrdinal,
		items: turn.items ?? [],
		dependencies: [],
		target_ref: {
			kind: "conversation_turn",
			session_id: input.sessionId,
			conversation_id: input.conversationId,
			turn_id: turn.turnId,
		},
		created_at: input.now,
		...(turn.status === "completed" ? { terminal_at: input.now } : {}),
	};
}

function itemFixture(
	input: Parameters<typeof buildFreshConversationPageFixture>[0],
	item: {
		itemId: string;
		itemOrdinal: number;
		itemKind: "user_input" | "assistant_output";
		text: string;
		producerTurnId?: string;
	},
): NonNullable<ConversationPageDTO["recent_turns"][number]["input_item"]> {
	return {
		item_id: item.itemId,
		conversation_id: input.conversationId,
		item_ordinal: item.itemOrdinal,
		item_kind: item.itemKind,
		...(item.producerTurnId
			? { producer_turn_id: item.producerTurnId }
			: {}),
		body: {
			kind: "text",
			text: item.text,
			truncated: false,
			omitted_chars: 0,
			max_chars: item.text.length,
		},
		artifact_refs: [],
		created_at: input.now,
	};
}

function queuedInputs(
	input: Parameters<typeof buildFreshConversationPageFixture>[0],
	messages: readonly ConversationFixtureMessage[],
): ConversationPageDTO["queued_inputs"] {
	return messages
		.filter((message) => message.queue_status === "queued")
		.map((message, index) => {
			const commandId = `command_${message.message_id}`;
			return {
				command_id: commandId,
				command_type:
					input.owner.kind === "actor" && input.owner.actor_kind === "captain"
						? "captain.send_message"
						: "ainode.send_message",
				queue_scope: `conversation:${input.conversationId}`,
				queue_seq: index + 1,
				queue_position: (message.queue_position ?? index) + 1,
				status: "queued",
				item: {
					...itemFixture(input, {
						itemId: message.message_id,
						itemOrdinal: messages.length + index + 1,
						itemKind: "user_input",
						text: message.content_preview?.text ?? "",
					}),
					accepted_command_id: commandId,
				},
				created_at: message.created_at ?? input.now,
				updated_at: message.created_at ?? input.now,
			};
		});
}
