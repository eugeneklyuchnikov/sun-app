const DAY_MS = 24 * 60 * 60 * 1000;
const LOCATION_KEY = "daylight.location";
const PLACE_KEY = "daylight.place";
const dateFormatter = new Intl.DateTimeFormat(undefined, {
  weekday: "long", month: "long", day: "numeric",
});
const shortDateFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", year: "numeric",
});
const timeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "numeric", minute: "2-digit",
});

const elements = {
  locationLabel: document.querySelector("#location-label"),
  coordinatesLabel: document.querySelector("#coordinates-label"),
  locationButton: document.querySelector("#location-button"),
  emptyLocationButton: document.querySelector("#empty-location-button"),
  emptyState: document.querySelector("#empty-state"),
  sunData: document.querySelector("#sun-data"),
  locationError: document.querySelector("#location-error"),
  todayDate: document.querySelector("#today-date"),
  sunrise: document.querySelector("#sunrise-time"),
  sunset: document.querySelector("#sunset-time"),
  total: document.querySelector("#daylight-total"),
  change: document.querySelector("#daylight-change"),
  sunNowTime: document.querySelector("#sun-now-time"),
  sunNowHeading: document.querySelector("#sun-now-heading"),
  sunAzimuth: document.querySelector("#sun-azimuth"),
  sunDiagram: document.querySelector("#sun-position-diagram"),
  chartPlaceholder: document.querySelector("#chart-placeholder"),
  chartWrap: document.querySelector("#chart-wrap"),
  chart: document.querySelector("#daylight-chart"),
  chartStart: document.querySelector("#chart-start-date"),
  chartToday: document.querySelector("#chart-today-date"),
  chartEnd: document.querySelector("#chart-end-date"),
  trend: document.querySelector("#trend-label"),
};

let currentLocation = null;
let lastGeocodeRequestAt = 0;
let liveUpdateTimer = null;
let chartDays = null;

function localMidnight(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function dayOfYear(date) {
  const start = Date.UTC(date.getFullYear(), 0, 1);
  return Math.floor((Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) - start) / DAY_MS) + 1;
}

function solarTerms(date) {
  const day = dayOfYear(date);
  const localHour = date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600;
  const gamma = 2 * Math.PI / 365 * (day - 1 + (localHour - 12) / 24);
  const equationOfTime = 229.18 * (
    0.000075 + 0.001868 * Math.cos(gamma) - 0.032077 * Math.sin(gamma)
    - 0.014615 * Math.cos(2 * gamma) - 0.040849 * Math.sin(2 * gamma)
  );
  const declination = 0.006918 - 0.399912 * Math.cos(gamma) + 0.070257 * Math.sin(gamma)
    - 0.006758 * Math.cos(2 * gamma) + 0.000907 * Math.sin(2 * gamma)
    - 0.002697 * Math.cos(3 * gamma) + 0.00148 * Math.sin(3 * gamma);
  return { equationOfTime, declination };
}

// NOAA's compact solar-position equations are accurate to within a few minutes.
function solarDay(date, latitude, longitude) {
  const noon = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12);
  const { equationOfTime, declination } = solarTerms(noon);
  const lat = latitude * Math.PI / 180;
  const zenith = 90.833 * Math.PI / 180;
  const denominator = Math.cos(lat) * Math.cos(declination);
  const cosHourAngle = (Math.cos(zenith) - Math.sin(lat) * Math.sin(declination)) / denominator;

  if (cosHourAngle > 1) return { hours: 0, state: "polar-night" };
  if (cosHourAngle < -1) return { hours: 24, state: "polar-day" };

  const hourAngle = Math.acos(cosHourAngle) * 180 / Math.PI;
  const solarNoon = 720 - 4 * longitude - equationOfTime;
  const sunrise = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) + (solarNoon - 4 * hourAngle) * 60_000);
  const sunset = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) + (solarNoon + 4 * hourAngle) * 60_000);
  return { hours: (8 * hourAngle) / 60, sunrise, sunset, state: "normal" };
}

function refractionCorrection(elevation) {
  if (elevation > 85) return 0;
  if (elevation > 5) {
    const tangent = Math.tan(elevation * Math.PI / 180);
    return (58.1 / tangent - 0.07 / tangent ** 3 + 0.000086 / tangent ** 5) / 3600;
  }
  if (elevation > -0.575) {
    return (1735 + elevation * (-518.2 + elevation * (103.4 + elevation * (-12.79 + elevation * 0.711)))) / 3600;
  }
  return (-20.772 / Math.tan(elevation * Math.PI / 180)) / 3600;
}

