import type { JsonValue } from "../../core";
import { RESTART_RESOLVE_DESCRIPTION, RESTART_REFUSALS, RESTART_RESOLVE_INPUT_CHOICE } from "../../prompts";
import { RESTART_RESOLVE_TOOL_ID } from "../toolIds";
import type { ToolExecutionContext, ToolHandler, ToolResult } from "../types";
export type RestartResolveInput = {
    items?: Array<{
        item: string;
        action: "hand_back" | "leave";
        note?: string;
    }>;
    remaining?: "hand_back";
};
export const RESTART_RESOLVE_TOOL_SPEC = {
    tool_id: RESTART_RESOLVE_TOOL_ID, display_name: "Resolve reopen report", description: RESTART_RESOLVE_DESCRIPTION,
    input_schema: { type: "object", properties: { items: { type: "array", minItems: 1, items: { type: "object", required: ["item", "action"], properties: { item: { type: "string" }, action: { type: "string", enum: ["hand_back", "leave"] }, note: { type: "string", maxLength: 24000 } }, additionalProperties: false } }, remaining: { type: "string", enum: ["hand_back"] } }, oneOf: [{ required: ["items"] }, { required: ["remaining"] }], additionalProperties: false } as unknown as JsonValue,
    kind: "builtin" as const, mutating: true, spec_hash: "restartResolve", source: { component: "tools" as const, ref: "restart.resolve" }, annotations: { read_only: false, mutating: true },
};
export const restartResolveRefusal = (code: string, message: string): ToolResult => ({ ok: false, summary: message, error: { code, message, retryable: false } });
export function createRestartResolveToolHandlers(resolve: (input: RestartResolveInput, context: ToolExecutionContext) => ToolResult | Promise<ToolResult>): ToolHandler<unknown>[] {
    return [{ spec: RESTART_RESOLVE_TOOL_SPEC, acceptedInputSchema: { type: "object" }, validate: value => value,
            execute: async (value, context) => {
                if (!value || typeof value !== "object" || Array.isArray(value))
                    return restartResolveRefusal("restart_input_invalid", "Supply items or remaining: hand_back.");
                const input = value as Record<string, unknown>;
                if (Object.keys(input).some(key => key !== "items" && key !== "remaining") || (input.items !== undefined) === (input.remaining !== undefined))
                    return restartResolveRefusal("restart_input_invalid", `${RESTART_RESOLVE_INPUT_CHOICE} Use no extra fields.`);
                if (input.remaining !== undefined && input.remaining !== "hand_back")
                    return restartResolveRefusal("restart_action_forbidden", RESTART_REFUSALS.destructive);
                if (input.items !== undefined) {
                    if (!Array.isArray(input.items) || !input.items.length || input.items.length > 10000)
                        return restartResolveRefusal("restart_input_invalid", "Supply a non-empty items list.");
                    for (const candidate of input.items) {
                        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate))
                            return restartResolveRefusal("restart_input_invalid", "Every item requires item and action.");
                        const item = candidate as Record<string, unknown>;
                        if (typeof item.item !== "string" || !item.item || Object.keys(item).some(key => !["item", "action", "note"].includes(key)))
                            return restartResolveRefusal("restart_input_invalid", "Every item requires an exact attachment reference and no extra fields.");
                        if (item.action !== "hand_back" && item.action !== "leave")
                            return restartResolveRefusal("restart_action_forbidden", RESTART_REFUSALS.destructive);
                        if (item.action === "leave" && (typeof item.note !== "string" || !item.note.trim()))
                            return restartResolveRefusal("restart_leave_note_required", RESTART_REFUSALS.leave_note);
                        if (item.note !== undefined && (typeof item.note !== "string" || Array.from(item.note).length > 24000))
                            return restartResolveRefusal("restart_note_invalid", "Use a text note of at most 24000 Unicode characters.");
                    }
                    if (new Set(input.items.map(item => (item as {
                        item: string;
                    }).item)).size !== input.items.length)
                        return restartResolveRefusal("restart_input_invalid", "Choose each item once per call.");
                }
                return resolve(input as RestartResolveInput, context);
            } }];
}
