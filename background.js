// peakbagger.com is behind Cloudflare, which serves a bot challenge to any
// request made from the extension's own origin. Requests only succeed from a
// real top-level peakbagger.com document, so every call to the site is handed
// to the pb-session.js content script running in a peakbagger tab. An already
// open tab is reused; otherwise a background tab is opened and closed again.
//
// Even a real tab is sometimes shown Cloudflare's "Just a moment..."
// interstitial. Nothing here assumes the first page load is the real page:
// we poll the tab's content script until it reports the real page, and bring
// the tab forward if the check needs the user.
const PB_ORIGIN_MATCH = "https://peakbagger.com/*";
const PB_HOME_PAGE = "https://peakbagger.com/Default.aspx";
const CHALLENGE_SHOW_AFTER_MS = 8000;
const CHALLENGE_TIMEOUT_MS = 120000;
// Background checks (the popup's login check) never bring a tab forward, so
// they give up quickly instead of leaving the user waiting.
const QUIET_TIMEOUT_MS = 20000;
const DRAFT_JOB_PREFIX = "draftJob:";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class ChallengeError extends Error {}

// Resolves once the tab has finished loading a page matching `urlPrefix`.
// The listener is registered before the current state is checked, so a load
// that completed before this was called is not missed.
function waitForTabComplete(tabId, urlPrefix, timeoutMs) {
  return new Promise((resolve, reject) => {
    const done = (error) => {
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(
      () => done(new Error("Timed out loading peakbagger.com.")),
      timeoutMs
    );
    const isLoaded = (tab) =>
      tab.status === "complete" && (tab.url || "").startsWith(urlPrefix);
    function listener(updatedTabId, _info, tab) {
      if (updatedTabId === tabId && isLoaded(tab)) done();
    }
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then(
      (tab) => isLoaded(tab) && done(),
      (error) => done(error)
    );
  });
}

async function showTab(tabId) {
  const tab = await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}

// Polls the tab's content script until it is loaded and showing a real
// peakbagger page. Handles the content script not being registered yet, and
// the Cloudflare interstitial (which reloads into the real page once passed).
//
// interactive: if the check doesn't clear on its own, bring the tab forward so
//   the user can complete it (and record that in `view.shown`). Otherwise give
//   up after QUIET_TIMEOUT_MS without ever showing the tab.
// staleDocumentId: ignore answers from this document (used after a reload,
//   when the old page can still answer until the new one replaces it).
async function waitForPeakbaggerReady(
  tabId,
  { interactive = true, staleDocumentId = null, view = {} } = {}
) {
  const start = Date.now();
  const timeoutMs = interactive ? CHALLENGE_TIMEOUT_MS : QUIET_TIMEOUT_MS;
  let challenged = false;
  while (Date.now() - start < timeoutMs) {
    try {
      const state = await chrome.tabs.sendMessage(tabId, { action: "pbPing" });
      const fresh = state && state.documentId !== staleDocumentId;
      if (fresh && state.ready && !state.challenged) return;
      if (fresh && state.challenged) challenged = true;
    } catch {
      // No content script yet (still loading, or mid-reload). Keep polling,
      // but stop if the tab is gone.
      await chrome.tabs.get(tabId);
    }
    if (challenged && Date.now() - start > CHALLENGE_SHOW_AFTER_MS) {
      if (!interactive) {
        throw new ChallengeError(
          "Peakbagger is showing a security check. Open peakbagger.com, complete it, then try again."
        );
      }
      if (!view.shown) {
        view.shown = true;
        await showTab(tabId);
      }
    }
    await sleep(500);
  }
  if (challenged) {
    throw new ChallengeError(
      "Peakbagger's security check did not complete. Finish it in the peakbagger.com tab and try again."
    );
  }
  throw new Error("Timed out waiting for peakbagger.com to load.");
}

async function fetchViaPeakbaggerTab(tabId, url) {
  const result = await chrome.tabs.sendMessage(tabId, {
    action: "pbFetch",
    url,
  });
  if (!result) {
    throw new Error("No response from the peakbagger.com tab.");
  }
  if (result.challenged) {
    const error = new ChallengeError("Peakbagger asked for a security check.");
    error.documentId = result.documentId;
    throw error;
  }
  if (result.error) {
    throw new Error(result.error);
  }
  if (!result.ok) {
    throw new Error(`Peakbagger returned HTTP ${result.status}.`);
  }
  return result.text;
}

async function pbFetch(url, { interactive = true } = {}) {
  const openTabs = await chrome.tabs.query({ url: PB_ORIGIN_MATCH });
  for (const tab of openTabs) {
    try {
      return await fetchViaPeakbaggerTab(tab.id, url);
    } catch (error) {
      // Tabs loaded before this extension have no content script in them, the
      // user may close a tab mid-flight, and a tab whose clearance expired is
      // challenged. Fall through to a fresh tab, whose top-level load can pass
      // the check.
      console.log("Peakbagger tab unusable, trying another:", error.message);
    }
  }

  const tab = await chrome.tabs.create({ url: PB_HOME_PAGE, active: false });
  const view = { shown: false };
  try {
    // A fetch can still be challenged right after the page itself passed, so
    // allow one reload-and-retry.
    let staleDocumentId = null;
    for (let attempt = 0; ; attempt++) {
      await waitForPeakbaggerReady(tab.id, {
        interactive,
        staleDocumentId,
        view,
      });
      try {
        return await fetchViaPeakbaggerTab(tab.id, url);
      } catch (error) {
        if (!(error instanceof ChallengeError) || attempt >= 1) throw error;
        staleDocumentId = error.documentId ?? null;
        await chrome.tabs.reload(tab.id);
      }
    }
  } finally {
    // A tab we brought forward is now the user's: they may be mid-check, or
    // our error message may have told them to finish the check in it.
    if (!view.shown) chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// --- Login state -----------------------------------------------------------

// Mirrors findClimberId in pb-session.js: the "My Home Page" link's cid.
const HOME_LINK_PATTERN =
  /<a\b[^>]*\bhref\s*=\s*["'][^"']*[?&](?:amp;)?cid=(\d+)[^"']*["'][^>]*>\s*(?:<[^>]+>\s*)*My Home Page\s*</i;

function looksLoggedOut(html) {
  return !html.includes("Logged in:") && /ogin\.aspx/i.test(html);
}

// pb-session.js caches the climber id whenever the user visits peakbagger.
// When nothing is cached yet, fetch the home page through a tab and read it.
// This runs from the popup, which closes if another tab is focused, so it
// never brings a tab forward.
async function refreshSession() {
  const text = await pbFetch(PB_HOME_PAGE, { interactive: false });
  const match = text.match(HOME_LINK_PATTERN);
  if (match) {
    const pbSession = { climberId: match[1], updatedAt: Date.now() };
    await chrome.storage.local.set({ pbSession });
    return { climberId: match[1] };
  }
  // The peakbagger tab's own content script may have cached the session even
  // if the markup didn't match here.
  const { pbSession } = await chrome.storage.local.get("pbSession");
  if (pbSession && pbSession.climberId && !looksLoggedOut(text)) {
    return { climberId: pbSession.climberId };
  }
  if (looksLoggedOut(text)) await chrome.storage.local.remove("pbSession");
  return { climberId: null };
}

// --- Drafting ascents ------------------------------------------------------

// Each ascent editor tab gets a job in session storage under its own key.
// content.js pulls its job whenever a page loads in that tab, so a Cloudflare
// interstitial (before the editor, or after clicking Preview) only delays the
// work instead of losing it. Only that tab's content script reads or writes
// its key, one message at a time, so no locking is needed.
const jobKey = (tabId) => `${DRAFT_JOB_PREFIX}${tabId}`;

async function getDraftJob(tabId) {
  const key = jobKey(tabId);
  const { [key]: job } = await chrome.storage.session.get(key);
  return job || null;
}

async function updateDraftJob(tabId, changes) {
  const job = await getDraftJob(tabId);
  if (!job) return; // finished or closed; don't recreate it
  await chrome.storage.session.set({
    [jobKey(tabId)]: { ...job, ...changes },
  });
}

function finishDraftJob(tabId) {
  return chrome.storage.session.remove(jobKey(tabId));
}

chrome.tabs.onRemoved.addListener((tabId) => {
  finishDraftJob(tabId);
});

async function draftPBAscent(userId, peakData, active = true) {
  const url = `https://peakbagger.com/climber/ascentedit.aspx?pid=${peakData.id}&cid=${userId}`;
  // Store the job before the editor starts loading, so even a very fast load
  // finds it.
  const tab = await chrome.tabs.create({ url: "about:blank", active });
  await chrome.storage.session.set({
    [jobKey(tab.id)]: { peakData, stage: "fill", attempts: 0 },
  });
  await chrome.tabs.update(tab.id, { url });
  return tab;
}

async function draftMultiplePBAscents(userId, peaksData) {
  // Open the editors one at a time: a burst of simultaneous page loads is
  // exactly what makes Cloudflare start challenging.
  for (const [index, peakData] of peaksData.entries()) {
    try {
      const tab = await draftPBAscent(userId, peakData, index === 0);
      if (index < peaksData.length - 1) {
        await waitForTabComplete(
          tab.id,
          "https://peakbagger.com/",
          20000
        ).catch(() => {});
        await sleep(1000);
      }
    } catch (error) {
      console.error("Error opening ascent editor:", error);
    }
  }
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  console.log("Background received:", request.action);

  const respond = (promise) => {
    promise
      .then((data) => sendResponse(data))
      .catch((error) => sendResponse({ error: error.message }));
    return true; // Keep the message channel open for the async response
  };

  switch (request.action) {
    case "getPeaksInBoundingBox":
      return respond(handlePeaksInBoundingBox(request.boundingBox));
    case "searchPeaks":
      return respond(handlePeakSearch(request.searchText, request.userId));
    case "refreshSession":
      return respond(refreshSession());
    case "draftPBAscent":
      return respond(
        draftPBAscent(request.userId, request.peakData).then(() => ({}))
      );
    case "draftMultiplePBAscents":
      return respond(
        draftMultiplePBAscents(request.userId, request.peaksData).then(
          () => ({})
        )
      );
    case "getDraftJob":
      return respond(getDraftJob(sender.tab.id).then((job) => ({ job })));
    case "updateDraftJob":
      return respond(
        updateDraftJob(sender.tab.id, request.changes).then(() => ({}))
      );
    case "finishDraftJob":
      return respond(finishDraftJob(sender.tab.id).then(() => ({})));
  }
});

async function handlePeaksInBoundingBox(boundingBox) {
  const url = `https://peakbagger.com/Async/pllbb2.aspx?miny=${boundingBox.miny}&maxy=${boundingBox.maxy}&minx=${boundingBox.minx}&maxx=${boundingBox.maxx}`;
  const text = await pbFetch(url);
  return { peaksText: text };
}

async function handlePeakSearch(searchText, userId) {
  const encodedSearch = encodeURIComponent(searchText);
  const url = `https://peakbagger.com/m/ps.aspx?s=${encodedSearch}&c=${userId}&lang=en`;
  const text = await pbFetch(url);
  return { peaksText: text };
}
