import { mock } from "bun:test";
import { installTurnLoopSourceCore } from "../../storage/turnLoopSourcesCore";
import { createTurnRequestTrace } from "./turnRequestTraceCore.support";
import { captureDatabase } from "../../../tooling/turnRuntime/requestCaptureTrace";
import { traceBytes } from "../../common/turnLoopTrace";

/** Standalone Bun driver. The existing host is imported only after both seams are installed. */
const config = JSON.parse(process.env.NIMBLINGS_TURN_REQUEST_CAPTURE!) as { file: string; scene: string; trace: boolean };
if (!config.trace) throw new Error("Restart capture bootstrap requires explicit trace mode");
const caseId = Number(process.env.NIMBLINGS_TURN_REQUEST_CASE);
if (!Number.isSafeInteger(caseId) || caseId < 1) throw new Error("Missing Restart capture case");
const utils = await import("../../../../storage/utils");
const originalUtils = { ...utils };
const NativeDate = Date;
let currentMs = 0;
const setSystemTime = (date: Date) => { currentMs = date.getTime(); };
const sources = installTurnLoopSourceCore(`${config.scene}:case-${caseId}:child`, {
	assertAvailable() {},
	useDate(date) {
		setSystemTime(date);
		globalThis.Date = new Proxy(NativeDate, {
			apply: () => new NativeDate(currentMs).toString(),
			construct: (target, args) => Reflect.construct(target, args.length ? args : [currentMs]),
			get: (target, key) => key === "now" ? () => currentMs : Reflect.get(target, key),
		});
	},
	setSystemTime,
	restoreDate() { globalThis.Date = NativeDate; },
	storage(replacements) {
		mock.module("../../../../storage/utils", () => ({ ...originalUtils, ...replacements }));
		return () => { mock.restore(); };
	},
});
if (process.argv.includes("--source-probe")) {
	const active = await import("../../../../storage/utils");
	const values = [sources.ids.next("runtime"), active.newStorageId("stored"), active.nowIso(), sources.clock.advanceBy(1234), Date.now(), new Date().toISOString(), Date()];
	console.log(traceBytes({ values, ids: sources.entries, time: sources.time }));
	sources.restore();
} else {
const finish = createTurnRequestTrace(sources, config, caseId, setSystemTime, "child");
const dbModule = await import("../../../../storage/sessions/sessionDb");
const originalDb = { ...dbModule };
const originalOpen = dbModule.openSessionDb;
mock.module("../../../../storage/session-db", () => ({ ...originalDb,
	async openSessionDb(input: Parameters<typeof originalOpen>[0]) {
		const opened = await originalOpen(input);
		return { ...opened, db: captureDatabase(opened.db) };
	},
}));
// process.exit during normal SIGTERM runs synchronous listeners; SIGKILL intentionally cannot.
process.once("exit", finish);
await import("./restartHostProcess");
}
