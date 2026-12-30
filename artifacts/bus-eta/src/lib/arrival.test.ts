import test from "node:test";
import assert from "node:assert/strict";
import { poll, sourceView, type RouteSource, type Snapshot } from "./eta-board.ts";
import { STATIONS } from "./stations.ts";
import { Monitor, upstreamTracker } from "./monitor.ts";
import { sample, RecentSamples, type Report } from "./eta-log.ts";
import { arrivalAnalysis } from "./arrival-analysis.ts";
import { GmbClock } from "./gmb-clock.ts";

const start = Date.parse("2026-12-30T16:00:00+08:00");
const iso = (seconds: number) => new Date(start + seconds * 1000).toISOString();
const gmb = STATIONS[0].routes.find(s => s.key === "gmb-28s")!;
const timer = (t: test.TestContext) => t.mock.timers.enable({ apis: ["Date"], now: start });
const slot = (seconds: number, remark = "") => ({
  co: "GMB", route: "2006508", dir: "1", seq: 10, stop: "20000018", eta_seq: 1,
  eta: iso(seconds), diff: Math.max(0, Math.round(seconds / 60)), dest_tc: "銅鑼灣", dest_en: "",
  rmk_tc: remark, rmk_en: "", data_timestamp: "",
});
const plan = (s: number) => slot(s, "未開出");
const feed = (...rows: ReturnType<typeof slot>[]): Snapshot => ({
  receivedAt: Date.now(), generatedAt: Date.now(), via: "direct",
  entries: rows.map((e, i) => ({ ...e, eta_seq: i + 1 })),
});
const route = (main: Snapshot, check?: Snapshot): RouteSource => ({
  ...gmb, fetchFn: async () => main, upstream: undefined,
  checkFn: check ? async () => ({ ...check, via: "route-stop" }) : undefined,
});
const view = (data: Snapshot, at = Date.now()) =>
  sourceView(gmb, { data, isPending: false, isError: false }, at);
const rows = (data: Snapshot, at = Date.now()) => view(data, at).rows.map(r => [r.eta, r.unconfirmed]);

test("primary zero survives a later live check and the decision remains traceable", async t => {
  timer(t);
  const result = await poll(route(feed(slot(-5), plan(600)), feed(slot(300), plan(600))));
  assert.deepEqual(rows(result), [[iso(-5), true], [iso(300), false], [iso(600), false]]);
  assert.equal(rows(result, start + 25000).length, 2);
  const record = sample(view(result), start);
  assert.equal(record.decision?.primary?.zero, iso(-5));
  assert.equal(record.decision?.alternate?.first, iso(300));
  assert.equal(record.decision?.signal, "direct");
  assert.equal(record.visible[0].unconfirmed, true);
});

test("a partial check contributes only a matching pending zero, never a union of schedules", async t => {
  timer(t);
  const base = feed(plan(600), plan(1200));
  const result = await poll(route(base, feed(slot(-5), plan(600))));
  assert.deepEqual(rows(result), [[iso(-5),true],[iso(600),false],[iso(1200),false]]);
  for (const bad of [feed(slot(-11)), feed(plan(-5)), { ...feed(slot(-5)), generatedAt: start - 500 }]) {
    assert.equal((await poll(route(base,bad))).held, undefined);
  }
  assert.equal((await poll(route(feed(slot(-5),plan(600)),feed(slot(3))))).held, undefined);
  assert.equal((await poll(route(feed(slot(-5),plan(600)),feed(slot(-5,"取消"),slot(300))))).held, undefined);
  assert.deepEqual(rows(await poll(route(feed(slot(-5),plan(600)),{...feed(),availability:"disabled"}))), []);
});

test("schedule shifts share one extra check budget with neighbour signals and respect backoff", async t => {
  timer(t);
  const src = route(feed(plan(600),plan(1200)),feed(plan(600),plan(1200)));
  let last = await poll(src);
  t.mock.timers.tick(15000);
  const shifted = route(feed(plan(1200),plan(1800)),feed(slot(25),plan(1200)));
  const recovered = await poll(shifted,last);
  assert.equal(recovered.check,"used");
  assert.equal(recovered.entries[0].eta,iso(25));
  assert.equal(recovered.decision?.trigger,"scheduleShift");
  last = await poll(route(feed(plan(1200),plan(1800)),feed()),last);
  t.mock.timers.tick(15000);
  const next = await poll(route(feed(plan(1800)),feed(slot(37))),last,{ upstream:true });
  assert.equal(next.check,undefined);
  assert.equal(next.decision?.selection,"rate-limited");
  const failing={ ...src, checkFn:async ():Promise<Snapshot>=>{throw Error("unavailable");} };
  const previous=await poll(failing);
  t.mock.timers.tick(15000);
  failing.fetchFn=async()=>feed(plan(1200));
  assert.equal((await poll(failing,previous)).decision?.selection,"backoff");
});

