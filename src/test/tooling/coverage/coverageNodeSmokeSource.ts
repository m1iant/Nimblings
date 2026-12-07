export function doubleForCoverageSmoke(value: number): number {
	return value * 2;
}

export function unexecutedCoverageSmokeBranch(value: boolean): string {
	return value ? "covered" : "uncovered";
}
