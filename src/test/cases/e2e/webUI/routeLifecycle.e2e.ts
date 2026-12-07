import { expect } from "@playwright/test";
import { drainRoutes, test } from "../../../support/e2e/browserTest";

for (const layer of ["page", "context"] as const) {
 test(`drains ${layer} interception on an additional page before unregistering routes`, async ({ context }) => {
  const page = await context.newPage();
  const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  await (layer === "page" ? page : context).route("http://owned-fixture.invalid/probe", async route => {
   entered.resolve();
   await gate.promise;
   await route.fulfill({ status: 200, contentType: "text/html", body: "<title>settled response</title>" });
  });
  const navigation = page.goto("http://owned-fixture.invalid/probe");
  let settled = false, unregisterStarted = false;
  const unregister = page.unrouteAll.bind(page);
  page.unrouteAll = options => { unregisterStarted = true; return unregister(options); };
  let draining: Promise<void> | undefined;
  try {
   await entered.promise;
   draining = drainRoutes(page).then(() => { settled = true; });
   await Promise.resolve(); await Promise.resolve();
   expect(settled).toBe(false);
   expect(unregisterStarted).toBe(false);
  } finally { gate.resolve(); }
  await draining;
  await navigation;
  expect(unregisterStarted).toBe(true);
  await expect(page).toHaveTitle("settled response");
 });
}
