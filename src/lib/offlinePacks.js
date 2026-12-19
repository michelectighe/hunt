// src/lib/offlinePacks.js
// Downloads, installs and removes offline map packs.
//
// All packs unpack into one folder, map-tiles/<layer>/{z}/{x}/{y}.pbf, because
// neighbouring regions share the tiles along their border. Kept apart, those
// tiles would be drawn twice. Each pack comes with a list of its tiles, so
// removing one region leaves every tile another region still needs.
import * as FileSystem from "expo-file-system";
import { unzip } from "react-native-zip-archive";
import { PACKS_URL } from "../config/packs";

export const MAP_ROOT = `${FileSystem.documentDirectory}map-tiles/`;
const LISTS = `${MAP_ROOT}lists/`;
const STATE = `${MAP_ROOT}installed.json`;
const SAFE_NAME = /^[a-z0-9_-]+$/i;

export const packsEnabled = () => !!PACKS_URL;
const packUrl = (file) => `${PACKS_URL.replace(/\/+$/, "")}/${file}`;
export const formatMB = (bytes) => {
  const mb = bytes / 1e6;
  return mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
};

/** An error whose message is written for the person using the app. */
export class PackError extends Error {}

// ---------- what is on the phone ----------

async function readJson(uri, fallback) {
  try {
    return JSON.parse(await FileSystem.readAsStringAsync(uri));
  } catch {
    return fallback;
  }
}

/** { packs: { r03: { version, complete, ... } }, catalog: last list seen online } */
export async function loadState() {
  // The .new copy is only there if the app was closed in the middle of a save.
  const state = (await readJson(STATE, null)) ?? (await readJson(`${STATE}.new`, {}));
  return { packs: state.packs ?? {}, catalog: state.catalog ?? null };
}

// Saves happen one after another, so a list refresh can't undo an install.
let saving = Promise.resolve();
function updateState(change) {
  const save = saving.then(async () => {
    const state = await loadState();
    change(state);
    await FileSystem.makeDirectoryAsync(MAP_ROOT, { intermediates: true });
    await FileSystem.writeAsStringAsync(`${STATE}.new`, JSON.stringify(state));
    await FileSystem.deleteAsync(STATE, { idempotent: true });
    await FileSystem.moveAsync({ from: `${STATE}.new`, to: STATE });
  });
  saving = save.catch(() => {});
  return save;
}

// ---------- what is online ----------

function checkCatalog(data) {
  if (!Array.isArray(data?.packs)) throw new Error("not a pack list");
  for (const p of data.packs) {
    const ok =
      SAFE_NAME.test(p.id) && /^[\w.-]+$/.test(p.zip) && /^[\w.-]+$/.test(p.list) &&
      typeof p.version === "string" && p.downloadBytes > 0 && p.unpackedBytes > 0;
    if (!ok) throw new Error(`bad pack entry: ${p?.id}`);
  }
  return data.packs;
}

export async function fetchCatalog() {
  const res = await fetch(packUrl("packs.json"), { headers: { "Cache-Control": "no-cache" } });
  if (!res.ok) throw new Error(`server said ${res.status}`);
  const catalog = checkCatalog(await res.json());
  await updateState((s) => (s.catalog = catalog));
  return catalog;
}

// ---------- tile lists ----------

/** Turns { layer: { z: { x: [y, ...] } } } into [folder, [file, ...]] pairs. */
function* folders(list) {
  for (const [layer, zooms] of Object.entries(list ?? {})) {
    if (!SAFE_NAME.test(layer) || layer === "lists") continue;
    for (const [z, columns] of Object.entries(zooms)) {
      for (const [x, ys] of Object.entries(columns)) {
        if (!/^\d+$/.test(z) || !/^\d+$/.test(x)) continue;
        yield [`${layer}/${z}/${x}`, ys.filter(Number.isInteger).map((y) => `${y}.pbf`)];
      }
    }
  }
}

/** Paths to delete so that only tiles in `keep` remain. Whole folders where possible. */
export function planRemoval(list, keep) {
  const kept = new Map();
  for (const other of keep) {
    for (const [folder, files] of folders(other)) {
      if (!kept.has(folder)) kept.set(folder, new Set());
      for (const f of files) kept.get(folder).add(f);
    }
  }
  const paths = [];
  for (const [folder, files] of folders(list)) {
    const needed = kept.get(folder);
    if (!needed) paths.push(folder);
    else for (const f of files) if (!needed.has(f)) paths.push(`${folder}/${f}`);
  }
  return paths;
}

