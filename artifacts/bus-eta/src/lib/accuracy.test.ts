import test from "node:test";
import assert from "node:assert/strict";
import { poll, sourceView, type RouteSource, type Snapshot } from "./eta-board.ts";
import { STATIONS } from "./stations.ts";
import type { EtaEntry } from "./ctb-api.ts";

const now = Date.parse("2026-12-30T09:00:00+08:00");
const iso = (s: number) => new Date(now + s * 1000).toISOString();
const e = (s: number, remark = "", seq = 1): EtaEntry => ({
  co: "CTB", route: "952", dir: "O", stop: "001893", dest_tc: "銅鑼灣", dest_en: "Causeway Bay",
  eta_seq: seq, eta: iso(s), data_timestamp: iso(-10), rmk_tc: remark, rmk_en: "",
});
const snapshot = (entries: EtaEntry[], seconds = 0): Snapshot =>
  ({ via: "proxy", entries, receivedAt: now + seconds * 1000 });
const src = (entries: EtaEntry[], alt?: EtaEntry[]): RouteSource => ({
  key: "ctb-952", type: "bus", displayRoute: "952", fetchFn: async () => snapshot(entries),
  checkFn: alt ? async () => snapshot(alt) : undefined,
});
const clock = (t: test.TestContext) => t.mock.timers.enable({ apis: ["Date"], now });
const first = snapshot([e(45), e(120, "", 2)], -15);

test("a close follower survives renumbering while the missing first is only held, once", async t => {
  clock(t);
  const s = src([e(121)], []);
  const a = await poll(s, first);
  assert.equal(a.checkReason, "gap");
  assert.equal(a.held?.entry.eta, iso(45));
  const b = await poll(s, a);
  assert.equal(b.held?.seenAt, now - 15000);
  assert.deepEqual(sourceView(s, {data:b,isError:false,isPending:false}, now).rows.map(r=>r.unconfirmed), [true,false]);
  assert.equal((await poll(src([e(54),e(120)]), b)).held, undefined);
  assert.equal((await poll(src([e(80)]), first)).held, undefined);
  assert.equal((await poll(src([e(120)]), snapshot([e(45)],-15))).held, undefined);
  assert.equal((await poll(src([e(120)]), snapshot([e(-5),e(120)],-15))).held?.entry.eta, iso(-5));
});

test("a mixed timetable first slot prompts a check, with a fresh live estimate winning even if later", async t => {
  clock(t);
  const a = await poll(src([e(70,"未開出"),e(360)], [e(85),e(360)]));
  assert.equal(a.checkReason, "scheduled");
  assert.equal(a.check, "used");
  assert.equal(a.entries[0].eta, iso(85));
  const b = await poll(src([e(120)], [e(45, "原定班次")]), first);
  assert.equal(b.entries[0].eta, iso(120));
  const older = {...e(50), data_timestamp:iso(-55)};
  assert.equal((await poll(src([e(120)], [older]), first)).entries[0].eta, iso(120));
});

test("one cancellation cannot erase a different held bus, or be undone by another feed", async t => {
  clock(t);
  const a = await poll(src([e(120),e(600,"班次取消")], []),first);
  assert.equal(a.held?.entry.eta,iso(45));
  const b = await poll(src([e(45,"班次取消"),e(120)]),first);
  assert.equal(b.held, undefined);
  const c = await poll(src([e(120)],[e(45,"取消")]),first);
  assert.equal(c.held,undefined);
  assert.deepEqual(c.entries.map(r=>r.eta),[iso(120)]);
  const d = await poll(src([e(120),e(600,"取消")],[e(45),e(120),e(600)]),first);
  assert.deepEqual(d.entries.map(r=>r.eta),[iso(45),iso(120)]);
  const disabled = await poll(src([e(120),e(600,"暫停服務")],[e(45)]),first);
  assert.equal(disabled.held,undefined);
  assert.equal(disabled.entries.length,0);
});

