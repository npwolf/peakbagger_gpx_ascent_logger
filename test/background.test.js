const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createFakeTabs,
  loadBackground,
  serialize,
  waitFor,
} = require("./helpers");

const HOME = "https://peakbagger.com/Default.aspx";
const API_URL = "https://peakbagger.com/Async/pllbb2.aspx?miny=1";
const NO_RECEIVER = () => {
  throw new Error(
    "Could not establish connection. Receiving end does not exist."
  );
};

// A content script on a real, cleared page that answers fetches with `text`.
function realPage(text = "<ts/>") {
  return (message) => {
    if (message.action === "pbPing") return { ready: true, challenged: false };
    if (message.action === "pbFetch") return { ok: true, status: 200, text };
  };
}

// A tab that shows the Cloudflare interstitial until `clearsAt` ms of virtual
// time, then the real page. `clock` is read lazily since the background
// (and its clock) is created after the tab handler factory.
function challengeThenRealPage(env, clearsAt, text = "<ts/>") {
  return (message) => {
    if (env.clock.now < clearsAt) {
      if (message.action === "pbPing") return { ready: true, challenged: true };
      return { ok: false, challenged: true };
    }
    return realPage(text)(message);
  };
}

test.describe("pbFetch", () => {
  test("reuses an open peakbagger tab", async () => {
    const tabs = createFakeTabs({
      openTabs: [{ id: 1, url: HOME, handler: realPage("<from-open-tab/>") }],
    });
    const { context } = loadBackground({ tabs });

    assert.equal(await context.pbFetch(API_URL), "<from-open-tab/>");
    assert.equal(tabs.log.created.length, 0);
  });

  test("opens a hidden tab when no peakbagger tab is open, then closes it", async () => {
    const tabs = createFakeTabs({ newTabHandler: () => realPage("<new/>") });
    const { context } = loadBackground({ tabs });

    assert.equal(await context.pbFetch(API_URL), "<new/>");
    assert.equal(tabs.log.created.length, 1);
    assert.equal(tabs.log.created[0].url, HOME);
    assert.equal(tabs.log.created[0].active, false);
    await waitFor(() => tabs.log.removed.length === 1);
    assert.deepEqual(tabs.log.removed, [tabs.log.created[0].id]);
  });

  test("falls through to a new tab when the open tab is challenged", async () => {
    const tabs = createFakeTabs({
      openTabs: [
        {
          id: 1,
          url: HOME,
          handler: () => ({ ok: false, challenged: true }),
        },
      ],
      newTabHandler: () => realPage("<fresh/>"),
    });
    const { context } = loadBackground({ tabs });

    assert.equal(await context.pbFetch(API_URL), "<fresh/>");
    assert.equal(tabs.log.created.length, 1);
  });

  test("falls through when an open tab has no content script", async () => {
    const tabs = createFakeTabs({
      openTabs: [{ id: 1, url: HOME, handler: NO_RECEIVER }],
      newTabHandler: () => realPage("<fresh/>"),
    });
    const { context } = loadBackground({ tabs });

    assert.equal(await context.pbFetch(API_URL), "<fresh/>");
  });

  test("waits for the content script to come up in a new tab", async () => {
    const env = {};
    const tabs = createFakeTabs({
      newTabHandler: () => (message) =>
        env.clock.now < 2000 ? NO_RECEIVER() : realPage("<late/>")(message),
    });
    Object.assign(env, loadBackground({ tabs }));

    assert.equal(await env.context.pbFetch(API_URL), "<late/>");
  });

  test("waits out a challenge that clears on its own, without showing the tab", async () => {
    const env = {};
    const tabs = createFakeTabs({
      newTabHandler: () => challengeThenRealPage(env, 3000, "<cleared/>"),
    });
    Object.assign(env, loadBackground({ tabs }));

    assert.equal(await env.context.pbFetch(API_URL), "<cleared/>");
    assert.deepEqual(tabs.log.activated, []);
  });

  test("shows the tab when a challenge needs the user", async () => {
    const env = {};
    const tabs = createFakeTabs({
      newTabHandler: () => challengeThenRealPage(env, 30000, "<solved/>"),
    });
    Object.assign(env, loadBackground({ tabs }));

    assert.equal(await env.context.pbFetch(API_URL), "<solved/>");
    assert.deepEqual(tabs.log.activated, [tabs.log.created[0].id]);
  });

  test("gives up with a clear error when the challenge never clears", async () => {
    const env = {};
    const tabs = createFakeTabs({
      newTabHandler: () => challengeThenRealPage(env, Infinity),
    });
    Object.assign(env, loadBackground({ tabs }));

    await assert.rejects(env.context.pbFetch(API_URL), /security check/);
    await waitFor(() => tabs.log.removed.length === 1);
  });

  test("reloads and retries once when the fetch itself is challenged", async () => {
    let fetches = 0;
    const tabs = createFakeTabs({
      newTabHandler: () => (message) => {
        if (message.action === "pbPing") {
          return { ready: true, challenged: false };
        }
        fetches++;
        return fetches === 1
          ? { ok: false, challenged: true }
          : { ok: true, status: 200, text: "<retried/>" };
      },
    });
    const { context } = loadBackground({ tabs });

    assert.equal(await context.pbFetch(API_URL), "<retried/>");
    assert.equal(tabs.log.reloaded.length, 1);
  });

  test("does not retry forever when every fetch is challenged", async () => {
    const tabs = createFakeTabs({
      newTabHandler: () => (message) =>
        message.action === "pbPing"
          ? { ready: true, challenged: false }
          : { ok: false, challenged: true },
    });
    const { context } = loadBackground({ tabs });

    await assert.rejects(context.pbFetch(API_URL), /security check/);
    assert.equal(tabs.log.reloaded.length, 1);
  });

  test("reports HTTP errors", async () => {
    const tabs = createFakeTabs({
      openTabs: [
        {
          id: 1,
          url: HOME,
          handler: () => ({ ok: false, status: 500, text: "" }),
        },
      ],
      newTabHandler: () => (message) =>
        message.action === "pbPing"
          ? { ready: true, challenged: false }
          : { ok: false, status: 500, text: "" },
    });
    const { context } = loadBackground({ tabs });

    await assert.rejects(context.pbFetch(API_URL), /HTTP 500/);
  });
});

