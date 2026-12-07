import { request as httpsRequest } from "node:https";
import { type AddressInfo, createServer, type Socket } from "node:net";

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

// Two admitted public addresses: if a slow answer were mistaken for an unreachable address, the fetch
// would move on and the silent listener would see a second connection.
const POLICY_ADDRESSES: readonly WebDnsAddress[] = [
	{ address: "93.184.216.34", family: 4 },
	{ address: "93.184.216.35", family: 4 },
];
const LOOPBACK_ADDRESS: WebDnsAddress = { address: "127.0.0.1", family: 4 };
const CONNECT_TIMEOUT_MS = 300;
const HEADERS_TIMEOUT_MS = 1_500;

const uncaughtExceptions: unknown[] = [];
const unhandledRejections: unknown[] = [];
process.on("uncaughtException", (error) => {
	uncaughtExceptions.push(error);
});
process.on("unhandledRejection", (error) => {
	unhandledRejections.push(error);
});

// Accepts TCP connections and never answers, like a site that is reachable but slow.
const sockets: Socket[] = [];
const silent = createServer((socket) => {
	sockets.push(socket);
	socket.on("error", () => undefined);
});
await new Promise<void>((resolve, reject) => {
	silent.once("error", reject);
	silent.listen(0, "127.0.0.1", () => resolve());
});
const silentPort = (silent.address() as AddressInfo).port;

const realTransport = createNodeWebHttpsTransport({
	request(options) {
		return httpsRequest({ ...options, port: silentPort });
	},
});
const handler = createWebFetchToolHandler({
	dnsResolver: {
		async resolve() {
			return POLICY_ADDRESSES;
		},
	},
	transport: {
		request(input) {
			// Only the task-owned fixture sends the already-admitted request to the silent loopback listener,
			// with short deadlines so the run takes seconds.
			return realTransport.request({
				...input,
				address: LOOPBACK_ADDRESS,
				connectTimeoutMs: CONNECT_TIMEOUT_MS,
				headersTimeoutMs: HEADERS_TIMEOUT_MS,
			});
		},
	},
});
const persistence = createInMemoryToolInvocationPersistence();
const service = createToolInvocationService({
	registry: createToolRegistry([handler]),
	persistence,
	now: () => "2026-10-27T00:00:00.000Z",
});

const startedAt = performance.now();
const execution = await service.execute({
	tool_id: WEB_FETCH_TOOL_ID,
	input: { url: "https://example.com/slow" },
	surface: "test",
	tool_invocation_id: "tool_invocation_web_slow_process",
	operation_id: "operation_web_slow_process",
	provenance: {},
});
const durationMs = performance.now() - startedAt;

await new Promise<void>((resolve) => setTimeout(resolve, 100));
const connections = sockets.length;
for (const socket of sockets) socket.destroy();
await new Promise<void>((resolve) => silent.close(() => resolve()));

const eventTypes = persistence.events.map((event) => event.event_type);
const report = {
	runtime: `Bun ${Bun.version}`,
	connections,
	duration_ms: Math.round(durationMs),
	result_ok: execution.result.ok,
	error_code: execution.result.error?.code,
	event_types: eventTypes,
	listener_closed: silent.listening === false,
	uncaught_exception_count: uncaughtExceptions.length,
	unhandled_rejection_count: unhandledRejections.length,
};
console.log(JSON.stringify(report));

const passed =
	report.runtime.startsWith("Bun ") &&
	report.connections === 1 &&
	report.duration_ms >= HEADERS_TIMEOUT_MS - 100 &&
	report.duration_ms < HEADERS_TIMEOUT_MS + testTime(2_000) &&
	report.result_ok === false &&
	report.error_code === "web_headers_timeout" &&
	report.listener_closed &&
	report.uncaught_exception_count === 0 &&
	report.unhandled_rejection_count === 0;
if (!passed) process.exitCode = 1;
