import { request as httpsRequest } from "node:https";
import { type AddressInfo, createServer } from "node:net";

import {
	WEB_FETCH_TOOL_ID,
	createNodeWebHttpsTransport,
	createToolInvocationService,
	createToolRegistry,
	createWebFetchToolHandler,
	type WebDnsAddress,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../fakes/toolInvocationPersistenceMemory";
import { testTime } from "../../../common/testTime";

const PUBLIC_POLICY_ADDRESS: WebDnsAddress = {
	address: "93.184.216.34",
	family: 4,
};
const CLOSED_LOOPBACK_ADDRESS: WebDnsAddress = {
	address: "127.0.0.1",
	family: 4,
};

const uncaughtExceptions: unknown[] = [];
const unhandledRejections: unknown[] = [];
process.on("uncaughtException", (error) => {
	uncaughtExceptions.push(error);
});
process.on("unhandledRejection", (error) => {
	unhandledRejections.push(error);
});

const listener = createServer();
await new Promise<void>((resolve, reject) => {
	listener.once("error", reject);
	listener.listen(0, "127.0.0.1", () => resolve());
});
const listenerAddress = listener.address() as AddressInfo;
const refusedPort = listenerAddress.port;
await new Promise<void>((resolve, reject) => {
	listener.close((error) => {
		if (error) reject(error);
		else resolve();
	});
});
const listenerClosedBeforeRequest = listener.listening === false;

const realTransport = createNodeWebHttpsTransport({
	request(options) {
		return httpsRequest({ ...options, port: refusedPort });
	},
});
const handler = createWebFetchToolHandler({
	dnsResolver: {
		async resolve() {
			return [PUBLIC_POLICY_ADDRESS];
		},
	},
	transport: {
		request(input) {
			// The fetch layer must first admit the public resolver answer. Only the
			// task-owned transport fixture redirects that already-admitted request
			// to the known-closed loopback port to produce deterministic ECONNREFUSED.
			return realTransport.request({
				...input,
				address: CLOSED_LOOPBACK_ADDRESS,
			});
		},
	},
});
const persistence = createInMemoryToolInvocationPersistence();
const service = createToolInvocationService({
	registry: createToolRegistry([handler]),
	persistence,
	now: () => "2026-08-27T00:00:00.000Z",
});

const startedAt = performance.now();
const execution = await service.execute({
	tool_id: WEB_FETCH_TOOL_ID,
	input: { url: "https://example.com/refused" },
	surface: "test",
	tool_invocation_id: "tool_invocation_web_refused_process",
	operation_id: "operation_web_refused_process",
	provenance: {},
});
const durationMs = performance.now() - startedAt;

// Bun currently queues a second ClientRequest error after the first refused
// connection error has rejected the Promise. Let all such late work run before
// evaluating process-level observers.
await new Promise<void>((resolve) => setTimeout(resolve, 100));

const eventTypes = persistence.events.map((event) => event.event_type);
const terminalCount = eventTypes.filter(
	(eventType) => eventType !== "tools.tool_invocation.started",
).length;
const report = {
	runtime: `Bun ${Bun.version}`,
	process_pid: process.pid,
	listener_pid: process.pid,
	refused_port: refusedPort,
	listener_closed_before_request: listenerClosedBeforeRequest,
	listener_closed_after_request: listener.listening === false,
	duration_ms: Math.round(durationMs),
	result_ok: execution.result.ok,
	error_code: execution.result.error?.code,
	event_types: eventTypes,
	terminal_count: terminalCount,
	uncaught_exception_count: uncaughtExceptions.length,
	unhandled_rejection_count: unhandledRejections.length,
};
console.log(JSON.stringify(report));

const passed =
	report.runtime.startsWith("Bun ") &&
	report.listener_closed_before_request &&
	report.listener_closed_after_request &&
	report.duration_ms < testTime(5_000) &&
	report.result_ok === false &&
	report.error_code === "web_connect_failed" &&
	JSON.stringify(report.event_types) ===
		JSON.stringify([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]) &&
	report.terminal_count === 1 &&
	report.uncaught_exception_count === 0 &&
	report.unhandled_rejection_count === 0;
if (!passed) process.exitCode = 1;
