import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type TurnPhaseResult, type TurnPhaseGenerator, type TurnToolsResult, type ModelTurnLoopOwner, runModelTurn, wait } from "../../../../../turnLoop/modelTurnLoop";

type Case = "promise" | "rejected" | "undefined" | "recovered" | "catch-finally" | "sync-throw" | "sync-after-wait" | "initialize-rejected" | "wrapped-sync" | "wrapped-rejected";
const failure = new Error("phase failure");
const proceed: TurnPhaseResult<string> = { kind: "proceed" };

// A finite microtask clock makes added/removed await boundaries visible even when
// the owner itself performs no I/O. Both runners see an independent identical clock.
async function observe(run: (trace: string[]) => Promise<string>) {
	const trace: string[] = [];
	let tick = 0;
	const probe = () => { trace.push(`tick:${tick++}`); if (tick < 80) queueMicrotask(probe); };
	queueMicrotask(probe);
	try { trace.push(`result:${await run(trace)}`); }
	catch (error) { expect(error).toBe(failure); trace.push("rejected"); }
	return [...trace];
}

async function direct(mode: Case, trace: string[]): Promise<string> {
	trace.push("initialize");
	if (mode === "initialize-rejected") await Promise.reject(failure);
	trace.push("enter", "prepare");
	try {
		if (mode === "wrapped-sync") throw failure;
		if (mode === "wrapped-rejected") await Promise.reject(failure);
	} catch (error) { expect(error).toBe(failure); trace.push("round-catch"); return "failed"; }
	trace.push("before", "obtain");
	if (mode === "sync-throw") throw failure;
	if (mode === "sync-after-wait") { await Promise.resolve(); throw failure; }
	if (mode === "rejected" || mode === "catch-finally") {
		try { await Promise.reject(failure); }
		catch (error) { expect(error).toBe(failure); trace.push("model-catch"); if (mode === "catch-finally") { await Promise.resolve("catch"); trace.push("catch-wait"); } }
		finally { trace.push("model-finally"); if (mode === "catch-finally") { await undefined; trace.push("finally-wait"); } }
	} else if (mode === "undefined") await undefined;
	else if (mode !== "recovered") await Promise.resolve("model");
	trace.push("after");
	await undefined;
	trace.push("inspect", "tools");
	await Promise.resolve("tool");
	trace.push("tool-end");
	return "done";
}

function owner(mode: Case, trace: string[]): ModelTurnLoopOwner<string, string> {
	function* inRoundCatch<T>(body: TurnPhaseGenerator<T>): TurnPhaseGenerator<T | TurnPhaseResult<string>> {
		try { return yield* body; }
		catch (error) { expect(error).toBe(failure); trace.push("round-catch"); return { kind: "return", result: "failed" }; }
	}
	return {
		*initialize() { trace.push("initialize"); if (mode === "initialize-rejected") yield* wait(Promise.reject(failure)); return proceed; },
		*enterRound() { trace.push("enter"); return proceed; },
		*prepareRound() {
			return yield* inRoundCatch((function* (): TurnPhaseGenerator<TurnPhaseResult<string>> {
				trace.push("prepare");
				if (mode === "wrapped-sync") throw failure;
				if (mode === "wrapped-rejected") yield* wait(Promise.reject(failure));
				return proceed;
			})());
		},
		*beforeModel() { trace.push("before"); return proceed; },
		*obtainResponse() {
			trace.push("obtain");
			if (mode === "sync-throw") throw failure;
			if (mode === "sync-after-wait") { yield* wait(Promise.resolve()); throw failure; }
			if (mode === "rejected" || mode === "catch-finally") {
				try { yield* wait(Promise.reject(failure)); }
				catch (error) { expect(error).toBe(failure); trace.push("model-catch"); if (mode === "catch-finally") { yield* wait(Promise.resolve("catch")); trace.push("catch-wait"); } }
				finally { trace.push("model-finally"); if (mode === "catch-finally") { yield* wait(undefined); trace.push("finally-wait"); } }
			} else if (mode === "undefined") yield* wait(undefined);
			else if (mode !== "recovered") yield* wait(Promise.resolve("model"));
			return { kind: "response", response: "response" };
		},
		*afterResponse(response) { expect(response).toBe("response"); trace.push("after"); yield* wait(undefined); return proceed; },
		*inspect() { trace.push("inspect"); return { kind: "tools" }; },
		*runTools() { trace.push("tools"); yield* wait(Promise.resolve("tool")); trace.push("tool-end"); return { kind: "exit", result: "done" }; },
	};
}