test("a slow check publishes the main view first, the final cancellation wins and late older data cannot veto", async t => {
  timer(t);
  const main=feed(slot(-5),plan(600));
  const updates: Snapshot[]=[];
  const result=await poll({ ...route(main), checkFn:async()=>{
    assert.equal(updates.length,1);
    t.mock.timers.tick(6500);
    return feed(slot(-5,"取消"),plan(600));
  }},undefined,{publish:x=>updates.push(x)});
  assert.equal(updates[0].held?.entry.eta,iso(-5));
  assert.equal(result.held,undefined);
  assert.equal(result.decision?.alternate?.ms,6500);
  const old=await poll(route(main,{ ...feed(slot(-5,"取消")),generatedAt:start-1 }));
  assert.equal(old.held?.entry.eta,iso(-5));
  assert.equal(old.decision?.selection,"older-check");
});

test("separate near vehicles disappear together or in succession, return, expire and cancel independently", async t=>{
  timer(t);
  const pair=feed(slot(10),slot(45),plan(600));
  t.mock.timers.tick(10000);
  const together=await poll(route(feed(plan(600))),pair);
  assert.deepEqual(rows(together),[[iso(10),true],[iso(45),true],[iso(600),false]]);
  const one=await poll(route(feed(slot(45),plan(600))),pair);
  t.mock.timers.tick(10000);
  const both=await poll(route(feed(plan(600))),one);
  assert.deepEqual(rows(both),rows(together));
  assert.deepEqual(rows(both,start+41000),[[iso(45),true],[iso(600),false]]);
  assert.deepEqual(rows(both,start+71000),[]);
  const returned=await poll(route(feed(slot(46),plan(600))),both);
  assert.deepEqual(rows(returned),[[iso(10),true],[iso(46),false],[iso(600),false]]);
  const cancel=await poll(route(feed(slot(10,"取消"),plan(600))),both);
  assert.deepEqual(rows(cancel),[[iso(45),true],[iso(600),false]]);
  assert.equal((await poll(route(feed(slot(45,"取消"),plan(600))),both)).companion,undefined);
  assert.equal((await poll(route(feed(plan(600))),feed(slot(25),slot(35)))).companion,undefined);
});

test("three consistent clock readings compensate a small skew, single, stale and delayed values do not",async t=>{
  timer(t);
  const clock=new GmbClock();
  for(const i of [0,1,2]){
    const now=Date.now();
    const generatedAt=now+1500;
    const measurement=clock.measure(now-100,now,generatedAt);
    const result=await poll(route({...feed(slot(10*i-5)),generatedAt,clock:measurement}));
    assert.equal(!!result.held,i===2);
    t.mock.timers.tick(10000);
  }
  assert.equal(clock.measure(start+28500,start+31000,start+32000).correction,0);
  for(const i of [4,5,6]){
    const at=start+i*10000;
    assert.equal(clock.measure(at,at,at-3000).correction,0);
  }
});

test("direct route failure makes one same-origin attempt with the same stop and direction filters",async t=>{
  timer(t);
  const urls:string[]=[];
  t.mock.method(globalThis,"fetch",async(url:string)=>{
    urls.push(url);
    if (urls.length===1) throw Error("direct connection denied");
    const row={route_seq:1,stop_seq:10,enabled:true,eta:[{timestamp:iso(32),eta_seq:1}]};
    return Response.json({generated_timestamp:iso(0),data:[row,{...row,route_seq:2},{...row,stop_seq:11}]});
  });
  const alt=await gmb.checkFn!();
  assert.deepEqual(urls,["https://data.etagmb.gov.hk/eta/route-stop/2006508/20000018","/api/gmb/eta/route-stop/2006508/20000018"]);
  assert.equal(alt.via,"route-proxy");
  assert.deepEqual(alt.entries.map(e=>e.eta),[iso(32)]);
});

test("two independent neighbour stamps prompt one bounded local recheck, never a guessed row",async t=>{
  timer(t);
  for (const [k,v] of [["document",{visibilityState:"visible"}],["navigator",{onLine:true}]] as const) {
    const original=Object.getOwnPropertyDescriptor(globalThis,k);
    Object.defineProperty(globalThis,k,{configurable:true,value:v});
    t.after(()=>{if(original)Object.defineProperty(globalThis,k,original);else Reflect.deleteProperty(globalThis,k);});
  }
  upstreamTracker.clear();
  const monitor=new Monitor();
  const src={...route(feed()),fetchFn:async()=>feed(plan(600)),checkFn:async()=>feed(plan(600)),
    upstream:{stop:"20000017",fetchFn:async()=>feed(slot(120))}};
  let calls=0;
  const ui={publish:()=>{},refetch:()=>{calls++;}};
  let result=await monitor.query("aberdeen",src,undefined,ui);
  t.mock.timers.tick(30000);
  result=await monitor.query("aberdeen",src,result,ui);
  assert.equal(calls,1);
  const refreshed=await monitor.query("aberdeen",src,result,ui);
  assert.equal(refreshed.decision?.trigger,"upstream");
  assert.deepEqual(rows(refreshed),[[iso(600),false]]);
  t.mock.timers.tick(30000);
  await monitor.query("aberdeen",src,refreshed,ui);
  assert.equal(calls,1);
  upstreamTracker.clear();
});