test("a valid empty Citybus 200 checks direct exactly once, even if the proxy previously failed", async t => {
  clock(t);
  let down = false;
  const urls:string[] = [];
  t.mock.method(globalThis,"fetch",async(url:string)=>{
    urls.push(url);
    if (url.startsWith("/api")) return down ? new Response("down",{status:502}) : Response.json({data:[]});
    return Response.json({data:down?[]:[e(75),{...e(20),dir:"I"}]});
  });
  const source = STATIONS[1].routes[0];
  assert.deepEqual((await poll(source)).entries.map(r=>r.eta),[iso(75)]);
  down = true;
  assert.equal((await poll(source)).entries.length,0);
  assert.equal(urls.length,4);
});

test("KMB checks the stop-wide feed for 103 and ignores other routes, directions and services", async t => {
  clock(t);
  const row = {...e(45),co:"KMB",stop:undefined,route:"103",dir:"I",service_type:1};
  t.mock.method(globalThis,"fetch",async(url:string)=> Response.json({ data:
    url.endsWith("/stop-eta/2ECC1DBA0C28E93C")
    ? [row,{...row,route:"104"},{...row,dir:"O"},{...row,service_type:2}] : [] }));
  const result = await poll(STATIONS[0].routes[3]);
  assert.equal(result.via,"stop-eta");
  assert.equal(result.entries.length,1);
  assert.equal(result.entries[0].eta,iso(45));
});

import { RefreshClock } from "./refresh.ts";

test("10s near checks coalesce minibus work, distant data stays at 15s, resume never accelerates stale feeds", () => {
  const clock = new RefreshClock();
  const sources = [...STATIONS[0].routes,STATIONS[1].routes[2]];
  sources.forEach(s=>clock.start(s,now));
  const state = (key:string)=>({data:snapshot([e(key==="gmb-22a" || key==="ctb-13"?150:400)]),failed:false});
  const due = (s:number,visible=true,online=true)=>clock.due(sources,state,now+s*1000,visible,online);
  assert.equal(due(5).size,0);
  assert.equal(due(10).size,9);
  assert.ok(due(10).has("gmb-28s"));
  assert.ok(!due(10).has("ctb-40m"));
  assert.equal(due(15).size,sources.length);
  assert.equal(due(15,false).size,0);
  assert.deepEqual([...due(15,true,false)],["shuttle-tsuen-wan"]);
  assert.equal(clock.due(sources,()=>({data:snapshot([e(90)],-35),failed:false}),now+10000,true,true).size,0);
  assert.equal(clock.due(sources,()=>({data:snapshot([e(90,"未開出")]),failed:false}),now+10000,true,true).size,0);
  assert.equal(clock.due(sources,()=>({data:snapshot([e(90)]),failed:true}),now+10000,true,true).size,0);
});

import { UpstreamTracker, type UpstreamEvidence } from "./upstream.ts";

test("upstream signals require fresh separated observations and never enter the main board", async t => {
  clock(t);
  const tracker = new UpstreamTracker();
  const s = src([]);
  let generation = now;
  let reads = 0;
  s.upstream = {stop:"002049", fetchFn: async ()=>{
    reads++;
    return {...snapshot([{...e(150),stop:"002049",data_timestamp:new Date(generation).toISOString()}]),
      receivedAt:Date.now(), generatedAt:generation};
  }};
  const events: UpstreamEvidence[] = [];
  const main = await poll(s);
  const check = () => tracker.check(s,main,()=>true,x=>events.push(x));
  await check();
  t.mock.timers.tick(15_000); await check();
  t.mock.timers.tick(15_000); await check();
  assert.equal(reads,2);
  assert.deepEqual(events.map(x=>x.status),["sample","repeated"]);
  t.mock.timers.tick(30_000); generation=Date.now(); await check();
  assert.equal(events[2].status,"consistent");
  assert.equal(main.entries.length,0);
  assert.deepEqual(sourceView(s,{data:main,isError:false,isPending:false},Date.now()).rows,[]);
  tracker.clear();
  const pending=check(); tracker.clear(); await pending;
  assert.equal(events.length,3);
  await tracker.check(s,main,()=>false,x=>events.push(x));
  await tracker.check(s,{...main,availability:"disabled"},()=>true,x=>events.push(x));
  assert.equal(events.length,3);
});

