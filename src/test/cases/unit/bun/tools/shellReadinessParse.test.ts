import { describe, expect, it } from "vitest";

import { parseReadiness } from "../../../../../tools/shell/readiness";
import type { ShellExecInput } from "../../../../../tools/shell/types";

const input = (readiness: ShellExecInput["readiness"]): ShellExecInput => ({ command: "node server.js", mode: "background", readiness } as ShellExecInput);

// T1 baseline (F1, F3): a Captain passed {"status":200,"url":…} and the call quietly became "process started", then {"kind":"http",…}
// and got "not implemented" without learning which kinds exist, so it wrongly concluded HTTP readiness is unavailable.
describe("shell.exec async readiness parsing", () => {
	it("still starts at once when no readiness is given", () => {
		expect(parseReadiness(input(undefined))).toEqual({ ok: true, kind: "process_started" });
	});

	it("parses the http_get shape", () => {
		expect(parseReadiness(input({ kind: "http_get", url: "http://127.0.0.1:47101/health", expected_status: 200 })))
			.toMatchObject({ ok: true, kind: "http_get", url: "http://127.0.0.1:47101/health", expected_status: 200 });
	});

	it("refuses a readiness object without a kind instead of quietly treating it as process_started, and shows the shapes", () => {
		const result = parseReadiness(input({ status: 200, url: "http://127.0.0.1:47101/health" }));
		expect(result).toMatchObject({ ok: false, code: "shell_readiness_invalid" });
		const message = (result as { message: string }).message;
		for (const kind of ["process_started", "stdout_regex", "stderr_regex", "port_open", "http_get"]) expect(message).toContain(kind);
		expect(message).toContain("expected_status");
	});

	it("names the supported kinds when the kind is not one of them", () => {
		const result = parseReadiness(input({ kind: "http", url: "http://127.0.0.1:47101/health" }));
		expect(result).toMatchObject({ ok: false, code: "shell_readiness_unsupported" });
		const message = (result as { message: string }).message;
		expect(message).toContain('"http"');
		expect(message).toContain("http_get");
		expect(message).toContain("port_open");
	});
});
