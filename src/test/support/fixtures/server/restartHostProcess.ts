import { testTime } from "../../common/testTime";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { startNimblingsServer } from "../../../../server";
import { RestartModelAdapter } from "./restartHostModel.support";
import { fileRequestObserver } from "../../../tooling/turnRuntime/requestCapture";
import { appendRestartEvent, restartScenario, sendCaptainMessage, type ChildHost } from "./restartHostScenarios.support";

// Child process of restart-host.support.ts: one real product host on the parent's workspace, driven by a named scenario
// (restart-host-scenarios.support.ts) until it is killed. Arguments: workspace root, task directory, Session id, scenario name.
// It never outlives its parent: it kills itself when the parent is gone and after a fixed total time.
const [workspaceRoot, taskDir, sessionId, scenarioName] = process.argv.slice(2);
if (!workspaceRoot || !taskDir || !sessionId || !scenarioName) throw new Error("restart-host-process: missing arguments");

const MAX_LIFETIME_MS = testTime(120_000);
const parentPid = process.ppid;
const die = (): never => {
	process.kill(process.pid, "SIGKILL");
	throw new Error("unreachable");
};
setInterval(() => {
	// Reparented: the test process is gone, so nobody will kill this host.
	if (process.ppid !== parentPid) die();
}, 200).unref();
setTimeout(die, MAX_LIFETIME_MS).unref();

const scenario = await restartScenario(scenarioName);
const capture = process.env.NIMBLINGS_TEST_REQUEST_CAPTURE ? JSON.parse(process.env.NIMBLINGS_TEST_REQUEST_CAPTURE) as { file: string; scene: string } : undefined;
const model = new RestartModelAdapter(scenario.script, scenario.onRequest ? (call) => scenario.onRequest!(call, host) : undefined,
	capture ? fileRequestObserver(capture.file, capture.scene, "RestartModelAdapter") : undefined);
const modelRef = { provider_id: "fake", model_id: "restart-host" };
const server = await startNimblingsServer({
	workspaceRoot, sessionId, port: 0, liveProviderCalls: false, generateSessionTitles: false,
	globalConfigPath: join(taskDir, "global", "config.json"), skillUserHome: join(taskDir, "home"),
	modelAdapters: [model], model: modelRef, graphGeneratorModel: modelRef,
	...scenario.serverOptions,
});
appendRestartEvent(taskDir, "host_started", { pid: process.pid, url: server.url });

let closing = false;
process.on("SIGTERM", () => {
	if (closing) return;
	closing = true;
	appendRestartEvent(taskDir, "close_started");
	server.close().then(() => {
		appendRestartEvent(taskDir, "close_succeeded");
		process.exit(0);
	}, (error: unknown) => {
		// The receipt reads the database through the same connection: a closed handle would throw here.
		let dbReadable = false;
		try { dbReadable = Boolean(server.getSessionDb(sessionId)?.sqlite.prepare("SELECT 1 AS one").get()); } catch { dbReadable = false; }
		writeFileSync(join(taskDir, "close-failure.json"), JSON.stringify({ message: error instanceof Error ? error.message : String(error), dbReadable }));
		appendRestartEvent(taskDir, "close_failed");
		process.exit(1);
	});
});

const host: ChildHost = {
	server, model, workspaceRoot,
	emit: (kind, data) => appendRestartEvent(taskDir, kind, data),
	die,
	waitForParent: () => new Promise<never>(() => undefined),
	sendCaptain: (text, clientCommandId) => sendCaptainMessage(server, text, clientCommandId),
};
try {
	await scenario.run(host);
} catch (error) {
	appendRestartEvent(taskDir, "scenario_failed", { message: error instanceof Error ? (error.stack ?? error.message) : String(error) });
	die();
}
