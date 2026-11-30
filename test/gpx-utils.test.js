const test = require("node:test");
const assert = require("node:assert/strict");
const { loadContentScripts, serialize } = require("./helpers");

const { window } = loadContentScripts({
  html: "<!doctype html>",
  scripts: ["gpx-utils.js"],
});
const { GPXTrack, GPXPeakTrack, GPXTrackReducer } = window;
const FT_PER_M = 3.28084;

const point = (lat, lon, elevation, datetime) => ({
  lat,
  lon,
  elevation,
  datetime,
});

function gpxXml({ tracks = [], waypoints = 0 }) {
  const wpts = Array.from(
    { length: waypoints },
    (_, i) => `<wpt lat="47" lon="-121.${i}"><name>W${i}</name></wpt>`
  ).join("");
  const trks = tracks
    .map(
      (points) =>
        `<trk><trkseg>${points
          .map(
            (p) =>
              `<trkpt lat="${p.lat}" lon="${p.lon}">` +
              (p.elevation == null ? "" : `<ele>${p.elevation}</ele>`) +
              (p.datetime == null ? "" : `<time>${p.datetime}</time>`) +
              "</trkpt>"
          )
          .join("")}</trkseg></trk>`
    )
    .join("");
  const text = `<?xml version="1.0"?><gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">${wpts}${trks}</gpx>`;
  return new window.DOMParser().parseFromString(text, "text/xml");
}

// A wiggly line of `n` points heading north, one second apart.
function wigglyTrack(n) {
  const start = Date.parse("2024-07-01T12:00:00Z");
  return Array.from({ length: n }, (_, i) =>
    point(
      47 + i * 0.0001,
      -121 + (i % 2 ? 0.00005 : 0),
      1000 + i,
      new Date(start + i * 1000).toISOString()
    )
  );
}

test.describe("GPXTrack", () => {
  const track = new GPXTrack([
    point(47.0, -121.0, 1000, "2024-07-01T12:00:00Z"),
    point(47.01, -121.0, 1005, "2024-07-01T13:00:00Z"), // below noise threshold
    point(47.02, -121.0, 1300, "2024-07-01T14:30:00Z"),
    point(47.03, -121.0, 1100, "2024-07-03T15:45:00Z"),
  ]);

  test("rejects tracks with fewer than two points", () => {
    assert.throws(() => new GPXTrack([]), /No track points/);
    assert.throws(
      () => new GPXTrack([point(1, 1, 1, "2024-01-01T00:00:00Z")]),
      /Only one track point/
    );
  });

  test("start/end elevations are in feet", () => {
    assert.equal(track.startDate, "2024-07-01");
    assert.ok(Math.abs(track.startElevationFt - 1000 * FT_PER_M) < 1e-9);
    assert.ok(Math.abs(track.endElevationFt - 1100 * FT_PER_M) < 1e-9);
  });

  test("gain and loss ignore changes under the noise threshold", () => {
    assert.ok(Math.abs(track.gainFt - 300 * FT_PER_M) < 1e-9);
    assert.ok(Math.abs(track.lossFt - 200 * FT_PER_M) < 1e-9);
  });

  test("miles is the summed great-circle distance", () => {
    // 0.03° of latitude ≈ 3.336 km ≈ 2.07 mi
    assert.equal(track.miles, "2.07");
  });

  test("duration splits into days, hours and minutes", () => {
    assert.deepEqual({ ...track.duration }, { days: 2, hours: 3, minutes: 45 });
  });

  test("bounding box contains the track with ~500ft of padding", () => {
    const box = track.boundingBox;
    assert.ok(box.miny < 47.0 && box.maxy > 47.03);
    assert.ok(box.minx < -121.0 && box.maxx > -121.0);
    assert.ok(Math.abs(47.0 - box.miny - 500 / 364000) < 1e-9);
  });
});

test.describe("GPXPeakTrack", () => {
  const points = [
    point(47.0, -121.0, 1000, "2024-07-01T12:00:00Z"),
    point(47.01, -121.0, 1500, "2024-07-01T14:00:00Z"),
    point(47.02, -121.0, 2000, "2024-07-01T16:20:00Z"),
    point(47.0, -121.0, 1000, "2024-07-01T19:00:00Z"),
  ];

  test("finds the track point closest to the summit", () => {
    const peak = new GPXPeakTrack(points, { lat: 47.0201, lon: -121.0 });
    assert.equal(peak.peakIndex, 2);
    assert.equal(peak.closestPoint, points[2]);
    assert.ok(peak.closestDistanceFtToPeak < 50);
  });

  test("date and time come from the summit point", () => {
    const peak = new GPXPeakTrack(points, { lat: 47.02, lon: -121.0 });
    assert.equal(peak.peakDate, "2024-07-01"); // TZ=UTC in npm test
    assert.equal(peak.peakTime, "16:20:00");
  });

  test("splits the track into ascent and descent at the summit", () => {
    const peak = new GPXPeakTrack(points, { lat: 47.02, lon: -121.0 });
    assert.equal(peak.toPeakTrack.trackPoints.length, 3);
    assert.equal(peak.fromPeakTrack.trackPoints.length, 2);
    assert.deepEqual(
      { ...peak.toPeakTrack.duration },
      { days: 0, hours: 4, minutes: 20 }
    );
    assert.deepEqual(
      { ...peak.fromPeakTrack.duration },
      { days: 0, hours: 2, minutes: 40 }
    );
  });

  test("keeps two points on each side when the summit is at an end", () => {
    const atStart = new GPXPeakTrack(points, { lat: 46.99, lon: -121.0 });
    assert.equal(atStart.peakIndex, 0);
    assert.equal(atStart.toPeakTrack.trackPoints.length, 2);

    const climbOnly = points.slice(0, 3);
    const atEnd = new GPXPeakTrack(climbOnly, { lat: 47.03, lon: -121.0 });
    assert.equal(atEnd.peakIndex, 2);
    assert.equal(atEnd.fromPeakTrack.trackPoints.length, 2);
  });

  test("distance to a far-away peak is large", () => {
    const peak = new GPXPeakTrack(points, { lat: 48.0, lon: -121.0 });
    // ~0.98° of latitude ≈ 109 km ≈ 357,000 ft
    assert.ok(peak.closestDistanceFtToPeak > 350000);
  });
});