test.describe("refreshSession", () => {
  test("reads and caches the climber id from the home page", async () => {
    const tabs = createFakeTabs({
      openTabs: [
        {
          id: 1,
          url: HOME,
          handler: realPage(
            'Logged in: X <a href="climber/climber.aspx?cid=4242">My Home Page</a>'
          ),
        },
      ],
    });
    const { send, local } = loadBackground({ tabs });

    assert.deepEqual(await send({ action: "refreshSession" }), {
      climberId: "4242",
    });
    assert.equal(local.data.pbSession.climberId, "4242");
  });

  test("clears the cache when logged out", async () => {
    const tabs = createFakeTabs({
      openTabs: [
        {
          id: 1,
          url: HOME,
          handler: realPage('<a href="Login.aspx">Login</a>'),
        },
      ],
    });
    const { send, local } = loadBackground({
      tabs,
      localStorage: { pbSession: { climberId: "1" } },
    });

    assert.deepEqual(await send({ action: "refreshSession" }), {
      climberId: null,
    });
    assert.equal(local.data.pbSession, undefined);
  });

  test("returns the error when peakbagger cannot be reached", async () => {
    const env = {};
    const tabs = createFakeTabs({
      newTabHandler: () => challengeThenRealPage(env, Infinity),
    });
    Object.assign(env, loadBackground({ tabs }));

    const response = await env.send({ action: "refreshSession" });
    assert.match(response.error, /security check/);
  });
});

