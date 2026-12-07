import { writeFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// A real stdio service; results are computed from actual requests, never inserted
// into Nimblings storage or supplied as a model response.
const pidFile = process.argv[2];
if (!pidFile) throw new Error("A task-owned PID file is required.");
writeFileSync(pidFile, String(process.pid));
const server = new McpServer({
	name: "nimblings-evaluation-arithmetic",
	version: "1.0.0",
});
server.registerTool(
	"sum",
	{
		description:
			"Calculate the exact sum and count of a supplied list of finite numbers.",
		inputSchema: { numbers: z.array(z.number().finite()).min(1).max(100) },
		annotations: { readOnlyHint: true },
	},
	async ({ numbers }) => ({
		content: [
			{
				type: "text",
				text: JSON.stringify({
					sum: numbers.reduce((total, value) => total + value, 0),
					count: numbers.length,
				}),
			},
		],
	}),
);
await server.connect(new StdioServerTransport());
