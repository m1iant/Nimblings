import { testTime } from "../common/testTime";
import {
	mkdtempSync,
	rmSync,
} from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, } from "vitest";

import type {
	ToolHandler,
	ToolInvocationPersistence,
	ToolInvocationPersistenceEvent,
} from "../../../tools";
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

export function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "nimblings-tools-"));
	tempDirs.push(dir);
	return dir;
}

export function nodeCommand(script: string): string {
	return `${shellQuote(process.execPath)} -e ${shellQuote(script)}`;
}

export function freeTcpPort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address() as AddressInfo;
			server.close((error) => {
				if (error) {
					reject(error);
					return;
				}
				resolve(address.port);
			});
		});
	});
}

export async function waitForCondition(
	check: () => boolean,
	timeoutMs = 1000,
): Promise<void> {
	const limit = testTime(timeoutMs);
	const started = Date.now();
	while (Date.now() - started < limit) {
		if (check()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("Timed out waiting for condition.");
}

export function shellQuote(value: string): string {
	if (process.platform === "win32") return `"${value.replace(/"/g, '\\"')}"`;
	return `'${value.replace(/'/g, "'\\''")}'`;
}

export function structuredRecord(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return value as Record<string, unknown>;
}

export function echoHandler(): ToolHandler<{ text: string }> {
	return {
		spec: {
			tool_id: "tool:fake.echo",
			display_name: "Echo",
			description: "Echo deterministic text.",
			input_schema: {
				type: "object",
				required: ["text"],
				properties: { text: { type: "string" } },
				additionalProperties: false,
			},
			kind: "builtin",
			spec_hash: "spec_echo",
			annotations: { read_only: true },
		},
		validate(input) {
			if (!input || typeof input !== "object" || Array.isArray(input)) {
				throw new Error("Expected object input.");
			}
			const text = input.text;
			if (typeof text !== "string") throw new Error("Expected text.");
			return { text };
		},
		execute(input) {
			return {
				ok: true,
				summary: `echo: ${input.text}`,
				modelText: input.text,
				structured: { echoed: input.text },
			};
		},
	};
}

export function createNoContentToolInvocationPersistence(): ToolInvocationPersistence & {
	events: ToolInvocationPersistenceEvent[];
} {
	const events: ToolInvocationPersistenceEvent[] = [];
	return {
		events,
		allocateIds(input) {
			return {
				tool_invocation_id:
					input.requested_tool_invocation_id ?? "tool_invocation_no_content",
				operation_id: input.requested_operation_id ?? "operation_no_content",
			};
		},
		appendEvent(event) {
			events.push(event);
		},
	};
}

export function teammateCapabilities() {
	return {
		assertCaptainActor() {
			return { allowed: true as const };
		},
		list() {
			return {
				ok: true as const,
				summary: "Loaded 0 Teammate definitions.",
				structured: { kind: "teammate.list", teammates: [] },
			};
		},
		create() {
			return {
				ok: true as const,
				summary: "Created Teammate.",
				structured: { kind: "teammate.created" },
			};
		},
		update() {
			return {
				ok: true as const,
				summary: "Updated Teammate.",
				structured: { kind: "teammate.updated" },
			};
		},
		delete() {
			return {
				ok: true as const,
				summary: "Deleted Teammate.",
				structured: { kind: "teammate.deleted" },
			};
		},
		refresh() {
			return {
				ok: true as const,
				summary: "Refreshed Teammates.",
				structured: { kind: "teammate.refreshed" },
			};
		},
	};
}