test.describe("peak lookups", () => {
  test("getPeaksInBoundingBox requests the bounding-box endpoint", async () => {
    const urls = [];
    const tabs = createFakeTabs({
      openTabs: [
        {
          id: 1,
          url: HOME,
          handler: (message) => {
            urls.push(message.url);
            return { ok: true, status: 200, text: "<ts/>" };
          },
        },
      ],
    });
    const { send } = loadBackground({ tabs });

    const response = await send({
      action: "getPeaksInBoundingBox",
      boundingBox: { miny: 1, maxy: 2, minx: 3, maxx: 4 },
    });
    assert.deepEqual(response, { peaksText: "<ts/>" });
    assert.equal(
      urls[0],
      "https://peakbagger.com/Async/pllbb2.aspx?miny=1&maxy=2&minx=3&maxx=4"
    );
  });

  test("searchPeaks encodes the search text", async () => {
    const urls = [];
    const tabs = createFakeTabs({
      openTabs: [
        {
          id: 1,
          url: HOME,
          handler: (message) => {
            urls.push(message.url);
            return { ok: true, status: 200, text: "<pb/>" };
          },
        },
      ],
    });
    const { send } = loadBackground({ tabs });

    await send({
      action: "searchPeaks",
      searchText: "Mt St. Helens",
      userId: 7,
    });
    assert.equal(
      urls[0],
      "https://peakbagger.com/m/ps.aspx?s=Mt%20St.%20Helens&c=7&lang=en"
    );
  });

  test("lookup failures come back as { error }", async () => {
    const env = {};
    const tabs = createFakeTabs({
      newTabHandler: () => challengeThenRealPage(env, Infinity),
    });
    Object.assign(env, loadBackground({ tabs }));

    const response = await env.send({
      action: "searchPeaks",
      searchText: "x",
      userId: 1,
    });
    assert.match(response.error, /security check/);
  });
});

test.describe("draft jobs", () => {
  const peakData = (id) => ({ id, peakCoordinates: { lat: 1, lon: 2 } });

  test("draftPBAscent opens the editor and stores a job for its tab", async () => {
    const tabs = createFakeTabs();
    const { send, session } = loadBackground({ tabs });

    await send({ action: "draftPBAscent", userId: 9, peakData: peakData(55) });

    const [tab] = tabs.log.created;
    assert.equal(
      tab.url,
      "https://peakbagger.com/climber/ascentedit.aspx?pid=55&cid=9"
    );
    assert.equal(tab.active, true);
    assert.deepEqual(session.data.draftJobs[tab.id], {
      peakData: peakData(55),
      stage: "fill",
      attempts: 0,
    });
  });

  test("content scripts get, update and finish only their own tab's job", async () => {
    const tabs = createFakeTabs();
    const { send } = loadBackground({ tabs });
    await send({ action: "draftPBAscent", userId: 9, peakData: peakData(1) });
    await send({ action: "draftPBAscent", userId: 9, peakData: peakData(2) });
    const [first, second] = tabs.log.created;
    const from = (tab) => ({ tab: { id: tab.id } });

    assert.equal(
      (await send({ action: "getDraftJob" }, from(second))).job.peakData.id,
      2
    );

    await send(
      {
        action: "updateDraftJob",
        changes: { stage: "preview", attempts: 1 },
      },
      from(first)
    );
    const { job } = await send({ action: "getDraftJob" }, from(first));
    assert.equal(job.stage, "preview");
    assert.equal(job.attempts, 1);

    await send({ action: "finishDraftJob" }, from(first));
    assert.deepEqual(await send({ action: "getDraftJob" }, from(first)), {
      job: null,
    });
    assert.notEqual(
      (await send({ action: "getDraftJob" }, from(second))).job,
      null
    );
  });

  test("a tab with no job gets null", async () => {
    const { send } = loadBackground();
    assert.deepEqual(
      await send({ action: "getDraftJob" }, { tab: { id: 1 } }),
      {
        job: null,
      }
    );
  });

  test("updating a finished job does not recreate it", async () => {
    const { send, session } = loadBackground();
    await send(
      { action: "updateDraftJob", changes: { stage: "preview" } },
      { tab: { id: 1 } }
    );
    assert.deepEqual(serialize(session.data.draftJobs), {});
  });

  test("closing the tab drops its job", async () => {
    const tabs = createFakeTabs();
    const { send, session } = loadBackground({ tabs });
    await send({ action: "draftPBAscent", userId: 9, peakData: peakData(1) });
    const [tab] = tabs.log.created;

    await tabs.api.remove(tab.id);
    await waitFor(() => !(tab.id in session.data.draftJobs));
  });

  test("draftMultiplePBAscents opens editors one at a time, only the first in front", async () => {
    const tabs = createFakeTabs();
    const { send, session } = loadBackground({ tabs });

    await send({
      action: "draftMultiplePBAscents",
      userId: 9,
      peaksData: [peakData(1), peakData(2), peakData(3)],
    });

    assert.deepEqual(
      tabs.log.created.map((tab) => [
        tab.url.match(/pid=(\d+)/)[1],
        tab.active,
      ]),
      [
        ["1", true],
        ["2", false],
        ["3", false],
      ]
    );
    assert.equal(Object.keys(session.data.draftJobs).length, 3);
  });
});
