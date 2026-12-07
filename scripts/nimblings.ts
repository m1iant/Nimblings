#!/usr/bin/env bun

import { runNimblingsCommand } from "../src/launcher/nimblingsCommand";

await runNimblingsCommand().catch((error) => {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
});
