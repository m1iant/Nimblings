/** Whether an Operation is starting or running. */
export function isActiveOperationStatus(status: string | undefined): boolean {
	return status === "starting" || status === "running";
}
