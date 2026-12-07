import { afterEach, beforeEach } from "vitest";
import { startUnitTestWatchdog } from "./unitTestWatchdog";

let stop: (() => void) | undefined;
const previous: string[] = [];
beforeEach(context => {
 if (!context.task.file.filepath.includes("/cases/unit/")) return;
 const name = context.task.name;
 stop = startUnitTestWatchdog({ name, file: context.task.file.filepath, previous: [...previous], timeoutMs: context.task.timeout });
 previous.push(name);
});
afterEach(() => { stop?.(); stop = undefined; });
