/** The HTTP status of a read route, from the `status` its body carries. */
const READ_ROUTE_HTTP_STATUS = {
	ok: 200,
	not_found: 404,
	invalid_request: 400,
	stored_fact_error: 500,
} as const;

export type ReadRouteStatus = keyof typeof READ_ROUTE_HTTP_STATUS;

export function readRouteHttpStatus<S extends ReadRouteStatus>(
	status: S,
): (typeof READ_ROUTE_HTTP_STATUS)[S] {
	return READ_ROUTE_HTTP_STATUS[status];
}
