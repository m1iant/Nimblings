/** One production package: a directory under src/ and the files other packages may import. */
export type SourcePackage = {
	/** Directory relative to src/, "/"-separated. */
	dir: string;
	/** Files other packages may import, relative to dir and without extension. "index" also admits the directory itself. */
	entry_points: string[];
	/** Packages (by dir) this package may import. Absent: no limit; []: no other package. */
	may_import?: string[];
	/**
	 * Direction between subdirectories (relative to dir) inside this package.
	 * A directory may import directories in later groups; importing a directory
	 * in the same group or an earlier group is a violation. Files outside every
	 * listed directory are not checked. Absent: not checked.
	 */
	internal_layers?: string[][];
};

const INDEX_ONLY = ["index"];

/** The production packages the import-boundary and dependency-cycle scans check. */
export const SOURCE_PACKAGES: readonly SourcePackage[] = [
	{ dir: "abilityPolicy", entry_points: INDEX_ONLY },
	{ dir: "server", entry_points: INDEX_ONLY },
	{ dir: "teammateIcons", entry_points: INDEX_ONLY },
	{ dir: "config", entry_points: INDEX_ONLY },
	{ dir: "turnLoop", entry_points: INDEX_ONLY },
	{ dir: "core", entry_points: INDEX_ONLY },
	{ dir: "execution", entry_points: INDEX_ONLY },
	{ dir: "graph", entry_points: INDEX_ONLY },
	{ dir: "graphTemplates", entry_points: INDEX_ONLY },
	{ dir: "graphCanvas", entry_points: ["index", "focus", "nodePresentation"] },
	{ dir: "guards", entry_points: INDEX_ONLY },
	{ dir: "introspection", entry_points: INDEX_ONLY },
	{ dir: "launcher", entry_points: INDEX_ONLY },
	{ dir: "modelContext", entry_points: INDEX_ONLY },
	{ dir: "mcp", entry_points: INDEX_ONLY },
	{ dir: "model", entry_points: INDEX_ONLY },
	{ dir: "prompts", entry_points: INDEX_ONLY },
	{ dir: "codexAccount", entry_points: INDEX_ONLY },
	{ dir: "skills", entry_points: INDEX_ONLY },
	{ dir: "storage", entry_points: INDEX_ONLY },
	{ dir: "tools", entry_points: INDEX_ONLY },
	{ dir: "typescriptExecution", entry_points: INDEX_ONLY },
	{ dir: "webUI", entry_points: INDEX_ONLY },
];
