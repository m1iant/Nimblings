import { rmSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	assertScenarioApplicationChecks,
	runScenarioApplicationChecks,
	startApplicationBuildListener,
} from "../../../../tooling/replay/commands/scenarioApplicationChecks";

async function fixture() {
	const root = await mkdtemp(
		join(
			process.env.NIMBLINGS_APP_CHECK_TEST_ROOT ?? tmpdir(),
			"app-listener-contract-",
		),
	);
	const workspace = join(root, "workspace");
	const build = join(workspace, "dist");
	await mkdir(build, { recursive: true });
	// Minimal byte fixtures test HTTP transport only; no browser/app PASS is claimed.
	for (const [name, value] of Object.entries({
		"index.html": "fresh build bytes",
		"app.js": "export const build = 'current';",
		"styles.css": "body { color: black; }",
	}))
		await writeFile(join(build, name), value);
	return {
		root,
		workspace,
		close: () => rmSync(root, { recursive: true, force: true }),
	};
}

function retainCleanup(name: string, value: unknown) {
	const root = process.env.NIMBLINGS_APP_CHECK_TEST_ROOT;
	return root
		? writeFile(
				join(root, `${name}-${process.pid}.json`),
				JSON.stringify(value, null, 2),
			)
		: Promise.resolve();
}

describe("fresh Scenario application acceptance boundary", () => {
	it("gallery missing build is a failure and cannot be relabeled PASS", async () => {
		const scope = await fixture();
		try {
			const result = await runScenarioApplicationChecks({scenarioId:"example-2-art-gallery",workspace:scope.workspace,artifactRoot:join(scope.root,"gallery-evidence"),viewport:{width:1200,height:800}});
			expect(result.status).toBe("failed");
			expect(result.ok).toBe(false);
			expect(() => assertScenarioApplicationChecks(result)).toThrow("verification incomplete");
			expect(() => assertScenarioApplicationChecks({...result,ok:true,status:"passed",checks:["ready"]})).toThrow("verification incomplete");
		} finally { scope.close(); }
	});

	it("serves the exact supplied build with correct asset types and releases its owned port", async () => {
		const scope = await fixture();
		let listener:
			| Awaited<ReturnType<typeof startApplicationBuildListener>>
			| undefined;
		try {
			listener = await startApplicationBuildListener(scope.workspace, "dist");
			expect(await (await fetch(listener.evidence.url)).text()).toBe(
				"fresh build bytes",
			);
			const js = await fetch(`${listener.evidence.url}/app.js`);
			expect(js.headers.get("content-type")).toContain("text/javascript");
			expect(await js.text()).toBe(
				await readFile(join(scope.workspace, "dist", "app.js"), "utf8"),
			);
			expect((await fetch(`${listener.evidence.url}/missing.js`)).status).toBe(
				404,
			);
		} finally {
			await listener?.close();
			if (listener) {
				expect(listener.evidence.closed).toBe(true);
				expect(listener.evidence.portReleased).toBe(true);
				await retainCleanup("transport-cleanup", listener.evidence);
			}
			scope.close();
		}
	});
	it("a browser setup failure remains failed and still closes the listener", async () => {
		const scope = await fixture();
		await mkdir(join(scope.workspace, "report"));
		for (const name of ["index.html", "app.js", "styles.css"])
			await writeFile(join(scope.workspace, "report", name), await readFile(join(scope.workspace, "dist", name)));
		try {
			const result = await runScenarioApplicationChecks({
				scenarioId: "example-3-parallel-audit",
				workspace: scope.workspace,
				artifactRoot: join(scope.root, "evidence"),
				viewport: { width: 1200, height: 800 },
			});
			expect(result.status).toBe("failed");
			expect(result.ok).toBe(false);
			expect(result.checks).toEqual([]);
			expect(result.failures[0]).toContain("active browser");
			expect(result.listener?.portReleased).toBe(true);
			expect(() => assertScenarioApplicationChecks(result)).toThrow(
				"verification incomplete",
			);
			await retainCleanup("setup-failure-cleanup", result);
		} finally {
			scope.close();
		}
	});
	it("rejects a missing build and cannot convert an unperformed check into PASS", async () => {
		const scope = await fixture();
		try {
			const result = await runScenarioApplicationChecks({
				scenarioId: "example-3-parallel-audit",
				workspace: scope.workspace,
				artifactRoot: join(scope.root, "evidence"),
				viewport: { width: 1440, height: 900 },
			});
			expect(result.status).toBe("failed");
			expect(result.listener).toBeUndefined();
			expect(() => assertScenarioApplicationChecks(result)).toThrow(
				"verification incomplete",
			);
			expect(() =>
				assertScenarioApplicationChecks({
					...result,
					ok: true,
					status: "passed",
				}),
			).toThrow("verification incomplete");
		} finally {
			scope.close();
		}
	});
	it("dispatches example-5 explicitly: a missing report is a failure, never not_applicable or PASS", async () => {
		const scope = await fixture();
		try {
			const result = await runScenarioApplicationChecks({
				scenarioId: "example-3-parallel-audit",
				workspace: scope.workspace,
				artifactRoot: join(scope.root, "evidence"),
				viewport: { width: 1200, height: 800 },
			});
			expect(result.status).toBe("failed");
			expect(result.ok).toBe(false);
			expect(result.checks).toEqual([]);
			expect(() => assertScenarioApplicationChecks(result)).toThrow("verification incomplete");
			expect(() =>
				assertScenarioApplicationChecks({ ...result, ok: true, status: "passed", checks: ["ready"], listener: { owner: "application-acceptance", pid: 1, host: "127.0.0.1", port: 1, url: "", closed: true, portReleased: true } }),
			).toThrow("verification incomplete");
		} finally {
			scope.close();
		}
	});
	it("a scenario nobody mapped stays not_applicable only when it is not registered as needing a generated page", async () => {
		const scope = await fixture();
		try {
			const result = await runScenarioApplicationChecks({
				scenarioId: "unmapped-application",
				workspace: scope.workspace,
				artifactRoot: join(scope.root, "evidence"),
				viewport: { width: 1200, height: 800 },
			});
			expect(result.status).toBe("not_applicable");
		} finally {
			scope.close();
		}
	});
});
