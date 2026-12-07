import { expect } from "vitest";

import {
	type AsyncInvariantFinding,
	type AsyncInvariantId,
	type AsyncInvariantReport,
	checkAsyncInvariants,
} from "../../../../storage/sessions/asyncInvariantCheck";
import type { SessionDbHandle } from "../../../../storage";

/**
 * "Is the store still sound": the integrity and foreign key checks, then the five async invariants
 * (src/storage/sessions/asyncInvariantCheck.ts). Both lists of the invariant check must equal what the caller expects, finding for
 * finding: a missing one fails as much as an extra one, so a fixed defect or a new one shows at once, and a check that could not
 * judge never passes silently.
 */

export type ExpectedFinding = {
	invariant: AsyncInvariantId;
	code: string;
	subject_id?: string;
	recipient_conversation_id?: string | null;
	stop_action_id?: string | null;
	/** The registered defect this finding stands for (a key of KNOWN_ASYNC_DEFECTS). */
	known_defect?: string;
};

/**
 * Defects the async-behavior-table names that the invariant check reports in a legal trace. A test that meets one lists it in its
 * expected violations with `known_defect`; once the defect is fixed the finding is gone and that test fails, which is the reminder
 * to remove the entry. Filled from the census (plan.md, step 2).
 */
export const KNOWN_ASYNC_DEFECTS: Record<string, { invariant: AsyncInvariantId; code: string; note: string }> = {};

type Db = Pick<SessionDbHandle, "sqlite">;

export type AsyncStoreSoundness = { integrity: string[]; foreign_keys: unknown[]; report: AsyncInvariantReport };

/** The same reading without asserting anything (the census uses it). */
export function readAsyncStoreSoundness(db: Db, checkpoint?: string): AsyncStoreSoundness {
	const integrity = (db.sqlite.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>).map((row) => row.integrity_check);
	const foreignKeys = db.sqlite.prepare("PRAGMA foreign_key_check").all() as unknown[];
	return { integrity, foreign_keys: foreignKeys, report: checkAsyncInvariants(db, checkpoint === undefined ? {} : { checkpoint }) };
}

export function assertAsyncStoreSound(
	db: Db,
	expected: { violations?: ExpectedFinding[]; undecidable?: ExpectedFinding[]; checkpoint?: string } = {},
): AsyncInvariantReport {
	const soundness = readAsyncStoreSoundness(db, expected.checkpoint);
	expect(soundness.integrity, "PRAGMA integrity_check").toEqual(["ok"]);
	expect(soundness.foreign_keys, "PRAGMA foreign_key_check").toEqual([]);
	for (const entry of expected.violations ?? []) {
		if (entry.known_defect !== undefined) {
			const known = KNOWN_ASYNC_DEFECTS[entry.known_defect];
			expect(known, `known defect ${entry.known_defect} is registered`).toBeDefined();
			expect({ invariant: entry.invariant, code: entry.code }).toEqual({ invariant: known!.invariant, code: known!.code });
		}
	}
	matchExactly("violations", soundness.report.violations, expected.violations ?? [], soundness.report);
	matchExactly("undecidable", soundness.report.undecidable, expected.undecidable ?? [], soundness.report);
	return soundness.report;
}

function matches(found: AsyncInvariantFinding, wanted: ExpectedFinding): boolean {
	return found.invariant === wanted.invariant && found.code === wanted.code
		&& (wanted.subject_id === undefined || found.subject_id === wanted.subject_id)
		&& (wanted.recipient_conversation_id === undefined || found.recipient_conversation_id === wanted.recipient_conversation_id)
		&& (wanted.stop_action_id === undefined || found.stop_action_id === wanted.stop_action_id);
}

/** Pairs each expected entry with one finding; anything left on either side fails with the whole report printed. */
function matchExactly(list: "violations" | "undecidable", found: AsyncInvariantFinding[], wanted: ExpectedFinding[], report: AsyncInvariantReport): void {
	const left = [...found];
	const missing: ExpectedFinding[] = [];
	for (const entry of wanted) {
		const index = left.findIndex((candidate) => matches(candidate, entry));
		if (index < 0) missing.push(entry);
		else left.splice(index, 1);
	}
	expect({ missing, unexpected: left }, `async invariant ${list} differ from the expected list; whole report:\n${JSON.stringify(report, null, 2)}`)
		.toEqual({ missing: [], unexpected: [] });
}
