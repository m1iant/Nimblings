import type { HostedSearchActivity } from "../../../core";
import type { ModelProviderRef, ModelRequestProvenance } from "../../../modelContext";
import type {
	AdapterStreamInput,
	ModelCapabilities,
	ModelError,
	ModelProviderAdapter,
	ModelResponse,
	ModelStreamEvent,
	ModelToolCall,
	ModelUsage,
} from "../../../model";

export type FakeProviderEvent =
	| { kind: "hosted_tool_call"; tool_call: HostedSearchActivity }
	| { kind: "text_delta"; text: string; index?: number }
	| { kind: "reasoning_delta"; text: string; encrypted_ref?: string }
	| {
			kind: "tool_call_started";
			tool_call_id: string;
			tool_id: string;
	  }
	| { kind: "tool_call_completed"; tool_call: ModelToolCall }
	| { kind: "usage"; usage: ModelUsage }
	| { kind: "completed"; response_patch?: Partial<ModelResponse> }
	| { kind: "failed"; error: ModelError };

export type FakeProviderScript = {
	script_id: string;
	match?: {
		provider_id?: string;
		model_id?: string;
		provenance?: Partial<ModelRequestProvenance>;
		contains_text?: string;
	};
	events: FakeProviderEvent[];
};

export class FakeProviderAdapter implements ModelProviderAdapter {
	readonly id: string;
	private readonly imageInput: boolean;
	private readonly scripts: FakeProviderScript[];

	constructor(
		input: {
			id?: string;
			scripts?: readonly FakeProviderScript[];
			imageInput?: boolean;
		} = {},
	) {
		this.imageInput = input.imageInput === true;
		this.id = input.id ?? "fake";
		this.scripts = [...(input.scripts ?? [])];
	}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {
			image_input: this.imageInput,
		};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const script = this.findScript(input) ?? defaultScript();
		const state = {
			text: "",
			toolCalls: [] as ModelToolCall[],
			usage: undefined as ModelUsage | undefined,
			terminalSeen: false,
		};

		for (const event of script.events) {
			const normalized = normalizeFakeEvent(event, state);
			yield normalized;
		}

		if (!state.terminalSeen) {
			yield {
				kind: "completed",
				response: completedResponse({
					assistant_text: state.text || undefined,
					tool_calls: state.toolCalls.length > 0 ? state.toolCalls : undefined,
					usage: state.usage,
					stop_reason: state.toolCalls.length > 0 ? "tool_calls" : "stop",
				}),
			};
		}
	}

	private findScript(
		input: AdapterStreamInput,
	): FakeProviderScript | undefined {
		return this.scripts.find((script) => matchesScript(script, input));
	}
}

function normalizeFakeEvent(
	event: FakeProviderEvent,
	state: {
		text: string;
		toolCalls: ModelToolCall[];
		usage?: ModelUsage;
		terminalSeen: boolean;
	},
): ModelStreamEvent {
	if (event.kind === "text_delta") {
		state.text += event.text;
		return event;
	}
	if (event.kind === "reasoning_delta") return event;
	if (event.kind === "hosted_tool_call") return event;
	if (event.kind === "tool_call_started") return event;
	if (event.kind === "tool_call_completed") {
		state.toolCalls.push(event.tool_call);
		return event;
	}
	if (event.kind === "usage") {
		state.usage = { ...(state.usage ?? {}), ...event.usage };
		return event;
	}
	state.terminalSeen = true;
	if (event.kind === "failed") return event;
	return {
		kind: "completed",
		response: completedResponse({
			assistant_text: state.text || undefined,
			tool_calls: state.toolCalls.length > 0 ? state.toolCalls : undefined,
			usage: state.usage,
			stop_reason: state.toolCalls.length > 0 ? "tool_calls" : "stop",
			...event.response_patch,
		}),
	};
}

function completedResponse(patch: Partial<ModelResponse>): ModelResponse {
	return {
		status: "completed",
		...patch,
	};
}

function matchesScript(
	script: FakeProviderScript,
	input: AdapterStreamInput,
): boolean {
	const match = script.match;
	if (!match) return true;
	if (
		match.provider_id &&
		match.provider_id !== input.request.model.provider_id
	)
		return false;
	if (match.model_id && match.model_id !== input.request.model.model_id)
		return false;
	if (match.contains_text && !requestText(input).includes(match.contains_text))
		return false;
	if (match.provenance) {
		for (const [key, value] of Object.entries(match.provenance)) {
			const actual =
				input.request.provenance[key as keyof typeof input.request.provenance];
			if (value !== undefined && actual !== value) return false;
		}
	}
	return true;
}

function requestText(input: AdapterStreamInput): string {
	return input.request.input.map((item) => item.text).join("\n");
}

function defaultScript(): FakeProviderScript {
	return {
		script_id: "fake_default",
		events: [{ kind: "text_delta", text: "Fake model response." }],
	};
}
