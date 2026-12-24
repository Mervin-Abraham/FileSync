// What this browser can do, decided when the page opens.
//   full  - can receive any size: streams each file to the downloads folder (service worker), or saves into a chosen folder
//   basic - other computer browsers: send folders and files, receive small transfers as downloads held in memory
//   phone - phones and tablets without streaming: send files picked by hand, receive small transfers only

import { canStream } from "./stream-download";

export function detectCapabilities(win = globalThis) {
  const nav = win.navigator ?? {};
  const ua = nav.userAgent ?? "";
  const mobile =
    nav.userAgentData?.mobile ?? /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  const framed = (() => {
    try {
      return win.top !== win.self;
    } catch {
      return true;
    }
  })();
  const canPickFolder =
    typeof win.showDirectoryPicker === "function" &&
    win.isSecureContext !== false &&
    !framed;
  const webRtc = typeof win.RTCPeerConnection === "function";
  const compression = typeof win.CompressionStream === "function";
  const windows = /Windows/i.test(nav.platform ?? "") || /Windows/i.test(ua);
  const mac = /Mac/i.test(nav.platform ?? "") && !mobile;
  const streaming = canStream(win, framed);
  let tier = "basic";
  if (streaming || canPickFolder) tier = "full";
  else if (mobile) tier = "phone";
  return {
    tier,
    canPickFolder,
    canStream: streaming,
    webRtc,
    compression,
    framed,
    mobile,
    wakeLock: Boolean(nav.wakeLock),
    // The receiver's file system rules, used to make names safe.
    rules: { windows, caseInsensitive: windows || mac },
    supported: webRtc && compression && !framed,
  };
}

export const TIER_TEXT = {
  full: "Your browser saves received files straight to your downloads as they arrive, so a transfer of any size works.",
  basic:
    "Your browser can send folders, but it can only receive small transfers. Use Chrome, Edge or Firefox on a computer to receive a large transfer.",
  phone:
    "This phone browser can send files you pick, and receive only small transfers. For a large transfer, use a computer.",
};
