import { checkScenarios } from "./scenarioCheck";

const args = process.argv.slice(2);
process.exitCode = await checkScenarios(args);
