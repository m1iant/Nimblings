import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	HTTP_ROUTE_CHARACTERIZATION_GROUPS,
	openHttpRouteCharacterizationHost,
	type RouteCharacterizationResponse,
} from "../../../../support/fixtures/server/httpRouteCatalogCharacterization";

const snapshot = JSON.parse(readFileSync(new URL(
	"../../../../support/fixtures/server/http-route-catalog-characterization.json", import.meta.url,
), "utf8")) as Record<string, Record<string, RouteCharacterizationResponse & { method: string; path: string; requestBytes: number }>>;

describe("public HTTP catalog wire characterization", () => {
	let host: Awaited<ReturnType<typeof openHttpRouteCharacterizationHost>>;
	beforeAll(async () => { host = await openHttpRouteCharacterizationHost(); });
	afterAll(async () => { await host?.close(); });

	it("pins the complete route and cell set independently of production matchers", () => {
		expect(Object.keys(snapshot)).toEqual(HTTP_ROUTE_CHARACTERIZATION_GROUPS.map((group) => group.key));
		for (const group of HTTP_ROUTE_CHARACTERIZATION_GROUPS) {
			expect(Object.keys(snapshot[group.key]), group.key).toEqual(group.cells.map((cell) => cell.name));
		}
	});

	for (const group of HTTP_ROUTE_CHARACTERIZATION_GROUPS) {
		it(group.key, async () => {
			for (const cell of group.cells) {
				const actual = await host.capture(cell);
				if (cell.expectedStatus !== undefined) expect(actual.status, `${group.key}/${cell.name}`).toBe(cell.expectedStatus);
				expect(actual.status, `${group.key}/${cell.name}: no fixture write or missing dependency`).not.toBe(500);
				expect({ method: cell.method, path: cell.path,
					requestBytes: ["GET", "HEAD"].includes(cell.method) ? 0 : Buffer.byteLength(cell.body ?? ""),
					...actual }, `${group.key}/${cell.name}`).toEqual(snapshot[group.key][cell.name]);
			}
		});
	}
});
