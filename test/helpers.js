// Test harness for the extension's plain browser scripts. They are not
// modules, so each test loads them as scripts into a fresh jsdom window (for
// content scripts) or a vm context (for the service worker), with a fake
// `chrome` API and, for the service worker, a fake clock.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { JSDOM, VirtualConsole } = require("jsdom");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

// Chrome serialises extension messages, which also strips the page realm's
// prototypes so results compare cleanly with deepStrictEqual.
const serialize = (value) =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));

// --- Fake chrome.storage -----------------------------------------------------

function createStorageArea(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(keys) {
      if (keys == null) return { ...data };
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of list) {
        if (key in data) out[key] = structuredClone(data[key]);
      }
      return out;
    },
    async set(items) {
      Object.assign(data, structuredClone(items));
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
    },
  };
}

function createEvent() {
  const listeners = [];
  return {
    listeners,
    addListener: (fn) => listeners.push(fn),
    removeListener: (fn) => {
      const index = listeners.indexOf(fn);
      if (index >= 0) listeners.splice(index, 1);
    },
    dispatch: (...args) => listeners.slice().forEach((fn) => fn(...args)),
  };
}

// --- Content script environment ----------------------------------------------

// Loads `scripts` into a jsdom window built from `html`, at `url`.
// `onMessage(request)` answers chrome.runtime.sendMessage from the page.
function loadContentScripts({
  html,
  url = "https://peakbagger.com/",
  scripts,
  onMessage = async () => undefined,
  storage = {},
}) {
  const virtualConsole = new VirtualConsole(); // keep test output quiet
  const dom = new JSDOM(html, {
    url,
    runScripts: "outside-only",
    virtualConsole,
  });
  const { window } = dom;

  const sent = [];
  const runtimeOnMessage = createEvent();
  const local = createStorageArea(storage);
  window.chrome = {
    runtime: {
      onMessage: runtimeOnMessage,
      sendMessage: async (request) => {
        const message = serialize(request);
        sent.push(message);
        return serialize(await onMessage(message));
      },
    },
    storage: { local },
  };
  const alerts = [];
  window.alert = (message) => alerts.push(message);
  window.console = { log() {}, error() {}, warn() {} };

  // jsdom has no DataTransfer; a minimal one is enough to build a FileList-ish.
  window.DataTransfer = class {
    constructor() {
      const files = [];
      this.files = files;
      this.items = { add: (file) => files.push(file) };
    }
  };

  for (const script of scripts) window.eval(read(script));

  // Deliver a chrome.runtime message to the page's listeners the way Chrome
  // does, resolving with whatever the listener passes to sendResponse.
  function deliver(request) {
    return new Promise((done) => {
      const resolve = (value) => done(serialize(value));
      let isAsync = false;
      for (const listener of runtimeOnMessage.listeners) {
        if (listener(serialize(request), {}, resolve) === true) isAsync = true;
      }
      if (!isAsync) setImmediate(() => resolve(undefined));
    });
  }

  return {
    dom,
    window,
    document: window.document,
    sent,
    alerts,
    local,
    deliver,
  };
}

// --- Service worker environment ----------------------------------------------

// A virtual clock: timers fire in due order as soon as the event loop is
// otherwise idle, so code that sleeps or polls for minutes runs instantly.
function createClock() {
  let now = 0;
  let nextId = 0;
  let scheduled = false;
  const timers = [];
  function schedule() {
    if (scheduled || !timers.length) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      timers.sort((a, b) => a.due - b.due || a.id - b.id);
      const timer = timers.shift();
      if (timer) {
        now = Math.max(now, timer.due);
        timer.fn();
      }
      schedule();
    });
  }
  class FakeDate extends Date {
    static now() {
      return now;
    }
  }
  return {
    get now() {
      return now;
    },
    Date: FakeDate,
    setTimeout(fn, ms = 0) {
      const timer = { id: ++nextId, due: now + ms, fn };
      timers.push(timer);
      schedule();
      return timer.id;
    },
    clearTimeout(id) {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
  };
}

