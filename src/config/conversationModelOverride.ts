import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { MODEL_REASONING_EFFORTS } from "../core";

const nonControlString = z.string().trim().min(1).max(256).refine(value => Array.from(value).every(char => char.charCodeAt(0) > 31 && char.charCodeAt(0) !== 127));
export const conversationModelSelectionPatchSchema = z.object({
	expected_revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1),
	provider_id: nonControlString.nullable().optional(),
	model_id: nonControlString.nullable(),
	reasoning_effort: z.enum(MODEL_REASONING_EFFORTS).nullable(),
}).strict();
export type ConversationModelSelectionPatch = z.infer<typeof conversationModelSelectionPatchSchema>;
const selectionSchema = conversationModelSelectionPatchSchema.omit({ expected_revision: true }).extend({
	revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type ConversationModelOverride = z.infer<typeof selectionSchema>;
const fileSchema = z.object({ version: z.literal(1), conversations: z.record(z.string(), selectionSchema) }).strict();

export function conversationModelOverridePath(dbPath: string): string {
	return `${dbPath}.model-selection.json`;
}

/** Current configuration only; never a rewrite of a historical ModelCall. */
export function readConversationModelOverride(dbPath: string, conversationId: string): ConversationModelOverride {
	const file = readFile(dbPath);
	const selection = Object.hasOwn(file.conversations, conversationId) ? file.conversations[conversationId] : undefined;
	return selection ? { ...selection } : { revision: 0, model_id: null, reasoning_effort: null };
}

/** Synchronous CAS and atomic replacement under the product host's single-owner lifecycle. */
export function writeConversationModelOverride(dbPath: string, conversationId: string, patch: ConversationModelSelectionPatch): { status: "ok" | "conflict"; selection: ConversationModelOverride } {
	const validated = conversationModelSelectionPatchSchema.parse(patch);
	const file = readFile(dbPath);
	const previous = (Object.hasOwn(file.conversations, conversationId) ? file.conversations[conversationId] : undefined)
		?? { revision: 0, model_id: null, reasoning_effort: null };
	const nextProviderId = validated.provider_id === undefined
		? (previous.provider_id ?? null)
		: validated.provider_id;
	// Repeating an uncertain receipt is safe even if its original revision is stale.
	if (
		(previous.provider_id ?? null) === nextProviderId &&
		previous.model_id === validated.model_id &&
		previous.reasoning_effort === validated.reasoning_effort
	)
		return { status: "ok", selection: previous };
	if (previous.revision !== validated.expected_revision) return { status: "conflict", selection: previous };
	const selection: ConversationModelOverride = {
		revision: previous.revision + 1,
		...(nextProviderId !== null ? { provider_id: nextProviderId } : {}),
		model_id: validated.model_id,
		reasoning_effort: validated.reasoning_effort,
	};
	Object.defineProperty(file.conversations, conversationId, { value: selection, enumerable: true, writable: true, configurable: true });
	const path = conversationModelOverridePath(dbPath);
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${randomUUID()}.tmp`;
	const descriptor = openSync(temporary, "wx", 0o600);
	try { writeFileSync(descriptor, `${JSON.stringify(file)}\n`, "utf8"); fsyncSync(descriptor); }
	finally { closeSync(descriptor); }
	renameSync(temporary, path);
	return { status: "ok", selection };
}

function readFile(dbPath: string): z.infer<typeof fileSchema> {
	let text: string;
	try { text = readFileSync(conversationModelOverridePath(dbPath), "utf8"); }
	catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
			return { version: 1, conversations: {} };
		throw new Error("Conversation model selection could not be read.", { cause: error });
	}
	try { return fileSchema.parse(JSON.parse(text)); }
	catch (error) { throw new Error("Conversation model selection configuration is invalid.", { cause: error }); }
}