test("coverage is measured at 60/30/0, excludes gaps and separates false signals and ambiguous vehicles",async t=>{
  timer(t);
  const reports: Report[]=[];
  const save = (observation:Report["observation"], data?:Snapshot) => {
    reports.push({station:"aberdeen",route:"28S",at:start,observation,
      samples:data?[sample(view(data),start)]:[]});
  };
  save("shown",feed(slot(2))); save("missed",feed(plan(750)));
  save("shown",feed(plan(10))); save("shown",await poll(route(feed(slot(-4)))));
  save("shown",feed(slot(20),slot(40))); save("missed"); save("no-vehicle",feed(slot(6)));
  const windows=arrivalAnalysis(reports).routes[0].windows;
  assert.deepEqual(windows.map(w=>w.secondsBeforeTap),[60,30,0]);
  assert.equal(windows[0].missRate,null);
  assert.equal(windows[1].observed,0);
  assert.deepEqual(windows[2].arrivals,{live:1,pending:1,scheduled:1,absent:1,ambiguous:1,unobserved:1});
  assert.equal(windows[2].missRate,0.25);
  assert.equal(windows[2].falseRate,0.25);
  assert.equal(windows[2].displayRate,0.75);
});

test("a foreground interval ends at pause and a background gap is never interpolated",t=>{
  timer(t);
  const ring=new RecentSamples();
  const result=feed(slot(60));
  for (const dt of [0,1000,2000]) ring.record(view(result,start+dt),start+dt);
  ring.pause();
  ring.record(view(result,start+3000),start+3000);
  const samples=ring.capture([gmb.key],start+3000);
  assert.deepEqual(samples.map(p=>p.through),[start+2000,start+3000]);
});

test("when the follower disappears first, a later missing lead is tracked independently", async t=>{
  timer(t);
  const both = feed(slot(30),slot(65),plan(600));
  t.mock.timers.tick(10000);
  const missingSecond = await poll(route(feed(slot(30),plan(600))),both);
  assert.deepEqual(rows(missingSecond),[[iso(30),false],[iso(65),true],[iso(600),false]]);
  t.mock.timers.tick(10000);
  const unchanged = await poll(route(feed(slot(30),plan(600))),missingSecond);
  assert.deepEqual(rows(unchanged),rows(missingSecond));
  const empty = await poll(route(feed(plan(600))),missingSecond);
  assert.deepEqual(rows(empty),[[iso(30),true],[iso(65),true],[iso(600),false]]);
  const returns = await poll(route(feed(slot(65),plan(600))),missingSecond);
  assert.deepEqual(rows(returns),[[iso(30),true],[iso(65),false],[iso(600),false]]);
});

test("an alternate cancellation with minor clock variation vetoes an elapsed zero",async t=>{
  timer(t);
  const r = await poll(route(feed(slot(-5),plan(600)),feed(slot(-4,"取消"),plan(600))));
  assert.deepEqual(rows(r),[[iso(600),false]]);
  const pair = await poll(route(feed(slot(-5),slot(-5,"取消"),plan(600))));
  assert.deepEqual(rows(pair),[[iso(-5),true],[iso(600),false]]);
});

test("one unchanged forecast cannot validate two different observed arrivals",t=>{
  timer(t);
  const result=feed(slot(40));
  const reports = (["missed","shown"] as const).map((observation,i)=>{
    const at=start+i*35000;
    return {station:"aberdeen",route:"28S",at,observation,
      samples:[sample(view({...result,receivedAt:at,generatedAt:at},at),at)]};
  });
  const stats = arrivalAnalysis(reports).routes[0];
  assert.deepEqual(stats.taps,{shown:1,missed:1,noVehicle:0});
  assert.equal(stats.windows[2].arrivals.ambiguous,2);
  assert.equal(stats.windows[2].displayRate,null);
});

test("a pending follower never hides the arrival of the leading vehicle between polls",async t=>{
  timer(t);
  const both=feed(slot(14),slot(49),plan(600));
  t.mock.timers.tick(10_000);
  const next=await poll(route(feed(slot(14),plan(600))),both);
  const pendingAt=(seconds:number)=>view(next,start+seconds*1000).rows.filter(r=>r.unconfirmed).map(r=>r.eta);
  assert.deepEqual(pendingAt(13),[iso(49)]);
  assert.deepEqual(pendingAt(15),[iso(14),iso(49)]);
  t.mock.timers.tick(10_000);
  const after=await poll(route(feed(plan(600))),next);
  assert.deepEqual(view(after).rows.filter(r=>r.unconfirmed).map(r=>r.eta),[iso(14),iso(49)]);
  assert.deepEqual(view(after,start+44000).rows.filter(r=>r.unconfirmed).map(r=>r.eta),[iso(49)]);
});
