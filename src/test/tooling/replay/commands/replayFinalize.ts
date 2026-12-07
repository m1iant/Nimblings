import { finalizeScenarioRecording } from "../engine/scenarioFinalization";

try {
    const args = process.argv.slice(2);
    if (args.length !== 2 || args[0] !== "--input-directory" || !args[1]?.trim())
        throw new Error("Usage: replay:finalize --input-directory <completed-recording-directory>");
    console.log(JSON.stringify(finalizeScenarioRecording(args[1])));
} catch (error) {
    console.error(error instanceof Error ? error.message : "Finalization failed.");
    process.exitCode = 1;
}
