import type { JsonObject } from "../../core";
import type { ToolError, ToolResult } from "../types";
import type { ToolAbortScope } from "../abortScope";

export class WebToolExecutionError extends Error {
	readonly code: string;
	readonly retryable: boolean;
	readonly detail?: JsonObject;

	constructor(input: {
		code: string;
		message: string;
		retryable?: boolean;
		detail?: JsonObject;
	}) {
		super(input.message);
		this.name = "WebToolExecutionError";
		this.code = input.code;
		this.retryable = input.retryable ?? false;
		this.detail = input.detail;
	}
}

export function webFailureResult(error: unknown): ToolResult {
	const normalized = normalizeWebError(error);
	return {
		ok: false,
		summary: normalized.message,
		error: normalized,
	};
}

export function abortFailure(
	reason: ReturnType<ToolAbortScope["reason"]>,
	operation: "search" | "fetch",
): WebToolExecutionError {
	if (reason === "cancelled" || reason === "interrupted") {
		return new WebToolExecutionError({
			code: reason,
			message: `Web ${operation} was ${reason}.`,
		});
	}
	return new WebToolExecutionError({
		code: "web_timeout",
		message: `Web ${operation} exceeded its bounded execution time.`,
		retryable: true,
		detail: { operation },
	});
}

const UNREACHABLE_HINT =
	"The site could not be reached now; try again later or use another source.";

const SLOW_HINT =
	"The site did not answer within the time limit; try once more, otherwise use another source or download the page with shell.exec (curl -L -o <path> <url>).";

const NOT_TEXT_HINT =
	"To use it, download it into the workspace with shell.exec (curl -L -o <path> <url>), turn it into text with a command (for example pdftotext for a PDF, iconv for another character set) and read that.";

const WEB_ERROR_HINTS: Readonly<Record<string, string>> = {
	web_dns_timeout: UNREACHABLE_HINT,
	web_dns_failed:
		"The host name does not exist; check the URL or find the page with a search.",
	web_dns_empty:
		"The host name has no address; check the URL or find the page with a search.",
	web_private_address_denied:
		"The name points to a private or local address (from DNS or this machine's hosts file); use another source.",
	web_connect_failed: UNREACHABLE_HINT,
	web_connect_timeout: UNREACHABLE_HINT,
	web_headers_timeout: SLOW_HINT,
	web_response_failed: SLOW_HINT,
	web_timeout: SLOW_HINT,
	web_tls_failed:
		"The site's certificate could not be verified; use another source.",
	web_media_type_denied: `This is not a text page (for example a PDF or an archive). ${NOT_TEXT_HINT}`,
	web_attachment_denied: `The site sends this as a file download. ${NOT_TEXT_HINT}`,
	web_charset_denied: `This tool cannot decode the page's character set. ${NOT_TEXT_HINT}`,
	web_text_invalid: `The page is not valid text in its declared character set. ${NOT_TEXT_HINT}`,
	web_redirect_limit:
		"The site keeps redirecting, often to a bot check; use another source.",
	web_redirect_loop:
		"The site redirects to itself, often a bot check; use another source.",
	web_url_scheme_denied:
		"Only HTTPS pages can be fetched (a redirect to plain HTTP is refused too); use another source.",
};

function webHttpStatusHint(status: unknown): string | undefined {
	if (status === 404 || status === 410) {
		return "The page does not exist; search for its current URL or follow a link from a page that cites it, instead of guessing other paths.";
	}
	if (status === 401 || status === 403 || status === 429) {
		return "The site refuses this request (login, bot protection or rate limit); use another source.";
	}
	if (typeof status === "number" && status >= 500) {
		return "The site has a server error; try again later or use another source.";
	}
	return undefined;
}

function normalizeWebError(error: unknown): ToolError {
	if (error instanceof WebToolExecutionError) {
		const hint =
			error.code === "web_http_status"
				? webHttpStatusHint(error.detail?.status_code)
				: WEB_ERROR_HINTS[error.code];
		return {
			code: error.code,
			message: hint ? `${error.message} ${hint}` : error.message,
			retryable: error.retryable,
			detail_json: error.detail,
		};
	}
	return {
		code: "web_execution_failed",
		message: "Web operation failed without exposing backend internals.",
		retryable: false,
	};
}
