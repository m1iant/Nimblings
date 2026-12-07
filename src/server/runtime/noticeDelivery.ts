import type { SessionDbHandle } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";

/** Delivery errors stay isolated; the owning queue wakes synchronously outside that catch and is never awaited. */
export function deliverNoticesAndKick(context: AppServerContext, input: {
	deliver(db: SessionDbHandle, now?: string): string[];
	deliveryFailure: string;
	wake(conversations: string[]): void;
}): void {
	let conversations: string[];
	try { conversations = input.deliver(context.db, context.now?.()); }
	catch (error) { console.error(input.deliveryFailure, error); return; }
	input.wake(conversations);
}
