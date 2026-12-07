import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createSessionDbHandle, type SessionDbHandle } from "../../../../storage";
import { observeDeterministicIds, type DeterministicIdSource } from "../../../tooling/replay/deterministicIds";
import { observeDeterministicClocks } from "../../../tooling/replay/deterministicClock";
import { installCaptureTrace } from "../../../tooling/turnRuntime/requestCaptureTrace";
import { traceBytes } from "../../common/turnLoopTrace";
import type { installTurnLoopSourceCore } from "../../storage/turnLoopSourcesCore";
import { traceSqliteWrites } from "../../storage/sqliteWriteTrace";

/** The same proxy/observation path in Vitest and a standalone Restart child. */
export function createTurnRequestTrace(sources: ReturnType<typeof installTurnLoopSourceCore>, config: { file: string; scene: string }, caseId: number, setSystemTime: (date: Date) => void, generation = "case"): () => void {
	const connections: Array<{ connection: number; session: string; trace: ReturnType<typeof traceSqliteWrites>; state?: ReturnType<ReturnType<typeof traceSqliteWrites>["exportState"]> }> = [];
	const wrapped = new WeakMap<SessionDbHandle, SessionDbHandle>();
	const restoreIds = observeDeterministicIds((source, seed) => wrapIds(source, ["fixture", seed]));
	function wrapIds(source: DeterministicIdSource, namespace: string[]): DeterministicIdSource {
		return {
			next(prefix) { const returned = source.next(prefix); sources.entries.push({ sequence: sources.entries.length + 1, action: "next", namespace, prefix, returned }); return returned; },
			peek: prefix => source.peek(prefix), snapshot: () => source.snapshot(),
			fork(name) { const child = source.fork(name); sources.entries.push({ sequence: sources.entries.length + 1, action: "fork", namespace, prefix: name, returned: child.snapshot() }); return wrapIds(child, [...namespace, name]); },
		};
	}
	let clockOrdinal = 0;
	const restoreClocks = observeDeterministicClocks(clock => {
		const id = ++clockOrdinal;
		const record = (action: string, returned: string) => {
			sources.time.push({ sequence: sources.time.length + 1, action: `fixture-clock-${id}.${action}`, returned });
			setSystemTime(clock.nowDate());
			return returned;
		};
		return { ...clock,
			nowIso: () => record("nowIso", clock.nowIso()),
			nowDate: () => { const value = clock.nowDate(); record("nowDate", value.toISOString()); return value; },
			tick: (steps?: number) => record("tick", clock.tick(steps)),
			advanceBy: (ms: number) => record("advanceBy", clock.advanceBy(ms)),
			set: (next: string | Date) => record("set", clock.set(next)),
		};
	});
	const restoreBridge = installCaptureTrace({
		database(owner) {
			const existing = wrapped.get(owner);
			if (existing) return existing;
			const trace = traceSqliteWrites(owner.sqlite);
			const connection = { connection: connections.length + 1, session: owner.session.session_id, trace, state: undefined as ReturnType<typeof trace.exportState> | undefined };
			connections.push(connection);
			const db: SessionDbHandle = { ...createSessionDbHandle(trace.sqlite, owner.session), close() {
				if (!connection.state) connection.state = trace.exportState();
				owner.close();
			} };
			wrapped.set(owner, db); wrapped.set(db, db);
			return db;
		},
		position: () => ({ case: caseId, generation, writes: connections.map(row => ({ connection: row.connection, entries: row.trace.entries.length })), ids: sources.entries.length, time: sources.time.length }),
		advanceClock: ms => { sources.clock.advanceBy(ms); },
	});
	return () => {
		try {
			if (!connections.length) throw new Error("Capture case opened no traced connections");
			const snapshot = { case: caseId, generation, connections: connections.map(row => ({ connection: row.connection, session: row.session, writes: row.trace.entries, ...(row.state ?? row.trace.exportState()) })), ids: sources.entries, time: sources.time };
			const file = join(dirname(config.file), generation === "case" ? `trace-${caseId}.json` : `trace-${caseId}-${generation}.json`);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, traceBytes(snapshot) + "\n");
		} finally { restoreBridge(); restoreClocks(); restoreIds(); sources.restore(); }
	};
}
