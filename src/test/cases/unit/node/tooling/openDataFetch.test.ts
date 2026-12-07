import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { downloadSources } from "../../../../tooling/replay/openData/fetch";
import { BOOKS } from "../../../../tooling/replay/openData/books";

describe("public open-data downloads (offline transport)",()=>{
 it("fetches exactly the official dataset and ten verified book IDs, preserving bytes",async()=>{
  const root=mkdtempSync(join(tmpdir(),"nimblings-open-data-fetch-"));
  const urls:string[]=[];
  try{
   await downloadSources(root,(async(url,options)=>{
			expect(options ?? {}).not.toHaveProperty("headers");expect(options ?? {}).not.toHaveProperty("body");
    urls.push(String(url));return new Response(new Uint8Array([0,13,10,255]));
   }));
   expect(urls).toHaveLength(11);
   expect(urls[0]).toBe("https://archive.ics.uci.edu/static/public/352/online+retail.zip");
   for(const book of BOOKS)expect(urls).toContain(`https://gutenberg.pglaf.org/cache/epub/${book.id}/pg${book.id}.txt`);
   expect([...readFileSync(join(root,"pg1342.txt"))]).toEqual([0,13,10,255]);
  }finally{rmSync(root,{recursive:true,force:true});}
 });
 it("rejects maintenance/error responses instead of saving them as source data",async()=>{
  const root=mkdtempSync(join(tmpdir(),"nimblings-open-data-failure-"));
  try{
   await expect(downloadSources(root,async()=>new Response("maintenance",{status:503}))).rejects.toThrow("503");
   expect(readdirSync(root)).toEqual([]);
  }finally{rmSync(root,{recursive:true,force:true});}
 });
});
