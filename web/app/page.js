"use client";

import { useEffect, useMemo } from "react";
import { App } from "@/components/app";
import { AppController } from "@/lib/controller";
import { AppContext } from "@/lib/use-app";

export default function Page() {
  const controller = useMemo(() => new AppController(), []);
  useEffect(() => controller.init(), [controller]);
  return (
    <AppContext.Provider value={controller}>
      <App />
    </AppContext.Provider>
  );
}
