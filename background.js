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
const DRAFT_JOBS_KEY = "draftJobs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class ChallengeError extends Error {}

function waitForTabLoad(tabId, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("Timed out loading peakbagger.com."));
    }, timeoutMs);

    function listener(updatedTabId, info) {
      if (updatedTabId !== tabId || info.status !== "complete") return;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve();
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function showTab(tabId) {
  const tab = await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}

// Polls the tab's content script until it is loaded and showing a real
// peakbagger page. Handles the content script not being registered yet, and
// the Cloudflare interstitial (which reloads into the real page once passed).
// If the check does not clear on its own, the tab is shown to the user.
async function waitForPeakbaggerReady(tabId) {
  const start = Date.now();
  let shown = false;
  let lastState = "loading";
  while (Date.now() - start < CHALLENGE_TIMEOUT_MS) {
    try {
      const state = await chrome.tabs.sendMessage(tabId, { action: "pbPing" });
      if (state && state.ready && !state.challenged) return;
      if (state && state.challenged) lastState = "challenged";
    } catch {
      // No content script yet (still loading, or mid-reload). Keep polling,
      // but stop if the tab is gone.
      await chrome.tabs.get(tabId);
    }
    if (
      !shown &&
      lastState === "challenged" &&
      Date.now() - start > CHALLENGE_SHOW_AFTER_MS
    ) {
      shown = true;
      await showTab(tabId);
    }
    await sleep(500);
  }
  if (lastState === "challenged") {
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
    throw new ChallengeError("Peakbagger asked for a security check.");
  }
  if (result.error) {
    throw new Error(result.error);
  }
  if (!result.ok) {
    throw new Error(`Peakbagger returned HTTP ${result.status}.`);
  }
  return result.text;
}

async function pbFetch(url) {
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
  try {
    // A fetch can still be challenged right after the page itself passed, so
    // allow one reload-and-retry.
    for (let attempt = 0; ; attempt++) {
      await waitForPeakbaggerReady(tab.id);
      try {
        return await fetchViaPeakbaggerTab(tab.id, url);
      } catch (error) {
        if (!(error instanceof ChallengeError) || attempt >= 1) throw error;
        await chrome.tabs.reload(tab.id);
        await sleep(500);
      }
    }
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// --- Login state -----------------------------------------------------------

// pb-session.js caches the climber id whenever the user visits peakbagger.
// When nothing is cached yet, fetch the home page through a tab and read it.
async function refreshSession() {
  const text = await pbFetch(PB_HOME_PAGE);
  const match = text.match(
    /href="[^"]*[?&]cid=(\d+)"[^>]*>\s*My Home Page\s*</i
  );
  if (match) {
    const pbSession = { climberId: match[1], updatedAt: Date.now() };
    await chrome.storage.local.set({ pbSession });
    return { climberId: match[1] };
  }
  await chrome.storage.local.remove("pbSession");
  return { climberId: null };
}

// --- Drafting ascents ------------------------------------------------------

// Each ascent editor tab gets a job in session storage, keyed by tab id.
// content.js pulls its job whenever a page loads in that tab, so a Cloudflare
// interstitial (before the editor, or after clicking Preview) only delays the
// work instead of losing it.
async function getDraftJobs() {
  const { [DRAFT_JOBS_KEY]: jobs } = await chrome.storage.session.get(
    DRAFT_JOBS_KEY
  );
  return jobs || {};
}

// Serialise read-modify-write of the jobs map across concurrent messages.
let jobsLock = Promise.resolve();
function updateDraftJobs(mutate) {
  const run = jobsLock.then(async () => {
    const jobs = await getDraftJobs();
    mutate(jobs);
    await chrome.storage.session.set({ [DRAFT_JOBS_KEY]: jobs });
  });
  jobsLock = run.catch(() => {});
  return run;
}

chrome.tabs.onRemoved.addListener((tabId) => {
  updateDraftJobs((jobs) => delete jobs[tabId]);
});

async function draftPBAscent(userId, peakData, active = true) {
  const url = `https://peakbagger.com/climber/ascentedit.aspx?pid=${peakData.id}&cid=${userId}`;
  const tab = await chrome.tabs.create({ url, active });
  await updateDraftJobs((jobs) => {
    jobs[tab.id] = { peakData, stage: "fill", attempts: 0 };
  });
  return tab;
}

async function draftMultiplePBAscents(userId, peaksData) {
  // Open the editors one at a time: a burst of simultaneous page loads is
  // exactly what makes Cloudflare start challenging.
  for (const [index, peakData] of peaksData.entries()) {
    try {
      const tab = await draftPBAscent(userId, peakData, index === 0);
      if (index < peaksData.length - 1) {
        await waitForTabLoad(tab.id, 20000).catch(() => {});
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
      return respond(
        getDraftJobs().then((jobs) => ({ job: jobs[sender.tab.id] || null }))
      );
    case "updateDraftJob":
      return respond(
        updateDraftJobs((jobs) => {
          if (!jobs[sender.tab.id]) return;
          Object.assign(jobs[sender.tab.id], request.changes);
        }).then(() => ({}))
      );
    case "finishDraftJob":
      return respond(
        updateDraftJobs((jobs) => delete jobs[sender.tab.id]).then(() => ({}))
      );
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
