import { startNimblingsWorkspaceServer } from "../server";

const server = await startNimblingsWorkspaceServer({
	host: process.env.NIMBLINGS_HOST,
	port: parsePort(process.env.NIMBLINGS_PORT),
	sessionId: process.env.NIMBLINGS_SESSION_ID,
});

console.log(`Nimblings AppServer listening at ${server.url}`);
console.log(`Workspace: ${server.workspaceRoot}`);
console.log(`Project config: ${server.configPath}`);
if (server.db) console.log(`Session DB: ${server.db.session.db_path}`);
if (server.sessionId) console.log(`Session: ${server.sessionId}`);
else
	console.log("New conversation: the first accepted Send creates a Session.");

let closing = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
	if (closing) return;
	closing = true;
	console.log(`Received ${signal}; shutting down Nimblings AppServer.`);
	await server.close();
}

process.once("SIGINT", (signal) => {
	void shutdown(signal).then(() => process.exit(0));
});
process.once("SIGTERM", (signal) => {
	void shutdown(signal).then(() => process.exit(0));
});

function parsePort(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
		throw new Error(`Invalid NIMBLINGS_PORT: ${value}`);
	}
	return parsed;
}
