import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	failInitialize: false,
	failStop: true,
	created: 0,
	alive: 0,
	maximum: 0,
}));

vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
	StdioClientTransport: class {
		// Match the SDK transport field used to retain the child during close.
		_process?: EventEmitter & {
			exitCode: number | null;
			signalCode: string | null;
			stdin: { end(): void };
			kill(): boolean;
		};
		async start() {
			fixture.created++;
			fixture.alive++;
			fixture.maximum = Math.max(fixture.maximum, fixture.alive);
			const child = Object.assign(new EventEmitter(), {
				exitCode: null as number | null,
				signalCode: null as string | null,
				stdin: { end: () => stop() },
				kill: () => {
					stop();
					return !fixture.failStop;
				},
			});
			const stop = () => {
				if (!fixture.failStop && child.exitCode === null) {
					child.exitCode = 0;
					fixture.alive--;
					child.emit("close");
				}
			};
			this._process = child;
		}
		async close() {
			this._process = undefined;
		}
	},
}));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
	Client: class {
		transport?: { start(): Promise<void>; close(): Promise<void> };
		async connect(transport: {
			start(): Promise<void>;
			close(): Promise<void>;
		}) {
			this.transport = transport;
			await transport.start();
			if (fixture.failInitialize) {
				void this.close();
				throw new Error("fixture initialization failed");
			}
		}
		async close() {
			await this.transport?.close();
		}
		getServerVersion() {
			return { name: "fixture", version: "1" };
		}
		getServerCapabilities() {
			return {};
		}
	},
}));

import { createStdioMcpProtocolClient } from "../../../../../mcp/transports/stdioClient";

afterEach(() => {
	vi.useRealTimers();
	Object.assign(fixture, {
		failInitialize: false,
		failStop: true,
		created: 0,
		alive: 0,
		maximum: 0,
	});
});

describe("stdio retained child ownership", () => {
	it.each([false, true])(
		"retains a synthetic child across failed close and initialization failure=%s",
		async (initializationFails) => {
			// The child is an EventEmitter, with no PID and no OS process or listener.
			vi.useFakeTimers();
			fixture.failInitialize = initializationFails;
			const client = createStdioMcpProtocolClient({
				server_id: "stdio_owner",
				transport: { kind: "stdio", command: "never-executed" },
			});
			if (initializationFails) {
				const connecting = expect(client.connect()).rejects.toThrow(
					"initialization failed",
				);
				await vi.runAllTimersAsync();
				await connecting;
			} else await client.connect();
			const first = client.disconnect();
			await vi.runAllTimersAsync();
			expect(await first).toMatchObject({ status: "kill_failed" });
			expect(fixture).toMatchObject({ created: 1, alive: 1, maximum: 1 });
			const blocked = expect(client.connect()).rejects.toThrow(
				"cleanup must finish",
			);
			await vi.runAllTimersAsync();
			await blocked;
			expect(fixture).toMatchObject({ created: 1, alive: 1 });
			fixture.failStop = false;
			await expect(client.disconnect()).resolves.toMatchObject({
				status: "closed",
			});
			expect(fixture.alive).toBe(0);
			fixture.failInitialize = false;
			await client.connect();
			expect(fixture).toMatchObject({ created: 2, alive: 1, maximum: 1 });
			await client.disconnect();
			expect(fixture.alive).toBe(0);
		},
	);
});
