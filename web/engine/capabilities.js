// What this browser can do, decided when the page opens.
//   full  - Chrome or Edge on a computer: send folders, receive straight into a chosen folder
//   basic - other computer browsers: send folders and files, receive one file at a time as downloads
//   phone - phones and tablets: send files picked by hand, receive small transfers only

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
  let tier = "basic";
  if (mobile) tier = "phone";
  else if (canPickFolder) tier = "full";
  return {
    tier,
    canPickFolder,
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
  full: "Your browser can save straight into a folder, so you can receive a whole backup.",
  basic:
    "Your browser can send folders, but it can only receive small transfers as downloads. Use Chrome or Edge on a computer to receive a large backup.",
  phone:
    "A phone browser can send files you pick, and receive only small transfers. For a whole backup, use a computer.",
};
