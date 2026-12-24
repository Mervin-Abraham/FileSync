"use client";

import { createContext, useContext, useSyncExternalStore } from "react";

export const AppContext = createContext(null);

export function useController() {
  return useContext(AppContext);
}

export function useAppState() {
  const controller = useContext(AppContext);
  return useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );
}
