import { describe, expect, it } from "vitest";
import { bookExcerpt, buildAuditSeeds, validateSeeds, type RetailRow } from "../../../../tooling/replay/openData/seeds";
import { parseCsv, writeCsv } from "../../../../tooling/replay/openData/csv";

const book={id:1,title:'Example',author:'A. Writer',opening:'Alice walked beside the river.'};
const raw=(body:string)=>`Title: Example\nAuthor: A. Writer\nRelease date: January 1 [eBook #1]\n*** START OF THE PROJECT GUTENBERG EBOOK EXAMPLE ***\nPreface, not the story.\n\n${body}\n*** END OF THE PROJECT GUTENBERG EBOOK EXAMPLE ***\nLicense. Gutenberg.\n`;
function retail(): RetailRow[]{
 const rows:RetailRow[]=[];
 for(let i=0;i<69;i++)rows.push({InvoiceNo:'1',StockCode:String(10000+i),Description:i<2?'':`CUP ${i}`,Quantity:'1',UnitPrice:i<2?'0':'1.25',Country:'France'});
 rows.push({InvoiceNo:'C2',StockCode:'D',Description:'Discount',Quantity:'-2',UnitPrice:'1',Country:'Germany'});
 for(let i=0;i<3;i++)rows.push({InvoiceNo:'2',StockCode:String(10000+i),Description:' CUP ',Quantity:'2',UnitPrice:'2.50',Country:'France'});
 return rows;
}

describe('open data generation without network',()=>{
 it('roundtrips commas, quotes, empty fields and embedded line endings without trimming values',()=>{
  const csv=writeCsv(['code','text'],[['001',' a,"b"\nc '],['002','']]);
  expect(parseCsv(csv)).toEqual([{code:'001',text:' a,"b"\nc '},{code:'002',text:''}]);
  expect(()=>parseCsv('a,b\n"unfinished')).toThrow();
 });
 it('starts at verified Chapter 1 body and ends at the nearest paragraph boundary',()=>{
  const body=book.opening+'\n\n'+('A paragraph with words. '.repeat(220)).trim()+'\n\n'+('More words. '.repeat(150)).trim();
  const excerpt=bookExcerpt(raw(body),book);
  expect(excerpt.text.startsWith(book.opening)).toBe(true);
  expect(excerpt.text).not.toMatch(/Gutenberg|Preface|License/);
  expect(excerpt.text.trim()).toBe(body.slice(0,excerpt.characters).trim());
  expect(excerpt.characters).toBeGreaterThan(5000);
  expect(excerpt.characters).toBeLessThan(7000);
  expect(body.slice(excerpt.characters).startsWith('\n\n')).toBe(true);
 });
 it.each(['id','title','author','start','end','chapter','brand'] as const)('fails closed on malformed or misidentified text: %s',change=>{
  let text=raw(book.opening+'\n\n'+('Actual text. '.repeat(600)));
  if(change==='id')text=text.replace('#1','#2');
  if(change==='title')text=text.replace('Title: Example','Title: Different');
  if(change==='author')text=text.replace('Author: A. Writer','Author: Another');
  if(change==='start')text=text.replace('*** START OF','START OF');
  if(change==='end')text=text.replace('*** END OF','END OF');
  if(change==='chapter')text=text.replace(book.opening,'Different opening');
  if(change==='brand')text=text.replace(book.opening,book.opening+' Gutenberg');
  expect(()=>bookExcerpt(text,book)).toThrow();
 });
 it('keeps source price strings and descriptions and aggregates signed cancellations by country without customers',()=>{
  const seeds=buildAuditSeeds(retail(),retail().map(r=>r.StockCode),'2026-11-20');
  const files=Object.fromEntries(seeds.map(f=>[f.relative_path,f.content]));
  expect(files['data/catalog.csv']).toContain('10000,2.50');
  expect(parseCsv(files['data/descriptions.csv']!)).toContainEqual({stock_code:'10000',description:' CUP '});
  expect(parseCsv(files['data/movements.csv']!)).toContainEqual({stock_code:'D',country:'Germany',sold:'0',returned:'2'});
  expect(JSON.stringify(seeds)).not.toContain('CustomerID');
  expect(files['data/SOURCE.md']).toMatch(/Chen.*2015/);
  expect(()=>validateSeeds('audit',seeds,{workspace:{seed_files:seeds}})).not.toThrow();
 });
 it('documents independently reproducible product filter counts',()=>{
  const seeds=buildAuditSeeds(retail(),retail().map(r=>r.StockCode),'2026-11-20');
  expect(seeds.find(f=>f.relative_path==='data/SOURCE.md')!.content).toContain('All products: 70; With issues only: 4; clean: 66.');
 });
 it('rejects all-flagged selections despite satisfying every natural minimum',()=>{
  const rows=retail();
  for(let i=3;i<69;i++)rows.push({InvoiceNo:'3',StockCode:String(10000+i),Description:`CUP ${i}`,Quantity:'1',UnitPrice:'2.50',Country:'France'});
  const seeds=buildAuditSeeds(rows,rows.map(r=>r.StockCode),'2026-11-20');
  expect(()=>validateSeeds('audit',seeds,{workspace:{seed_files:seeds}})).toThrow(/clean|flagged/);
 });
 it.each(['count','duplicate','zero','non-product','negative','missing','multiple'] as const)('enforces each natural issue minimum: %s',change=>{
  let rows=retail();
  if(change==='count')rows=rows.filter(r=>r.StockCode!=='10068');
  if(change==='duplicate')rows=rows.filter(r=>r.InvoiceNo!=='2');
  if(change==='zero')rows=rows.map(r=>({...r,UnitPrice:'1'}));
  if(change==='non-product')rows=rows.map(r=>({...r,StockCode:r.StockCode==='D'?'99999':r.StockCode}));
  if(change==='negative')rows=rows.map(r=>({...r,Quantity:'0'}));
  if(change==='missing')rows=rows.map(r=>({...r,Description:r.Description||'present'}));
  if(change==='multiple')rows=rows.map(r=>({...r,Description:r.StockCode==='10000'||r.StockCode==='10001'?'':'one'}));
  const seeds=buildAuditSeeds(rows,rows.map(r=>r.StockCode),'2026-11-20');
  expect(()=>validateSeeds('audit',seeds,{workspace:{seed_files:seeds}})).toThrow();
 });
 it.each(['seed size','scenario size','brand','attribution','selected codes'] as const)('enforces delivery hard gates: %s',change=>{
  const seeds=buildAuditSeeds(retail(),retail().map(r=>r.StockCode),'2026-11-20');
  const source=seeds.find(f=>f.relative_path==='data/SOURCE.md')!;
  let scenario:unknown={workspace:{seed_files:seeds}};
  if(change==='seed size')seeds.push({relative_path:'data/large.txt',content:'x'.repeat(65537)});
  if(change==='scenario size')scenario={large:'x'.repeat(262145)};
  if(change==='brand')seeds.push({relative_path:'data/book.txt',content:'Gutenberg'});
  if(change==='attribution')source.content=source.content.replace('CC BY 4.0','unlicensed');
  if(change==='selected codes')source.content=source.content.replace('10000','omitted');
  expect(()=>validateSeeds('audit',seeds,scenario)).toThrow();
 });
});
