import type { ReplayResourceObserver } from "./replayResourceContract";
import { DarwinReplayResourceObserver } from "./replayResourceDarwin";
import { canObserveLinuxReplayResources, LinuxReplayResourceObserver } from "./replayResourceLinux";

export function createNativeReplayResourceObserver(platform = process.platform): ReplayResourceObserver | undefined {
	if (platform === "darwin") return new DarwinReplayResourceObserver();
	if (platform === "linux" && canObserveLinuxReplayResources()) return new LinuxReplayResourceObserver();
	return undefined;
}

export function requireNativeReplayResourceObserver(): ReplayResourceObserver {
	const observer = createNativeReplayResourceObserver();
	if (!observer) throw new Error("Native replay resource observation requires macOS lsof or Linux lsof and procfs.");
	return observer;
}
