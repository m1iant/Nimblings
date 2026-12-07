import { createServer } from "node:net";

/**
 * Reserves a free loopback TCP port by listening on port 0 and closing again.
 * Shared by vitest and Playwright support code: no vitest or Bun-only imports.
 */
export function findFreeTcpPort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (!address || typeof address === "string") {
				server.close(() => reject(new Error("Failed to allocate a TCP port.")));
				return;
			}
			const port = address.port;
			server.close((error) => (error ? reject(error) : resolve(port)));
		});
	});
}
