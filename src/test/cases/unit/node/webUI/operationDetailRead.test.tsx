import { onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readJson, ReadRouteNetworkError } from "../../../../../webUI/data/readClient";
import { readOperationWithRetryFence, operationReadFailureText, operationReadRetryDelay, retryOperationRead } from "../../../../../webUI/operations/operationDetailRead";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); onlineManager.setOnline(true); });
describe("operation detail read recovery", () => {
 it.each([408, 429, 500, 502, 503])("retries transient HTTP %i even when the proxy returned HTML", async status => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>gateway unavailable</html>", { status, headers: { "Retry-After": "12" } })));
  const before = Date.now();
  const error = await readJson<never>("/detail", { throwOnHttpError: true }).catch((error: unknown) => { if (!(error instanceof ReadRouteNetworkError)) throw error; return error; });
  expect(error).toBeInstanceOf(ReadRouteNetworkError);
  expect(error).toMatchObject({ code: "http", httpStatus: status });
  expect(error.retryAt).toBeGreaterThanOrEqual(before + 12_000);
  expect(retryOperationRead(100, error)).toBe(true);
  expect(operationReadRetryDelay(0, error)).toBeGreaterThan(11_000);
 });
 it.each([400, 401, 403, 404, 409, 422])("keeps HTTP %i permanent and manually retryable", async status => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status })));
  const error = await readJson<never>("/detail", { throwOnHttpError: true }).catch((error: unknown) => { if (!(error instanceof ReadRouteNetworkError)) throw error; return error; });
  expect(retryOperationRead(0, error)).toBe(false);
  expect(operationReadFailureText(error)).toBeTruthy();
 });
 it("keeps network and deadline backoff capped, preserves longer Retry-After and excludes cancellation/malformed data", () => {
  const network = new ReadRouteNetworkError("network");
  expect(Array.from({ length: 9 }, (_, count) => operationReadRetryDelay(count, network))).toEqual([5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000, 300000]);
  expect(retryOperationRead(99, new ReadRouteNetworkError("deadline", "timeout"))).toBe(true);
  expect(retryOperationRead(0, new ReadRouteNetworkError("cancelled", "aborted"))).toBe(false);
  expect(operationReadFailureText(new ReadRouteNetworkError("cancelled", "aborted"))).toBeUndefined();
  expect(retryOperationRead(0, new ReadRouteNetworkError("bad json", "invalid_json"))).toBe(false);
  expect(retryOperationRead(0, new Error("programming failure"))).toBe(false);
  expect(operationReadFailureText(new ReadRouteNetworkError("deadline", "timeout"))).toContain("timed out");
 });
 it("honors HTTP-date Retry-After without making a successful malformed response retryable", async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-24T00:00:00Z"));
  vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 429, headers: { "Retry-After": "Thu, 24 Sep 2026 00:20:00 GMT" } })));
  const error = await readJson<never>("/detail").catch((error: unknown) => { if (!(error instanceof ReadRouteNetworkError)) throw error; return error; });
  expect(operationReadRetryDelay(10, error)).toBe(1_200_000);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{", { status: 200 })));
  const malformed = await readJson<never>("/detail").catch((error: unknown) => { if (!(error instanceof ReadRouteNetworkError)) throw error; return error; });
  expect(malformed).toMatchObject({ code: "invalid_json" });
  expect(retryOperationRead(0, malformed)).toBe(false);
 });
});


describe("server Retry-After is shared by every operation read trigger", () => {
 it("fences manual cached refetch, invalidation and remount without delaying another identity", async () => {
  vi.useFakeTimers(); vi.setSystemTime(100_000);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const key = ["read", "session", "operation", "one", "latest"];
  client.setQueryData(key, { status: "ok", old: true });
  const read = vi.fn().mockRejectedValueOnce(new ReadRouteNetworkError("busy", "http", { httpStatus: 429, retryAt: 160_000 })).mockResolvedValue({ status: "ok", old: false });
  const options = { queryKey: key, queryFn: ({ signal }: { signal: AbortSignal }) => readOperationWithRetryFence(client, key, read, signal), retry: retryOperationRead, retryDelay: operationReadRetryDelay, staleTime: Infinity };
  let observer = new QueryObserver(client, options);
  let unsubscribe = observer.subscribe(() => {});
  const first = observer.refetch();
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(1);
  const manual = observer.refetch();
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(1);
  const invalidated = client.invalidateQueries({ queryKey: key });
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(1);
  unsubscribe(); observer = new QueryObserver(client, options); unsubscribe = observer.subscribe(() => {});
  const remounted = observer.refetch();
  const other = vi.fn(async () => "independent");
  expect(await readOperationWithRetryFence(client, ["other"], other, new AbortController().signal)).toBe("independent");
  await vi.advanceTimersByTimeAsync(59_798);
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2);
  expect(read).toHaveBeenCalledTimes(2);
  await Promise.all([first, manual, invalidated, remounted]);
  expect(observer.getCurrentResult().data).toEqual({ status: "ok", old: false });
  unsubscribe(); client.clear();
 });
});


it("does not start a fenced read offline, and disposes an aborted offline waiter", async () => {
 vi.useFakeTimers(); vi.setSystemTime(0);
 const client = new QueryClient(); const key = ["read", "offline"];
 const busy = async () => { throw new ReadRouteNetworkError("busy", "http", { httpStatus: 429, retryAt: 1000 }); };
 await readOperationWithRetryFence(client, key, busy, new AbortController().signal).catch(() => {});
 const read = vi.fn(async () => "loaded");
 const cancelled = new AbortController();
 const pending = readOperationWithRetryFence(client, key, read, cancelled.signal).catch(error => error);
 await vi.advanceTimersByTimeAsync(20); onlineManager.setOnline(false);
 await vi.advanceTimersByTimeAsync(2000);
 expect(read).not.toHaveBeenCalled();
 cancelled.abort(); expect(await pending).toMatchObject({ code: "aborted" });
 onlineManager.setOnline(true); await vi.advanceTimersByTimeAsync(1);
 expect(read).not.toHaveBeenCalled();
 onlineManager.setOnline(false);
 const resumed = readOperationWithRetryFence(client, key, read, new AbortController().signal);
 await vi.advanceTimersByTimeAsync(2000); expect(read).not.toHaveBeenCalled();
 onlineManager.setOnline(true); expect(await resumed).toBe("loaded"); expect(read).toHaveBeenCalledTimes(1);
 client.clear();
});
