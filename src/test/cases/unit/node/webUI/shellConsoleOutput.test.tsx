import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
	type ServerPush,
	SHELL_CONSOLE_OUTPUT_BYTES,
	ShellConsoleOutputBuffer,
	idSchema,
} from "../../../../../core";
import { ConsoleOutput, consoleSegments } from "../../../../../webUI/operations/consoleOutput";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FlowRunOutputBody, FlowRunOutputContent } from "../../../../../webUI/flowRuns/flowRunPresentation";
import { createShellConsoleStore } from "../../../../../webUI/operations/shellConsoleStore";

const sessionId = idSchema.parse("session_shell_console");
const streamId = "shell:process_tool_shell_console:output";

function chunk(sequence: number, text: string, input: { first?: number; stream?: "stdout" | "stderr" } = {}): Extract<ServerPush, { kind: "content_delta" }> {
	return {
		kind: "content_delta",
		session_id: sessionId,
		server_message_id: `shell_delta:${sequence}:${input.first ?? sequence}`,
		sent_at: "2026-10-29T00:00:00.000Z",
		stream_id: streamId,
		content_kind: input.stream === "stderr" ? "shell_stderr" : "shell_stdout",
		sequence,
		...(input.first !== undefined ? { first_sequence: input.first } : {}),
		text_delta: text,
	};
}

function watchedStore() {
	const store = createShellConsoleStore({ notificationScheduler: (flush) => flush() });
	let notified = 0;
	store.subscribe(sessionId, streamId, () => { notified += 1; });
	return { store, notified: () => notified };
}

describe("live Shell console store", () => {
	it("shows stdout and stderr in sequence order from the first chunk", () => {
		const { store, notified } = watchedStore();
		store.append(chunk(0, "out 1\n"));
		store.append(chunk(1, "err 1\n", { stream: "stderr" }));
		store.append(chunk(2, "out 2\n"));
		expect(store.get(sessionId, streamId)).toMatchObject({ text: "out 1\nerr 1\nout 2\n", needsSnapshot: false });
		expect(notified()).toBe(3);
	});

	it("drops a repeated chunk and asks for a snapshot after a gap", () => {
		const { store } = watchedStore();
		store.append(chunk(0, "a\n"));
		store.append(chunk(0, "a\n"));
		expect(store.get(sessionId, streamId).text).toBe("a\n");
		store.append(chunk(2, "c\n"));
		expect(store.get(sessionId, streamId)).toMatchObject({ text: "a\n", needsSnapshot: true });
		// A reconnect reads the snapshot again; chunks it already covers are not repeated.
		const server = new ShellConsoleOutputBuffer(SHELL_CONSOLE_OUTPUT_BYTES);
		["a\n", "b\n", "c\n"].forEach((text, sequence) => server.push(text, sequence));
		store.applySnapshot(sessionId, streamId, server.state());
		store.append(chunk(2, "c\n"));
		store.append(chunk(3, "d\n"));
		expect(store.get(sessionId, streamId)).toMatchObject({ text: "a\nb\nc\nd\n", needsSnapshot: false });
	});

	it("starts from a snapshot when the page opens during a run and keeps chunks that arrived first", () => {
		const { store } = watchedStore();
		store.append(chunk(5, "f\n"));
		expect(store.get(sessionId, streamId)).toMatchObject({ text: "", needsSnapshot: true });
		const server = new ShellConsoleOutputBuffer(SHELL_CONSOLE_OUTPUT_BYTES);
		["a\n", "b\n", "c\n", "d\n", "e\n"].forEach((text, sequence) => server.push(text, sequence));
		store.applySnapshot(sessionId, streamId, server.state());
		expect(store.get(sessionId, streamId)).toMatchObject({ text: "a\nb\nc\nd\ne\nf\n", needsSnapshot: false });
	});

	it("applies a merged chunk once and rereads when it overlaps the snapshot", () => {
		const { store } = watchedStore();
		store.append(chunk(0, "a\n"));
		store.append(chunk(3, "b\nc\nd\n", { first: 1 }));
		expect(store.get(sessionId, streamId).text).toBe("a\nb\nc\nd\n");
		const server = new ShellConsoleOutputBuffer(SHELL_CONSOLE_OUTPUT_BYTES);
		["a\n", "b\n", "c\n", "d\n", "e\n"].forEach((text, sequence) => server.push(text, sequence));
		store.append(chunk(5, "e\nf\n", { first: 3 }));
		expect(store.get(sessionId, streamId).needsSnapshot).toBe(true);
		store.applySnapshot(sessionId, streamId, server.state());
		store.append(chunk(5, "f\n"));
		expect(store.get(sessionId, streamId)).toMatchObject({ text: "a\nb\nc\nd\ne\nf\n", needsSnapshot: false });
	});

	it("cuts a long running output exactly as the saved output", () => {
		const { store } = watchedStore();
		const server = new ShellConsoleOutputBuffer(SHELL_CONSOLE_OUTPUT_BYTES);
		const line = `${"x".repeat(1023)}\n`;
		for (let sequence = 0; sequence < 200; sequence += 1) {
			server.push(line, sequence);
			store.append(chunk(sequence, line));
		}
		const live = store.get(sessionId, streamId);
		expect(live.truncated).toBe(true);
		expect(live.text).toBe(server.snapshot().text);
	});

	it("ignores streams no page watches", () => {
		const store = createShellConsoleStore({ notificationScheduler: (flush) => flush() });
		store.append(chunk(0, "a\n"));
		expect(store.get(sessionId, streamId).text).toBe("");
	});
});

