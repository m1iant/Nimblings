import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { isValidWorkspaceId, resolveNimblingsHome } from "../../config";
import {
	deleteWorkspaceCredentials, deleteGlobalWorkspaceData, inspectGlobalWorkspaces,
	deleteWorkspaceArtifactsBatch, inspectWorkspaceStorage, type ArtifactTarget,
	isNormalizedArtifactId, deletePersistedSession, DURABLE_SESSION_ID_PATTERN,
} from "../../storage";
import { cleanupDeadScratchNamespaces } from "../../tools";
import { createStaticWebRouteHandler } from "./staticWebRoutes";

class InvalidRequest extends Error {}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.length;
		if (size > 1024 * 1024) throw new InvalidRequest("Request too large.");
		chunks.push(chunk);
	}
	if (!size) return {};
	try {
		const body = JSON.parse(Buffer.concat(chunks).toString());
		if (body && typeof body === "object" && !Array.isArray(body)) return body;
	} catch { /* Invalid JSON. */ }
	throw new InvalidRequest("Expected a JSON object.");
}

function validItem(item: ArtifactTarget) {
	return item && typeof item.session_id === "string" && DURABLE_SESSION_ID_PATTERN.test(item.session_id)
		&& typeof item.artifact_id === "string" && isNormalizedArtifactId(item.artifact_id);
}

type ManageOptions = { port?: number; nimblingsHome?: string; staticWebDir?: string; devPort?: number };
const host = "127.0.0.1";

export function createManageHandler(options: ManageOptions, getPort: () => number) {
	const nimblingsHome = resolveNimblingsHome(options);
	const webDistDir = options.staticWebDir ?? fileURLToPath(new URL("../../../dist/web", import.meta.url));
	let serve: ReturnType<typeof createStaticWebRouteHandler> | undefined;
	return async (req: IncomingMessage, res: ServerResponse) => {
		const url = "http://" + host + ":" + getPort();
		res.setHeader("X-Frame-Options", "DENY");
		res.setHeader("Cache-Control", "no-store");
		function json(data: unknown, status = 200) {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(data));
		}
		function result(data: { status: string }) {
			return json(data, data.status === "not_found" ? 404 : ["in_use", "session_in_use"].includes(data.status) ? 409 : 200);
		}
		try {
			const origin = "http://" + req.headers.host;
			const site = req.headers["sec-fetch-site"];
			const method = req.method;
			if ((origin !== url && !(options.devPort && origin === "http://127.0.0.1:" + options.devPort))
				|| ((method === "POST" || method === "DELETE") &&
					((req.headers.origin !== undefined && req.headers.origin !== origin) || (site !== undefined && site !== "same-origin"))))
				return json({ error: "Same-origin requests only." }, 403);

			const { pathname, searchParams } = new URL(req.url ?? "/", url);
			if (method === "GET") {
				if (pathname === "/" && searchParams.get("manage") !== "1") {
					res.writeHead(302, { Location: "/?manage=1" });
					return res.end();
				}
				if (pathname === "/api/auth/status" || pathname === "/auth/status")
					return json({ required: false, authenticated: true });
				if (pathname === "/api/manage/workspaces") return json(inspectGlobalWorkspaces({ nimblingsHome }));
				if (pathname === "/" || pathname.startsWith("/assets/")) {
					serve ??= createStaticWebRouteHandler({ webDistDir });
					if (await serve(req, res)) return;
				}
			}
			if (method === "POST" && pathname === "/api/manage/scratch/cleanup") return json(cleanupDeadScratchNamespaces());
			const match = /^\/api\/manage\/workspaces\/([^/]+)(\/.*)?$/u.exec(pathname);
			if (match) {
				const [, workspace_id, tail = ""] = match;
				if (!isValidWorkspaceId(workspace_id)) throw new InvalidRequest("Invalid workspace ID.");
				const target = { workspace_id, nimblingsHome };
				if (method === "GET" && tail === "/storage") return json(inspectWorkspaceStorage(target));
				if (method === "DELETE") {
					if (!tail) {
						const { delete_credentials } = await readBody(req);
						if (delete_credentials !== undefined && typeof delete_credentials !== "boolean")
							throw new InvalidRequest("Expected a boolean delete_credentials.");
						return result(deleteGlobalWorkspaceData({ ...target, delete_credentials: delete_credentials || searchParams.get("credentials") === "1" }));
					}
					if (tail === "/credentials") return result(deleteWorkspaceCredentials(target));
					if (tail.startsWith("/sessions/")) {
						const session_id = tail.slice("/sessions/".length);
						if (!DURABLE_SESSION_ID_PATTERN.test(session_id)) throw new InvalidRequest("Invalid session ID.");
						return result(deletePersistedSession({ ...target, session_id }));
					}
				}
				if (method === "POST" && tail === "/storage/delete") {
					const { items } = await readBody(req);
					if (!Array.isArray(items) || !items.length || !items.every(validItem)) throw new InvalidRequest("Invalid artifact list.");
					return json(deleteWorkspaceArtifactsBatch(target, items));
				}
			}
			json({ error: "Not found." }, 404);
		} catch (error) {
			if (res.headersSent) return res.destroy();
			if (error instanceof InvalidRequest) return json({ error: error.message }, 400);
			json({ error: "Management operation failed. Check storage permissions and refresh." }, 500);
		}
	};
}

export async function startNimblingsManageServer(options: ManageOptions = {}) {
	let port = 0;
	const server = createServer(createManageHandler(options, () => port));
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 0, host, resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing management address.");
	port = address.port;
	const url = "http://" + host + ":" + port;
	return { url, manageUrl: url + "/?manage=1", host, port,
		close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
	};
}
