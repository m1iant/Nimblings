import { READABLE_VALUE_MARKER_TEXT, type ReadableValueMarker } from "../../core";

/**
 * The empty string, null and an unset value, each in its own words and one
 * shared style, so none of them reads as ordinary text that says the same.
 */
export function ValueMarker(props: { marker: ReadableValueMarker }) {
	const label = props.marker === "empty" ? "Empty string" : props.marker === "null" ? "Null value" : "Not set";
	return <span className="value-marker" data-value-marker={props.marker} title={label}>{READABLE_VALUE_MARKER_TEXT[props.marker]}</span>;
}

/** Marks a value that is a string whose content is JSON, shown as that JSON. */
export function StringJsonBadge() {
	return <span className="value-string-json" title="This value is a string that holds JSON; shown as that JSON">string · JSON</span>;
}
