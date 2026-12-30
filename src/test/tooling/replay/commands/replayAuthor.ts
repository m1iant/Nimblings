import { withReplayCliHome } from "./replayCliHome";
import { runReplayCli } from "../engine/cli";

import { executeGalleryReplayAttempt } from "./scenarioGalleryReplay";

const terminal = await withReplayCliHome(
	() => runReplayCli("author", process.argv.slice(2), { executeAttempt: attempt => executeGalleryReplayAttempt(attempt as Parameters<typeof executeGalleryReplayAttempt>[0]) }),
	{ includeCredentials: true },
);
console.log(JSON.stringify(terminal));
process.exitCode = terminal.exit_code;
