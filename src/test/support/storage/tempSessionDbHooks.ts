import { afterAll, afterEach, beforeEach } from "vitest";
import { beginTurnRequestTrace, finishTurnRequestTrace } from "../fixtures/server/turnRequestTrace.support";

import {
	closeTempSessionDbsOfCase,
	removeClosedTempSessionDirs,
} from "./tempSessionDb";

// Registered once per test file, when this module is first imported. With
// vitest's "stack" hook order, a test file's own afterEach hooks (registered
// later) run before this one, so they still see their databases open.
beforeEach(beginTurnRequestTrace);
afterEach(async () => {
	try { await closeTempSessionDbsOfCase(); }
	finally { finishTurnRequestTrace(); }
});
afterAll(removeClosedTempSessionDirs);

export {
	closeTempSessionDb,
	openTempSessionDb,
	openTempSessionDbSync,
	reopenTempSessionDb,
} from "./tempSessionDb";
