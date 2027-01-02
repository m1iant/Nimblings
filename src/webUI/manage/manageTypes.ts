export type GlobalWorkspaceReport = {
	nimblings_home: string;
	total_bytes: number;
	free_disk_bytes: number | null;
	scratch_dir: { path: string; total_bytes: number };
	workspaces: {
		workspace_id: string;
		project_root: string | null;
		project_exists: boolean;
		indexed: boolean;
		has_data_dir: boolean;
		has_credentials: boolean;
		total_bytes: number;
		artifact_bytes: number;
		session_count: number;
		unopenable_session_count: number;
		active_lock: boolean;
		sessions: {
			session_id: string;
			title: string;
			total_bytes: number;
			active_lock: boolean;
			openable: boolean;
			schema_error: string | null;
		}[];
	}[];
};

export type ArtifactTarget = { session_id: string; artifact_id: string };
export type WorkspaceStorageItem = ArtifactTarget & {
	filename: string;
	session_title: string;
	size_bytes: number;
	in_use: boolean;
	in_use_reason?: string;
};
export type WorkspaceStorage = { items: WorkspaceStorageItem[] };
