import assert from "node:assert/strict";
import test from "node:test";
import { Diagnostics, diagnostics, DIAGNOSTIC_KEY, RESET_KEY, period, summarize } from "./diagnostics.ts";
import { STATIONS } from "./stations.ts";
import { sample, type Report } from "./eta-log.ts";
import { sourceView, type Snapshot } from "./eta-board.ts";
import { Monitor } from "./monitor.ts";
const now = Date.parse("2026-12-30T08:15:00+08:00");
const source = STATIONS[1].routes[0];
const forecast = (offset: number, remark = ""): Snapshot => ({
  via:"proxy", receivedAt:now - 60_000, entries:[{
    co:"CTB",dir:"O",route:"952",stop:"001893",dest_tc:"銅鑼灣",dest_en:"Causeway Bay",
    eta_seq:1,eta:new Date(now+offset*1000).toISOString(),rmk_tc:remark,rmk_en:"",
    data_timestamp:new Date(now-65_000).toISOString(),
  }],
});
const report = (data: Snapshot, observation: Report["observation"] = "shown"): Report => ({
  station:"siu-lam",route:"952", at:now, observation,
  samples:[sample(sourceView(source,{data,isError:false,isPending:false},now-60_000), now-60_000)],
});

function setup(t:test.TestContext) {
  const values=new Map<string,string>();
  const set=(name:string,value:unknown)=>{
    const desc=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{configurable:true,value});
    t.after(()=>{ if(desc) Object.defineProperty(globalThis,name,desc);else Reflect.deleteProperty(globalThis,name); });
  };
  set("localStorage", {getItem:(k:string)=>values.get(k)??null,
    setItem:(k:string,v:string)=>values.set(k,v),removeItem:(k:string)=>values.delete(k)});
  set("document",{visibilityState:"visible"});
  set("navigator",{onLine:true});
  return values;
}

test("station, route and Hong Kong periods isolate observed rates and error denominators",t=>{
  setup(t);
  const d=new Diagnostics();
  const station="siu-lam";
  d.poll(station,source,now,forecast(24));
  d.poll(station,source,now+1000,{...forecast(25),entries:[]});
  d.poll(station,source,now+2000);
  d.poll(station,source,now+3000);
  d.neighbour(station,source,{at:now+5000,stop:"002049",status:"consistent"});
  d.poll(station,source,now+6000,{...forecast(90),disruption:"jump"});
  const h=d.read(now+70_000);
  assert.deepEqual(h.events.map(e=>e.kind),["outage","upstream","jump"]);
  const empty=summarize(h,[],station,"952");
  assert.equal(empty.missRate,null);
  assert.equal(empty.falseRate,null);
  assert.equal(empty.meanError,null);
  assert.equal(empty.availability,3/5);
  assert.equal(empty.empty,1);
  assert.equal(empty.upstreamChecks,1);
  const shown=report(forecast(24));
  const rows=[shown,report(forecast(-12)),report(forecast(0),"missed"),
    report(forecast(40),"no-vehicle"),report(forecast(41),"no-vehicle"),
    {...shown,station:"aberdeen"},{...shown,route:"140M"},{...shown,at:now-4*3600000}];
  const stats=summarize(h,rows,station,"952","06–10");
  assert.equal(stats.missRate,1/3);
  assert.equal(stats.falseRate,1/2);
  assert.equal(stats.meanError,18);
  assert.equal(stats.errorCount,2);
  assert.equal(period(Date.parse("2026-12-30T16:00Z")),"00–06");
  assert.equal(summarize(h,rows,station,"952","20–24").polls,0);
});

test("schedules, ambiguous matches, held or malformed snapshots cannot generate accuracy",t=>{
  setup(t);
  const data=forecast(10);
  const pair={...data,entries:[...data.entries,...forecast(52).entries]};
  const held=report(data);
  held.samples[0].visible[0].unconfirmed=true;
  const rows=[held,report(pair),report(forecast(10,"未開出")), {...report(data),samples:[]}];
  const stats=summarize(new Diagnostics().read(now),rows,"siu-lam","952");
  assert.equal(stats.errorCount,0);
  assert.equal(stats.meanError,null);
  assert.equal(stats.shown,4);
});

