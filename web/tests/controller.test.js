// The controller's browser-facing logic: the History buttons, a link opened in a busy tab, and the
// helpers the automatic reconnect is built from. A tiny fake browser stands in for window and history.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BAD_KEY } from "../engine/hub";
import { deriveKey, roomTopics, seal } from "../engine/invite";
import { AppController } from "../lib/controller";

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** A fake History: entries, a position, and popstate fired asynchronously like a real browser. */
function fakeBrowser() {
  const entries = [{ state: null }];
  let index = 0;
  const handlers = {};
  const win = {
    location: { pathname: "/", search: "", hash: "", href: "http://x/" },
    navigator: { userAgent: "test", platform: "Linux" },
    isSecureContext: true,
    addEventListener(type, fn) {
      (handlers[type] ??= []).push(fn);
    },
  };
  win.top = win;
  win.self = win;
  const fire = (state) =>
    setTimeout(
      () => (handlers.popstate ?? []).forEach((fn) => fn({ state })),
      0,
    );
  const history = {
    get state() {
      return entries[index].state;
    },
    pushState(state) {
      entries.length = index + 1;
      entries.push({ state });
      index += 1;
    },
    replaceState(state) {
      entries[index] = { state };
    },
    go(by) {
      index = Math.max(0, Math.min(entries.length - 1, index + by));
      fire(entries[index].state);
    },
    back() {
      this.go(-1);
    },
    forward() {
      this.go(1);
    },
  };
  return { win, history, entries, at: () => index, size: () => entries.length };
}

let browser;
let app;

