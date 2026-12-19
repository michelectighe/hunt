// src/context/PacksContext.js
// Keeps downloads going while the user moves between tabs.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  PackError,
  fetchCatalog,
  installPack,
  loadState,
  packsEnabled,
  removePack,
} from "../lib/offlinePacks";

const PacksContext = createContext(null);

export function PacksProvider({ children }) {
  const [loaded, setLoaded] = useState(false);
  const [installed, setInstalled] = useState({});
  const [catalog, setCatalog] = useState(null);
  const [online, setOnline] = useState("checking"); // checking | yes | no
  const [jobs, setJobs] = useState({}); // id -> { phase, fraction }
  const [errors, setErrors] = useState({}); // id -> message
  const [mapVersion, setMapVersion] = useState(0); // changes when tiles change

  const queue = useRef(Promise.resolve());
  const active = useRef(new Map()); // id -> { stop }

  const sync = useCallback(async () => {
    const state = await loadState();
    setInstalled(state.packs);
    return state;
  }, []);

  const refresh = useCallback(async () => {
    if (!packsEnabled()) return;
    setOnline("checking");
    try {
      setCatalog(await fetchCatalog());
      setOnline("yes");
    } catch {
      setOnline("no");
    }
  }, []);

  useEffect(() => {
    (async () => {
      const state = await sync();
      setCatalog((c) => c ?? state.catalog);
      setLoaded(true);
      refresh();
    })();
  }, [sync, refresh]);

  const setJob = (id, job) =>
    setJobs((all) => {
      const next = { ...all };
      if (job) next[id] = job;
      else delete next[id];
      return next;
    });
  const setError = (id, message) => setErrors((all) => ({ ...all, [id]: message }));

  // One job at a time: two packs unpacking at once could undo each other's tiles.
  const enqueue = useCallback(
    (id, phase, work) => {
      if (active.current.has(id)) return;
      const job = { stopped: false, stop: null };
      active.current.set(id, job);
      setError(id, null);
      setJob(id, { phase: "waiting", fraction: null });
      queue.current = queue.current.then(async () => {
        try {
          if (job.stopped) return;
          setJob(id, { phase, fraction: null });
          if (await work(job)) setMapVersion((v) => v + 1);
        } catch (e) {
          setError(id, e instanceof PackError ? e.message : "Something went wrong. Please try again.");
        } finally {
          active.current.delete(id);
          await sync().catch(() => {});
          setJob(id, null);
        }
      });
    },
    [sync]
  );

  const download = useCallback(
    (pack) =>
      enqueue(pack.id, "downloading", (job) =>
        installPack(pack, {
          onProgress: (phase, fraction) => setJob(pack.id, { phase, fraction }),
          onCancelable: (stop) => {
            job.stop = stop;
            if (stop && job.stopped) stop();
          },
        })
      ),
    [enqueue]
  );

  const remove = useCallback(
    (id) =>
      enqueue(id, "removing", async () => {
        await removePack(id);
        return true;
      }),
    [enqueue]
  );

  const cancel = useCallback((id) => {
    const job = active.current.get(id);
    if (!job) return;
    job.stopped = true;
    job.stop?.();
  }, []);

  const value = useMemo(
    () => ({ enabled: packsEnabled(), loaded, installed, catalog, online, jobs, errors, mapVersion, refresh, download, cancel, remove }),
    [loaded, installed, catalog, online, jobs, errors, mapVersion, refresh, download, cancel, remove]
  );
  return <PacksContext.Provider value={value}>{children}</PacksContext.Provider>;
}

export function usePacks() {
  const value = useContext(PacksContext);
  if (!value) throw new Error("usePacks needs a PacksProvider above it");
  return value;
}