function GenericBody(props: { title: string; summary: string }) {
	return (
		<div className="page-stack">
			<header className="page-header">
				<h2>{props.title}</h2>
			</header>
			<p className="muted">{props.summary}</p>
		</div>
	);
}

function Detail(props: { label: string; value?: string | number }) {
	if (props.value === undefined || props.value === "") return null;
	return (
		<div className="detail-item">
			<span>{props.label}</span>
			<strong>{props.value}</strong>
		</div>
	);
}

export {
	Detail,
	GenericBody,
};
