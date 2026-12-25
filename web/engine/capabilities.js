// What this browser can do, decided when the page opens.
//   full  - can receive any size: keeps pieces safe while a file arrives and then saves it to the downloads
//           (private storage + service worker), or streams it straight there, or saves into a chosen folder
//   basic - other computer browsers: send folders and files, receive small transfers as downloads held in memory
//   phone - phones and tablets without streaming: send files picked by hand, receive small transfers only

import { canStage } from "./staging";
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
  // Safe storage needs somewhere to hand the finished file to, so it goes with streaming.
  const staging = streaming && canStage(win);
  let tier = "basic";
  if (streaming || canPickFolder) tier = "full";
  else if (mobile) tier = "phone";
  return {
    tier,
    canPickFolder,
    canStream: streaming,
    canStage: staging,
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
  full: "Your browser keeps received pieces safe while each file arrives and saves it to your downloads once it is complete and checked, so a transfer of any size works and can carry on after the page is closed.",
  basic:
    "Your browser can send folders, but it can only receive small transfers. Use Chrome, Edge or Firefox on a computer to receive a large transfer.",
  phone:
    "This phone browser can send files you pick, and receive only small transfers. For a large transfer, use a computer.",
};
