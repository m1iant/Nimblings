import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import { readSessionProcesses } from "../../../../../server/sessions/sessionProcesses";
import { resetShellProcessRuntimeStateForTests, setShellProcessHostStartedAtForTests } from "../../../../../server/operations/shellProcessRuntimeState";
import { confirmShellProcessEnded, readShellProcessEndConfirmationSync, recordShellProcessStopSucceeded } from "../../../../../storage";
import { addTurn, endShell, openIdleWorld, CAPTAIN_HANDLE, startAsyncShell } from "../../../../support/fixtures/storage/teammateIdleFixture";

// The Processes read tells the three kinds of "ended" confirmation apart.
// Clock: 2030-01-01.

beforeEach(() => {
	resetShellProcessRuntimeStateForTests();
	setShellProcessHostStartedAtForTests(0);
});
afterEach(() => resetShellProcessRuntimeStateForTests());

const FENCE = { observation_kind: "stop_fence", status: "stop_requested", stop_signal: "SIGTERM", cleanup_reason: "session_kill" };

describe("the reason a process's end was confirmed", () => {
	it("is read with the confirmation and reaches the Processes DTO: the person and a Stop that succeeded are two different things", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const turn = addTurn(world, CAPTAIN_HANDLE, "captain_reasons");
		const refs = { user: "", stop: "", none: "" };
		for (const key of ["user", "stop", "none"] as const) {
			const shell = startAsyncShell(world, turn, `reason_${key}`);
			refs[key] = shell.processRef;
			endShell(world, shell.processRef, FENCE);
		}
		confirmShellProcessEnded(world.db, { process_ref: refs.user, at: world.tick() });
		expect(recordShellProcessStopSucceeded(world.db, { process_ref: refs.stop, at: world.tick() }).kind).toBe("recorded");

		expect(readShellProcessEndConfirmationSync(world.db, refs.user)).toMatchObject({ confirmed_by: "user", reason: "user_confirmed_ended" });
		expect(readShellProcessEndConfirmationSync(world.db, refs.stop)).toMatchObject({ confirmed_by: "system", reason: "stop_succeeded" });
		expect(readShellProcessEndConfirmationSync(world.db, refs.none)).toBeUndefined();

		const context = { sessionId: world.db.session.session_id, db: world.db, shellProcessController: { snapshot: () => undefined, heldProcessRefs: () => [] } } as unknown as AppServerContext;
		const result = await readSessionProcesses(context, 50);
		if (result.status !== "ok") throw new Error("expected ok");
		const byRef = new Map(result.processes.map((process) => [process.process_ref, process]));
		expect(byRef.get(refs.user)).toMatchObject({ state: "stopped", end_confirmation: "user_confirmed_ended" });
		expect(byRef.get(refs.stop)).toMatchObject({ state: "stopped", end_confirmation: "stop_succeeded" });
		// Nothing confirmed it: no field.
		expect(byRef.get(refs.none)).not.toHaveProperty("end_confirmation");
	});
});

// P12 (cleanup plan): a Session Kill ends a process with a stop fence whose cleanup reason is `session_kill`. Its row is the same in
// every state: stopped once the host's Stop is on record, and never "Unknown" for the reason. After a host restart without the record
// it is unknown about the owner (nobody confirmed the signal) but still says Kill ended it.
describe("a process ended by a Session Kill", () => {
	it("reads as stopped by Kill, with its reason, and keeps that after a restart", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const turn = addTurn(world, CAPTAIN_HANDLE, "captain_kill");
		const confirmed = startAsyncShell(world, turn, "kill_confirmed");
		const unconfirmed = startAsyncShell(world, turn, "kill_unconfirmed");
		for (const shell of [confirmed, unconfirmed]) endShell(world, shell.processRef, FENCE);
		expect(recordShellProcessStopSucceeded(world.db, { process_ref: confirmed.processRef, at: world.tick() }).kind).toBe("recorded");
		const context = { sessionId: world.db.session.session_id, db: world.db, shellProcessController: { snapshot: () => undefined, heldProcessRefs: () => [] } } as unknown as AppServerContext;
		const read = async () => {
			const result = await readSessionProcesses(context, 50);
			if (result.status !== "ok") throw new Error("expected ok");
			return new Map(result.processes.map((process) => [process.process_ref, process]));
		};
		const first = await read();
		expect(first.get(confirmed.processRef)).toMatchObject({ state: "stopped", end_reason: "session_killed", stopped_by: { kind: "system", reason: "session_kill" } });
		// The host restarted after the ending: the unconfirmed one is unknown, and its reason is still Kill.
		setShellProcessHostStartedAtForTests(Date.parse("2031-01-01T00:00:00.000Z"));
		const restarted = await read();
		expect(restarted.get(confirmed.processRef)).toMatchObject({ state: "stopped", end_reason: "session_killed" });
		expect(restarted.get(unconfirmed.processRef)).toMatchObject({ state: "unknown", end_reason: "session_killed", can_confirm_ended: true });
	});
});