test("automatic diagnostics persist locally, deduplicate repeated failures, expire and clear",t=>{
  const db=setup(t);
  db.set("unrelated","value");
  db.set(DIAGNOSTIC_KEY,"bad");
  const d=new Diagnostics();
  d.offline("siu-lam",source,now);
  d.offline("siu-lam",source,now+5_000);
  d.poll("siu-lam",source,now+10000,{...forecast(45),disruption:"disappeared",primaryFirst:null,check:"used"});
  const h=d.read(now+15000);
  assert.deepEqual(h.events.map(e=>e.kind),["outage","disappeared","recovered"]);
  assert.equal(h.buckets[0].polls,1);
  assert.equal(h.events[1].after,null);
  assert.ok(h.events[2].after);
  assert.deepEqual(new Diagnostics().read(now+16000),h);
  assert.ok(!db.get(DIAGNOSTIC_KEY)!.includes("dest_tc"));
  for(let i=1;i<=130;i++)d.offline("siu-lam",source,now+i*60000);
  assert.equal(d.read(now+131*60000).events.length,120);
  assert.deepEqual(d.read(now+8*86400000),{events:[],buckets:[]});
  d.poll("siu-lam",source,now+8*86400000);
  d.clear();
  assert.deepEqual([...db],[["unrelated","value"],[RESET_KEY,"1"]]);
});

test("unavailable storage preserves bounded session counters without breaking ETA queries",async t=>{
  setup(t);
  Object.defineProperty(globalThis,"localStorage",{configurable:true,get(){throw Error("denied");}});
  const d=new Diagnostics();
  d.poll("siu-lam",source,now);
  const h=d.read(now);
  assert.equal(d.volatile,true);
  assert.equal(h.buckets[0].polls,1);
  assert.equal(d.clear(),false);
  const monitor=new Monitor();
  const data=forecast(99);
  assert.deepEqual((await monitor.query("siu-lam",{...source,fetchFn:async()=>data,checkFn:undefined,upstream:undefined})).entries,data.entries);
});

test("a second tab cannot republish pre-clear events or polls", t=>{
  setup(t);
  const a=new Diagnostics(), b=new Diagnostics();
  b.read(now);
  const token=b.token();
  b.offline("siu-lam",source,now);
  b.poll("siu-lam",source,now+1000);
  assert.ok(a.clear());
  assert.deepEqual(b.read(now+3000),{events:[],buckets:[]});
  assert.notEqual(b.token(),token);
  b.poll("siu-lam",source,now+4000,forecast(10));
  b.read(now+5000);
  assert.equal(a.read(now+6000).buckets[0].polls,1);
});

test("rapid manual sync reusing a recovered 140M ETA does not inflate the valid response rate", async t=>{
  setup(t);
  t.mock.timers.enable({apis:["Date"],now});
  diagnostics.clear();
  const monitor=new Monitor();
  let checks=0;
  const src={...STATIONS[1].routes[1], upstream:undefined,
    fetchFn:async():Promise<Snapshot>=>({via:"direct",receivedAt:Date.now(),entries:[],availability:"missing"}),
    checkFn:async():Promise<Snapshot>=>{
      checks++;
      return {...forecast(90),receivedAt:Date.now(),via:"route-stop"};
    },
  };
  const first=await monitor.query("siu-lam",src);
  for(const dt of [1500,1500]){
    t.mock.timers.tick(dt);
    assert.equal(await monitor.query("siu-lam",src,first),first);
  }
  assert.equal(checks,1);
  const before=summarize(diagnostics.read(Date.now()),[],"siu-lam","140M");
  assert.deepEqual([before.success,before.polls],[1,1]);
  t.mock.timers.tick(7000);
  await monitor.query("siu-lam",src,first);
  assert.equal(checks,2);
  const after=summarize(diagnostics.read(Date.now()),[],"siu-lam","140M");
  assert.deepEqual([after.success,after.polls],[2,2]);
});
