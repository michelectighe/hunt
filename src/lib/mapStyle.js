// src/lib/mapStyle.js
import { MAP_ROOT, packsEnabled } from "./offlinePacks";

/** Points the map's tile sources at downloaded packs, when packs are in use. */
export function withOfflineTiles(style) {
  if (!packsEnabled()) return style;
  const sources = {};
  for (const [id, source] of Object.entries(style.sources)) {
    sources[id] = { ...source, tiles: source.tiles?.map((t) => t.replace("asset://tiles/", MAP_ROOT)) };
  }
  return { ...style, sources };
}