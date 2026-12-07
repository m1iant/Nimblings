import {
	ReplayResourceObservationError,
	type ReplayResourceCapabilityReport,
	type ReplayResourceObserver,
	type ReplayResourceProcessRoot,
	type ReplayResourceRawSnapshot,
} from "./replayResourceContract";
import {
	filterLsofSnapshot,
	lsofCapabilityReport,
	parseLsofFieldOutput,
	runLsofCommand,
	runLsofWithOneRetry,
} from "./replayResourceLsof";

const LSOF_PATH = "/usr/sbin/lsof";

export type DarwinReplayResourceObserverOptions = {
	runLsof?: (roots?: readonly ReplayResourceProcessRoot[], ports?: readonly number[]) => Promise<string>;
};

export class DarwinReplayResourceObserver implements ReplayResourceObserver {
	private readonly runLsof: NonNullable<DarwinReplayResourceObserverOptions["runLsof"]>;

	constructor(options: DarwinReplayResourceObserverOptions = {}) {
		this.runLsof = options.runLsof ?? runDarwinLsof;
	}

	capabilityReport(): ReplayResourceCapabilityReport {
		return darwinReplayResourceCapabilityReport();
	}

	async snapshot(roots: readonly ReplayResourceProcessRoot[]): Promise<ReplayResourceRawSnapshot> {
		const parsed = parseLsofFieldOutput(
			await runLsofWithOneRetry(() => this.runLsof(roots)),
		);
		return filterLsofSnapshot(parsed, roots);
	}

	async isPortReleased(host: string, port: number): Promise<boolean> {
		const released = await this.arePortsReleased([{ host, port }]);
		return released[0] === true;
	}

	async arePortsReleased(
		ports: readonly Readonly<{ host: string; port: number }>[],
	): Promise<readonly boolean[]> {
		if (ports.length === 0) return [];
		const portNumbers = [...new Set(ports.map(({ port }) => port))];
		const parsed = parseLsofFieldOutput(
			await runLsofWithOneRetry(() => this.runLsof(undefined, portNumbers)),
		);
		return ports.map(
			({ host, port }) =>
				!parsed.sockets.some(
					(socket) =>
						socket.listening &&
						socket.local_port === port &&
						(socket.local_host === host ||
							socket.local_host === "*" ||
							socket.local_host === "0.0.0.0" ||
							socket.local_host === "::"),
				),
		);
	}
}

export function darwinReplayResourceCapabilityReport(): ReplayResourceCapabilityReport {
	return lsofCapabilityReport("darwin_lsof_snapshot");
}

function runDarwinLsof(
	roots: readonly ReplayResourceProcessRoot[] = [],
	ports?: readonly number[],
): Promise<string> {
	if (process.platform !== "darwin") {
		return Promise.reject(
			new ReplayResourceObservationError("command_spawn_error"),
		);
	}
	const args = ["-nP", "-F0pcgRfatnT"];
	const processGroups = uniquePositiveIntegers(
		roots.map((root) => root.process_group_id),
	);
	const rootPids = uniquePositiveIntegers(
		roots
			.filter((root) => root.process_group_id === null)
			.map((root) => root.pid),
	);
	if (processGroups.length > 0) args.push(`-g${processGroups.join(",")}`);
	if (rootPids.length > 0) args.push(`-p${rootPids.join(",")}`);
	// Release checks need every listener on these ports, not every open host file.
	// Do not filter by PID: an unrelated process can retain an owned port.
	if (ports) args.push("-a", `-iTCP:${ports.join(",")}`, "-sTCP:LISTEN");
	const scoped = roots.length > 0 || ports !== undefined;
	return runLsofCommand(LSOF_PATH, args, scoped);
}

function uniquePositiveIntegers(
	values: readonly (number | null)[],
): number[] {
	return [
		...new Set(
			values.filter(
				(value): value is number =>
					value !== null && Number.isSafeInteger(value) && value > 0,
			),
		),
	].sort((left, right) => left - right);
}
