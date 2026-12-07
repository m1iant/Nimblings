import { useEffect, useState } from "react";
import "./model-controls.css";

/** Native keyboard-accessible presets, with an explicit custom-ID editor. */
export function ModelSelector(props: {
	id: string;
	label: string;
	value: string;
	options: readonly { value: string; label: string }[];
	onChange: (value: string) => void;
	onPresetChange?: (value: string) => void;
	onCustomStart?: () => void;
	onInherit?: () => void;
	resetCustom?: boolean;
	disabled?: boolean;
	describedBy?: string;
	emptyValue?: string;
	emptyLabel?: string;
}) {
	const [custom, setCustom] = useState(false);
	useEffect(() => {
		if (props.resetCustom) setCustom(false);
	}, [props.resetCustom]);
	const emptyValue = props.emptyValue ?? "";
	const isCustom =
		custom ||
		(props.value !== emptyValue &&
			!props.options.some((option) => option.value === props.value));
	return (
		<div className="model-selector">
			<select
				id={props.id}
				aria-label={props.label}
				aria-describedby={props.describedBy}
				value={isCustom ? "__custom_model__" : props.value}
				disabled={props.disabled}
				onChange={(event) => {
					const value = event.target.value;
					setCustom(value === "__custom_model__");
					if (value === "__custom_model__") props.onCustomStart?.();
					else if (value === emptyValue && props.onInherit) props.onInherit();
					else (props.onPresetChange ?? props.onChange)(value);
				}}
			>
				<option value={emptyValue}>
					{props.emptyLabel ?? "Use inherited model"}
				</option>
				{props.options.map((option) => (
					<option key={option.value} value={option.value}>
						{option.label}
					</option>
				))}
				<option value="__custom_model__">Custom model…</option>
			</select>
			{isCustom ? (
				<input
					type="text"
					aria-label={`${props.label} custom ID`}
					aria-describedby={props.describedBy}
					value={props.value === emptyValue ? "" : props.value}
					onChange={(event) => props.onChange(event.target.value)}
					placeholder="Enter model ID"
					autoComplete="off"
					spellCheck={false}
					disabled={props.disabled}
				/>
			) : null}
		</div>
	);
}