test("all 14 monitored sources have an adjacent stop and shared GMB stop filters its own sequence",async t=>{
  clock(t);
  const routes=STATIONS.flatMap(s=>s.routes);
  assert.equal(routes.filter(s=>s.upstream).length,14);
  assert.equal(routes.filter(s=>s.local && s.upstream).length,0);
  const record = {route_id:2004598,route_seq:1,stop_seq:10,enabled:true,eta:[{timestamp:iso(80),eta_seq:1}]};
  const get = t.mock.method(globalThis,"fetch",async(url:string)=>{
    assert.equal(url,"https://data.etagmb.gov.hk/eta/stop/20002058");
    return Response.json({generated_timestamp:iso(0),data:[record,{...record,stop_seq:11},{...record,route_seq:2}]});
  });
  const response=await STATIONS[1].routes[1].upstream!.fetchFn();
  assert.equal(get.mock.callCount(),1);
  assert.deepEqual(response.entries.map(e=>e.stop),["20002058"]);
});

test("a cancelled service and a separate live slot at exactly the same time stay distinct",async t=>{
  clock(t);
  const result=await poll(src([e(45,"取消"),e(45,"",2),e(120,"",3)]),first);
  assert.deepEqual(result.entries.map(r=>r.eta_seq),[2,3]);
  assert.equal(result.held,undefined);
});
test("expired controls in a fresh envelope cannot veto a live service",async t=>{
  clock(t);
  for (const text of ["取消","暫停服務"]) {
    const c={...e(120,text),data_timestamp:iso(-180)};
    assert.deepEqual((await poll(src([e(120)],[c,e(450)]),first)).entries.map(r=>r.eta),[iso(120)]);
    assert.deepEqual((await poll(src([c,e(120)]))).entries.map(r=>r.eta),[iso(120)]);
  }
});
test("a cancelled first slot still allows a check on a scheduled successor",async t=>{
  clock(t);
  const a=await poll(src([e(45,"取消"),e(120,"未開出"),e(450)],[e(45),e(125),e(450)]),first);
  assert.equal(a.check,"used");
  assert.deepEqual(a.entries.map(r=>r.eta),[iso(125),iso(450)]);
  assert.equal(a.held,undefined);
});
test("an alternate live forecast cannot drop an earlier live bus behind a scheduled row",async t=>{
  clock(t);
  const a=await poll(src([e(60,"未開出"),e(90)],[e(720)]));
  assert.equal(a.check,"ignored");
  assert.deepEqual(a.entries.map(r=>r.eta),[iso(60),iso(90)]);
});
test("one empty interval does not erase close follower evidence or renew hold age",async t=>{
  clock(t);
  const blank=await poll(src([]),first);
  t.mock.timers.tick(10000);
  const b=await poll(src([e(120)]),blank);
  assert.equal(b.held?.entry.eta,iso(45));
  assert.equal(b.held?.seenAt,now-15000);
  assert.equal((await poll(src([e(51),e(120)]),b)).held,undefined);
});
test("identical mixed feeds never record a jump between the scheduled and live slots",async t=>{
  clock(t);
  const rows=[e(60,"未開出"),e(280)];
  const res=await poll(src(rows,rows),snapshot(rows,-15));
  assert.equal(res.disruption,undefined);
  assert.equal(res.checkReason,"scheduled");
});

test("only an identical ordinal AND ETA within one response is suppressed by a contradictory cancellation",async t=>{
  clock(t);
  const a=await poll(src([e(45,"取消"),e(45),e(45,"",2),e(140,"",3)]),first);
  assert.deepEqual(a.entries.map(x=>x.eta_seq),[2,3]);
});
test("fast polls compare starts across variable latency and export the unfilled primary",async t=>{
  clock(t);
  let checks=0;
  const s={...src([]),fetchFn:async()=>{
    t.mock.timers.tick(checks%2?50:200);
    return {...snapshot([e(-10)]),receivedAt:Date.now()};
  },checkFn:async()=>{checks++; return {...snapshot([e(120)]),receivedAt:Date.now()};}};
  let data:Snapshot|undefined;
  for(let i=0;i<6;i++){
    t.mock.timers.setTime(now+i*10000);
    data=await poll(s,data);
    assert.equal(data.primaryFirst,null);
    assert.equal(data.check,"used");
  }
  assert.equal(checks,6);
});
