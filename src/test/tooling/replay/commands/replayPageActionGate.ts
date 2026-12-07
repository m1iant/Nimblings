import type { Page, Request, Route } from "@playwright/test";
import type { AppServerRequest } from "../engine/runtime";
import { actionRequesterMatches } from "../engine/batch1ActionRequest";

/** No timestamp or requester field is exempt. Additions require a documented contract change. */
export const REPLAY_PAGE_ACTION_VOLATILE_FIELDS = [{
	path: "$.body.client_command_id",
	reason: "The browser mints its own nonempty command identity; bind that exact identity before dispatch.",
}] as const;

function difference(expected: unknown, actual: unknown, path: string): string | undefined {
	if (path === REPLAY_PAGE_ACTION_VOLATILE_FIELDS[0].path) {
		if (typeof expected === "string" && expected.trim() && typeof actual === "string" && actual.trim()) return;
	} else if (Object.is(expected, actual)) return;
	if (Array.isArray(expected) && Array.isArray(actual)) {
		for (let index = 0; index < Math.max(expected.length, actual.length); index++) {
			const mismatch = difference(expected[index], actual[index], `${path}[${index}]`);
			if (mismatch) return mismatch;
		}
		return;
	}
	if (expected && actual && typeof expected === "object" && typeof actual === "object" && !Array.isArray(expected) && !Array.isArray(actual)) {
		const left = expected as Record<string, unknown>, right = actual as Record<string, unknown>;
		for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
			const child = /^[A-Za-z_$][\w$]*$/u.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
			const mismatch = difference(Object.hasOwn(left, key) ? left[key] : undefined, Object.hasOwn(right, key) ? right[key] : undefined, child);
			if (mismatch) return mismatch;
		}
		return;
	}
	return `${path}: expected ${JSON.stringify(expected) ?? "<missing>"}; received ${JSON.stringify(actual) ?? "<missing>"}`;
}

/** Compare the wire request, never internal AbortSignals or presentation-only navigation metadata. */
export function assertReplayPageActionRequest(expected: AppServerRequest, actual: AppServerRequest): void {
	const wire = (request: AppServerRequest) => JSON.parse(JSON.stringify({ method: request.method, path: request.path, body: request.body }));
	const left = wire(expected), right = wire(actual);
	const owner = left.body?.payload?.requested_by;
	if (Object.hasOwn(left.body?.payload ?? {}, "requested_by") &&
		(!owner || typeof owner !== "object" || !actionRequesterMatches(right.body?.payload?.requested_by, owner))) {
		throw new Error(`Browser action request mismatch at ${difference(owner, right.body?.payload?.requested_by, "$.body.payload.requested_by") ?? "$.body.payload.requested_by"}`);
	}
	const mismatch = difference(left, right, "$");
	if (mismatch) throw new Error(`Browser action request mismatch at ${mismatch}`);
}

export interface PageActionReceipt {
	stage: string;
	request: AppServerRequest;
	body: unknown;
}
export type ReplayPageActionStage = {
	name: string;
	expect(priorReceipts: readonly PageActionReceipt[]): AppServerRequest | Promise<AppServerRequest>;
	bind(request: AppServerRequest): void;
	before_release?(request: AppServerRequest): Promise<void>;
} & ({ release: "immediate" } | { release: "hold"; claim_action_id: string });
export interface ReplayPageActionGateInput {
	page: Page;
	action_id: string;
	stages: readonly ReplayPageActionStage[];
	/** Omission claims every non-GET/HEAD request. Narrowing must explain ownership. */
	claim?: { matches(request: Request): boolean; reason: string };
	signal?: AbortSignal;
}
export interface HeldPageRequest {
	readonly sourceActionId: string;
	/** The consuming action, declared before the producing click. */
	readonly actionId: string;
	readonly stage: string;
	readonly request: AppServerRequest;
	release(): Promise<PageActionReceipt>;
	abort(reason: unknown): Promise<void>;
}
function deferred<T>() {
	let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	void promise.catch(() => {});
	return { promise, resolve, reject };
}
type PendingRoute = { route: Route; forwarded: boolean; aborted: boolean };
class HeldRequest implements HeldPageRequest {
	state: "unclaimed" | "claimed" | "releasing" | "released" | "aborted" = "unclaimed";
	readonly permission = deferred<void>();
	constructor(
		readonly sourceActionId: string, readonly actionId: string, readonly stage: string,
		readonly request: AppServerRequest, private readonly session: ReplayPageActionGate,
		private readonly receipt: Promise<PageActionReceipt>,
	) {}
	async release(): Promise<PageActionReceipt> {
		if (this.state !== "claimed") throw new Error(`Held request ${this.stage} must be claimed and released only once (state=${this.state}).`);
		this.state = "releasing";
		this.permission.resolve();
		try {
			const receipt = await this.session.wait(this.receipt);
			this.state = "released";
			return receipt;
		} catch (error) { await this.abort(error); throw error; }
	}
	async abort(reason: unknown) { await this.session.abort(reason); }
}
export interface PageActionGateResult { receipts: readonly PageActionReceipt[]; held?: HeldPageRequest }