function solarPosition(date, latitude, longitude) {
  const { equationOfTime, declination } = solarTerms(date);
  const utcMinutes = date.getUTCHours() * 60 + date.getUTCMinutes() + date.getUTCSeconds() / 60;
  const trueSolarMinutes = ((utcMinutes + equationOfTime + 4 * longitude) % 1440 + 1440) % 1440;
  const hourAngle = (trueSolarMinutes / 4 - 180) * Math.PI / 180;
  const lat = latitude * Math.PI / 180;
  const cosZenith = Math.sin(lat) * Math.sin(declination) + Math.cos(lat) * Math.cos(declination) * Math.cos(hourAngle);
  const zenith = Math.acos(Math.min(1, Math.max(-1, cosZenith)));
  const geometricAltitude = 90 - zenith * 180 / Math.PI;
  const altitude = geometricAltitude + refractionCorrection(geometricAltitude);
  const azimuthRadians = Math.atan2(
    Math.sin(hourAngle),
    Math.cos(hourAngle) * Math.sin(lat) - Math.tan(declination) * Math.cos(lat),
  );
  const azimuth = (azimuthRadians * 180 / Math.PI + 180 + 360) % 360;
  return { altitude, azimuth };
}

function formatDuration(hours) {
  const minutes = Math.round(hours * 60);
  const wholeHours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return `${wholeHours}h ${String(remainder).padStart(2, "0")}m`;
}

function coordinateLabel(latitude, longitude) {
  const lat = `${Math.abs(latitude).toFixed(2)}°${latitude >= 0 ? "N" : "S"}`;
  const lon = `${Math.abs(longitude).toFixed(2)}°${longitude >= 0 ? "E" : "W"}`;
  return `${lat}, ${lon}`;
}

function showLocation(location) {
  const coordinates = coordinateLabel(location.latitude, location.longitude);
  elements.locationLabel.textContent = location.name || coordinates;
  elements.coordinatesLabel.textContent = location.name ? coordinates : "";
}

function compassDirection(degrees) {
  return ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(degrees / 45) % 8];
}