beforeEach(() => {
  browser = fakeBrowser();
  vi.stubGlobal("window", browser.win);
  vi.stubGlobal("history", browser.history);
  vi.stubGlobal("document", {
    visibilityState: "visible",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => undefined,
  });
  app = new AppController();
  app.init();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("browser history", () => {
  it("starts with nothing added to the history", () => {
    expect(app.state.step).toBe("home");
    expect(browser.size()).toBe(1);
  });

  it("adds one entry for each screen you go deeper, and Back goes up one screen", async () => {
    app.startSend();
    expect(app.state.step).toBe("pick");
    expect(browser.size()).toBe(2);
    app.set({ step: "ready" });
    expect(browser.size()).toBe(3);
    browser.history.back();
    await settle();
    expect(app.state.step).toBe("pick");
    browser.history.back();
    await settle();
    expect(app.state.step).toBe("home");
    expect(browser.at()).toBe(0);
  });

  it("keeps the history and the screen together when the page's own Back button is used", async () => {
    app.startSend();
    app.set({ step: "ready" });
    app.back();
    await settle();
    expect(app.state.step).toBe("pick");
    expect(browser.at()).toBe(1);
    app.back();
    await settle();
    expect(app.state.step).toBe("home");
    expect(browser.at()).toBe(0);
  });

  it("does not add an entry when a screen changes within the same depth", () => {
    app.startReceive();
    const before = browser.size();
    app.set({ step: "password" }); // one level deeper
    expect(browser.size()).toBe(before + 1);
    app.set({ step: "connecting" });
    const afterConnecting = browser.size();
    app.set({ step: "noconnect" }); // same depth as connecting
    expect(browser.size()).toBe(afterConnecting);
  });

  it("ignores Forward into an entry that no longer matches the screen", async () => {
    app.startSend();
    browser.history.back();
    await settle();
    expect(app.state.step).toBe("home");
    browser.history.forward();
    await settle();
    expect(app.state.step).toBe("home");
  });

  it("asks before leaving a transfer that is running, and keeps the transfer", async () => {
    app.startReceive();
    app.job = { phase: "receiving", detach() {} };
    app.set({ step: "transfer" });
    const depth = browser.at();
    browser.history.back();
    await settle();
    expect(app.state.leaving).toBe(true);
    expect(app.state.step).toBe("transfer");
    expect(browser.at()).toBe(depth); // the Back press was undone
  });

  it("lets Back leave a finished transfer", async () => {
    app.startReceive();
    app.job = { phase: "finished", detach() {} };
    app.set({ step: "transfer" });
    browser.history.back();
    await settle();
    expect(app.state.leaving).toBe(false);
    expect(app.state.step).toBe("home");
  });

  it("leaves history entries that belong to Next.js untouched", () => {
    browser.entries[0].state = { __NA: true, tree: "t" };
    browser.win.location.hash = "#r=AAAAAAAAAAAAAAAAAAAAAA";
    app.state = { ...app.state, step: "connecting", role: "receive" };
    app.job = { phase: "idle", detach() {} };
    app.openLinkFromAddress();
    expect(browser.entries[0].state).toEqual({ __NA: true, tree: "t" });
  });
});

describe("a link opened in a tab that is already in use", () => {
  it("is refused with a message, and the running screen is kept", () => {
    app.startSend();
    app.state = { ...app.state, step: "link" };
    browser.win.location.hash = "#r=AAAAAAAAAAAAAAAAAAAAAA";
    app.openLinkFromAddress();
    expect(app.state.step).toBe("link");
    expect(app.state.notice).toMatch(/already in use/);
  });

  it("is ignored when the hash is not an invitation", () => {
    browser.win.location.hash = "#something-else";
    app.openLinkFromAddress();
    expect(app.state.notice).toBe("");
    expect(app.state.step).toBe("home");
  });
});

describe("asking the sender to let this browser in", () => {
  const MAX = "00112233aabbccdd";
  const fakeMailbox = () => {
    const listeners = new Map();
    const posted = [];
    return {
      listen(topic, fn) {
        listeners.set(topic, fn);
        return () => listeners.delete(topic);
      },
      connected: async () => {},
      post: async (topic, text) => void posted.push([topic, text]),
      say: (topic, text) => listeners.get(topic)?.(text, topic),
      listening: (topic) => listeners.has(topic),
      posted,
    };
  };
  const setup = async () => {
    const secret = new Uint8Array(16).fill(3);
    return {
      mailbox: fakeMailbox(),
      session: {
        key: await deriveKey(secret),
        topics: await roomTopics(secret),
        peerId: MAX,
        lastOffer: null,
      },
    };
  };
  const offerFrom = (session, message) =>
    seal(session.key, "offer", JSON.stringify(message));
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  it("leaves a join note on its own topic and takes the first offer it has not seen", async () => {
    const { mailbox, session } = await setup();
    const got = app.awaitOffer(mailbox, session, { timeoutMs: null });
    await tick();
    expect(mailbox.posted[0][0]).toBe(session.topics.join(MAX));
    const old = await offerFrom(session, { id: "old", blob: "A" });
    session.lastOffer = old;
    mailbox.say(session.topics.offer(MAX), old); // an offer it already used
    mailbox.say(
      session.topics.offer(MAX),
      await offerFrom(session, { id: "new", blob: "B", place: null }),
    );
    await expect(got).resolves.toMatchObject({ id: "new", blob: "B" });
    expect(mailbox.listening(session.topics.offer(MAX))).toBe(false);
  });

  it("gives a plain reason when no invitation turns up in time", async () => {
    vi.useFakeTimers();
    try {
      const { mailbox, session } = await setup();
      const got = app.awaitOffer(mailbox, session, { timeoutMs: 1000 });
      const assertion = expect(got).rejects.toThrow(
        /Could not find that invitation/,
      );
      await vi.advanceTimersByTimeAsync(1001);
      await assertion;
      expect(mailbox.listening(session.topics.offer(MAX))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the clock once the sender says it will let this browser in", async () => {
    vi.useFakeTimers();
    try {
      const { mailbox, session } = await setup();
      let pending = 0;
      const got = app.awaitOffer(mailbox, session, {
        timeoutMs: 1000,
        onPending: () => (pending += 1),
      });
      await vi.advanceTimersByTimeAsync(10);
      mailbox.say(
        session.topics.offer(MAX),
        await offerFrom(session, { status: "pending" }),
      );
      await vi.waitFor(() => expect(pending).toBe(1)); // the note is opened with real crypto
      await vi.advanceTimersByTimeAsync(60_000); // far past the timeout
      mailbox.say(
        session.topics.offer(MAX),
        await offerFrom(session, { id: "x", blob: "B" }),
      );
      await expect(got).resolves.toMatchObject({ id: "x" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("says plainly when the sender is full, declined it, or removed it", async () => {
    for (const [message, expected] of [
      [{ status: "full", max: 5 }, /already has 5 receivers/],
      [{ status: "declined" }, /did not let you in/],
      [{ status: "removed" }, /stopped sending to you/],
    ]) {
      const { mailbox, session } = await setup();
      const got = app.awaitOffer(mailbox, session, { timeoutMs: null });
      await tick();
      mailbox.say(session.topics.offer(MAX), await offerFrom(session, message));
      await expect(got).rejects.toMatchObject({ final: true });
      await expect(got).rejects.toThrow(expected);
    }
  });

  it("tells a wrong password apart from a link that cannot be read", async () => {
    const { mailbox, session } = await setup();
    const got = app.awaitOffer(mailbox, session, {
      timeoutMs: null,
      hasPassword: true,
    });
    await tick();
    mailbox.say(session.topics.offer(MAX), BAD_KEY);
    await expect(got).rejects.toMatchObject({ wrongPassword: true });
    const second = await setup();
    const other = app.awaitOffer(second.mailbox, second.session, {
      timeoutMs: null,
    });
    await tick();
    second.mailbox.say(second.session.topics.offer(MAX), BAD_KEY);
    await expect(other).rejects.toThrow(/could not be read/);
  });

  it("reports whether a link opened, failed, or ran out of time", async () => {
    const make = (state) => {
      let notify = () => {};
      return {
        state,
        subscribe(fn) {
          notify = fn;
          return () => {};
        },
        set(next) {
          this.state = next;
          notify(next);
        },
      };
    };
    expect(await app.waitOpen(make("open"), 50)).toBe(true);
    const opening = make("connecting");
    const pending = app.waitOpen(opening, 1000);
    opening.set("open");
    expect(await pending).toBe(true);
    const failing = make("connecting");
    const failed = app.waitOpen(failing, 1000);
    failing.set("lost");
    expect(await failed).toBe(false);
    expect(await app.waitOpen(make("connecting"), 30)).toBe(false);
  });

  it("does nothing to reconnect when no invitation was ever made", async () => {
    app.job = { phase: "lost", detach() {} };
    await app.resumeConnection();
    expect(app.resumeRunning).toBe(false);
    expect(app.link).toBeNull();
  });
});