// A fake chrome.tabs. Each tab has a `handler(message)` standing in for the
// content scripts in it: return a value to answer, or throw to simulate
// "Receiving end does not exist". New tabs get `newTabHandler(tab)`.
// Navigations go "loading" at once and "complete" on the next turn of the
// event loop, firing onUpdated like Chrome does; `log.navigated` records them.
// With `instantLoad`, navigations complete synchronously, before the caller
// can even attach a listener (a cached page can beat the background script).
function createFakeTabs({ openTabs = [], newTabHandler, instantLoad } = {}) {
  let nextId = 100;
  const tabs = new Map();
  const log = {
    created: [],
    removed: [],
    activated: [],
    reloaded: [],
    navigated: [],
  };
  const onUpdated = createEvent();
  const onRemoved = createEvent();

  for (const tab of openTabs) {
    tabs.set(tab.id, { windowId: 1, status: "complete", ...tab });
  }

  function navigate(tab, url) {
    tab.url = url;
    tab.status = "loading";
    log.navigated.push({ tabId: tab.id, url });
    onUpdated.dispatch(tab.id, { status: "loading" }, tab);
    const complete = () => {
      if (!tabs.has(tab.id) || tab.url !== url) return;
      tab.status = "complete";
      onUpdated.dispatch(tab.id, { status: "complete" }, tab);
    };
    if (instantLoad) complete();
    else setImmediate(complete);
  }

  const api = {
    onUpdated,
    onRemoved,
    async query({ url }) {
      const prefix = url.replace(/\*$/, "");
      return [...tabs.values()].filter((tab) => tab.url.startsWith(prefix));
    },
    async create({ url, active = true }) {
      const tab = { id: nextId++, url, active, windowId: 1 };
      tab.handler = newTabHandler ? newTabHandler(tab) : () => undefined;
      tabs.set(tab.id, tab);
      log.created.push({ id: tab.id, url, active });
      navigate(tab, url);
      return { id: tab.id, url, active, windowId: 1 };
    },
    async get(tabId) {
      if (!tabs.has(tabId)) throw new Error(`No tab with id: ${tabId}.`);
      return tabs.get(tabId);
    },
    async update(tabId, { url, ...props }) {
      const tab = await api.get(tabId);
      Object.assign(tab, props);
      if (props.active) log.activated.push(tabId);
      if (url) navigate(tab, url);
      return tab;
    },
    async reload(tabId) {
      const tab = await api.get(tabId);
      log.reloaded.push(tabId);
      if (tab.onReload) tab.onReload();
      navigate(tab, tab.url);
    },
    async remove(tabId) {
      tabs.delete(tabId);
      log.removed.push(tabId);
      onRemoved.dispatch(tabId, {});
    },
    async sendMessage(tabId, message) {
      const tab = tabs.get(tabId);
      if (!tab) throw new Error(`No tab with id: ${tabId}.`);
      return tab.handler(message);
    },
  };
  return { api, tabs, log };
}

function loadBackground({ tabs = createFakeTabs(), localStorage = {} } = {}) {
  const clock = createClock();
  const runtimeOnMessage = createEvent();
  const local = createStorageArea(localStorage);
  const session = createStorageArea();
  const chrome = {
    tabs: tabs.api,
    windows: { update: async () => ({}) },
    runtime: { onMessage: runtimeOnMessage },
    storage: { local, session },
  };
  const context = vm.createContext({
    chrome,
    console: { log() {}, error() {}, warn() {} },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    Date: clock.Date,
    Error,
    Promise,
  });
  vm.runInContext(read("background.js"), context, {
    filename: "background.js",
  });

  // Send a runtime message as if from a content script or the popup.
  function send(request, sender = {}) {
    return new Promise((done) => {
      const resolve = (value) => done(serialize(value));
      let isAsync = false;
      for (const listener of runtimeOnMessage.listeners) {
        if (listener(request, sender, resolve) === true) isAsync = true;
      }
      if (!isAsync) resolve(undefined);
    });
  }

  return { context, chrome, clock, tabs, local, session, send };
}

// Polls (on real time) until `predicate` is truthy.
async function waitFor(predicate, { timeoutMs = 2000 } = {}) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

module.exports = {
  read,
  serialize,
  createFakeTabs,
  loadBackground,
  loadContentScripts,
  waitFor,
};
