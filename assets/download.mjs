#!/usr/bin/env node
// Downloads every BC stream for Regions 3 and 8 from the Freshwater Atlas.
//
//   node download.mjs            (Node 18 or newer, nothing to install)
//
// The BC server returns at most 10,000 streams per request, so each one-degree
// square is fetched in pages and checked against the total the server reports.
// Finished squares are skipped, so if it stops, just run it again.
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const SERVER = process.env.STREAMS_URL || "https://openmaps.gov.bc.ca/geo/pub/wfs";
const LAYER = "WHSE_BASEMAPPING.FWA_STREAM_NETWORKS_SP";
const PAGE = 10000;
const OUT = process.argv[2] || "streams-full";
// South-west corners of the squares Regions 3 and 8 touch.
const SQUARES = [
  [-124, 50], [-124, 51], [-123, 49], [-123, 50], [-123, 51],
  [-122, 49], [-122, 50], [-122, 51], [-121, 49], [-121, 50], [-121, 51], [-121, 52],
  [-120, 49], [-120, 50], [-120, 51], [-120, 52], [-119, 49], [-119, 50], [-119, 51], [-119, 52],
];
// Only what the map needs; leaving out the rest makes the files far smaller.
const FIELDS = ["LINEAR_FEATURE_ID", "BLUE_LINE_KEY", "DOWNSTREAM_ROUTE_MEASURE", "GNIS_NAME", "STREAM_ORDER", "EDGE_TYPE", "FEATURE_CODE", "GEOMETRY"];

// Longitude/latitude to BC Albers (EPSG:3005), the layer's own coordinates.
function albers(lon, lat) {
  const rad = Math.PI / 180;
  const a = 6378137;
  const e2 = 0.00669438002290;
  const e = Math.sqrt(e2);
  const q = (p) => {
    const s = Math.sin(p * rad);
    return (1 - e2) * (s / (1 - e2 * s * s) - Math.log((1 - e * s) / (1 + e * s)) / (2 * e));
  };
  const m = (p) => Math.cos(p * rad) / Math.sqrt(1 - e2 * Math.sin(p * rad) ** 2);
  const n = (m(50) ** 2 - m(58.5) ** 2) / (q(58.5) - q(50));
  const C = m(50) ** 2 + n * q(50);
  const rho = (p) => (a * Math.sqrt(C - n * q(p))) / n;
  const t = n * (lon + 126) * rad;
  return [1e6 + rho(lat) * Math.sin(t), rho(45) - rho(lat) * Math.cos(t)];
}
function boundsOf(lon, lat) {
  const pts = [];
  for (let i = 0; i <= 10; i++) {
    pts.push(albers(lon + i / 10, lat), albers(lon + i / 10, lat + 1), albers(lon, lat + i / 10), albers(lon + 1, lat + i / 10));
  }
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return [Math.min(...xs) - 100, Math.min(...ys) - 100, Math.max(...xs) + 100, Math.max(...ys) + 100].map(Math.round);
}

async function page(bounds, start) {
  const query = new URLSearchParams({
    service: "WFS", version: "2.0.0", request: "GetFeature", outputFormat: "application/json",
    typeNames: `pub:${LAYER}`, srsName: "EPSG:3005", bbox: `${bounds.join(",")},EPSG:3005`,
    sortBy: "LINEAR_FEATURE_ID", count: String(PAGE), startIndex: String(start), propertyName: FIELDS.join(","),
  });
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${SERVER}?${query}`, { signal: AbortSignal.timeout(300000) });
      const text = await res.text();
      if (!res.ok) throw new Error(`server said ${res.status}: ${text.slice(0, 200)}`);
      if (!text.startsWith("{")) throw new Error(`unexpected reply: ${text.slice(0, 200)}`);
      return JSON.parse(text);
    } catch (e) {
      if (attempt === 5) throw e;
      console.log(`  retrying (${e.message.split("\n")[0].slice(0, 120)})`);
      await new Promise((r) => setTimeout(r, attempt * (process.env.STREAMS_URL ? 10 : 5000)));
    }
  }
}

mkdirSync(OUT, { recursive: true });
let bytes = 0;
for (const [i, [lon, lat]] of SQUARES.entries()) {
  const file = join(OUT, `s_${lon}_${lat}.geojson.gz`);
  const label = `[${i + 1}/${SQUARES.length}] ${-lon}W ${lat}N`;
  if (existsSync(file)) {
    console.log(`${label}  already done`);
    continue;
  }
  const bounds = boundsOf(lon, lat);
  const found = new Map();
  let total = Infinity;
  for (let start = 0; start < total; start += PAGE) {
    const data = await page(bounds, start);
    total = data.numberMatched ?? data.totalFeatures;
    if (!Number.isInteger(total)) throw new Error("the server did not say how many streams there are");
    if (!data.features.length && start < total) throw new Error(`the server stopped early at ${start} of ${total}`);
    for (const f of data.features) {
      const g = f.geometry;
      if (!g) continue;
      const tidy = (line) => line.map(([x, y]) => [Math.round(x * 10) / 10, Math.round(y * 10) / 10]);
      g.coordinates = g.type === "LineString" ? tidy(g.coordinates) : g.coordinates.map(tidy);
      found.set(f.properties.LINEAR_FEATURE_ID, { type: "Feature", properties: f.properties, geometry: g });
    }
    console.log(`${label}  ${Math.min(start + PAGE, total)} of ${total}`);
  }
  if (found.size !== total) throw new Error(`${label}: got ${found.size} different streams but the server has ${total}. Run it again.`);
  const out = gzipSync(
    JSON.stringify({
      type: "FeatureCollection", numberMatched: total, numberReturned: found.size,
      crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::3005" } },
      features: [...found.values()],
    })
  );
  writeFileSync(`${file}.part`, out);
  renameSync(`${file}.part`, file);
  bytes += out.length;
}
console.log(`\nAll ${SQUARES.length} squares are complete. Upload the "${OUT}" folder (${(bytes / 1e6).toFixed(0)} MB new).`);