function renderSunPosition(latitude, longitude) {
  const now = new Date();
  const { altitude, azimuth } = solarPosition(now, latitude, longitude);
  const altitudeText = Math.abs(altitude) < 0.05
    ? "At the horizon"
    : `${Math.abs(altitude).toFixed(1)}° ${altitude > 0 ? "above" : "below"} the horizon`;
  const width = elements.sunDiagram.clientWidth || 360;
  const scale = width / 360;
  const height = 200 * scale;
  const horizonY = 100 * scale;
  const plotLeft = 45 * scale;
  const plotRight = 315 * scale;
  const plotTop = 18 * scale;
  const plotBottom = 182 * scale;
  const centerX = 180 * scale;
  const points = Array.from({ length: 97 }, (_, index) => {
    const timestamp = now.getTime() + (index - 48) * 15 * 60_000;
    const position = solarPosition(new Date(timestamp), latitude, longitude);
    const clampedAltitude = Math.max(-90, Math.min(90, position.altitude));
    return {
      x: plotLeft + index / 96 * (plotRight - plotLeft),
      y: horizonY - clampedAltitude * (78 / 90) * scale,
      altitude: position.altitude,
    };
  });

  const segments = { above: [], below: [] };
  let side = points[0].altitude >= 0 ? "above" : "below";
  let segment = [points[0]];
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1];
    const current = points[index];
    const nextSide = current.altitude >= 0 ? "above" : "below";
    if (nextSide === side) {
      segment.push(current);
      continue;
    }
    const fraction = previous.altitude / (previous.altitude - current.altitude);
    const crossing = {
      x: previous.x + (current.x - previous.x) * fraction,
      y: horizonY,
      altitude: 0,
    };
    segment.push(crossing);
    if (segment.length > 1) segments[side].push(segment);
    segment = [crossing, current];
    side = nextSide;
  }
  if (segment.length > 1) segments[side].push(segment);

  const segmentMarkup = (items, kind) => items.map((pointsInSegment) => {
    const line = pointsInSegment.map((point, index) => `${index === 0 ? "M" : "L"}${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(" ");
    const area = `M${pointsInSegment[0].x.toFixed(2)},${horizonY.toFixed(2)} ${line.slice(1)} L${pointsInSegment[pointsInSegment.length - 1].x.toFixed(2)},${horizonY.toFixed(2)} Z`;
    return `<path d="${area}" class="sun-area ${kind}"/><path d="${line}" class="sun-path ${kind}"/>`;
  }).join("");

  const ticks = [60, 30, 0, -30, -60].map((degrees) => {
    const tickY = horizonY - degrees * (78 / 90) * scale;
    const label = degrees > 0 ? `+${degrees}°` : degrees < 0 ? `−${Math.abs(degrees)}°` : "0°";
    return `<line x1="${plotLeft}" y1="${tickY}" x2="${plotRight}" y2="${tickY}" class="${degrees === 0 ? "sun-horizon-line" : "sun-gridline"}"/><text x="${5 * scale}" y="${tickY + 4 * scale}" class="sun-altitude-label">${label}</text>`;
  }).join("");
  const curve = `${segmentMarkup(segments.above, "day")}${segmentMarkup(segments.below, "night")}`;
  const currentPoint = points[48];

  elements.sunNowTime.textContent = timeFormatter.format(now);
  elements.sunNowHeading.textContent = altitudeText;
  elements.sunAzimuth.textContent = `AZIMUTH  ${Math.round(azimuth)}° ${compassDirection(azimuth)}`;
  elements.sunDiagram.setAttribute("viewBox", `0 0 ${width} ${height}`);
  elements.sunDiagram.classList.toggle("below-horizon", altitude < 0);
  elements.sunDiagram.setAttribute("aria-label", `Sun altitude over the previous and next 12 hours. Right now it is ${altitudeText.toLowerCase()}, at azimuth ${Math.round(azimuth)} degrees ${compassDirection(azimuth)}.`);
  elements.sunDiagram.innerHTML = `
    ${ticks}
    ${curve}
    <line x1="${centerX}" y1="${plotTop}" x2="${centerX}" y2="${plotBottom}" class="sun-now-guide"/>
    <circle cx="${currentPoint.x}" cy="${currentPoint.y}" r="${12 * scale}" class="sun-position-halo"/>
    <circle cx="${currentPoint.x}" cy="${currentPoint.y}" r="${6 * scale}" class="sun-position-marker"/>
    <text x="${plotLeft}" y="${195 * scale}" text-anchor="start" class="sun-time-label">−12h</text>
    <text x="${centerX}" y="${195 * scale}" text-anchor="middle" class="sun-time-label">NOW</text>
    <text x="${plotRight}" y="${195 * scale}" text-anchor="end" class="sun-time-label">+12h</text>`;
}

function renderChart(days) {
  const width = elements.chart.clientWidth || 900;
  const height = elements.chart.clientHeight || 246;
  const left = 52;
  const right = width - 14;
  const top = 15;
  const bottom = height - 25;
  const values = days.map((entry) => entry.result.hours);
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (max - min < 0.2) { min -= 1; max += 1; }
  const padding = Math.max(0.45, (max - min) * 0.13);
  min = Math.max(0, min - padding);
  max = Math.min(24, max + padding);
  if (max - min < 0.2) { min = 0; max = 24; }

  const x = (index) => left + index / (days.length - 1) * (right - left);
  const y = (hours) => bottom - (hours - min) / (max - min) * (bottom - top);
  const points = days.map((entry, index) => [x(index), y(entry.result.hours)]);
  const todayIndex = 182;
  const path = points.map(([px, py], index) => `${index === 0 ? "M" : "L"}${px.toFixed(2)},${py.toFixed(2)}`).join(" ");
  const area = `${path} L${right},${bottom} L${left},${bottom} Z`;
  const grid = Array.from({ length: 5 }, (_, index) => {
    const value = min + (max - min) * index / 4;
    const py = y(value);
    return `<line x1="${left}" y1="${py}" x2="${right}" y2="${py}" class="daylight-gridline${index === 2 ? " center" : ""}" />
      <text x="${left - 9}" y="${py + 4}" text-anchor="end" class="daylight-axis-label">${Math.round(value)}h</text>`;
  }).join("");
  const markerX = x(todayIndex);
  const markerY = y(days[todayIndex].result.hours);
  const shortestIndex = values.indexOf(Math.min(...values));
  const longestIndex = values.indexOf(Math.max(...values));
  const extremes = [
    { index: shortestIndex, type: "shortest" },
    { index: longestIndex, type: "longest" },
  ].filter((event, index, all) => all.findIndex((candidate) => candidate.index === event.index) === index
    && Math.max(...values) - Math.min(...values) > 0.02);
  const eventMarkup = extremes.map(({ index, type }) => {
    const eventX = x(index);
    const eventY = y(values[index]);
    return `<circle cx="${eventX}" cy="${eventY}" r="6" class="solstice-point ${type}"/>`;
  }).join("");

  elements.chart.setAttribute("viewBox", `0 0 ${width} ${height}`);
  elements.chart.innerHTML = `
    <defs><linearGradient id="daylight-fill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stop-color="#e9a16c" stop-opacity=".22"/><stop offset="100%" stop-color="#e9a16c" stop-opacity=".015"/></linearGradient></defs>
    ${grid}
    <path d="${area}" fill="url(#daylight-fill)" />
    <path d="${path}" fill="none" stroke="#e9a16c" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
    ${eventMarkup}
    <line x1="${markerX}" y1="${top}" x2="${markerX}" y2="${bottom}" stroke="#d99968" stroke-width="1" stroke-dasharray="3 4" opacity=".65" />
    <circle cx="${markerX}" cy="${markerY}" r="6" fill="#fbfaf7" stroke="#e49b67" stroke-width="3"><title>Today: ${formatDuration(days[todayIndex].result.hours)}</title></circle>`;
}

function render(latitude, longitude, placeName = "") {
  const today = localMidnight(new Date());
  const todayResult = solarDay(today, latitude, longitude);
  const yesterdayDate = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const yesterday = solarDay(yesterdayDate, latitude, longitude);
  elements.todayDate.textContent = dateFormatter.format(today);
  elements.todayDate.dataset.dateKey = today.toDateString();
  showLocation({ latitude, longitude, name: placeName });
  elements.emptyState.hidden = true;
  elements.sunData.hidden = false;
  elements.locationError.hidden = true;

  if (todayResult.state === "normal") {
    elements.sunrise.textContent = timeFormatter.format(todayResult.sunrise);
    elements.sunset.textContent = timeFormatter.format(todayResult.sunset);
  } else {
    const condition = todayResult.state === "polar-day" ? "Polar day" : "Polar night";
    elements.sunrise.textContent = condition;
    elements.sunset.textContent = condition;
  }
  elements.total.textContent = formatDuration(todayResult.hours);
  const differenceSeconds = Math.round((todayResult.hours - yesterday.hours) * 3600);
  const sign = differenceSeconds > 0 ? "+" : differenceSeconds < 0 ? "−" : "";
  const absDifference = Math.abs(differenceSeconds);
  elements.change.textContent = `${sign}${Math.floor(absDifference / 60)}m ${String(absDifference % 60).padStart(2, "0")}s vs yesterday`;
  elements.change.style.color = differenceSeconds > 0 ? "#e8bb92" : differenceSeconds < 0 ? "#a9c5d4" : "#d8c0a6";
  renderSunPosition(latitude, longitude);

  const days = Array.from({ length: 365 }, (_, index) => {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() + index - 182);
    return { date, result: solarDay(date, latitude, longitude) };
  });
  chartDays = days;
  elements.chartStart.textContent = shortDateFormatter.format(days[0].date);
  elements.chartToday.innerHTML = `<i></i>${shortDateFormatter.format(today)}`;
  elements.chartEnd.textContent = shortDateFormatter.format(days[days.length - 1].date);
  elements.chartPlaceholder.hidden = true;
  elements.chartWrap.hidden = false;
  renderChart(days);

  const weekAheadDate = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7);
  const weekAhead = solarDay(weekAheadDate, latitude, longitude).hours;
  const trend = weekAhead - todayResult.hours;
  elements.trend.textContent = Math.abs(trend) < 0.03 ? "holding steady" : trend > 0 ? "getting longer" : "getting shorter";
}

function readSavedLocation() {
  try {
    const saved = JSON.parse(localStorage.getItem(LOCATION_KEY));
    if (saved && Number.isFinite(saved.latitude) && Number.isFinite(saved.longitude)) return saved;
  } catch { /* Storage can be disabled; the app still works for this visit. */ }
  return null;
}

function saveLocation(location) {
  try { localStorage.setItem(LOCATION_KEY, JSON.stringify(location)); }
  catch { /* Keep the live view working even when storage is unavailable. */ }
}

function placeFromAddress(address) {
  const place = address.city || address.town || address.village || address.municipality
    || address.hamlet || address.suburb || address.county || address.state;
  if (!place) return "";
  return address.country && address.country !== place ? `${place}, ${address.country}` : place;
}

async function lookupPlace(location) {
  const cacheKey = `${location.latitude.toFixed(3)},${location.longitude.toFixed(3)}`;
  try {
    const cached = JSON.parse(localStorage.getItem(PLACE_KEY));
    if (cached?.key === cacheKey && cached.name) {
      location.name = cached.name;
      saveLocation(location);
      showLocation(location);
      return;
    }
  } catch { /* Continue with a live lookup. */ }

  const wait = Math.max(0, 1100 - (Date.now() - lastGeocodeRequestAt));
  if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
  lastGeocodeRequestAt = Date.now();
  try {
    const url = new URL("https://nominatim.openstreetmap.org/reverse");
    url.search = new URLSearchParams({
      format: "jsonv2", zoom: "10", addressdetails: "1",
      lat: String(location.latitude), lon: String(location.longitude),
    }).toString();
    const response = await fetch(url, { headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`Place lookup failed (${response.status})`);
    const result = await response.json();
    const name = placeFromAddress(result.address || {});
    if (!name || currentLocation !== location) return;
    location.name = name;
    saveLocation(location);
    try { localStorage.setItem(PLACE_KEY, JSON.stringify({ key: cacheKey, name })); }
    catch { /* Place names are a convenience, not a requirement. */ }
    if (currentLocation === location) showLocation(location);
  } catch {
    // Leave the coordinates visible if the optional place-name service is unavailable.
  }
}

function setLocationButton(text) {
  elements.locationButton.disabled = false;
  elements.locationButton.innerHTML = `${text} <span aria-hidden="true">↗</span>`;
}

function locate() {
  elements.locationError.hidden = true;
  if (!navigator.geolocation) {
    elements.locationError.textContent = "Location isn’t available in this browser. Try opening this page in a current browser.";
    elements.locationError.hidden = false;
    return;
  }
  elements.locationButton.disabled = true;
  elements.locationButton.textContent = "Finding you…";
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => {
      currentLocation = { latitude: coords.latitude, longitude: coords.longitude, name: "" };
      saveLocation(currentLocation);
      window.dispatchEvent(new Event("location-updated"));
      render(currentLocation.latitude, currentLocation.longitude);
      startLiveUpdates();
      setLocationButton("Update location");
      void lookupPlace(currentLocation);
    },
    (error) => {
      const messages = {
        1: "Location permission was declined. Allow it in your browser settings, then try again.",
        2: "Your location couldn’t be determined. Check your device’s location settings and try again.",
        3: "Finding your location took too long. Please try again.",
      };
      elements.locationError.textContent = messages[error.code] || "Couldn’t get your location. Please try again.";
      elements.locationError.hidden = false;
      setLocationButton("Try again");
    },
    { enableHighAccuracy: false, timeout: 12_000, maximumAge: 5 * 60_000 },
  );
}

function startLiveUpdates() {
  if (liveUpdateTimer !== null) return;
  liveUpdateTimer = setInterval(() => {
    if (!currentLocation) return;
    const dateKey = new Date().toDateString();
    if (elements.todayDate.dataset.dateKey !== dateKey) {
      render(currentLocation.latitude, currentLocation.longitude, currentLocation.name);
    } else {
      renderSunPosition(currentLocation.latitude, currentLocation.longitude);
    }
  }, 60_000);
}

elements.locationButton.addEventListener("click", locate);
elements.emptyLocationButton.addEventListener("click", locate);
window.addEventListener("resize", () => {
  if (chartDays) renderChart(chartDays);
  if (currentLocation) renderSunPosition(currentLocation.latitude, currentLocation.longitude);
});
elements.todayDate.textContent = dateFormatter.format(new Date());
document.title = "Daylight — your solar calendar";

currentLocation = readSavedLocation();
if (currentLocation) {
  render(currentLocation.latitude, currentLocation.longitude, currentLocation.name);
  setLocationButton("Update location");
  if (!currentLocation.name) void lookupPlace(currentLocation);
  startLiveUpdates();
}
