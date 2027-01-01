import { randomUuid } from "../data/randomUuid";

const busy = "Upload in use in another tab. Retry when it finishes.";

export async function claimUpload(id: string) {
	const name = "nimblings:upload:" + id;
	const locks = globalThis.navigator?.locks;
	if (!locks) return broadcastClaim(name);
	const acquired = Promise.withResolvers<() => void>();
	const held = Promise.withResolvers<void>();
	void locks.request(name, { ifAvailable: true }, lock => {
		if (!lock) throw new Error(busy);
		acquired.resolve(held.resolve);
		return held.promise;
	}).catch(acquired.reject);
	return acquired.promise;
}

// Best effort on HTTP origins without Web Locks. The server still checks offsets.
async function broadcastClaim(name: string) {
	if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return () => {};
	let channel: BroadcastChannel;
	try { channel = new BroadcastChannel(name); }
	catch { return () => {}; }
	const token = randomUuid();
	let owned = false, denied = false;
	channel.onmessage = ({ data }) => {
		if (data?.busy === token) denied = true;
		if (typeof data?.claim !== "string") return;
		if (owned || token < data.claim) channel.postMessage({ busy: data.claim });
		else denied = true;
	};
	channel.postMessage({ claim: token });
	await new Promise(resolve => setTimeout(resolve, 100));
	if (denied) { channel.close(); throw new Error(busy); }
	owned = true;
	return () => channel.close();
}
