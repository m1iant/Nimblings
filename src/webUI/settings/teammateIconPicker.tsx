import { useId } from "react";
import { TEAMMATE_ICONS, TEAMMATE_ICON_MEANINGS } from "../../teammateIcons";
import { AvatarImage } from "../identityAvatar";
import "./teammate-icon-picker.css";

export function TeammateIconPicker(props: { value: string; disabled?: boolean; onChange: (icon: string) => void }) {
	const group = useId();
	const selected = TEAMMATE_ICONS.find(icon => icon.id === props.value);
	return <fieldset className="teammate-icon-picker" disabled={props.disabled}>
		<legend>Avatar</legend>
		<details>
			<summary>
				{selected ? <AvatarImage id={selected.id} /> : null}
				<span>{selected?.label ?? "Assign automatically"}</span>
				<span className="muted">Change avatar</span>
			</summary>
			<div className="teammate-icon-options">
				<label className="teammate-icon-option" data-selected={!props.value}>
					<input type="radio" name={group} value="" checked={!props.value} onChange={() => props.onChange("")} />
					<span>Automatic</span>
				</label>
				{TEAMMATE_ICON_MEANINGS.map(meaning => <fieldset key={meaning.id} className="teammate-icon-group">
					<legend>{meaning.label}</legend>
					{TEAMMATE_ICONS.filter(icon => icon.meaning === meaning.id).map(icon =>
						<label key={icon.id} className="teammate-icon-option" data-selected={props.value === icon.id} title={meaning.description}>
							<input type="radio" name={group} value={icon.id} checked={props.value === icon.id} onChange={() => props.onChange(icon.id)} />
							<AvatarImage id={icon.id} /><span>{icon.label}</span>
						</label>)}
				</fieldset>)}
			</div>
		</details>
		<p className="muted">Automatic prefers common, unused avatars.</p>
	</fieldset>;
}
