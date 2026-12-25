// The one object the screens talk to. It owns the connection, the transfer job, and the settings,
// and publishes a plain state object a few times a second. Screens never touch the network or files.

import {
  APP_VERSION,
  CONNECT_TIMEOUT_S,
  LINK_SECRET_BYTES,
  SETTINGS_KEY,
  SNAPSHOT_INTERVAL_MS,
} from "@/engine/config";
import { detectCapabilities } from "@/engine/capabilities";
import {
  DownloadDestination,
  FolderDestination,
  fromDrop,
  fromFileList,
  pickFolder,
} from "@/engine/fs";
import { BAD_KEY, SenderHub } from "@/engine/hub";
import { localPlace } from "@/engine/places";
import { StagedDestination } from "@/engine/staging";
import { zipped } from "@/engine/zip-source";
import { StreamDestination } from "@/engine/stream-download";
import { ReceiverJob } from "@/engine/receiver";
import { ReceiverLink } from "@/engine/session";
import {
  buildInvite,
  deriveKeys,
  newPeerId,
  open,
  parseInvite,
  roomTopics,
  seal,
} from "@/engine/invite";
import { Mailbox } from "@/engine/mailbox";
import { WakeLock } from "@/engine/wakelock";

const DEFAULT_SETTINGS = {
  theme: "dark",
  overwrite: "rename",
  shareLocation: true, // tell the other side roughly where this browser is (the city of its time zone)
  requireApproval: false, // sender: let each receiver in by hand
};

// How long a receiver looks for the sender's invitation on the relay before saying it cannot be found.
const OFFER_WAIT_MS = 15_000;
// Until the sender answers, a receiver leaves a fresh join note this often, in case the relay dropped the last one.
const JOIN_RETRY_MS = 8000;

const ACTIVE_PHASES = new Set([
  "receiving",
  "sending",
  "idle-sent",
  "idle-review",
  "scanning",
  "waiting",
  "review",
]);

