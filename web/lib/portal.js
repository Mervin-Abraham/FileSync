"use client";

import { createContext, useContext } from "react";

// Dialogs, menus and tooltips are drawn outside the page's own element. This tells them which element
// to draw inside, so they pick up the light or dark theme the page is using.
export const PortalContainer = createContext(null);

export function usePortalContainer() {
  return useContext(PortalContainer) ?? undefined;
}
