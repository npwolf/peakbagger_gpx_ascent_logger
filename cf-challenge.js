// Cloudflare sometimes answers a peakbagger.com request with an interstitial
// ("Just a moment...") instead of the page. The interstitial is served at the
// requested URL, so content scripts run on it too and must recognise it and
// wait: once the check passes, Cloudflare reloads the real page and the
// content scripts run again.
//
// This file is injected ahead of more than one content script on the same
// page, so it uses function declarations only (redeclaring const/let across
// scripts in one world throws).

// eslint-disable-next-line no-unused-vars
function isCloudflareChallengePage(doc = document) {
  if (
    /^(just a moment|attention required|checking your browser)/i.test(doc.title)
  ) {
    return true;
  }
  return !!doc.querySelector(
    "#challenge-form, #challenge-running, #challenge-stage, #cf-challenge-running"
  );
}

// eslint-disable-next-line no-unused-vars
function isCloudflareChallengeResponse(response, text) {
  if (response.headers.get("cf-mitigated") === "challenge") return true;
  return (
    (response.status === 403 || response.status === 503) &&
    /challenge-platform|_cf_chl_opt/.test(text)
  );
}
