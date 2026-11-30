const test = require("node:test");
const assert = require("node:assert/strict");
const { loadContentScripts, waitFor } = require("./helpers");

const LOGGED_IN_PAGE = `<!doctype html><title>Peakbagger.com Home Page</title>
  <body>Logged in: Test Climber
  <a href="climber/climber.aspx?cid=12345">My Home Page</a></body>`;
const LOGGED_OUT_PAGE = `<!doctype html><title>Peakbagger.com Home Page</title>
  <body><a href="Climber/Login.aspx">Login</a></body>`;
const CHALLENGE_PAGE = `<!doctype html><title>Just a moment...</title>
  <body><div id="challenge-stage"></div></body>`;
const PLAIN_PAGE = "<!doctype html><title>Peak List</title><body>A list</body>";

function load(html, storage) {
  return loadContentScripts({
    html,
    scripts: ["cf-challenge.js", "pb-session.js"],
    storage,
  });
}

const fakeResponse = (status, text, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  text: async () => text,
});

test.describe("isCloudflareChallengePage", () => {
  for (const title of [
    "Just a moment...",
    "Attention Required! | Cloudflare",
    "Checking your browser before accessing peakbagger.com",
  ]) {
    test(`detects title "${title}"`, () => {
      const { window } = load(`<title>${title}</title>`);
      assert.equal(window.isCloudflareChallengePage(), true);
    });
  }

  for (const id of ["challenge-form", "challenge-running", "challenge-stage"]) {
    test(`detects #${id}`, () => {
      const { window } = load(`<title>x</title><div id="${id}"></div>`);
      assert.equal(window.isCloudflareChallengePage(), true);
    });
  }

  test("does not flag a real page that loads Cloudflare's bot script", () => {
    const { window } = load(`<title>Ascent Editor - Peakbagger.com</title>
      <script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>
      <h1>Ascent of Mount Rainier</h1>`);
    assert.equal(window.isCloudflareChallengePage(), false);
  });
});

test.describe("isCloudflareChallengeResponse", () => {
  const { window } = load(PLAIN_PAGE);

  test("detects the cf-mitigated header", () => {
    const response = fakeResponse(403, "", { "cf-mitigated": "challenge" });
    assert.equal(window.isCloudflareChallengeResponse(response, ""), true);
  });

  test("detects a 403 challenge body without the header", () => {
    const body = "<script>window._cf_chl_opt={}</script>";
    assert.equal(
      window.isCloudflareChallengeResponse(fakeResponse(403, body), body),
      true
    );
  });

  test("passes an ordinary response", () => {
    const body = "<?xml version='1.0'?><ts></ts>";
    assert.equal(
      window.isCloudflareChallengeResponse(fakeResponse(200, body), body),
      false
    );
  });

  test("passes an ordinary error that is not a challenge", () => {
    assert.equal(
      window.isCloudflareChallengeResponse(fakeResponse(500, "oops"), "oops"),
      false
    );
  });
});

test.describe("session caching", () => {
  test("caches the climber id from a logged-in page", async () => {
    const { local } = load(LOGGED_IN_PAGE);
    await waitFor(() => local.data.pbSession);
    assert.equal(local.data.pbSession.climberId, "12345");
  });

  test("clears the cache on a logged-out page", async () => {
    const { local } = load(LOGGED_OUT_PAGE, {
      pbSession: { climberId: "1" },
    });
    await waitFor(() => !local.data.pbSession);
  });

  test("keeps the cache on a challenge page", async () => {
    const { local } = load(CHALLENGE_PAGE, { pbSession: { climberId: "1" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(local.data.pbSession, { climberId: "1" });
  });

  test("keeps the cache on a page without the usual header", async () => {
    const { local } = load(PLAIN_PAGE, { pbSession: { climberId: "1" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(local.data.pbSession, { climberId: "1" });
  });
});

test.describe("message handling", () => {
  test("pbPing reports a ready real page", async () => {
    const { deliver } = load(LOGGED_IN_PAGE);
    const { documentId, ...state } = await deliver({ action: "pbPing" });
    assert.deepEqual(state, { ready: true, challenged: false });
    assert.equal(typeof documentId, "string");
  });

  test("pbPing reports a challenge page", async () => {
    const { deliver } = load(CHALLENGE_PAGE);
    const { documentId, ...state } = await deliver({ action: "pbPing" });
    assert.deepEqual(state, { ready: true, challenged: true });
    assert.equal(typeof documentId, "string");
  });

  test("pbFetch returns the response body", async () => {
    const { window, deliver } = load(LOGGED_IN_PAGE);
    const requests = [];
    window.fetch = async (url, options) => {
      requests.push({ url, options });
      return fakeResponse(200, "<ts/>");
    };
    const result = await deliver({ action: "pbFetch", url: "/Async/x" });
    assert.deepEqual(result, { ok: true, status: 200, text: "<ts/>" });
    assert.equal(requests[0].options.credentials, "include");
  });

  test("pbFetch flags a challenged response", async () => {
    const { window, deliver } = load(LOGGED_IN_PAGE);
    window.fetch = async () =>
      fakeResponse(403, "", { "cf-mitigated": "challenge" });
    const result = await deliver({ action: "pbFetch", url: "/Async/x" });
    assert.equal(result.challenged, true);
    assert.equal(result.ok, false);
  });

  test("pbFetch does not fetch from a challenge page", async () => {
    const { window, deliver } = load(CHALLENGE_PAGE);
    let fetched = false;
    window.fetch = async () => {
      fetched = true;
    };
    const result = await deliver({ action: "pbFetch", url: "/Async/x" });
    assert.equal(result.ok, false);
    assert.equal(result.challenged, true);
    assert.equal(fetched, false);
  });

  test("pbFetch reports network errors", async () => {
    const { window, deliver } = load(LOGGED_IN_PAGE);
    window.fetch = async () => {
      throw new Error("Failed to fetch");
    };
    const result = await deliver({ action: "pbFetch", url: "/Async/x" });
    assert.deepEqual(result, { ok: false, error: "Failed to fetch" });
  });

  test("each page load gets its own documentId, reported on challenged fetches", async () => {
    const first = load(LOGGED_IN_PAGE);
    const second = load(LOGGED_IN_PAGE);
    const ping1 = await first.deliver({ action: "pbPing" });
    const ping2 = await second.deliver({ action: "pbPing" });
    assert.notEqual(ping1.documentId, ping2.documentId);
    assert.equal(
      (await first.deliver({ action: "pbPing" })).documentId,
      ping1.documentId
    );

    first.window.fetch = async () =>
      fakeResponse(403, "", { "cf-mitigated": "challenge" });
    const result = await first.deliver({ action: "pbFetch", url: "/x" });
    assert.equal(result.documentId, ping1.documentId);
  });
});
