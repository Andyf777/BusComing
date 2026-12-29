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
