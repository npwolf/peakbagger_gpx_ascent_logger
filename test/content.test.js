const test = require("node:test");
const assert = require("node:assert/strict");
const { loadContentScripts, waitFor } = require("./helpers");

const EDITOR_URL =
  "https://peakbagger.com/climber/ascentedit.aspx?pid=2296&cid=1";

const FIELDS = [
  "DateText",
  "SuffixText",
  "StartFt",
  "ExUpFt",
  "UpMi",
  "UpDay",
  "UpHr",
  "UpMin",
  "EndFt",
  "DnMi",
  "ExDnFt",
  "DnDay",
  "DnHr",
  "DnMin",
];

// The editor as a fresh GET shows it. `values` pre-fills fields, as the
// server does when echoing back a Preview postback.
function editorPage(values = {}) {
  const inputs = FIELDS.map(
    (id) => `<input id="${id}" value="${values[id] ?? ""}">`
  ).join("\n");
  return `<!doctype html><title>Ascent Editor - Peakbagger.com</title>
    <h1>Ascent of Mount Rainier by Test Climber</h1>
    ${inputs}
    <input id="GainFt" value="1000">
    <input id="GPXUpload" type="file">
    <input id="GPXPreview" type="button" value="Preview">`;
}

const CHALLENGE_PAGE = `<!doctype html><title>Just a moment...</title>
  <div id="challenge-stage"></div>`;
const LOGIN_PAGE = "<!doctype html><title>Login</title><form>Sign in</form>";

const GPX = `<?xml version="1.0"?><gpx xmlns="http://www.topografix.com/GPX/1/1">
  <trk><trkseg><trkpt lat="46.80" lon="-121.73"><ele>1600</ele>
  <time>2024-07-01T15:00:00Z</time></trkpt></trkseg></trk></gpx>`;

// Base camp, the summit, and back down.
const TRACK_POINTS = [
  {
    lat: 46.8,
    lon: -121.73,
    elevation: 1600,
    datetime: "2024-07-01T15:00:00Z",
  },
  {
    lat: 46.83,
    lon: -121.75,
    elevation: 3000,
    datetime: "2024-07-01T19:30:00Z",
  },
  {
    lat: 46.8517,
    lon: -121.7604,
    elevation: 4392,
    datetime: "2024-07-02T01:45:00Z",
  },
  {
    lat: 46.8,
    lon: -121.73,
    elevation: 1610,
    datetime: "2024-07-02T06:00:00Z",
  },
];

function job(overrides = {}) {
  return {
    peakData: {
      id: 2296,
      peakCoordinates: { lat: 46.851731, lon: -121.760395 },
      trackPoints: TRACK_POINTS,
      gpxContent: GPX,
    },
    stage: "fill",
    attempts: 0,
    ...overrides,
  };
}

// Loads the editor scripts on `html`, with the background answering
// getDraftJob with `draftJob`. Records the Preview click and attached file.
function loadEditor(html, draftJob) {
  const state = { previewClicks: 0, attachedFiles: null };
  const env = loadContentScripts({
    html,
    url: EDITOR_URL,
    scripts: ["cf-challenge.js", "gpx-utils.js", "content.js"],
    onMessage: async (request) => {
      if (request.action === "getDraftJob") return { job: draftJob };
      return {};
    },
  });
  const { document } = env;
  const upload = document.getElementById("GPXUpload");
  if (upload) {
    Object.defineProperty(upload, "files", {
      set: (files) => {
        state.attachedFiles = files;
      },
      get: () => state.attachedFiles,
    });
  }
  const preview = document.getElementById("GPXPreview");
  if (preview) preview.addEventListener("click", () => state.previewClicks++);
  return { ...env, state };
}

const actions = (sent) => sent.map((message) => message.action);
const value = (document, id) => document.getElementById(id).value;

