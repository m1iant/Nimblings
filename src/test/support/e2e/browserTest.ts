import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test as base, type Page, type BrowserContext } from "@playwright/test";
import "../common/isolatedNimblingsHome";
import { openFdSentinels } from "./fdSentinels";

type RouteOwner = Page | BrowserContext;
const routesInFlight = new WeakMap<RouteOwner, Set<Promise<unknown>>>();

function trackRoutes(owner: RouteOwner): void {
 if (routesInFlight.has(owner)) return;
 const pending = new Set<Promise<unknown>>();
 routesInFlight.set(owner, pending);
 const register = owner.route.bind(owner);
 owner.route = (url, handler, options) => register(url, (route, request) => {
  const result = Promise.resolve().then(() => handler(route, request));
  pending.add(result);
  // Observe settlement separately; Playwright still receives the original rejection.
  void result.then(() => pending.delete(result), () => pending.delete(result));
  return result;
 }, options);
}

async function settleRoutes(owners: RouteOwner[]): Promise<void> {
 for (;;) {
  const pending = owners.flatMap(owner => [...routesInFlight.get(owner) ?? []]);
  if (!pending.length) return;
  await Promise.allSettled(pending);
 }
}

/** Keep page and context interception enabled until all active callbacks settle. */
export async function drainRoutes(page: Page): Promise<void> {
 await settleRoutes([page, page.context()]);
 if (!page.isClosed()) await page.unrouteAll();
}

type Sentinels = ReturnType<typeof openFdSentinels> & { ledger: string };
export const test = base.extend<{ _fdCheck: void; _routesDrained: void }, { _fdSentinels: Sentinels }>({
 context: async ({ context }, use) => {
  trackRoutes(context);
  context.pages().forEach(trackRoutes);
  context.on("page", trackRoutes);
  try { await use(context); }
  finally { context.off("page", trackRoutes); }
 },
	_fdSentinels: [async ({}, use, workerInfo) => {
		const root = join(workerInfo.project.outputDir, ".fd-sentinels");
		mkdirSync(root, { recursive: true });
		const pool = openFdSentinels(join(root, `worker-${process.pid}`));
		const ledger = join(root, `worker-${process.pid}.jsonl`);
		appendFileSync(ledger, JSON.stringify({ event: "opened", pid: process.pid, descriptors: pool.descriptors }) + "\n");
		try { await use({ ...pool, ledger }); }
		finally { pool.close(); }
	}, { scope: "worker", auto: true }],
	_fdCheck: [async ({ _fdSentinels: ignoredFdSentinels }, use, info) => {
		try { await use(); }
		finally {
			const title = info.titlePath.join(" > ");
			let failure: unknown;
			try { ignoredFdSentinels.check(title); } catch (error) { failure = error; }
			appendFileSync(ignoredFdSentinels.ledger, JSON.stringify({ event: "checked", test: title, failure: failure ? String(failure) : null }) + "\n");
			if (failure) throw failure;
		}
	}, { auto: true }],
	// Keep the page/context alive until callbacks (including response.json()) finish.
	// Depend on the fd check so its teardown also observes route/page cleanup.
	_routesDrained: [async ({ page, context, _fdCheck: ignoredFdCheck }, use) => {
		try { await use(); }
		finally {
			// Drain across every page before unregistering either interception layer.
   const pages = context.pages();
   await settleRoutes([context, ...pages]);
   for (const page of pages) if (!page.isClosed()) await page.unrouteAll();
   await context.unrouteAll();
		}
	}, { auto: true }],
});
