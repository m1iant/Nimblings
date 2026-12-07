import { FLOW_RUN_TEXT_PREVIEW_CHARS } from "../bootstrap/constants";
import type { TextPreviewDTO } from "../http/routeSharedContracts";

export function textPreviewDTO(
	text: string,
	maxChars = FLOW_RUN_TEXT_PREVIEW_CHARS,
): TextPreviewDTO {
	if (text.length <= maxChars) {
		return {
			text,
			truncated: false,
			omitted_chars: 0,
			max_chars: maxChars,
		};
	}
	return {
		text: text.slice(0, maxChars),
		truncated: true,
		omitted_chars: text.length - maxChars,
		max_chars: maxChars,
	};
}
