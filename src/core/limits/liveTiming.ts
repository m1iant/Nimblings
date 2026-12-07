/** Session live transport liveness; the silence budget tolerates two missed heartbeats. */
export const LIVE_HEARTBEAT_INTERVAL_MS = 15_000;
export const LIVE_SILENCE_TIMEOUT_MS = 3 * LIVE_HEARTBEAT_INTERVAL_MS;
