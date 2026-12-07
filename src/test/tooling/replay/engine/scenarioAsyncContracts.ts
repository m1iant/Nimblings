/** Stable authored coordinates, never database IDs or selectors. */
export type ScenarioToolCoordinate = Readonly<{ channel_id: string; turn_ordinal: number; call_ordinal: number; tool_call_id: string }>;
export type TeammateDirectScenarioChannel = Readonly<{
	channel_id: string; kind: "teammate_direct"; actor_key: string;
	expected_actor_kind: "teammate"; expected_teammate_id: string;
	created_by: ScenarioToolCoordinate;
}>;
export type ChannelConversationReference = Readonly<{ type: "conversation"; scope: "for_channel"; channel_id: string }>;
export type ChannelTurnReference = Readonly<{ type: "turn"; scope: "for_channel"; channel_id: string; turn_ordinal: number }>;
export type ReplayAsyncWait =
	| Readonly<{ kind: "tool.result"; source: ScenarioToolCoordinate; ok: boolean; code?: string }>
	| Readonly<{ kind: "agent.returned"; source: ScenarioToolCoordinate }>
	| Readonly<{ kind: "tool.status"; source: ScenarioToolCoordinate; status: "running" | "terminal" }>
	| Readonly<{ kind: "notice.delivered" | "notice.turn.completed"; source: ScenarioToolCoordinate }>
	| Readonly<{ kind: "conversation.turn.status"; channel_id: string; turn_ordinal: number; status: "running" | "interrupted" | "completed" }>;

const key = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const ordinal = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function keys(value: Record<string, unknown>, names: readonly string[]): boolean { return Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)); }
export function isScenarioToolCoordinate(value: unknown): value is ScenarioToolCoordinate {
	return record(value) && keys(value, ["channel_id", "turn_ordinal", "call_ordinal", "tool_call_id"]) && key(value.channel_id) && key(value.tool_call_id) && ordinal(value.turn_ordinal) && ordinal(value.call_ordinal);
}
export function isChannelConversationReference(value: unknown): value is ChannelConversationReference {
	return record(value) && keys(value, ["type", "scope", "channel_id"]) && value.type === "conversation" && value.scope === "for_channel" && key(value.channel_id);
}
export function isChannelTurnReference(value: unknown): value is ChannelTurnReference {
	return record(value) && keys(value, ["type", "scope", "channel_id", "turn_ordinal"]) && value.type === "turn" && value.scope === "for_channel" && key(value.channel_id) && ordinal(value.turn_ordinal);
}
export function isReplayAsyncWait(value: unknown): value is ReplayAsyncWait {
	if (!record(value)) return false;
	if (value.kind === "tool.result") return (keys(value, ["kind", "source", "ok"]) || keys(value, ["kind", "source", "ok", "code"])) && isScenarioToolCoordinate(value.source) && typeof value.ok === "boolean" && (value.code === undefined || !value.ok && key(value.code));
	if (value.kind === "agent.returned") return keys(value, ["kind", "source"]) && isScenarioToolCoordinate(value.source);
	if (value.kind === "tool.status") return keys(value, ["kind", "source", "status"]) && isScenarioToolCoordinate(value.source) && ["running", "terminal"].includes(String(value.status));
	if (value.kind === "notice.delivered" || value.kind === "notice.turn.completed") return keys(value, ["kind", "source"]) && isScenarioToolCoordinate(value.source);
	return value.kind === "conversation.turn.status" && keys(value, ["kind", "channel_id", "turn_ordinal", "status"]) && key(value.channel_id) && ordinal(value.turn_ordinal) && ["running", "interrupted", "completed"].includes(String(value.status));
}