/** One installed claim window, including requests that arrive before a prior receipt is readable. */
export class ReplayPageActionGate {
	readonly held: HeldRequest[] = [];
	private readonly slots;
	private readonly failure = deferred<never>();
	private readonly completion = deferred<PageActionGateResult>();
	private readonly firstHold = deferred<HeldPageRequest>();
	private readonly routes: PendingRoute[] = [];
	private readonly receipts: PageActionReceipt[] = [];
	private index = 0;
	private performed = false;
	private finished = false;
	private cleanup?: Promise<void>;
	private aborted?: { reason: unknown };
	private aborting?: Promise<void>;
	get error() { return this.aborted; }
	get active() { return !this.finished; }
	constructor(private readonly input: ReplayPageActionGateInput) {
		this.slots = input.stages.map(() => deferred<PageActionReceipt>());
	}
	private readonly onAbort = () => { void this.abort(this.input.signal?.reason ?? new Error("Page action aborted.")); };
	private readonly handler = async (route: Route) => {
		const request = route.request();
		const pending = { route, forwarded: false, aborted: false };
		try {
			if (!(this.input.claim?.matches(request) ?? !["GET", "HEAD"].includes(request.method()))) return await route.fallback();
			this.routes.push(pending);
			if (this.aborted) { await this.abortRoute(pending); return; }
			const index = this.index++, stage = this.input.stages[index];
			if (!stage) throw new Error(`Unplanned browser write during ${this.input.action_id}: ${request.method()} ${request.url()}`);
			// Reserve the slot synchronously, but construct its expectation only after real prior receipts.
			const prior = await this.wait(Promise.all(this.slots.slice(0, index).map(slot => slot.promise)));
			const expected = await this.wait(Promise.resolve(stage.expect(prior)));
			const url = new URL(request.url());
			const actual = { ...expected, method: request.method() as AppServerRequest["method"], path: url.pathname + url.search, body: request.postDataJSON() };
			assertReplayPageActionRequest(expected, actual);
			stage.bind(actual);
			if (stage.release === "hold") {
				const held = new HeldRequest(this.input.action_id, stage.claim_action_id, stage.name, actual, this, this.slots[index]!.promise);
				this.held.push(held);
				this.firstHold.resolve(held);
				await this.wait(held.permission.promise);
			}
			await this.wait(Promise.resolve(stage.before_release?.(actual)));
			this.throwIfAborted();
			const response = this.input.page.waitForResponse(result => result.request() === request);
			void response.catch(() => {});
			pending.forwarded = true;
			await this.wait(route.continue());
			const body = await this.wait((await this.wait(response)).json());
			const receipt = { stage: stage.name, request: actual, body };
			this.receipts[index] = receipt;
			if (index === this.slots.length - 1) {
				await this.detach();
				this.finished = true;
			}
			this.slots[index]!.resolve(receipt);
			if (this.finished) this.completion.resolve({ receipts: [...this.receipts] });
		} catch (error) { await this.abort(error); }
	};
	private async abortRoute(pending: PendingRoute) {
		if (pending.forwarded || pending.aborted) return;
		pending.aborted = true;
		// A closed browser may already have disposed a route; still clean the other requests.
		await pending.route.abort().catch(() => {});
	}
	private detach() {
		return this.cleanup ??= (async () => {
			this.input.signal?.removeEventListener("abort", this.onAbort);
			await this.input.page.unroute("**/*", this.handler);
		})();
	}
	async install() {
		const names = new Set(this.input.stages.map(stage => stage.name));
		if (!this.input.stages.length || names.size !== this.input.stages.length || names.has("")) throw new Error("Page gate requires unique nonempty stages.");
		if (this.input.claim && !this.input.claim.reason.trim()) throw new Error("Narrowing the page gate requires a reason.");
		if (this.input.stages.some(stage => stage.release === "hold" && !stage.claim_action_id.trim())) throw new Error("Hold requires a consuming action identity.");
		await this.input.page.route("**/*", this.handler);
		this.input.signal?.addEventListener("abort", this.onAbort, { once: true });
		if (this.input.signal?.aborted) { await this.abort(this.input.signal.reason); throw this.input.signal.reason; }
		return this;
	}
	private throwIfAborted() { if (this.aborted) throw this.aborted.reason; }
	wait<T>(operation: Promise<T>): Promise<T> { return Promise.race([operation, this.failure.promise]); }
	async abort(reason: unknown) {
		if (this.finished) return;
		if (!this.aborted) {
			this.aborted = { reason };
			this.failure.reject(reason);
			for (const held of this.held) if (held.state !== "released") held.state = "aborted";
		}
		return this.aborting ??= (async () => {
			await Promise.all(this.routes.map(route => this.abortRoute(route)));
			await this.detach();
			this.finished = true;
		})();
	}
	async perform(click: () => Promise<unknown>): Promise<PageActionGateResult> {
		if (this.performed) throw new Error("Page gate perform may run only once.");
		this.performed = true;
		try {
			await this.wait(Promise.resolve().then(click));
			return await this.wait(Promise.race([
				this.completion.promise,
				this.firstHold.promise.then(held => ({ receipts: [...this.receipts], held })),
			]));
		} catch (error) { await this.abort(error); throw error; }
	}
}

