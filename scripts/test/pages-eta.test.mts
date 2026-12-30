import assert from "node:assert/strict";
import test from "node:test";
import { onRequestGet } from "../../functions/api/[[path]].ts";

function get(path: string | string[]) {
  return onRequestGet({ params: { path }, request: new Request("https://example.test/api/") });
}

test("Pages maps each board API to the existing fixed operator origin", async t => {
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(url);
    return Response.json({ data: [] });
  });
  for (const path of ["ctb/stop/001016", "ctb/eta/CTB/001893/952", "kmb/eta/2ECC1DBA0C28E93C/103/1", "gmb/eta/stop/20000018"]) {
    const response = await get(path.split("/"));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "public, max-age=10");
    assert.deepEqual(await response.json(), { data: [] });
  }
  assert.deepEqual(urls, [
    "https://rt.data.gov.hk/v2/transport/citybus/stop/001016",
    "https://rt.data.gov.hk/v2/transport/citybus/eta/CTB/001893/952",
    "https://data.etabus.gov.hk/v1/transport/kmb/eta/2ECC1DBA0C28E93C/103/1",
    "https://data.etagmb.gov.hk/eta/stop/20000018",
  ]);
});

test("Pages ignores unsupported paths and limits upstream failure details", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ detail: "upstream" }, { status: 503 }));
  for (const path of ["", "other/stop/001016", "ctb/eta/CTB/001893/", "gmb/eta/stop/abc"]) {
    assert.equal((await get(path)).status, 404);
  }
  assert.equal(fetch.mock.callCount(), 0);
  const response = await get("ctb/eta/CTB/001893/952");
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "Transport data unavailable" });
});

test("Pages bounds public GMB fetches and never caches errors or passes non-JSON through", async t => {
  let attempt = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.redirect, "manual");
    assert.match(new Headers(init.headers).get("User-Agent")!, /^BusComing\//);
    assert.ok(init.signal);
    if (++attempt === 1) return new Response("unshared upstream message", { status: 403 });
    if (attempt === 2) return Response.json({ data: {} });
    if (attempt === 3) return new Response("<html>error</html>");
    return Response.json({ data: [{ route_id: 2004598, enabled: true, eta: [] }] });
  });
  for (const reason of ["403", "invalid", "network"]) {
    const res = await get("gmb/eta/stop/20002043");
    assert.equal(res.status, 502);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-eta-upstream"), reason);
    assert.deepEqual(await res.json(), { error: "Transport data unavailable" });
  }
  assert.equal((await get("gmb/eta/stop/20002043")).status, 200);
  assert.equal((await get("gmb/eta/stop/20002043?target=bad")).status, 404);
});

test("Pages rejects redirects at the original fixed origin", async t => {
  const f = t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.equal(init.redirect, "manual");
    return Response.redirect("https://example.test/unexpected", 302);
  });
  const response = await get("gmb/eta/stop/20002043");
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("location"), null);
  assert.equal(response.headers.get("x-eta-upstream"), "302");
  assert.equal(f.mock.callCount(), 1);
});

test("Pages allows only the nine configured minibus route/stop combinations for fallback", async t => {
  const urls: string[] = [];
  t.mock.method(globalThis,"fetch",async(url:string)=>{
    urls.push(url);
    return Response.json({ data:[] });
  });
  for (const pair of ["2006508/20002043","2004598/20000018","2006508/20000018/extra",
    "2006508/20000018?x=1","2006508/20000018\n","0000000/20000018"]) {
    assert.equal((await get("gmb/eta/route-stop/"+pair)).status,404);
  }
  assert.equal(urls.length,0);
  for(const id of [2006706,2006476,2006508,2000997,2003045,2000999,2003050,2006738,2004598]) {
    const path="eta/route-stop/"+id+"/"+(id===2004598?20002043:20000018);
    assert.equal((await get("gmb/"+path)).status,200);
    assert.equal(urls.at(-1),"https://data.etagmb.gov.hk/"+path);
  }
});
