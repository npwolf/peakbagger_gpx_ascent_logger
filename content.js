/* global GPXPeakTrack, isCloudflareChallengePage */
// The background script opens this editor with a draft job attached to the
// tab. Every page load in the tab asks for that job and advances it:
//   fill    -> fill the form, attach the GPX, click Preview
//   preview -> confirm the Preview postback landed, then notify
// Pulling the job (rather than having it pushed once) means a Cloudflare
// interstitial before the editor, or one that eats the Preview POST, only
// delays the draft: the real page loads afterwards and picks the job up.
const MAX_DRAFT_ATTEMPTS = 3;

runDraftJob();

async function runDraftJob() {
  if (isCloudflareChallengePage()) {
    console.log("Cloudflare check in progress; waiting for the real page.");
    return;
  }

  let job;
  try {
    ({ job } = await chrome.runtime.sendMessage({ action: "getDraftJob" }));
  } catch (error) {
    console.error("Could not reach the extension:", error);
    return;
  }
  if (!job) return;

  try {
    if (!document.body.textContent.includes("Ascent of")) {
      await finishJob();
      alert(
        "Peakbagger did not show the ascent editor. Make sure you are logged in to peakbagger.com and try again."
      );
      return;
    }

    if (job.stage === "preview") {
      if (previewLanded()) {
        await finishJob();
        showNotification("✓ Fields updated! Please review, modify and submit.");
        return;
      }
      // The Preview POST was lost (typically to a Cloudflare check that
      // reloaded the page as a plain GET). Fill the form again.
      console.log("Preview did not stick; refilling the form.");
    }

    if (job.attempts >= MAX_DRAFT_ATTEMPTS) {
      await finishJob();
      alert(
        "Could not upload the GPX track to Peakbagger after several tries. Please try again."
      );
      return;
    }

    await processGPXData(job.peakData, job.attempts + 1);
  } catch (error) {
    console.error("Error processing GPX:", error, error.stack);
    await finishJob();
    alert(error.message);
  }
}

// A fresh editor has an empty starting elevation; after our Preview postback
// the server echoes back the value we filled in.
function previewLanded() {
  const startFt = document.getElementById("StartFt");
  return !!(startFt && startFt.value.trim());
}

function finishJob() {
  return chrome.runtime
    .sendMessage({ action: "finishDraftJob" })
    .catch(() => {});
}

async function processGPXData(peakData, attempts) {
  const parser = new DOMParser();
  const gpxDocXml = parser.parseFromString(peakData.gpxContent, "text/xml");
  const gpxPeakTrack = new GPXPeakTrack(
    peakData.trackPoints,
    peakData.peakCoordinates
  );
  console.log(
    "processGPXData: Peak coordinates:",
    gpxPeakTrack.peakCoordinates
  );
  await fillFormFields(gpxPeakTrack);
  // Record the stage before the click navigates away.
  await chrome.runtime.sendMessage({
    action: "updateDraftJob",
    changes: { stage: "preview", attempts },
  });
  attachTrack(gpxDocXml);
  clickPreview();
}

function attachTrack(gpxDocXml) {
  const serializer = new XMLSerializer();
  const gpxString = serializer.serializeToString(gpxDocXml);
  const blob = new Blob([gpxString], { type: "application/gpx+xml" });
  const file = new File([blob], "track.gpx", { type: "application/gpx+xml" });

  // Set the file to the input element
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(file);
  const fileInput = document.getElementById("GPXUpload");
  fileInput.files = dataTransfer.files;
}

async function fillFormFields(peak) {
  console.log("Filling form fields with peak", peak);

  // Date
  document.getElementById("DateText").value = peak.peakDate;

  // Extract hh:mm (pb only allows 5 chars)
  const timeMatch = peak.peakTime.toString().match(/(\d{1,2}):(\d{1,2})/);
  const suffixText = timeMatch ? timeMatch[0] : "";
  document.getElementById("SuffixText").value = suffixText;

  // Ascent stats
  // Starting elevation
  await updateFormId("StartFt", Math.round(peak.startElevationFt));
  // Net gain
  const pbNetGain = parseInt(document.getElementById("GainFt").value);
  // PB is a little weird having a net gain and extra gain instead of one number for gain
  const extraGain = peak.toPeakTrack.gainFt - pbNetGain;
  if (extraGain > 0) {
    await updateFormId("ExUpFt", Math.round(extraGain));
  }
  await updateFormId("UpMi", peak.toPeakTrack.miles);
  document.getElementById("UpDay").value = peak.toPeakTrack.duration.days;
  document.getElementById("UpHr").value = peak.toPeakTrack.duration.hours;
  document.getElementById("UpMin").value = peak.toPeakTrack.duration.minutes;

  // Descent Stats
  // Ending elevation and loss
  await updateFormId("EndFt", Math.round(peak.endElevationFt));

  await updateFormId("DnMi", peak.fromPeakTrack.miles);
  // Extra elevation gains/losses
  await updateFormId("ExDnFt", Math.round(peak.fromPeakTrack.gainFt));
  document.getElementById("DnDay").value = peak.fromPeakTrack.duration.days;
  document.getElementById("DnHr").value = peak.fromPeakTrack.duration.hours;
  document.getElementById("DnMin").value = peak.fromPeakTrack.duration.minutes;
}

function clickPreview() {
  const previewButton = document.getElementById("GPXPreview");
  if (!previewButton) {
    throw new Error("Could not find Peakbagger's GPX Preview button.");
  }
  previewButton.click();
}

function showNotification(message) {
  console.log("Showing notification:", message);
  const notification = document.createElement("div");
  notification.style.cssText = `
    position: fixed;
    top: 20px;
    right: 20px;
    background-color: #4CAF50;
    color: white;
    padding: 16px;
    border-radius: 4px;
    box-shadow: 0 2px 5px rgba(0,0,0,0.2);
    z-index: 10000;
    font-family: Arial, sans-serif;
    animation: slideIn 0.5s, fadeOut 0.5s 4.0s;
  `;

  const style = document.createElement("style");
  style.textContent = `
    @keyframes slideIn {
      from { transform: translateX(100%); opacity: 0; }
      to { transform: translateX(0); opacity: 1; }
    }
    @keyframes fadeOut {
      from { opacity: 1; }
      to { opacity: 0; }
    }
  `;
  document.head.appendChild(style);

  notification.textContent = message;
  document.body.appendChild(notification);

  setTimeout(() => {
    document.body.removeChild(notification);
  }, 3000);
}

function triggerChangeAndWait(element) {
  return new Promise((resolve) => {
    const event = new Event("change", { bubbles: true });
    const listener = () => {
      element.removeEventListener("change", listener);
      setTimeout(resolve, 0);
    };
    element.addEventListener("change", listener);
    element.dispatchEvent(event);
  });
}

async function updateFormId(id, value) {
  const element = document.getElementById(id);
  if (!element) return;
  element.value = value;
  await triggerChangeAndWait(element);
}
