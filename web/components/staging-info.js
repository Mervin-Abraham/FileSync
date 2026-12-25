"use client";

import { useCallback, useEffect, useState } from "react";
import { discardStaged, listStaged } from "@/engine/staging";

/** Unfinished transfers kept in this browser (see engine/staging.js), refreshed on request. */
export function useStaged(enabled) {
  const [items, setItems] = useState([]);
  const refresh = useCallback(async () => {
    if (!enabled) return;
    setItems(await listStaged());
  }, [enabled]);
  useEffect(() => {
    let live = true;
    if (enabled)
      void listStaged().then((list) => {
        if (live) setItems(list);
      });
    return () => {
      live = false;
    };
  }, [enabled]);
  const discard = useCallback(
    async (key) => {
      await discardStaged(key);
      await refresh();
    },
    [refresh],
  );
  return { items, refresh, discard };
}

/** How much room the browser says it has for private storage, or null when it will not say. */
export function useStorageRoom(enabled) {
  const [free, setFree] = useState(null);
  useEffect(() => {
    let live = true;
    if (enabled && navigator.storage?.estimate)
      void navigator.storage
        .estimate()
        .then(({ quota, usage }) => {
          if (live && Number.isFinite(quota))
            setFree(Math.max(quota - (usage ?? 0), 0));
        })
        .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [enabled]);
  return free;
}
