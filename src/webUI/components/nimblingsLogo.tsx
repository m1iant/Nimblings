const logoUrl = new URL("../assets/nimblingAvatars/brand/nimblings-128.png", import.meta.url).href;

export function NimblingsLogo({ size = 40 }: { size?: number }) {
	return <img className="nimblings-logo" src={logoUrl} width={size} height={size} alt="" draggable={false} />;
}

export function WorkspaceBrand({ title }: { title: string }) {
	return <div className="workspace-brand">
		<NimblingsLogo />
		<div>
			<div className="eyebrow">Nimblings</div>
			<div className="session-title">{title}</div>
		</div>
	</div>;
}
