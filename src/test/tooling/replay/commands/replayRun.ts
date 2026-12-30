import { withReplayCliHome } from "./replayCliHome";
import { runReplayCli } from "../engine/cli";

import { executeGalleryReplayAttempt } from "./scenarioGalleryReplay";

const terminal = await withReplayCliHome(() => runReplayCli("strict", process.argv.slice(2), { executeAttempt: attempt => executeGalleryReplayAttempt(attempt as Parameters<typeof executeGalleryReplayAttempt>[0]) }));
console.log(JSON.stringify(terminal));
process.exitCode = terminal.exit_code;