describe("model turn loop", () => {
	it.each<Case>(["promise", "rejected", "undefined", "recovered", "catch-finally", "sync-throw", "sync-after-wait", "initialize-rejected", "wrapped-sync", "wrapped-rejected"])("preserves direct-await microtask order: %s", async mode => {
		expect(await observe(trace => runModelTurn(owner(mode, trace)))).toEqual(await observe(trace => direct(mode, trace)));
	});

	it("drives a directly yielded promise and sends its resolved value back synchronously", async () => {
		const actual = await observe(trace => {
			const subject = owner("promise", trace);
			subject.obtainResponse = function* () { trace.push("obtain"); const value = yield Promise.resolve("direct"); expect(value).toBe("direct"); return { kind: "response", response: "response" }; };
			return runModelTurn(subject);
		});
		expect(actual).toEqual(await observe(trace => direct("promise", trace)));
	});

	it("initializes once while every rebuild and tool continuation enters a new round", async () => {
		const trace: string[] = [];
		const subject = owner("recovered", trace);
		let rounds = 0;
		let tools = 0;
		subject.enterRound = function* () { rounds++; return rounds === 1 ? { kind: "rebuild" } : proceed; };
		subject.runTools = function* (): TurnPhaseGenerator<TurnToolsResult<string>> { return ++tools === 1 ? { kind: "continue" } : { kind: "exit", result: "done" }; };
		expect(await runModelTurn(subject)).toBe("done");
		expect(rounds).toBe(3);
		expect(trace.filter(value => value === "initialize")).toHaveLength(1);
	});

	const nextPhases = ["initialize", "enterRound", "prepareRound", "beforeModel", "obtainResponse", "afterResponse", "inspect"] as const;
	it.each(nextPhases)("returns directly from %s without executing later phases", async phase => {
		const trace: string[] = [];
		const subject = owner("recovered", trace);
		subject[phase] = function* (): TurnPhaseGenerator<Exclude<TurnPhaseResult<string>, { kind: "proceed" }>> { return { kind: "return", result: "early" }; };
		expect(await runModelTurn(subject)).toBe("early");
		expect(trace).not.toContain("tools");
	});
	it.each(nextPhases.filter(phase => phase !== "initialize"))("rebuilds from %s without reinitialization", async phase => {
		const trace: string[] = [];
		const subject = owner("recovered", trace);
		const original = subject[phase].bind(subject);
		let first = true;
		// The common adapter maps every stage's union explicitly; no type coercion.
		function* next(): TurnPhaseGenerator<TurnPhaseResult<string> | { kind: "response"; response: string } | { kind: "tools" }> {
			if (first) { first = false; return { kind: "rebuild" }; }
			return yield* original("response");
		}
		if (phase === "obtainResponse") subject.obtainResponse = function* () {
			const result = yield* next();
			if (result.kind === "tools" || result.kind === "proceed") throw new Error("Unexpected obtainResponse test result");
			return result;
		};
		else if (phase === "inspect") subject.inspect = function* () { const result = yield* next(); return result.kind === "response" ? proceed : result; };
		else subject[phase] = function* () { const result = yield* next(); return result.kind === "response" || result.kind === "tools" ? proceed : result; };
		expect(await runModelTurn(subject)).toBe("done");
		expect(trace.filter(value => value === "initialize")).toHaveLength(1);
	});
	it("supports owners without initialize", async () => {
		const subject = owner("recovered", []);
		delete subject.initialize;
		expect(await runModelTurn(subject)).toBe("done");
	});

	it("rejects an illegal obtainResponse proceed instead of silently rebuilding", async () => {
		const subject = owner("recovered", []);
		const original = subject.obtainResponse.bind(subject);
		let first = true;
		// Deliberately cross the runtime boundary without weakening the product type.
		Reflect.set(subject, "obtainResponse", function* () {
			if (first) { first = false; return { kind: "proceed" }; }
			return yield* original();
		});
		await expect(runModelTurn(subject)).rejects.toThrow("Invalid obtainResponse result");
	});

	it("keeps generator resumption outside the await rejection catch", () => {
		const source = readFileSync("src/turnLoop/modelTurnLoop.ts", "utf8");
		expect(source).toMatch(/try\s*\{\s*value = await step.value;\s*\}\s*catch/);
		expect(source.indexOf("gen.throw(rejection)")).toBeGreaterThan(source.indexOf("rejection = error"));
	});
});