test.describe("GPXTrack.fromGpxDocXml", () => {
  test("reads lat, lon, elevation and time", () => {
    const track = GPXTrack.fromGpxDocXml(
      gpxXml({
        tracks: [
          [
            point(47.1, -121.2, 1234.5, "2024-07-01T12:00:00Z"),
            point(47.2, -121.3, 1300, "2024-07-01T12:10:00Z"),
          ],
        ],
      })
    );
    assert.deepEqual(
      { ...track.trackPoints[0] },
      {
        lat: 47.1,
        lon: -121.2,
        elevation: 1234.5,
        datetime: "2024-07-01T12:00:00Z",
      }
    );
  });

  test("explains missing elevation data", () => {
    const xml = gpxXml({
      tracks: [[point(47, -121, null, "2024-07-01T12:00:00Z")]],
    });
    assert.throws(() => GPXTrack.fromGpxDocXml(xml), /missing elevation/);
  });

  test("explains missing timestamps", () => {
    const xml = gpxXml({ tracks: [[point(47, -121, 1000, null)]] });
    assert.throws(() => GPXTrack.fromGpxDocXml(xml), /missing timestamp/);
  });

  test("explains a file with no track points", () => {
    assert.throws(
      () => GPXTrack.fromGpxDocXml(gpxXml({ waypoints: 2 })),
      /No track points/
    );
  });
});

test.describe("GPXTrackReducer", () => {
  test("counts waypoints as well as track points", () => {
    const reducer = new GPXTrackReducer(
      gpxXml({ tracks: [wigglyTrack(10)], waypoints: 3 })
    );
    assert.equal(reducer.pointsLength, 13);
  });

  test("leaves a small enough file alone", () => {
    const xml = gpxXml({ tracks: [wigglyTrack(10)] });
    const reducer = new GPXTrackReducer(xml);
    assert.equal(reducer.reduceGPXTrack(10), false);
    assert.equal(reducer.pointsLength, 10);
    assert.equal(xml.documentElement.getAttribute("creator"), "test");
  });

  test("reduces to the limit, counting waypoints, and keeps the start", () => {
    const original = wigglyTrack(500);
    const reducer = new GPXTrackReducer(
      gpxXml({ tracks: [original], waypoints: 20 })
    );
    assert.equal(reducer.reduceGPXTrack(100), true);
    assert.ok(reducer.pointsLength <= 100, `got ${reducer.pointsLength}`);
    assert.ok(reducer.pointsLength > 50, "should not over-reduce");
    assert.deepEqual({ ...reducer.gpxTrack.trackPoints[0] }, original[0]);
    assert.equal(
      reducer.gpxDocXml.documentElement.getAttribute("creator"),
      "Add Ascent to Peakbagger Extension"
    );
  });

  test("a straight line collapses to its end points", () => {
    const start = Date.parse("2024-07-01T12:00:00Z");
    const straight = Array.from({ length: 50 }, (_, i) =>
      point(
        47 + i * 0.001,
        -121,
        1000,
        new Date(start + i * 1000).toISOString()
      )
    );
    const reducer = new GPXTrackReducer(gpxXml({ tracks: [straight] }));
    reducer.reduceGPXTrack(10);
    assert.deepEqual(serialize(reducer.gpxTrack.trackPoints), [
      straight[0],
      straight[49],
    ]);
  });

  test("merges multiple tracks into one", () => {
    const xml = gpxXml({ tracks: [wigglyTrack(30), wigglyTrack(30)] });
    const reducer = new GPXTrackReducer(xml);
    reducer.reduceGPXTrack(20);
    assert.equal(xml.getElementsByTagName("trk").length, 1);
    assert.ok(reducer.pointsLength <= 20);
  });

  test("the reduced document serialises with elevations and times", () => {
    const xml = gpxXml({ tracks: [wigglyTrack(200)] });
    const reducer = new GPXTrackReducer(xml);
    reducer.reduceGPXTrack(50);
    const text = new window.XMLSerializer().serializeToString(xml);
    const reparsed = new window.DOMParser().parseFromString(text, "text/xml");
    const roundTrip = GPXTrack.fromGpxDocXml(reparsed);
    assert.equal(roundTrip.trackPoints.length, reducer.pointsLength);
  });
});
