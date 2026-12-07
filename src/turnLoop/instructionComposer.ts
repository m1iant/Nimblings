import { createHash } from "node:crypto";
import { BASE_INSTRUCTIONS_PROMPT, ROLE_OVERLAY_PROMPT } from "../prompts";
import type { ModelInputItem, ModelPromptIdentity } from "../modelContext";
import { NIMBLINGS_BASE_PROMPT, NIMBLINGS_BASE_PROMPT_MANIFEST } from "../prompts";

export type ComposeNimblingsRoleInstructionsInput = {
	roleId: string;
	roleTitle: string;
	overlay: string;
};

export type ComposedNimblingsRoleInstructions = {
	promptIdentity: ModelPromptIdentity;
	items: readonly [ModelInputItem, ModelInputItem];
};

const NIMBLINGS_PROMPT_IDENTITY_REF_PREFIX = "prompt:";

export function nimblingsBasePromptIdentity(): ModelPromptIdentity {
	validateNimblingsBasePromptManifest();
	return {
		prompt_id: NIMBLINGS_BASE_PROMPT_MANIFEST.prompt_id,
		prompt_version: NIMBLINGS_BASE_PROMPT_MANIFEST.prompt_version,
		content_hash: NIMBLINGS_BASE_PROMPT_MANIFEST.content_hash,
	};
}

export function nimblingsBasePromptIdentityRef(): string {
	const identity = nimblingsBasePromptIdentity();
	return `${NIMBLINGS_PROMPT_IDENTITY_REF_PREFIX}${identity.prompt_id}@${identity.prompt_version}#sha256:${identity.content_hash}`;
}

export function parseNimblingsPromptIdentityRef(
	ref: string | undefined,
): ModelPromptIdentity | undefined {
	if (!ref?.startsWith(NIMBLINGS_PROMPT_IDENTITY_REF_PREFIX)) return undefined;
	const parsed = /^prompt:([^@#]+)@([1-9][0-9]*)#sha256:([a-f0-9]{64})$/.exec(
		ref,
	);
	if (!parsed?.[1] || !parsed[2] || !parsed[3]) return undefined;
	return {
		prompt_id: parsed[1],
		prompt_version: Number(parsed[2]),
		content_hash: parsed[3],
	};
}

export function validateNimblingsBasePromptIdentityRef(
	ref: string | undefined,
): ModelPromptIdentity {
	const expected = nimblingsBasePromptIdentity();
	const parsed = parseNimblingsPromptIdentityRef(ref);
	if (
		!parsed ||
		parsed.prompt_id !== expected.prompt_id ||
		parsed.prompt_version !== expected.prompt_version ||
		parsed.content_hash !== expected.content_hash
	) {
		throw new Error("Nimblings base prompt identity reference is invalid.");
	}
	return parsed;
}

export function composeNimblingsRoleInstructions(
	input: ComposeNimblingsRoleInstructionsInput,
): ComposedNimblingsRoleInstructions {
	const promptIdentity = nimblingsBasePromptIdentity();
	const roleId = input.roleId.trim();
	const roleTitle = input.roleTitle.trim();
	const overlay = input.overlay.trim();
	if (!roleId || !roleTitle || !overlay) {
		throw new Error(
			"Nimblings instruction composition requires one role overlay.",
		);
	}
	return {
		promptIdentity,
		items: [
			{
				kind: "instruction",
				role_hint: "system",
				layer: "base_instructions",
				...BASE_INSTRUCTIONS_PROMPT(NIMBLINGS_BASE_PROMPT, "composed"),
				provenance: {
					component: "config",
					ref: nimblingsBasePromptIdentityRef(),
				},
				priority: 1,
			},
			{
				kind: "instruction",
				role_hint: "developer",
				layer: "actor_definition",
				...ROLE_OVERLAY_PROMPT(roleTitle, overlay),
				provenance: { component: "config", ref: `role:${roleId}` },
				priority: 2,
			},
		],
	};
}

export function validateNimblingsBasePromptManifest(): void {
	const actual = createHash("sha256")
		.update(NIMBLINGS_BASE_PROMPT, "utf8")
		.digest("hex");
	if (actual !== NIMBLINGS_BASE_PROMPT_MANIFEST.content_hash) {
		throw new Error(
			`Nimblings base prompt hash mismatch: expected ${NIMBLINGS_BASE_PROMPT_MANIFEST.content_hash}, received ${actual}.`,
		);
	}
}