function loadSettings() {
  try {
    return {
      ...DEFAULT_SETTINGS,
      ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}"),
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

// How deep each screen is. The browser history gets one entry per level, so the Back button and
// swipe-back walk up the same steps as the Back button on the page.
const STEP_LEVEL = {
  home: 0,
  pick: 1,
  join: 1,
  ready: 2,
  password: 2,
  link: 3,
  connecting: 3,
  noconnect: 3,
  transfer: 4,
};

const INITIAL = {
  ready: false,
  caps: null,
  settings: DEFAULT_SETTINGS,
  role: null, // "send" | "receive"
  notice: "", // a message shown above any screen, until dismissed
  leaving: false, // asking whether to leave a screen that has something running
  sendAsZip: false, // sender: send the chosen files as one zip file
  step: "home", // home, pick, ready, link, connecting, join, password, transfer, noconnect
  busy: false,
  error: "",
  source: null,
  link: {
    url: "",
    state: "new",
    type: "unknown",
    stage: "", // what a person is waiting for, in words
    net: null, // facts about the connection attempt while waiting: see Link.diagnostics()
    waitedSeconds: 0,
  },
  job: null,
  peers: [], // sender: one entry per receiver, see SenderHub.summaries()
  selectedPeer: null, // sender: whose transfer the detail panels show
  place: null, // where this browser says it is: { lat, lon, city, tz }, or null when hidden
  peerPlace: null, // receiver: where the sender says it is
  frames: [], // hidden frames, one per streamed download, that make the browser start it
  wake: "not requested",
};

export class AppController {
  constructor() {
    this.state = INITIAL;
    this.listeners = new Set();
    this.job = null;
    this.link = null;
    this.timer = null;
    this.netTimer = null;
    this.mailbox = null;
    this.relayTopics = null;
    this.hub = null; // sender: serves every receiver of the link
    this.peerId = null; // receiver: the id this browser uses on the relay, kept when it reconnects
    this.source = null; // sender: what is being sent
    this.session = null; // what both sides keep so a dropped connection can be rebuilt through the same link
    this.resumeId = 0;
    this.resumeRunning = false;
    this.invite = null;
    this.password = "";
    this.refreshQueued = false;
    this.wake = new WakeLock();
    this.samples = [];
    this.sampleTimer = null;
    this.events = [];
    this.linkGeneration = 0;
    this.level = 0; // the history entry we are on
    this.syncing = false; // a history jump we made ourselves is under way
    this.popping = false; // the person used the browser's Back button
  }

  subscribe = (listener) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = () => this.state;

  set(patch) {
    this.state = { ...this.state, ...patch };
    if ("step" in patch) this.syncHistory();
    this.listeners.forEach((l) => l());
  }

  // ---- browser history ----

  /** Keep the browser history in step with the screen: going deeper adds entries, going up removes them. */
  syncHistory() {
    if (this.popping || typeof window === "undefined") return;
    const target = STEP_LEVEL[this.state.step] ?? 0;
    const from = this.level;
    if (target === from) return;
    this.level = target;
    const url = window.location.pathname + window.location.search;
    if (target > from) {
      for (let at = from + 1; at <= target; at += 1)
        history.pushState({ fs: at }, "", url);
    } else {
      this.jumpHistory(target - from);
    }
  }

  /** Move the history ourselves without treating the resulting event as the person pressing Back. */
  jumpHistory(by) {
    this.syncing = true;
    setTimeout(() => {
      this.syncing = false;
    }, 1000);
    history.go(by);
  }

  /** The person pressed the browser's Back or Forward button. */
  onPopState(event) {
    if (this.syncing) {
      this.syncing = false;
      return;
    }
    const entry = event.state?.fs ?? 0;
    if (entry >= this.level) {
      // Forward into an entry that no longer matches the screen: keep the screen, fix the entry.
      history.replaceState(
        { ...history.state, fs: this.level },
        "",
        window.location.pathname + window.location.search,
      );
      return;
    }
    if (this.state.step === "transfer" && this.isBusy()) {
      // Do not drop a running transfer: undo the move and ask first.
      this.jumpHistory(this.level - entry);
      this.set({ leaving: true });
      return;
    }
    this.popping = true;
    try {
      for (
        let guard = 0;
        (STEP_LEVEL[this.state.step] ?? 0) > entry && guard < 6;
        guard += 1
      )
        this.back();
    } finally {
      this.popping = false;
    }
    // The entry we landed on and the screen we ended up on may differ (some screens skip a level).
    this.level = entry;
    this.syncHistory();
    this.listeners.forEach((l) => l());
  }

  askLeave() {
    this.set({ leaving: true });
  }

  cancelLeave() {
    this.set({ leaving: false });
  }

  // ---- start up ----

  init() {
    if (this.state.ready) return;
    const caps = detectCapabilities(window);
    const settings = loadSettings();
    this.set({ ready: true, caps, settings });
    window.addEventListener("popstate", (event) => this.onPopState(event));
    window.addEventListener("beforeunload", (event) => {
      if (
        (this.job && ACTIVE_PHASES.has(this.job.phase)) ||
        this.hub?.activeCount
      ) {
        event.preventDefault();
        event.returnValue = "";
      }
    });
    // One tick later: Next.js wraps history.pushState only after this start-up code has run, and entries pushed
    // before that lack its keys, which makes it reload the whole page when a later step goes back to one.
    setTimeout(() => this.openLinkFromAddress(), 0);
    // A link opened in a tab that is already showing this page only changes the part after the #.
    window.addEventListener("hashchange", () => this.openLinkFromAddress());
  }

  /** If the address carries a transfer link, start receiving from it and clear it from the address bar. */
  openLinkFromAddress() {
    if (
      typeof window === "undefined" ||
      !window.location.hash.startsWith("#r=")
    )
      return;
    const url = window.location.href;
    // Keep whatever the history entry already holds: Next.js stores its own keys there, and an entry
    // without them makes the browser reload the whole page when you go back to it.
    history.replaceState(
      history.state,
      "",
      window.location.pathname + window.location.search,
    );
    // Never throw away a running send or an open connection because a link was pasted into this tab.
    const sending = this.state.role === "send" && this.state.step !== "home";
    if (sending || (this.state.step !== "home" && this.isBusy())) {
      this.set({
        notice:
          "This tab is already in use, so the link you pasted was ignored. Open that link in a different tab or browser, on the computer that should receive the files.",
      });
      return;
    }
    this.teardown();
    this.set({
      ...INITIAL,
      ready: true,
      caps: this.state.caps,
      settings: this.state.settings,
    });
    this.startReceive();
    void this.join(url);
  }

  dismissNotice() {
    this.set({ notice: "" });
  }

  updateSettings(patch) {
    const settings = { ...this.state.settings, ...patch };
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      /* private mode: settings just last for this visit */
    }
    this.set({ settings });
  }

  fail(error) {
    this.set({ error: error?.message ?? String(error), busy: false });
  }

  clearError() {
    if (this.state.error) this.set({ error: "" });
  }

  // ---- choosing a side ----

  startSend() {
    this.set({ role: "send", step: "pick", error: "" });
  }

  startReceive() {
    this.job = new ReceiverJob({
      rules: this.state.caps.rules,
      tier: this.state.caps.tier,
      onChange: () => this.queueRefresh(),
    });
    this.set({ role: "receive", step: "join", error: "" });
  }

  /** True while leaving would throw away something: an open connection or a transfer in progress. */
  isBusy() {
    const { step } = this.state;
    if (["link", "connecting", "password"].includes(step)) return true;
    if (step === "transfer" && this.hub?.activeCount) return true;
    const phase = this.job?.phase;
    return (
      step === "transfer" &&
      Boolean(phase) &&
      !["finished", "stopped", "failed", "refused"].includes(phase)
    );
  }

  /** One step back, closing whatever the later step had opened. */
  back() {
    const { step, role } = this.state;
    const lost = this.job?.phase === "lost";
    if (step === "pick" || step === "join") {
      if (lost) this.set({ step: "transfer", error: "" });
      else this.home();
    } else if (step === "ready") this.set({ step: "pick", error: "" });
    else if (step === "link" || step === "connecting") {
      this.stopNetWatch();
      this.hub?.close();
      this.hub = null;
      this.closeRelay();
      this.link?.close();
      this.link = null;
      this.set({
        step: role === "receive" ? "join" : lost ? "transfer" : "ready",
        error: "",
        link: INITIAL.link,
      });
    } else if (step === "password") this.set({ step: "join", error: "" });
    else if (step === "noconnect") {
      this.stopNetWatch();
      this.closeRelay();
      this.link?.close();
      this.link = null;
      this.set({
        step: role === "receive" ? "join" : "ready",
        error: "",
        link: INITIAL.link,
      });
    } else if (role) this.home();
  }

  home() {
    this.teardown();
    this.set({
      ...INITIAL,
      ready: true,
      caps: this.state.caps,
      settings: this.state.settings,
    });
  }

  teardown() {
    this.cancelResume();
    this.hub?.close();
    this.hub = null;
    this.source = null;
    this.closeRelay();
    this.downloads?.dispose();
    this.downloads = null;
    this.link?.close();
    this.job?.detach?.();
    this.link = null;
    this.job = null;
    clearInterval(this.timer);
    clearInterval(this.sampleTimer);
    this.stopNetWatch();
    this.timer = null;
    this.sampleTimer = null;
    void this.wake.stop();
    this.samples = [];
  }

  // ---- sender ----

  /** Resolves to "fallback" when the browser's folder picker is blocked or broken, so the page can try the other way. */
  async chooseFolder() {
    this.clearError();
    let handle;
    try {
      handle = await pickFolder();
    } catch (error) {
      if (error?.name === "AbortError") return "cancelled";
      return "fallback";
    }
    try {
      this.useSource(handle);
    } catch (error) {
      this.fail(error);
    }
    return "ok";
  }

  /** `folder` is true when the files came from the folder chooser, which must give paths inside a folder. */
  async chooseFiles(fileList, { folder = false } = {}) {
    this.clearError();
    try {
      const source = await fromFileList(fileList);
      if (folder && !source.root) {
        throw new Error(
          "This browser only let you pick files, not a folder. Drag the folder onto the box instead, or open this page in Chrome or Edge.",
        );
      }
      this.useSource(source);
    } catch (error) {
      this.fail(error);
    }
  }

  async dropped(dataTransfer) {
    this.clearError();
    try {
      this.useSource(await fromDrop(dataTransfer));
    } catch (error) {
      this.fail(error);
    }
  }

  useSource({ files, root, hadManifest }) {
    if (!files.length) {
      this.fail(new Error("Nothing to send: that folder has no files in it."));
      return;
    }
    this.source = { files, root, tier: this.state.caps.tier };
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    this.set({
      step: "ready",
      sendAsZip: false,
      source: { root, fileCount: files.length, totalBytes, hadManifest },
    });
  }

  /** Sender: make the invitation. The password, if any, stays in this browser and is mixed into the key. */
  async createLink(password = this.password ?? "") {
    this.password = password;
    this.set({ busy: true, error: "" });
    try {
      this.hub?.close();
      this.hub = null;
      this.closeRelay();
      const secret = crypto.getRandomValues(new Uint8Array(LINK_SECRET_BYTES));
      const [{ key, channelSecret }, topics] = await Promise.all([
        deriveKeys(secret, password),
        roomTopics(secret),
      ]);
      const mailbox = new Mailbox();
      this.mailbox = mailbox;
      this.relayTopics = topics;
      await mailbox.connected(12_000);
      const settings = this.state.settings;
      const place = settings.shareLocation ? localPlace() : null;
      const hub = new SenderHub({
        secret,
        key,
        channelSecret,
        topics,
        mailbox,
        // One zip is made from the chosen files only now, so changing the choice on the previous screen costs nothing.
        source: this.state.sendAsZip ? zipped(this.source) : this.source,
        place,
        requireApproval: settings.requireApproval,
        onChange: () => this.onHubChange(),
      });
      this.hub = hub;
      hub.start();
      this.set({
        busy: false,
        step: "link",
        place,
        peers: [],
        selectedPeer: null,
        link: {
          ...INITIAL.link,
          url: buildInvite(
            window.location.origin + window.location.pathname,
            secret,
            Boolean(password),
          ),
          state: "waiting-reply",
        },
      });
    } catch (error) {
      this.hub?.close();
      this.hub = null;
      this.closeRelay();
      this.set({ busy: false, step: "ready", error: error.message });
    }
  }

  /** Something about a receiver changed: pick who the detail panels show, and move to the transfer screen once someone is connected. */
  onHubChange() {
    const hub = this.hub;
    if (!hub) return;
    const peers = hub.summaries();
    let selected = peers.find((p) => p.id === this.state.selectedPeer);
    if (!selected || ["removed", "declined"].includes(selected.state))
      selected = peers.find((p) => p.state === "open") ?? peers[0];
    const peer = selected ? hub.peers.get(selected.id) : null;
    this.job = peer?.job ?? null;
    this.set({ selectedPeer: selected?.id ?? null });
    const connected = peers.some((p) => p.state === "open");
    if (connected && this.state.step === "link") {
      this.set({
        step: "transfer",
        link: { ...this.state.link, type: selected?.type ?? "unknown" },
      });
      this.startTimers();
    }
    this.queueRefresh();
  }

  selectPeer(id) {
    this.set({ selectedPeer: id });
    this.onHubChange();
  }

  approvePeer(id) {
    this.hub?.approve(id);
  }

  declinePeer(id) {
    this.hub?.decline(id);
  }

  removePeer(id) {
    this.hub?.remove(id);
  }

  pausePeer(id, paused) {
    this.hub?.setPaused(id, paused);
  }

  /** Sender: let each new receiver in by hand (or not). Takes effect for the next one to open the link. */
  setSendAsZip(on) {
    this.set({ sendAsZip: Boolean(on) });
  }

  setRequireApproval(required) {
    this.updateSettings({ requireApproval: required });
    if (this.hub) this.hub.requireApproval = required;
  }

  // ---- receiver ----

  /** Receiver: `text` is the invitation link. A link with a password asks for it first. */
  async join(text) {
    this.set({ busy: true, error: "" });
    let invite;
    try {
      invite = parseInvite(text.trim());
    } catch (error) {
      this.set({ busy: false, step: "join", error: error.message });
      return;
    }
    if (invite.hasPassword) {
      this.invite = invite;
      this.set({ busy: false, step: "password", error: "" });
      return;
    }
    await this.beginJoin(invite, "");
  }

  async submitPassword(password) {
    if (this.invite) await this.beginJoin(this.invite, password);
  }

  async beginJoin(invite, password) {
    this.set({
      busy: true,
      error: "",
      step: "connecting",
      link: { ...INITIAL.link, stage: "Looking for the sender's invitation…" },
    });
    let wrongPassword = false;
    try {
      this.closeRelay();
      this.link?.close();
      const link = new ReceiverLink();
      const generation = ++this.linkGeneration;
      this.link = link;
      link.subscribe((state) => this.onLinkState(link, generation, state));
      const [{ key, channelSecret }, topics] = await Promise.all([
        deriveKeys(invite.secret, password),
        roomTopics(invite.secret),
      ]);
      const mailbox = new Mailbox();
      this.mailbox = mailbox;
      this.peerId = newPeerId();
      this.relayTopics = topics;
      this.session = {
        secret: invite.secret,
        key,
        channelSecret,
        topics,
        peerId: this.peerId,
        lastOffer: null,
      };
      const place = this.state.settings.shareLocation ? localPlace() : null;
      this.set({ place });
      const offer = await this.awaitOffer(mailbox, this.session, {
        timeoutMs: OFFER_WAIT_MS,
        onPending: () =>
          this.setStage(
            "The sender has to let you in. This page starts by itself once they do.",
          ),
        hasPassword: invite.hasPassword,
      }).catch((error) => {
        wrongPassword = Boolean(error.wrongPassword);
        throw error;
      });
      if (this.link !== link) return;
      this.set({
        peerPlace: offer.place ?? null,
        link: {
          ...this.state.link,
          stage: "Found it. Connecting to the sender…",
        },
      });
      await this.answerOffer(link, mailbox, this.session, offer);
      this.startNetWatch(link);
      this.set({ busy: false });
    } catch (error) {
      if (this.state.step !== "connecting") return; // already given up or left
      this.closeRelay();
      this.link?.close();
      this.link = null;
      this.set({
        busy: false,
        step: wrongPassword ? "password" : "join",
        error: error.message,
      });
    }
  }

  /**
   * Receiver: leave a join note for the sender and wait for its offer, which comes back on this receiver's own topic.
   * Resolves with the offer, or rejects with a plain reason (not found in time, sender full, declined, removed).
   * `timeoutMs` null waits for ever (used while coming back after a drop).
   */
  awaitOffer(
    mailbox,
    session,
    { timeoutMs, onPending = () => {}, hasPassword = false },
  ) {
    const { key, topics, peerId } = session;
    const place = this.state.settings.shareLocation ? localPlace() : null;
    return new Promise((resolve, reject) => {
      let stop = () => {};
      let timer = null;
      let retry = null;
      let done = false;
      const finish = (settle, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(retry);
        stop();
        settle(value);
      };
      const notFound = () =>
        finish(
          reject,
          new Error(
            "Could not find that invitation. The link may have expired, or the sender closed their page. Ask them for a new link.",
          ),
        );
      if (timeoutMs !== null) timer = setTimeout(notFound, timeoutMs);
      const leaveNote = async () => {
        try {
          await mailbox.post(
            topics.join(peerId),
            await seal(key, "join", JSON.stringify({ place })),
          );
        } catch (error) {
          finish(reject, error);
        }
      };
      stop = mailbox.listen(topics.offer(peerId), async (sealed) => {
        if (done || sealed === session.lastOffer) return;
        const refuse = (text, extra = {}) =>
          finish(reject, Object.assign(new Error(text), extra));
        if (sealed === BAD_KEY)
          return hasPassword
            ? refuse("That password is not right. Try again.", {
                wrongPassword: true,
              })
            : refuse("This invitation could not be read. Ask for a new link.");
        let message;
        try {
          message = JSON.parse(await open(key, "offer", sealed));
        } catch {
          return;
        }
        if (done || !message) return;
        if (message.status === "pending") {
          clearTimeout(timer); // being let in can take as long as the sender likes
          clearInterval(retry);
          return onPending();
        }
        if (message.status === "full")
          return refuse(
            `The sender already has ${message.max ?? "all"} receivers. Ask them to make room, then open the link again.`,
            { final: true },
          );
        if (message.status === "declined")
          return refuse("The sender did not let you in.", { final: true });
        if (message.status === "removed")
          return refuse("The sender stopped sending to you.", { final: true });
        if (typeof message.blob === "string" && message.id) {
          session.lastOffer = sealed;
          finish(resolve, message);
        }
      });
      mailbox
        .connected(timeoutMs ?? 30_000)
        .then(() => {
          void leaveNote();
          retry = setInterval(() => void leaveNote(), JOIN_RETRY_MS);
        })
        .catch((error) => finish(reject, error));
    });
  }

  /** Receiver: take the sender's offer and leave the answer where it is looked for. */
  async answerOffer(link, mailbox, session, offer) {
    link.channelSecret = session.channelSecret;
    const answer = await link.acceptOffer(offer.blob);
    if (!link.secret.every((byte, i) => byte === session.secret[i]))
      throw new Error(
        "This invitation does not match its link. Ask for a new link.",
      );
    await mailbox.post(
      session.topics.answer(session.peerId),
      await seal(
        session.key,
        "answer",
        JSON.stringify({ id: offer.id, blob: answer }),
      ),
    );
  }

  /** Remove what this receiver left on the relay and stop using it. */
  closeRelay() {
    const mailbox = this.mailbox;
    if (!mailbox) return;
    this.mailbox = null;
    const topics = this.relayTopics;
    if (topics && this.state.role === "receive" && this.peerId) {
      mailbox.clear(topics.join(this.peerId));
      mailbox.clear(topics.answer(this.peerId));
    }
    this.relayTopics = null;
    setTimeout(() => mailbox.close(), 1500); // give the removals time to go out
  }

  /**
   * The receiver chose to start. How it is saved: "staged" (pieces are kept safe in the browser's private storage,
   * each file goes to the downloads once complete and checked, and a closed page can carry on later), "stream"
   * (each file goes to the downloads as it arrives: no space needed, but no resume), "folder" (a chosen folder,
   * Chrome and Edge ask permission) or "blobs" (small transfers held in memory with a Save link each, for
   * browsers that can do none of those).
   */
  async acceptTransfer({ mode } = {}) {
    const job = this.job;
    const { caps } = this.state;
    const how =
      mode ??
      (caps.canStage
        ? "staged"
        : caps.canStream
          ? "stream"
          : caps.canPickFolder
            ? "folder"
            : "blobs");
    try {
      let dest;
      if (how === "folder") {
        dest = await FolderDestination.pick();
      } else if (how === "stream" || how === "staged") {
        const out = new StreamDestination({
          onFrames: (frames) => this.set({ frames }),
        });
        dest =
          how === "staged"
            ? new StagedDestination({
                out,
                onChange: () => this.queueRefresh(),
              })
            : out;
        this.downloads = dest;
        await out.register().catch(() => {
          throw new Error(
            "This browser would not set up downloads for this page. Try saving into a folder instead, or use another browser.",
          );
        });
      } else {
        dest = new DownloadDestination();
        dest.onSaved = () => this.queueRefresh();
        this.downloads = dest;
      }
      this.set({ error: "" });
      this.destName = dest.name;
      await job.accept({ dest, overwrite: this.state.settings.overwrite });
    } catch (error) {
      if (error?.name === "SecurityError")
        this.fail(
          new Error(
            "Your browser does not let websites save into that folder. Choose a different one, or just press Start to save to your downloads.",
          ),
        );
      else if (error?.name !== "AbortError") this.fail(error);
    }
  }

  async verifyPresent() {
    this.job.verifyPresent();
  }

  finishNow() {
    void this.job.finish();
  }

  // ---- shared ----

  onLinkState(link, generation, state) {
    if (generation !== this.linkGeneration || link !== this.link) return;
    this.set({ link: { ...this.state.link, state } });
    if (state === "open") {
      this.stopNetWatch();
      this.closeRelay();
      void this.afterOpen(link);
    } else if (
      state === "lost" &&
      ["link", "connecting"].includes(this.state.step)
    ) {
      this.giveUpConnecting(link);
    }
  }

  /** The two browsers never reached each other. Say so, with what this browser found out. */
  giveUpConnecting(link) {
    const net = link.diagnostics();
    this.stopNetWatch();
    this.closeRelay();
    link.close();
    this.link = null;
    this.set({
      step: "noconnect",
      busy: false,
      link: { ...this.state.link, net },
    });
  }

  /** While the two browsers are finding each other, keep the facts on screen fresh and note how long it takes. */
  startNetWatch(link) {
    this.stopNetWatch();
    const started = Date.now();
    this.netTimer = setInterval(() => {
      if (this.link !== link) return;
      const waitedSeconds = Math.floor((Date.now() - started) / 1000);
      // Some failures never make the browser say "failed" (for example when it finds no addresses at all),
      // so the sender stops waiting after a fixed time.
      if (
        this.state.step === "connecting" &&
        waitedSeconds >= CONNECT_TIMEOUT_S
      )
        return this.giveUpConnecting(link);
      this.set({
        link: { ...this.state.link, net: link.diagnostics(), waitedSeconds },
      });
    }, 1000);
  }

  stopNetWatch() {
    clearInterval(this.netTimer);
    this.netTimer = null;
  }

  async afterOpen(link) {
    try {
      const type = await link.type();
      this.set({
        step: "transfer",
        link: { ...this.state.link, type, state: "open" },
      });
      const run = this.job.attach(link.conn);
      run.catch(() => undefined);
      // The invitation (and password, if any) already proved who is on the other end, so there is
      // nothing left to compare by hand.
      this.job.confirmReady();
      this.startTimers();
      this.queueRefresh();
    } catch (error) {
      this.fail(error);
    }
  }

  setPaused(paused) {
    this.job.setPaused(paused);
  }

  stopTransfer() {
    this.cancelResume();
    const peer = this.state.selectedPeer;
    if (this.hub && peer) this.hub.stopPeer(peer);
    else this.job?.stop();
  }

  // ---- coming back after a lost connection ----

  setStage(stage) {
    this.set({ link: { ...this.state.link, stage } });
  }

  /** Resolves true once the link is open, false if it fails or `ms` pass first. */
  waitOpen(link, ms) {
    return new Promise((resolve) => {
      if (link.state === "open") return resolve(true);
      let unsubscribe = () => {};
      const finish = (value) => {
        clearTimeout(timer);
        unsubscribe();
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), ms);
      unsubscribe = link.subscribe((state) => {
        if (state === "open") finish(true);
        else if (state === "lost" || state === "closed") finish(false);
      });
    });
  }

  /**
   * The connection dropped. Both pages rebuild it through the same invitation, with nobody sending anything:
   * the sender leaves a fresh offer, the receiver picks it up. It keeps trying until it works or the person gives up.
   */
  async resumeConnection() {
    if (this.resumeRunning || !this.session || this.state.role !== "receive")
      return;
    this.resumeRunning = true;
    const id = ++this.resumeId;
    try {
      while (this.resumeId === id && this.job?.phase === "lost") {
        const opened = await this.resumeAsReceiver(id);
        if (opened) return;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    } catch {
      /* the next loss starts it again */
    } finally {
      if (this.resumeId === id) this.resumeRunning = false;
    }
  }

  cancelResume() {
    this.resumeId += 1;
    this.resumeRunning = false;
  }

  /** Try again right away instead of waiting. */
  retryNow() {
    this.cancelResume();
    this.closeRelay();
    this.link?.close();
    this.link = null;
    void this.resumeConnection();
  }

  async resumeAsReceiver(id) {
    const s = this.session;
    this.closeRelay();
    this.link?.close();
    const link = new ReceiverLink();
    const generation = ++this.linkGeneration;
    this.link = link;
    link.subscribe((state) => this.onLinkState(link, generation, state));
    this.setStage(
      "Waiting for the sender to reconnect. You do not need to do anything.",
    );
    const mailbox = new Mailbox();
    this.mailbox = mailbox;
    this.relayTopics = s.topics;
    let offer;
    try {
      offer = await this.awaitOffer(mailbox, s, { timeoutMs: null });
    } catch (error) {
      if (!error.final) return false; // the relay was unreachable: try again
      // The sender said no, so coming back will not help.
      this.cancelResume();
      this.set({ notice: error.message });
      this.job?.stop();
      return true;
    }
    if (this.resumeId !== id) return false;
    this.setStage("The sender is back. Reconnecting…");
    await this.answerOffer(link, mailbox, s, offer);
    return this.waitOpen(link, CONNECT_TIMEOUT_S * 1000);
  }

  // ---- publishing state ----

  startTimers() {
    if (this.timer) return;
    this.timer = setInterval(() => this.refresh(), SNAPSHOT_INTERVAL_MS);
    this.sampleTimer = setInterval(() => this.sample(), 1000);
  }

  queueRefresh() {
    if (this.refreshQueued) return;
    this.refreshQueued = true;
    setTimeout(() => {
      this.refreshQueued = false;
      this.refresh();
    }, 0);
  }

  refresh() {
    const job = this.job;
    const peers = this.hub ? this.hub.summaries() : this.state.peers;
    if (!job) {
      if (this.hub) this.set({ peers });
      return;
    }
    const p = job.progress;
    const snapshot = p?.snapshot();
    this.set({
      peers,
      wake: this.wake.result,
      job: {
        phase: job.phase,
        paused: job.paused,
        localPaused: job.localPaused,
        peerPaused: job.peerPaused,
        error: job.error?.message ?? "",
        review: job.review ?? null,
        peer: job.peer,
        presentCount: job.presentCount ?? 0,
        verifying: Boolean(job.verifying),
        destName: this.destName ?? "",
        downloads: this.downloads?.saved ?? [],
        snapshot,
        progress: p,
        version: p?.version ?? 0,
      },
    });
    const phase = job.phase;
    if (phase === "lost" && this.state.role === "receive")
      void this.resumeConnection();
    if (phase === "receiving" || phase === "sending") void this.wake.start();
    else if (["finished", "stopped", "failed", "refused"].includes(phase))
      void this.wake.stop();
  }

  // ---- diagnostics: what a real long transfer needs measured ----

  sample() {
    const job = this.job;
    if (!job?.progress) return;
    const channels = this.link
      ? [this.link.channels.control, ...this.link.channels.data]
      : [];
    this.samples.push({
      t: Date.now(),
      bytesDone: job.progress.bytesVerified,
      speed: Math.round(job.progress.rate.bytesPerSecond(Date.now())),
      buffered: channels.reduce((sum, c) => sum + (c.bufferedAmount ?? 0), 0),
      channels: channels.map((c) => c.readyState),
      visibility: document.visibilityState,
      phase: job.phase,
    });
    if (this.samples.length > 14_400) this.samples.shift();
  }

  diagnostics() {
    return JSON.stringify(
      {
        app: APP_VERSION,
        exportedAt: new Date().toISOString(),
        userAgent: navigator.userAgent,
        capabilities: this.state.caps,
        connection: this.state.link.type,
        wakeLock: this.wake.result,
        phase: this.job?.phase,
        events: this.job?.progress?.events ?? [],
        samples: this.samples,
      },
      null,
      2,
    );
  }
}
