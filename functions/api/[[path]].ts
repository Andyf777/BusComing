// Cloudflare Pages Function: same-origin bus ETA API proxy.
// Restrict routes to known public transport endpoints; never proxy arbitrary URLs.
const patterns = [
  // Only the configured route/stop pairs. Never forward arbitrary parameters.
  { re: /^gmb\/eta\/route-stop\/(?:(?:2006706|2006476|2006508|2000997|2003045|2000999|2003050|2006738)\/20000018|2004598\/20002043)$/, upstream: "https://data.etagmb.gov.hk/" },
  { re: /^ctb\/route-stop\/(CTB|NWFB)\/[A-Za-z0-9]+\/(inbound|outbound)$/i, upstream: "https://rt.data.gov.hk/v2/transport/citybus/" },
  { re: /^ctb\/stop\/[A-Za-z0-9]+$/, upstream: "https://rt.data.gov.hk/v2/transport/citybus/" },
  { re: /^ctb\/eta\/(CTB|NWFB)\/[A-Za-z0-9]+\/[A-Za-z0-9]+$/i, upstream: "https://rt.data.gov.hk/v2/transport/citybus/" },
  { re: /^kmb\/eta\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[0-9]+$/i, upstream: "https://data.etabus.gov.hk/v1/transport/kmb/" },
  { re: /^gmb\/eta\/stop\/[0-9]+$/, upstream: "https://data.etagmb.gov.hk/" },
];

export async function onRequestGet(context: { params: { path?: string | string[] }; request: Request }): Promise<Response> {
  const segments = context.params.path;
  const path = Array.isArray(segments) ? segments.join("/") : (segments ?? "");
  if (/[^A-Za-z0-9/-]/.test(path)) return Response.json({ error: "Unknown API endpoint" }, { status: 404 });
  const match = patterns.find((item) => item.re.test(path));
  if (!match) {
    return Response.json({ error: "Unknown API endpoint" }, { status: 404 });
  }
  const upstreamPath = path.replace(/^(ctb|kmb|gmb)\//, "");
  const gmb = path.startsWith("gmb/");
  // Only publish a coarse failure category, never the upstream error body.
  const unavailable = (reason: string) => Response.json({ error: "Transport data unavailable" }, {
    status: 502, headers: { "cache-control": "no-store", "x-eta-upstream": reason },
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5500);
  try {
    const response = await fetch(match.upstream + upstreamPath, {
      redirect: "manual",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "User-Agent": "BusComing/1.5 (+https://buscoming.pages.dev/)",
      },
      // Never cache a failed subrequest or serve a cached error to all routes.
      cf: { cacheTtlByStatus: { "200": 10, "201-599": -1 }, cacheEverything: true },
    } as RequestInit);
    if (response.status !== 200) return unavailable(String(response.status));
    const body = await response.json() as { data?: unknown };
    if (body?.data == null || (gmb && !Array.isArray(body.data))) return unavailable("invalid");
    return new Response(JSON.stringify(body), {
      status: response.status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, max-age=10",
        "x-content-type-options": "nosniff",
      },
    });
  } catch {
    return unavailable(controller.signal.aborted ? "timeout" : "network");
  } finally {
    clearTimeout(timer);
  }
}
