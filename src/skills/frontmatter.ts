import { createHash } from "node:crypto";

import { parse as parseYaml } from "yaml";

import { sortedJson, type JsonValue } from "../core";
import type { SkillDiagnostic, SkillFrontmatter } from "./types";

export type SkillMarkdownParseResult =
	| {
			ok: true;
			frontmatter: SkillFrontmatter;
			body: string;
			frontmatter_hash: string;
	  }
	| { ok: false; diagnostics: SkillDiagnostic[] };

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export function parseSkillMarkdown(input: {
	path: string;
	text: string;
	skillDirName?: string;
}): SkillMarkdownParseResult {
	const match = input.text.match(FRONTMATTER_PATTERN);
	if (!match) {
		return {
			ok: false,
			diagnostics: [
				{
					code: "skill_frontmatter_missing",
					message: "SKILL.md must start with YAML frontmatter.",
					path: input.path,
				},
			],
		};
	}

	let parsed: unknown;
	try {
		parsed = parseYaml(match[1]);
	} catch (error) {
		return {
			ok: false,
			diagnostics: [
				{
					code: "skill_frontmatter_invalid_yaml",
					message:
						error instanceof Error
							? error.message
							: "Invalid SKILL.md YAML frontmatter.",
					path: input.path,
				},
			],
		};
	}

	const diagnostics: SkillDiagnostic[] = [];
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		diagnostics.push({
			code: "skill_frontmatter_not_object",
			message: "SKILL.md frontmatter must be an object.",
			path: input.path,
		});
	}
	const record = (parsed ?? {}) as Record<string, unknown>;
	const name = record.name;
	const description = record.description;
	if (typeof name !== "string" || name.trim().length === 0) {
		diagnostics.push({
			code: "skill_name_missing",
			message: "SKILL.md frontmatter requires non-empty name.",
			path: input.path,
		});
	}
	if (typeof name === "string" && !SKILL_NAME_PATTERN.test(name)) {
		diagnostics.push({
			code: "skill_name_invalid",
			message: "Skill name must use lowercase letters, numbers, and hyphens.",
			path: input.path,
			skill_name: name,
		});
	}
	if (
		typeof name === "string" &&
		input.skillDirName &&
		input.skillDirName !== name
	) {
		diagnostics.push({
			code: "skill_name_dir_mismatch",
			message: `Skill directory ${input.skillDirName} does not match frontmatter name ${name}.`,
			path: input.path,
			skill_name: name,
		});
	}
	if (typeof description !== "string" || description.trim().length === 0) {
		diagnostics.push({
			code: "skill_description_missing",
			message: "SKILL.md frontmatter requires non-empty description.",
			path: input.path,
			skill_name: typeof name === "string" ? name : undefined,
		});
	}
	const body = match[2].trim();
	if (body.length === 0) {
		diagnostics.push({
			code: "skill_body_missing",
			message: "SKILL.md must include Markdown instructions after frontmatter.",
			path: input.path,
			skill_name: typeof name === "string" ? name : undefined,
		});
	}
	if (diagnostics.length > 0) return { ok: false, diagnostics };

	const optional: Record<string, JsonValue> = {};
	for (const [key, value] of Object.entries(record)) {
		if (key === "name" || key === "description") continue;
		optional[key] = toJsonValue(value);
	}
	return {
		ok: true,
		frontmatter: {
			name: (name as string).trim(),
			description: (description as string).trim(),
			optional,
		},
		body,
		frontmatter_hash: sha256(sortedJson({ name, description, optional })),
	};
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function toJsonValue(value: unknown): JsonValue {
	if (value === null) return null;
	if (typeof value === "string") return value;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "boolean") return value;
	if (Array.isArray(value)) return value.map(toJsonValue);
	if (value && typeof value === "object") {
		const output: Record<string, JsonValue> = {};
		for (const [key, item] of Object.entries(value))
			output[key] = toJsonValue(item);
		return output;
	}
	return String(value);
}
