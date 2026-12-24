// Ask the browser to keep the screen (and so the computer) awake while a transfer runs.
// A sleeping computer or a closed lid stops the transfer, so the page also says so out loud.

export class WakeLock {
  constructor() {
    this.sentinel = null;
    this.wanted = false;
    this.result = "not requested"; // not requested, held, refused, unsupported
    this.onVisible = () => {
      if (
        this.wanted &&
        document.visibilityState === "visible" &&
        !this.sentinel
      )
        void this.acquire();
    };
  }

  async acquire() {
    if (!navigator.wakeLock) {
      this.result = "unsupported";
      return;
    }
    try {
      this.sentinel = await navigator.wakeLock.request("screen");
      this.sentinel.addEventListener("release", () => {
        this.sentinel = null;
      });
      this.result = "held";
    } catch {
      this.result = "refused";
    }
  }

  start() {
    this.wanted = true;
    document.addEventListener("visibilitychange", this.onVisible);
    return this.acquire();
  }

  async stop() {
    this.wanted = false;
    document.removeEventListener("visibilitychange", this.onVisible);
    try {
      await this.sentinel?.release();
    } catch {
      /* already released */
    }
    this.sentinel = null;
  }
}
