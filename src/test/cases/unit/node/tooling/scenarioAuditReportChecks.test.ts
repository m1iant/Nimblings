import { describe, expect, it } from "vitest";
import { expectedAuditFromFiles } from "../../../../tooling/replay/commands/scenarioAuditReportChecks";

const input = {
 catalog: 'stock_code,unit_price\n10000,1.25\n10000,2.50\n10001,0\n10002,3\nD,-1\n',
 movements: 'stock_code,country,sold,returned\n10000,France,10,2\n10000,Germany,3,1\n10001,France,0,4\n10002,Japan,7,0\nD,Germany,0,1\n',
 descriptions: 'stock_code,description\n10000,"RED, CUP"\n10000,"red ""cup"""\n10001,\n10002,\nD,Discount\n',
 sampledCountries: ['France','Germany'],
};

describe("independent Online Retail release audit", () => {
 it("derives rows, issue ownership and source filters from quoted CSV, not generated results", () => {
  const expected=expectedAuditFromFiles(input);
  expect(expected.catalogRows).toBe(5);
  expect(expected.skuRows).toEqual(['10000','10001','10002','D']);
  expect(expected.issues).toEqual([
   {branch:'consistency',rule:'duplicate_sku',sku:'10000',source:'data/catalog.csv'},
   {branch:'consistency',rule:'bad_price',sku:'10001',source:'data/catalog.csv'},
   {branch:'consistency',rule:'bad_price',sku:'D',source:'data/catalog.csv'},
   {branch:'consistency',rule:'non_product_code',sku:'D',source:'data/catalog.csv'},
   {branch:'inventory',rule:'negative_net',sku:'10001',source:'data/movements.csv'},
   {branch:'inventory',rule:'negative_net',sku:'D',source:'data/movements.csv'},
   {branch:'sampling',rule:'multiple_descriptions',sku:'10000',source:'data/descriptions.csv'},
   {branch:'sampling',rule:'missing_description',sku:'10001',source:'data/descriptions.csv'},
  ]);
  expect(expected.issuesBySource).toEqual({'data/catalog.csv':4,'data/movements.csv':2,'data/descriptions.csv':2});
 });
 it("totals every country once per movement, without multiplying quantities by duplicate prices", () => {
  expect(expectedAuditFromFiles(input).countries).toEqual([
   {country:'France',sold:10,returned:6,net:4},
   {country:'Germany',sold:3,returned:2,net:1},
   {country:'Japan',sold:7,returned:0,net:7},
  ]);
  expect(expectedAuditFromFiles({...input,movements:input.movements.replace('France,10,2','France,11,2')}).countries[0]!.net).toBe(5);
 });
 it.each([
  ['duplicate_sku','catalog', '10000,2.50\n',''],
  ['bad_price','catalog','10001,0','10001,1'],
  ['non_product_code','all','D,','99999,'],
  ['negative_net','movements','10001,France,0,4','10001,France,5,4'],
  ['multiple_descriptions','descriptions','10000,"red ""cup"""\n',''],
  ['missing_description','descriptions','10001,\n','10001,COMPLETE\n'],
 ] as const)("accepts the natural %s issue and rejects its repaired counterexample",(rule,file,before,after)=>{
  const sku=rule==='non_product_code'?'D':rule==='duplicate_sku'||rule==='multiple_descriptions'?'10000':'10001';
  expect(expectedAuditFromFiles(input).issues.some(i=>i.rule===rule&&i.sku===sku)).toBe(true);
  const changed={...input};
  for(const key of ['catalog','movements','descriptions'] as const)if(file==='all'||file===key)changed[key]=changed[key].replace(before,after);
  expect(expectedAuditFromFiles(changed).issues.some(i=>i.rule===rule&&i.sku===sku)).toBe(false);
 });
 it("uses only the human-confirmed countries for description sampling",()=>{
  const expected=expectedAuditFromFiles({...input,sampledCountries:['Japan']});
  expect(expected.issues.filter(i=>i.branch==='sampling').map(i=>i.sku)).toEqual(['10002']);
  expect(expectedAuditFromFiles({...input,sampledCountries:[]}).issues.some(i=>i.branch==='sampling')).toBe(false);
 });
 it("does not flag identical repeated descriptions as different spellings",()=>{
  const changed={...input,descriptions:input.descriptions.replace('10000,"red ""cup"""','10000,"RED, CUP"')};
  expect(expectedAuditFromFiles(changed).issues.some(i=>i.rule==='multiple_descriptions')).toBe(false);
 });
});

// Pending tool2: these are offline counterexamples; the new story has not been executed.
import { evaluateAuditBusyTeammate } from "../../../../tooling/replay/commands/scenarioAuditReportChecks";
import { busyTeammateFacts, busyCounterexamples } from "../../../../support/replay/engine/busyTeammateFacts.support";

describe("audit busy Teammate preparation", () => {
 it.each([78, 85])("allows the stop-request notice before host confirmation %s", terminal => {
  const f = busyTeammateFacts("audit"); f.command.terminal_seq = terminal;
  expect(evaluateAuditBusyTeammate(f)).toEqual([]);
 });
 it.each(["system", "user_input"] as const)("accepts one genuine notice carried as %s", carrier => {
  const f = busyTeammateFacts("audit"); f.notices[0]!.carrier = carrier;
  expect(evaluateAuditBusyTeammate(f)).toEqual([]);
 });
 it.each(busyCounterexamples)("rejects missing or contradictory %s evidence (%#)", (key, mutate) => {
  const f = busyTeammateFacts("audit"); mutate(f);
  expect(evaluateAuditBusyTeammate(f)).toContain(key);
 });
});
