// Distance in metres between two points on the earth (haversine). Good to a few metres, which is plenty for "is this the clinic?".
function distanceMetres(lat1, lng1, lat2, lng2) {
  const R = 6371000, rad = (x) => (Number(x) * Math.PI) / 180;
  const dLat = rad(lat2) - rad(lat1), dLng = rad(lng2) - rad(lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(a))));
}
const hasCoords = (a, b) => a !== null && a !== undefined && b !== null && b !== undefined && a !== '' && b !== '' && Number.isFinite(Number(a)) && Number.isFinite(Number(b));

// ---- areas drawn on the map (a list of [lat, lng] corners; the last corner joins the first) ----
// Even-odd "ray" test: is the point inside the shape? (x = longitude, y = latitude)
function pointInPolygon(lat, lng, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [yi, xi] = pts[i], [yj, xj] = pts[j];
    if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const orient = (a, b, c) => (b[1] - a[1]) * (c[0] - b[0]) - (b[0] - a[0]) * (c[1] - b[1]);
const segmentsCross = (p1, p2, p3, p4) => { const o1 = orient(p1, p2, p3), o2 = orient(p1, p2, p4), o3 = orient(p3, p4, p1), o4 = orient(p3, p4, p2); return o1 * o2 < 0 && o3 * o4 < 0; };
// true when two sides of the shape cross each other (a "bow-tie"), which has no clear inside
function polygonSelfIntersects(pts) {
  const n = pts.length;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    if (j === i + 1 || (i === 0 && j === n - 1)) continue;          // neighbouring sides share a corner
    if (segmentsCross(pts[i], pts[(i + 1) % n], pts[j], pts[(j + 1) % n])) return true;
  }
  return false;
}
module.exports = { distanceMetres, hasCoords, pointInPolygon, polygonSelfIntersects };