describe("console output rendering", () => {
	it("turns color codes into styled text without passing markup through", () => {
		const html = renderToStaticMarkup(createElement(ConsoleOutput, {
			text: "\u001b]0;title\u0007plain <script>alert(1)</script> \u001b[31mred\u001b[0m \u001b[1;38;5;208mbold\u001b[0m\n",
		}));
		expect(html).not.toContain("<script>");
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		expect(html).not.toContain("title");
		expect(html).not.toContain("\u001b");
		expect(html).toContain('style="color:var(--console-red)"');
		expect(html).toContain("font-weight:700");
		expect(html).toContain("rgb(255, 135, 0)");
	});

	it("shows only the last state of a carriage-return progress line", () => {
		expect(consoleSegments("10%\r50%\r100%\nnext\n").map((segment) => segment.content).join("")).toBe("100%\nnext\n");
	});

	it("leaves plain text and whitespace untouched", () => {
		expect(consoleSegments("  a\tb\n\n**not markdown**\n")).toEqual([{ content: "  a\tb\n\n**not markdown**\n" }]);
	});
});

describe("ShellNode output in a FlowRun", () => {
	const record = { command_display: "make", cwd: null, exit_code: 0, duration_ms: 5, stdout_preview: "built\n", stderr_preview: "warn\n" };
	const handoff = `built\nwarn\n\n\`\`\`json\n${JSON.stringify(record)}\n\`\`\``;

	it("shows the command's saved colored console output when it was kept", () => {
		const html = renderToStaticMarkup(createElement(FlowRunOutputBody, {
			text: handoff,
			nodeKind: "ShellNode",
			shellConsole: { text: "\u001b[32mbuilt\u001b[0m\n\u001b[33mwarn\u001b[0m\n", truncated: false },
		}));
		expect(html).toContain('style="color:var(--console-green)">built');
		expect(html).toContain('style="color:var(--console-yellow)">warn');
		expect(html).not.toContain("Separate stdout and stderr captures");
	});

	it("falls back to the plain handoff text for a step without console output", () => {
		const html = renderToStaticMarkup(createElement(FlowRunOutputBody, { text: handoff, nodeKind: "ShellNode" }));
		expect(html).toContain('data-console-output=""');
		expect(html).toContain("built\nwarn");
		expect(html).not.toContain("console-green");
	});
});

describe("a cut ShellNode preview in a FlowRun", () => {
	function renderPreview(shellConsole?: { text: string; truncated: boolean }) {
		return renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
			createElement(FlowRunOutputContent, { nodeKind: "ShellNode", text: "built\nwarn", truncated: true, contentUrl: "/content", shellConsole })));
	}

	it("shows the kept console output and says what is cut", () => {
		const html = renderPreview({ text: "\u001b[32mbuilt\u001b[0m\n...[truncated 900 byte(s)]...\nwarn\n", truncated: true });
		expect(html).toContain('data-console-output=""');
		expect(html).toContain('style="color:var(--console-green)">built');
		expect(html).not.toContain("result-excerpt");
		expect(html).toContain("The middle of this command&#x27;s long output is omitted");
		expect(html).toContain("full result (with its execution details) is outside this preview");
		expect(html).toContain("Read full output");
	});

	it("keeps the plain excerpt when no console output exists", () => {
		const html = renderPreview();
		expect(html).toContain('<pre class="result-excerpt">built\nwarn</pre>');
		expect(html).toContain("Additional output is outside this preview.");
		expect(html).not.toContain("data-console-output");
	});
});