async function deleteTiles(list, keep) {
  const paths = planRemoval(list, keep);
  for (let i = 0; i < paths.length; i += 20) {
    await Promise.all(
      paths.slice(i, i + 20).map((p) => FileSystem.deleteAsync(MAP_ROOT + p, { idempotent: true }))
    );
  }
}

async function listsExcept(id) {
  const { packs } = await loadState();
  const ids = Object.keys(packs).filter((other) => other !== id);
  return Promise.all(ids.map((other) => readJson(`${LISTS}${other}.json`, {})));
}

// ---------- install and remove ----------

/**
 * Downloads, checks and unpacks one pack.
 * onProgress(phase, fraction) gets "downloading" or "unpacking".
 * onCancelable(fn) hands back a function that stops the download.
 * Resolves to false if it was cancelled.
 */
export async function installPack(pack, { onProgress = () => {}, onCancelable = () => {} } = {}) {
  const zipPath = `${FileSystem.cacheDirectory}${pack.id}.zip`;
  const newList = `${FileSystem.cacheDirectory}${pack.id}.list.json`;
  const free = await FileSystem.getFreeDiskStorageAsync();
  // Thousands of small files take more room than their sizes add up to.
  const needed = pack.downloadBytes + pack.unpackedBytes * 1.4;
  if (free < needed) {
    throw new PackError(`Not enough space. This needs ${formatMB(needed)} free, and your phone has ${formatMB(free)}.`);
  }

  let cancelled = false;
  try {
    onProgress("downloading", 0);
    const listed = await attempt(() => FileSystem.downloadAsync(packUrl(pack.list), newList));
    if (listed.status !== 200) throw new PackError("This map isn't available right now. Try again later.");

    const download = FileSystem.createDownloadResumable(packUrl(pack.zip), zipPath, {}, (e) =>
      onProgress("downloading", Math.min(1, e.totalBytesWritten / pack.downloadBytes))
    );
    onCancelable(() => {
      cancelled = true;
      download.cancelAsync().catch(() => {});
    });
    const got = await attempt(() => download.downloadAsync(), () => cancelled);
    onCancelable(null);
    if (cancelled || !got) return false;
    if (got.status !== 200) throw new PackError("This map isn't available right now. Try again later.");

    // Check the whole file arrived before touching the maps already installed.
    const info = await FileSystem.getInfoAsync(zipPath, { md5: true });
    if (!info.exists || info.size !== pack.downloadBytes || info.md5?.toLowerCase() !== pack.md5) {
      throw new PackError("The download was damaged on the way. Please try again.");
    }

    onProgress("unpacking", null);
    const oldList = await readJson(`${LISTS}${pack.id}.json`, null);
    await FileSystem.makeDirectoryAsync(LISTS, { intermediates: true });
    // Marked unfinished until every tile is in place, in case the app is closed.
    await updateState((s) => (s.packs[pack.id] = { ...pack, complete: false }));
    await FileSystem.copyAsync({ from: newList, to: `${LISTS}${pack.id}.json` });
    await unzip(zipPath, MAP_ROOT);
    if (oldList) await deleteTiles(oldList, [await readJson(newList, {}), ...(await listsExcept(pack.id))]);
    await updateState((s) => (s.packs[pack.id] = { ...pack, complete: true }));
    return true;
  } finally {
    onCancelable(null);
    await FileSystem.deleteAsync(zipPath, { idempotent: true }).catch(() => {});
    await FileSystem.deleteAsync(newList, { idempotent: true }).catch(() => {});
  }
}

async function attempt(work, wasCancelled = () => false) {
  try {
    return await work();
  } catch {
    if (wasCancelled()) return null;
    throw new PackError("The download stopped. Check your connection and try again.");
  }
}

export async function removePack(id) {
  const list = await readJson(`${LISTS}${id}.json`, {});
  const keep = await listsExcept(id);
  // Unfinished until done, so a half-removed map never looks ready to use.
  await updateState((s) => s.packs[id] && (s.packs[id].complete = false));
  await deleteTiles(list, keep);
  await FileSystem.deleteAsync(`${LISTS}${id}.json`, { idempotent: true });
  await updateState((s) => delete s.packs[id]);
}

export const freeSpace = () => FileSystem.getFreeDiskStorageAsync();