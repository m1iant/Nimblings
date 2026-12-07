import type { ShellExecInput } from "./types";

export type ParsedReadiness =
	| {
			ok: true;
			kind: "process_started";
	  }
	| {
			ok: true;
			kind: "stdout_regex" | "stderr_regex";
			pattern: string;
			timeout_ms?: number;
	  }
	| {
			ok: true;
			kind: "port_open";
			host: string;
			port: number;
			timeout_ms?: number;
	  }
	| {
			ok: true;
			kind: "http_get";
			url: string;
			expected_status: number;
			timeout_ms?: number;
	  }
	| { ok: false; kind: string; code: string; message: string };

/** What a model may pass as `readiness`; shown in the errors below, because the tool schema only says "object". */
const READINESS_SHAPES =
	'{"kind":"process_started"} (default), {"kind":"stdout_regex"|"stderr_regex","pattern":"…","timeout_ms":…}, ' +
	'{"kind":"port_open","host":"127.0.0.1","port":3000,"timeout_ms":…}, ' +
	'{"kind":"http_get","url":"http://127.0.0.1:3000/health","expected_status":200,"timeout_ms":…}';

export function parseReadiness(input: ShellExecInput): ParsedReadiness {
	const readiness = input.readiness;
	// A readiness object that names no kind is a mistake (an older shape, a misspelled key), not a request for the default:
	// treating it as "process started" returned at once and the caller believed a server was serving.
	if (readiness !== undefined && typeof readiness.kind !== "string") {
		return {
			ok: false,
			kind: "unknown",
			code: "shell_readiness_invalid",
			message: `readiness needs a "kind". Supported shapes: ${READINESS_SHAPES}.`,
		};
	}
	const kind =
		typeof readiness?.kind === "string" ? readiness.kind : "process_started";
	if (kind === "process_started") return { ok: true, kind };

	if (kind === "stdout_regex" || kind === "stderr_regex") {
		const pattern = readiness?.pattern;
		if (typeof pattern !== "string" || pattern.length === 0) {
			return {
				ok: false,
				kind,
				code: "shell_readiness_invalid",
				message: `${kind} readiness requires a non-empty string pattern.`,
			};
		}
		const timeout = parseReadinessTimeout(readiness, kind);
		if (!timeout.ok) return timeout;
		return { ok: true, kind, pattern, timeout_ms: timeout.timeout_ms };
	}

	if (kind === "port_open") {
		const host = readiness?.host;
		if (typeof host !== "string" || host.trim().length === 0) {
			return {
				ok: false,
				kind,
				code: "shell_readiness_invalid",
				message: "port_open readiness requires a non-empty string host.",
			};
		}
		const port = readiness?.port;
		if (
			typeof port !== "number" ||
			!Number.isInteger(port) ||
			port < 1 ||
			port > 65535
		) {
			return {
				ok: false,
				kind,
				code: "shell_readiness_invalid",
				message:
					"port_open readiness requires an integer port from 1 to 65535.",
			};
		}
		const timeout = parseReadinessTimeout(readiness, kind);
		if (!timeout.ok) return timeout;
		return { ok: true, kind, host, port, timeout_ms: timeout.timeout_ms };
	}

	if (kind === "http_get") {
		const url = readiness?.url;
		if (typeof url !== "string" || url.trim().length === 0) {
			return {
				ok: false,
				kind,
				code: "shell_readiness_invalid",
				message: "http_get readiness requires a non-empty string url.",
			};
		}
		let parsedUrl: URL;
		try {
			parsedUrl = new URL(url);
		} catch {
			return {
				ok: false,
				kind,
				code: "shell_readiness_invalid",
				message: "http_get readiness url must be a valid URL.",
			};
		}
		if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
			return {
				ok: false,
				kind,
				code: "shell_readiness_invalid",
				message: "http_get readiness url must use http or https.",
			};
		}
		const expectedStatus = readiness?.expected_status ?? 200;
		if (
			typeof expectedStatus !== "number" ||
			!Number.isInteger(expectedStatus) ||
			expectedStatus < 100 ||
			expectedStatus > 599
		) {
			return {
				ok: false,
				kind,
				code: "shell_readiness_invalid",
				message:
					"http_get readiness expected_status must be an integer from 100 to 599 when provided.",
			};
		}
		const timeout = parseReadinessTimeout(readiness, kind);
		if (!timeout.ok) return timeout;
		return {
			ok: true,
			kind,
			url,
			expected_status: expectedStatus,
			timeout_ms: timeout.timeout_ms,
		};
	}

	return {
		ok: false,
		kind,
		code: "shell_readiness_unsupported",
		message: `Shell readiness kind "${kind}" is not supported. Supported shapes: ${READINESS_SHAPES}.`,
	};
}

function parseReadinessTimeout(
	readiness: ShellExecInput["readiness"],
	kind: string,
):
	| { ok: true; timeout_ms?: number }
	| { ok: false; kind: string; code: string; message: string } {
	const timeoutMs = readiness?.timeout_ms;
	if (
		timeoutMs !== undefined &&
		(typeof timeoutMs !== "number" ||
			!Number.isInteger(timeoutMs) ||
			timeoutMs <= 0)
	) {
		return {
			ok: false,
			kind,
			code: "shell_readiness_invalid",
			message: `${kind} readiness timeout_ms must be a positive integer when provided.`,
		};
	}
	return { ok: true, timeout_ms: timeoutMs };
}
