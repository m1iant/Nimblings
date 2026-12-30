import { ChevronDown, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import "./model-controls.css";

type MenuPosition = {
	left: number;
	width: number;
	top?: number;
	bottom?: number;
	maxHeight: number;
};

export type ModelAliasOption = {
	name: string;
	provider_id: string;
	model_id: string;
};

function matchesMultiToken(target: string, query: string): boolean {
	const tokens = query
		.toLowerCase()
		.split(/\s+/)
		.map((t) => (t.startsWith("@") ? t.slice(1) : t))
		.filter(Boolean);
	if (!tokens.length) return true;
	const lower = target.toLowerCase();
	return tokens.every((tok) => lower.includes(tok));
}

/**
 * Single-box searchable Combobox:
 * - Typing filters options with multi-token fuzzy matching WITHOUT mutating the saved value.
 * - Clicking an option, pressing Enter, or clicking "Use custom model" commits the change.
 * - Clicking outside or pressing Escape restores the current committed value.
 */
export function ModelSelector(props: {
	id: string;
	label: string;
	value: string;
	options: readonly { value: string; label: string }[];
	aliases?: readonly ModelAliasOption[];
	onChange: (value: string) => void;
	onSelectAlias?: (alias: ModelAliasOption) => void;
	onPresetChange?: (value: string) => void;
	onCustomStart?: () => void;
	onInherit?: () => void;
	resetCustom?: boolean;
	disabled?: boolean;
	describedBy?: string;
	emptyValue?: string;
	emptyLabel?: string;
	placeholder?: string;
}) {
	const [open, setOpen] = useState(false);
	const [searchText, setSearchText] = useState("");
	const [activeIndex, setActiveIndex] = useState(0);
	const [menuPos, setMenuPos] = useState<MenuPosition | null>(null);
	const containerRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!open) return;
		const onDocMouseDown = (event: MouseEvent) => {
			const target = event.target as Node | null;
			if (
				target &&
				!containerRef.current?.contains(target) &&
				!menuRef.current?.contains(target)
			) {
				setOpen(false);
				setSearchText("");
			}
		};
		document.addEventListener("mousedown", onDocMouseDown);
		return () => document.removeEventListener("mousedown", onDocMouseDown);
	}, [open]);

	useLayoutEffect(() => {
		if (!open || props.disabled) {
			setMenuPos(null);
			return;
		}
		const updatePosition = () => {
			const anchor = containerRef.current?.getBoundingClientRect();
			if (!anchor) return;
			const viewportPadding = 8;
			const gap = 5;
			const maxMenuHeight = 290;
			const width = Math.min(
				Math.max(anchor.width, 220),
				window.innerWidth - viewportPadding * 2,
			);
			const left = Math.max(
				viewportPadding,
				Math.min(anchor.left, window.innerWidth - width - viewportPadding),
			);
			const spaceBelow = window.innerHeight - anchor.bottom - gap - viewportPadding;
			const spaceAbove = anchor.top - gap - viewportPadding;
			if (spaceBelow >= 180 || spaceBelow >= spaceAbove) {
				setMenuPos({
					left,
					width,
					top: anchor.bottom + gap,
					maxHeight: Math.min(maxMenuHeight, Math.max(120, spaceBelow)),
				});
			} else {
				setMenuPos({
					left,
					width,
					bottom: window.innerHeight - anchor.top + gap,
					maxHeight: Math.min(maxMenuHeight, Math.max(120, spaceAbove)),
				});
			}
		};
		updatePosition();
		const onScroll = (event: Event) => {
			if (
				menuRef.current &&
				event.target instanceof Node &&
				menuRef.current.contains(event.target)
			) {
				return;
			}
			updatePosition();
		};
		window.addEventListener("resize", updatePosition);
		window.addEventListener("scroll", onScroll, true);
		return () => {
			window.removeEventListener("resize", updatePosition);
			window.removeEventListener("scroll", onScroll, true);
		};
	}, [open, props.disabled]);

	const emptyValue = props.emptyValue ?? "";
	const committedDisplay = props.value === emptyValue ? "" : props.value;
	const displayValue = open ? searchText : committedDisplay;
	const query = searchText.trim();

	const aliasItems = (props.aliases ?? [])
		.filter((alias) =>
			!query
				? true
				: matchesMultiToken(`${alias.name} ${alias.provider_id} ${alias.model_id}`, query),
		)
		.map((alias) => ({
			kind: "alias" as const,
			key: `alias:${alias.name}`,
			alias,
		}));

	const modelItems = props.options
		.filter((opt) =>
			!query ? true : matchesMultiToken(`${opt.label} ${opt.value}`, query),
		)
		.slice(0, 120)
		.map((opt) => ({
			kind: "model" as const,
			key: `model:${opt.value}`,
			option: opt,
		}));

	const exactMatchExists =
		!query ||
		aliasItems.some((a) => a.alias.name.toLowerCase() === query.toLowerCase()) ||
		modelItems.some((m) => m.option.value.toLowerCase() === query.toLowerCase());

	const customItems =
		query && !exactMatchExists
			? [{ kind: "custom" as const, key: `custom:${query}`, value: query }]
			: [];

	type ComboboxItem =
		| (typeof aliasItems)[number]
		| (typeof modelItems)[number]
		| (typeof customItems)[number];
	const allItems: ComboboxItem[] = [...aliasItems, ...modelItems, ...customItems];

	function commitItem(item: ComboboxItem) {
		setOpen(false);
		setSearchText("");
		inputRef.current?.blur();
		if (item.kind === "alias") {
			if (props.onSelectAlias) {
				props.onSelectAlias(item.alias);
			} else {
				(props.onPresetChange ?? props.onChange)(item.alias.model_id);
			}
		} else if (item.kind === "model") {
			(props.onPresetChange ?? props.onChange)(item.option.value);
		} else {
			props.onChange(item.value);
		}
	}

	return (
		<div className="model-combobox" ref={containerRef}>
			<div className="model-combobox-input-wrap">
				<input
					ref={inputRef}
					id={props.id}
					type="text"
					role="combobox"
					aria-expanded={open}
					aria-autocomplete="list"
					aria-label={props.label}
					aria-describedby={props.describedBy}
					value={displayValue}
					placeholder={
						open
							? committedDisplay
								? `Current: ${committedDisplay} — type to filter…`
								: (props.placeholder ?? props.emptyLabel ?? "Type keywords to filter (e.g. gem pro, gpt 6.2)…")
							: (props.emptyLabel ?? props.placeholder ?? "Click to search or pick a model…")
					}
					autoComplete="off"
					spellCheck={false}
					disabled={props.disabled}
					onFocus={() => {
						setOpen(true);
						setSearchText("");
						setActiveIndex(0);
					}}
					onClick={() => {
						if (!open) {
							setOpen(true);
							setSearchText("");
							setActiveIndex(0);
						}
					}}
					onChange={(event) => {
						setSearchText(event.target.value);
						setOpen(true);
						setActiveIndex(0);
					}}
					onKeyDown={(event) => {
						if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
							setOpen(true);
							return;
						}
						if (event.key === "Escape") {
							if (open) {
								event.preventDefault();
								event.stopPropagation();
								setOpen(false);
								setSearchText("");
							}
							return;
						}
						if (event.key === "ArrowDown") {
							event.preventDefault();
							setActiveIndex((prev) =>
								Math.min(prev + 1, Math.max(0, allItems.length - 1)),
							);
						} else if (event.key === "ArrowUp") {
							event.preventDefault();
							setActiveIndex((prev) => Math.max(prev - 1, 0));
						} else if (event.key === "Enter" && open && allItems[activeIndex]) {
							event.preventDefault();
							event.stopPropagation();
							commitItem(allItems[activeIndex]!);
						}
					}}
				/>
				{open && searchText ? (
					<button
						type="button"
						className="model-combobox-clear"
						tabIndex={-1}
						aria-label={`Clear ${props.label} search`}
						onMouseDown={(event) => {
							event.preventDefault();
							setSearchText("");
							setActiveIndex(0);
							inputRef.current?.focus();
						}}
					>
						<X size={13} />
					</button>
				) : null}
				<button
					type="button"
					className="model-combobox-toggle"
					tabIndex={-1}
					aria-label={`Toggle ${props.label} list`}
					disabled={props.disabled}
					onMouseDown={(event) => {
						event.preventDefault();
						if (open) {
							setOpen(false);
							setSearchText("");
						} else {
							setOpen(true);
							setSearchText("");
							setActiveIndex(0);
							inputRef.current?.focus();
						}
					}}
				>
					<ChevronDown size={15} />
				</button>
			</div>
			{open && !props.disabled && typeof document !== "undefined"
				? createPortal(
						<div
							ref={menuRef}
							className="model-combobox-menu"
							role="listbox"
							data-model-combobox-menu="true"
							style={
								menuPos
									? {
											left: menuPos.left,
											width: menuPos.width,
											top: menuPos.top,
											bottom: menuPos.bottom,
											maxHeight: menuPos.maxHeight,
										}
									: { visibility: "hidden" }
							}
						>
							{aliasItems.length > 0 ? (
								<div className="model-combobox-group-label">Aliases</div>
							) : null}
							{aliasItems.map((item, idx) => (
								<button
									type="button"
									role="option"
									aria-selected={idx === activeIndex}
									key={item.key}
									className={`model-combobox-option${idx === activeIndex ? " is-active" : ""}`}
									onMouseDown={(event) => {
										event.preventDefault();
										commitItem(item);
									}}
									onMouseEnter={() => setActiveIndex(idx)}
								>
									<span className="model-combobox-alias-tag">@{item.alias.name}</span>
									<span className="model-combobox-option-sub">
										{item.alias.provider_id} / {item.alias.model_id}
									</span>
								</button>
							))}
							{modelItems.length > 0 && aliasItems.length > 0 ? (
								<div className="model-combobox-group-label">Models</div>
							) : null}
							{modelItems.map((item, mIdx) => {
								const idx = aliasItems.length + mIdx;
								return (
									<button
										type="button"
										role="option"
										aria-selected={idx === activeIndex}
										key={item.key}
										className={`model-combobox-option${idx === activeIndex ? " is-active" : ""}${item.option.value === props.value ? " is-selected" : ""}`}
										onMouseDown={(event) => {
											event.preventDefault();
											commitItem(item);
										}}
										onMouseEnter={() => setActiveIndex(idx)}
									>
										<span>{item.option.label}</span>
										{item.option.label !== item.option.value ? (
											<span className="model-combobox-option-sub">{item.option.value}</span>
										) : null}
									</button>
								);
							})}
							{customItems.map((item, cIdx) => {
								const idx = aliasItems.length + modelItems.length + cIdx;
								return (
									<button
										type="button"
										role="option"
										aria-selected={idx === activeIndex}
										key={item.key}
										className={`model-combobox-option${idx === activeIndex ? " is-active" : ""}`}
										onMouseDown={(event) => {
											event.preventDefault();
											commitItem(item);
										}}
										onMouseEnter={() => setActiveIndex(idx)}
									>
										<span>Use custom model: <strong>{item.value}</strong></span>
									</button>
								);
							})}
							{allItems.length === 0 ? (
								<div className="model-combobox-empty">No models available</div>
							) : null}
						</div>,
						document.body,
					)
				: null}
		</div>
	);
}
