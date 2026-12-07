import type { ToolCancellationReason, ToolCancellationToken } from "./types";
import { TOOL_INVOCATION_REQUEST_IDENTITY_ERROR } from "./requestIdentity";

export type ToolCancellationController = ToolCancellationToken & {
	abort(reason?: ToolCancellationReason): boolean;
};

type TrustedCancellationState = {
	readAborted(): boolean;
	readReason(): ToolCancellationReason | undefined;
	onAbort(listener: (reason: ToolCancellationReason) => void): (() => void) | void;
	abort(reason?: ToolCancellationReason): boolean;
};

const ErrorConstructor = Error;
const WeakMapConstructor = WeakMap;
const createObject = Object.create;
const defineProperty = Object.defineProperty;
const freeze = Object.freeze;
const applyFunction = Reflect.apply;
const weakMapGet = Function.prototype.call.bind(WeakMap.prototype.get) as (
	map: WeakMap<object, TrustedCancellationState>,
	key: object,
) => TrustedCancellationState | undefined;
const weakMapSet = Function.prototype.call.bind(WeakMap.prototype.set) as (
	map: WeakMap<object, TrustedCancellationState>,
	key: object,
	value: TrustedCancellationState,
) => WeakMap<object, TrustedCancellationState>;
const trustedControllers = new WeakMapConstructor<
	object,
	TrustedCancellationState
>();

export function createToolCancellationController(
	reason?: ToolCancellationReason,
): ToolCancellationController {
	const state = createTrustedCancellationState(reason);
	const facade = createObject(null) as ToolCancellationController;
	defineProperty(facade, "aborted", {
		enumerable: true,
		configurable: false,
		get: state.readAborted,
	});
	defineProperty(facade, "reason", {
		enumerable: true,
		configurable: false,
		get: state.readReason,
	});
	defineProperty(facade, "onAbort", {
		enumerable: true,
		configurable: false,
		writable: false,
		value: state.onAbort,
	});
	defineProperty(facade, "abort", {
		enumerable: true,
		configurable: false,
		writable: false,
		value: state.abort,
	});
	freeze(facade);
	weakMapSet(trustedControllers, facade, state);
	return facade;
}

export function createToolCancellationBridge(
	value: unknown,
): ToolCancellationToken | undefined {
	if (value === undefined) return undefined;
	if (!value || (typeof value !== "object" && typeof value !== "function")) {
		throw new ErrorConstructor(TOOL_INVOCATION_REQUEST_IDENTITY_ERROR);
	}
	const state = weakMapGet(trustedControllers, value as object);
	if (!state) {
		throw new ErrorConstructor(TOOL_INVOCATION_REQUEST_IDENTITY_ERROR);
	}
	const bridge = createObject(null) as ToolCancellationToken;
	defineProperty(bridge, "aborted", {
		enumerable: true,
		configurable: false,
		get: state.readAborted,
	});
	defineProperty(bridge, "reason", {
		enumerable: true,
		configurable: false,
		get: state.readReason,
	});
	defineProperty(bridge, "onAbort", {
		enumerable: true,
		configurable: false,
		writable: false,
		value: state.onAbort,
	});
	freeze(bridge);
	weakMapSet(trustedControllers, bridge as object, state);
	return bridge;
}

function createTrustedCancellationState(
	initialReason?: ToolCancellationReason,
): TrustedCancellationState {
	let aborted = false;
	let reason: ToolCancellationReason | undefined;
	const listeners: Array<{ listener: ((reason: ToolCancellationReason) => void) | undefined }> = [];
	const readAborted = () => aborted;
	const readReason = () => reason;
	const onAbort = (listener: (reason: ToolCancellationReason) => void) => {
		if (reason) {
			deliverAbort(listener, reason);
			return () => {};
		}
		const entry = { listener } as { listener: ((reason: ToolCancellationReason) => void) | undefined };
		defineProperty(listeners, listeners.length, {
			configurable: true,
			value: entry,
		});
		// A caller that is done waiting takes its listener back (idempotent, by registration, so the same function registered twice
		// is two registrations); one that never does keeps it until the abort, as before.
		return () => {
			entry.listener = undefined;
		};
	};
	const abort = (nextReason: ToolCancellationReason = "cancelled") => {
		if (aborted) return false;
		aborted = true;
		reason = nextReason;
		try {
			for (let index = 0; index < listeners.length; index += 1) {
				const listener = listeners[index]?.listener;
				if (listener) deliverAbort(listener, nextReason);
			}
		} finally {
			listeners.length = 0;
		}
		return true;
	};
	if (initialReason) abort(initialReason);
	return { readAborted, readReason, onAbort, abort };
}

function deliverAbort(
	listener: (reason: ToolCancellationReason) => void,
	reason: ToolCancellationReason,
): void {
	try {
		applyFunction(listener, undefined, [reason]);
	} catch {}
}