export async function openReplayPageActionGate(input: ReplayPageActionGateInput) {
	// Validate reason first, including malformed empty-stage callers, before installing anything.
	if (input.claim && !input.claim.reason.trim()) throw new Error("Narrowing the page gate requires a reason.");
	return new ReplayPageActionGate(input).install();
}

/** Owned by the action runner, not by the producer's stack frame. */
export class ReplayPageActionGateRegistry {
	private readonly sessions = new Set<ReplayPageActionGate>();
	get pending(): readonly HeldPageRequest[] { return [...this.sessions].flatMap(session => session.held.filter(held => held.state === "unclaimed")); }
	track(session: ReplayPageActionGate) { this.assertHealthy(); this.sessions.add(session); }
	assertHealthy() { for (const session of this.sessions) if (session.error) throw session.error.reason; }
	async claim(input: { source_action_id: string; action_id: string; stage: string; expected: AppServerRequest }): Promise<HeldPageRequest> {
		try {
			this.assertHealthy();
			const matches = [...this.sessions].flatMap(session => session.held).filter(held => held.state === "unclaimed" && held.sourceActionId === input.source_action_id && held.actionId === input.action_id && held.stage === input.stage);
			if (matches.length !== 1) throw new Error(`Unclaimed page request not uniquely owned by ${input.source_action_id} → ${input.action_id}/${input.stage}.`);
			const held = matches[0]!;
			assertReplayPageActionRequest(input.expected, held.request);
			held.state = "claimed";
			return held;
		} catch (error) { await this.abortAll(error); throw error; }
	}
	async abortAll(reason: unknown) { await Promise.all([...this.sessions].map(session => session.abort(reason))); }
	async close() {
		try {
			this.assertHealthy();
			const unresolved = [...this.sessions].flatMap(session => session.held).filter(held => held.state !== "released" && held.state !== "aborted");
			if (unresolved.length || [...this.sessions].some(session => session.active)) throw new Error(`Unclaimed or unreleased page requests at scenario close: ${unresolved.map(held => `${held.actionId}/${held.stage}`).join(", ")}`);
		} catch (error) { await this.abortAll(error); throw error; }
		finally { this.sessions.clear(); }
	}
}

/** The only action entry: a single immediate command is simply a one-stage plan. */
export async function runPageActionThroughGate(input: ReplayPageActionGateInput & {
	registry?: ReplayPageActionGateRegistry;
	perform(): Promise<unknown>;
}): Promise<PageActionGateResult> {
	const registry = input.registry ?? new ReplayPageActionGateRegistry();
	let session: ReplayPageActionGate | undefined;
	try {
		registry.assertHealthy();
		if (!input.registry && input.stages.some(stage => stage.release === "hold")) throw new Error("Cross-action hold requires a runner-owned registry.");
		session = await openReplayPageActionGate(input);
		registry.track(session);
		const result = await session.perform(input.perform);
		if (!input.registry) await registry.close();
		return result;
	} catch (error) { await session?.abort(error); await registry.abortAll(error); throw error; }
}
