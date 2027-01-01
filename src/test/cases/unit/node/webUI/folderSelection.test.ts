import { expect, it } from "vitest";
import { droppedSources, selectedFolders } from "../../../../../webUI/files/folderSelection";

function dir(name: string, ...pages: unknown[][]) {
	return { name, isDirectory: true, createReader: () => ({ readEntries: (resolve: (entries: unknown[]) => void) => resolve(pages.shift() ?? []) }) };
}
function entry(name: string) {
	return { name, isFile: true, file: (resolve: (file: File) => void) => resolve(new File(["a"], name)) };
}
it("captures mixed drops synchronously, reads every page and preserves empty directories", async () => {
	const root = dir("repo", Array.from({ length:100 }, (_,i) => entry(String(i))),
		[dir(".git"),dir("node_modules"),dir(".Nimblings"),entry(".."),entry(".env")]);
	const items = [{ kind:"file", webkitGetAsEntry: () => root }, { kind:"file", getAsFile: () => new File([],"plain") }];
	const pending = droppedSources({ items } as unknown as DataTransfer);
	items.length = 0;
	const { sources, skippedCount } = await pending;
	expect(sources[1]).toMatchObject({kind:"file", file:{name:"plain"}});
	expect(skippedCount).toBe(2);
	if (sources[0]?.kind !== "directory") throw new Error();
	expect(sources[0].entries).toHaveLength(104);
	expect(sources[0].entries.map(e=>e.path)).toEqual(expect.arrayContaining(["repo/.git/","repo/node_modules/","repo/.env"]));
});
it("groups webkitdirectory paths without duplicating parents", () => {
	const files = ["x/a/b","x/a/c","x/.nimblings/secret","x/../bad","y/z"].map(path =>
		Object.defineProperty(new File([], path.split("/").at(-1)!), "webkitRelativePath", { value:path }));
	const result = selectedFolders(files);
	expect(result.skippedCount).toBe(2);
	expect(result.sources).toHaveLength(2);
	expect(result.sources[0]).toMatchObject({ name:"x", entries:[{path:"x/"},{path:"x/a/"},{path:"x/a/b"},{path:"x/a/c"}] });
});

it("stops at depth and ZIP byte limits and reports fully excluded input", () => {
	const file = (path:string,size=0) => Object.defineProperties(new File([],"a"),{webkitRelativePath:{value:path},size:{value:size}});
	expect(selectedFolders([file("root/.nimblings/a")])).toEqual({sources:[],skippedCount:1});
	expect(() => selectedFolders([file("x/".repeat(128)+"a")])).toThrow("limits");
	expect(() => selectedFolders([file("root/a",2**31 - 1)])).toThrow("limits");
});
