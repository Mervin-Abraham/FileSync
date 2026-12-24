"use client";

import { useAppState } from "@/lib/use-app";

/**
 * One hidden frame per streamed download. Loading a frame's address is what makes the browser start that
 * download, with the file name and size the service worker gives it. The frames hold nothing and are removed
 * soon after their file is complete.
 */
export function DownloadFrames() {
  const { frames } = useAppState();
  return frames.map((frame) => (
    <iframe
      key={frame.id}
      src={frame.url}
      title="File download"
      hidden
      aria-hidden="true"
      tabIndex={-1}
      referrerPolicy="no-referrer"
    />
  ));
}