test("does nothing on the Cloudflare interstitial", async () => {
  const { sent, alerts } = loadEditor(CHALLENGE_PAGE, job());
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(sent, []);
  assert.deepEqual(alerts, []);
});

test("does nothing in a tab without a draft job", async () => {
  const { sent, alerts, state } = loadEditor(editorPage(), null);
  await waitFor(() => sent.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(actions(sent), ["getDraftJob"]);
  assert.deepEqual(alerts, []);
  assert.equal(state.previewClicks, 0);
});

test("fills the form, attaches the GPX and clicks Preview", async () => {
  const { document, sent, state } = loadEditor(editorPage(), job());
  await waitFor(() => state.previewClicks === 1);

  assert.equal(value(document, "DateText"), "2024-07-02");
  assert.equal(value(document, "SuffixText"), "01:45");
  assert.equal(value(document, "StartFt"), String(Math.round(1600 * 3.28084)));
  assert.equal(value(document, "EndFt"), String(Math.round(1610 * 3.28084)));
  assert.equal(value(document, "UpDay"), "0");
  assert.equal(value(document, "UpHr"), "10");
  assert.equal(value(document, "UpMin"), "45");
  assert.equal(value(document, "DnHr"), "4");
  assert.equal(value(document, "DnMin"), "15");
  assert.ok(Number(value(document, "ExUpFt")) > 0, "extra gain filled in");

  assert.equal(state.attachedFiles.length, 1);
  assert.equal(state.attachedFiles[0].name, "track.gpx");

  // The stage is recorded before Preview navigates the page away.
  const update = sent.find((message) => message.action === "updateDraftJob");
  assert.deepEqual(update.changes, { stage: "preview", attempts: 1 });
  assert.ok(
    actions(sent).indexOf("updateDraftJob") >= 0 &&
      !actions(sent).includes("finishDraftJob")
  );
});

test("after a successful Preview, finishes the job and notifies", async () => {
  const { document, sent, state, alerts } = loadEditor(
    editorPage({ StartFt: "5249" }),
    job({ stage: "preview", attempts: 1 })
  );
  await waitFor(() => actions(sent).includes("finishDraftJob"));
  await waitFor(() => document.body.textContent.includes("Fields updated"));
  assert.equal(state.previewClicks, 0);
  assert.deepEqual(alerts, []);
});

test("refills when the Preview postback was lost to a challenge", async () => {
  // Cloudflare replayed the page as a plain GET, so the form is empty again.
  const { document, sent, state } = loadEditor(
    editorPage(),
    job({ stage: "preview", attempts: 1 })
  );
  await waitFor(() => state.previewClicks === 1);
  assert.notEqual(value(document, "StartFt"), "");
  const update = sent.find((message) => message.action === "updateDraftJob");
  assert.deepEqual(update.changes, { stage: "preview", attempts: 2 });
  assert.ok(!actions(sent).includes("finishDraftJob"));
});

test("gives up after repeated lost uploads", async () => {
  const { sent, state, alerts } = loadEditor(
    editorPage(),
    job({ stage: "preview", attempts: 3 })
  );
  await waitFor(() => alerts.length === 1);
  assert.match(alerts[0], /after several tries/);
  assert.ok(actions(sent).includes("finishDraftJob"));
  assert.equal(state.previewClicks, 0);
});

test("explains when the editor did not load (e.g. logged out)", async () => {
  const { sent, alerts } = loadEditor(LOGIN_PAGE, job());
  await waitFor(() => alerts.length === 1);
  assert.match(alerts[0], /logged in/);
  assert.ok(actions(sent).includes("finishDraftJob"));
});

test("reports a missing Preview button instead of hanging", async () => {
  const html = editorPage().replace(/<input id="GPXPreview"[^>]*>/, "");
  const { sent, alerts } = loadEditor(html, job());
  await waitFor(() => alerts.length === 1);
  assert.match(alerts[0], /Preview button/);
  assert.ok(actions(sent).includes("finishDraftJob"));
});
