import type { DropdownOmission, ToolDropdownBudget } from "./toolDropdownBudget";
import { Detail } from "../components/detailItem";
import { takeDropdownField } from "./operationDropdownFacts";
import type { ReactNode } from "react";

export function DetailLimitNote(props: {
	label: string;
	characters?: number;
	records?: number;
}) {
	const facts = [
		props.records
			? `${props.records} record${props.records === 1 ? "" : "s"} omitted`
			: undefined,
		props.characters
			? `${props.characters} character${props.characters === 1 ? "" : "s"} omitted`
			: undefined,
	].filter((fact): fact is string => Boolean(fact));
	return (
		<p className="muted materialization-omission-note" role="status">
			{props.label} ·{" "}
			{facts.length ? facts.join(" · ") : "authorized detail limit"}.
		</p>
	);
}

export function DetailSection(props: {
	title?: string;
	tone?: "danger";
	flat?: boolean;
	children: ReactNode;
}) {
	if (props.flat) return (
		<section className={`tool-detail-section${props.tone ? " tool-detail-alert" : ""}`} role={props.tone === "danger" ? "alert" : undefined}>
			{props.title ? <h3 className="tool-detail-caption">{props.title}</h3> : null}
			{props.children}
		</section>
	);
	return (
		<section
			className={`operation-detail-section${props.tone ? ` ${props.tone}` : ""}`}
			role={props.tone === "danger" ? "alert" : undefined}
		>
			<h3>{props.title}</h3>
			<div className="operation-detail-section-body">{props.children}</div>
		</section>
	);
}

export function DropdownOmissionNote(props: {
	omission?: DropdownOmission;
	toolTruncated?: boolean;
	pluralize?: boolean;
	statusRole?: boolean;
}) {
	const facts = [
		props.omission?.records
			? `${props.omission.records} record${props.pluralize !== false && props.omission.records === 1 ? "" : "s"} omitted`
			: undefined,
		props.omission?.lines
			? `${props.omission.lines} line${props.pluralize !== false && props.omission.lines === 1 ? "" : "s"} omitted`
			: undefined,
		props.omission?.characters
			? `${props.omission.characters} character${props.pluralize !== false && props.omission.characters === 1 ? "" : "s"} omitted`
			: undefined,
		props.toolTruncated ? "tool result truncated" : undefined,
	].filter((fact): fact is string => Boolean(fact));
	return facts.length > 0 ? (
		<p
			className="dropdown-omission-note"
			data-testid="dropdown-omission-note"
			role={props.statusRole === false ? undefined : "status"}
		>
			Dropdown preview bounded · {facts.join(" · ")}.
		</p>
	) : null;
}

export function FailureLimitNote(props: {
	error?: {
		message_omitted?: boolean;
		message_omitted_chars?: number;
	};
}) {
	return props.error?.message_omitted ? (
		<DetailLimitNote
			label="Failure text bounded"
			characters={props.error.message_omitted_chars}
		/>
	) : null;
}

export function dropdownDetail(
	budget: ToolDropdownBudget,
	label: string,
	value: string | number | undefined,
): ReactNode | null {
	if (value === undefined || value === "") return null;
	const selected = takeDropdownField(budget, { label, value });
	return selected ? (
		<Detail
			key={selected.label}
			label={selected.label}
			value={selected.value}
		/>
	) : null;
}
