import { z } from "zod";

export const idSchema = z
	.string()
	.min(1)
	.regex(
		/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/,
		"id must be stable ASCII without whitespace",
	);

export function parseId(value: string): string {
	return idSchema.parse(value);
}

export function isId(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value);
}

export const boundedIdSchema = idSchema.max(256);
