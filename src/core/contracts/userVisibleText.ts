import { safeStringPrefix, wellFormedText } from "../util/wellFormedText";

export const USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS = 16_000;

export type UserVisibleRuntimeTextMaterialization = {
	text: string;
	omitted: boolean;
	omittedChars: number;
};

/**
 * Runtime, provider, Model and Tool text shown on a page or in a read: the
 * original characters, cut only by the display budget. Commands, output,
 * errors, paths and values are never rewritten or masked; what was cut is
 * reported as omitted characters.
 */
export function materializeUserVisibleRuntimeText(
	value: string,
): UserVisibleRuntimeTextMaterialization {
	const visible = wellFormedText(value);
	const text = safeStringPrefix(visible, USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS);
	const omittedChars = Math.max(0, visible.length - text.length);
	return { text, omitted: omittedChars > 0, omittedChars };
}
