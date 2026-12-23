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
  weatherDate: document.querySelector("#hourly-weather-date"),
  weatherCurrent: document.querySelector("#hourly-weather-current"),
  weatherCurrentTemperature: document.querySelector("#weather-current-temperature"),
  weatherCurrentPrecipitation: document.querySelector("#weather-current-precipitation"),
  weatherCurrentChance: document.querySelector("#weather-current-chance"),
  weatherCurrentHour: document.querySelector("#weather-current-hour"),
  weatherCurrentIcon: document.querySelector("#weather-current-icon"),
  weatherCurrentCondition: document.querySelector("#weather-current-condition"),
  weatherStatus: document.querySelector("#hourly-weather-status"),
  weatherRetry: document.querySelector("#hourly-weather-retry"),
  weatherChart: document.querySelector("#hourly-weather-chart"),
  weatherNote: document.querySelector("#hourly-weather-note"),
  weatherDetail: document.querySelector("#hourly-weather-detail"),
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
let hourlyWeatherRequest = 0;
let pendingHourlyWeatherKey = null;
let cachedHourlyWeather = null;
const hourlyWeatherFormatters = new Map();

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

function hourlyWeatherParts(unixSeconds, timezone) {
  let formatter = hourlyWeatherFormatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
    hourlyWeatherFormatters.set(timezone, formatter);
  }
  return Object.fromEntries(formatter.formatToParts(new Date(unixSeconds * 1000))
    .filter((part) => part.type !== "literal")
    .map(({ type, value }) => [type, value]));
}

function hourlyWeatherDateKey(parts) {
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function weatherTimeLabel(hour) {
  const normalized = hour % 24;
  if (normalized === 0) return "12 AM";
  if (normalized === 12) return "12 PM";
  return normalized < 12 ? `${normalized} AM` : `${normalized - 12} PM`;
}

function weatherCondition(code, isDay) {
  if (code === 0) return { name: isDay ? "Clear sky" : "Clear night", icon: isDay ? "clear" : "night" };
  if (code === 1) return { name: "Mostly clear", icon: isDay ? "mostly-clear" : "partly-cloudy-night" };
  if (code === 2) return { name: "Partly cloudy", icon: isDay ? "partly-cloudy" : "partly-cloudy-night" };
  if (code === 3) return { name: "Overcast", icon: "cloud" };
  if (code === 45) return { name: "Fog", icon: "fog" };
  if (code === 48) return { name: "Freezing fog", icon: "freezing" };
  if ([56, 57, 66, 67].includes(code)) return { name: code === 66 || code === 67 ? "Freezing rain" : "Freezing drizzle", icon: "freezing" };
  if ([51, 53, 55].includes(code)) return { name: code === 51 ? "Light drizzle" : code === 53 ? "Drizzle" : "Heavy drizzle", icon: "drizzle" };
  if ([61, 63, 65].includes(code)) return { name: code === 61 ? "Light rain" : code === 63 ? "Rain" : "Heavy rain", icon: "rain" };
  if ([80, 81, 82].includes(code)) return { name: code === 80 ? "Rain showers" : code === 81 ? "Heavy showers" : "Violent showers", icon: "rain" };
  if ([71, 73, 75, 77, 85, 86].includes(code)) return { name: code === 71 ? "Light snow" : code === 75 || code === 86 ? "Heavy snow" : code === 85 ? "Snow showers" : "Snow", icon: "snow" };
  if ([95, 96, 97, 99].includes(code)) return { name: code === 99 || code === 96 ? "Thunderstorm with hail" : "Thunderstorm", icon: "storm" };
  return { name: "Current conditions", icon: isDay ? "partly-cloudy" : "partly-cloudy-night" };
}

function weatherIconMarkup(kind) {
  const sun = `<g class="weather-icon-sun"><circle cx="24" cy="22" r="8"/><path d="M24 3v5M24 36v5M5 22h5M38 22h5M10.6 8.6l3.5 3.5M33.9 32.9l3.5 3.5M37.4 8.6l-3.5 3.5M14.1 32.9l-3.5 3.5" fill="none" stroke-width="2.5" stroke-linecap="round"/></g>`;
  const moon = `<path class="weather-icon-moon" d="M33.5 7.5a16 16 0 1 0 7 29.8A17 17 0 0 1 33.5 7.5Z"/>`;
  const cloud = `<path class="weather-icon-cloud" d="M13 34h22a8 8 0 0 0 0-16h-.7a12 12 0 0 0-23.2 2A7 7 0 0 0 13 34Z"/>`;
  const raindrops = `<path class="weather-icon-rain" d="m17 38-2 4m11-4-2 5m11-5-2 4"/>`;
  const snowflakes = `<g class="weather-icon-snow"><path d="M17 38v8m-3-5 6 3m0-3-6 3M29 38v8m-3-5 6 3m0-3-6 3"/></g>`;
  const fog = `<path class="weather-icon-fog" d="M8 39h32M13 44h23"/>`;
  const lightning = `<path class="weather-icon-lightning" d="m27 28-8 11h6l-2 8 10-13h-7l3-6Z"/>`;
  let artwork;
  if (kind === "clear") artwork = sun;
  else if (kind === "night") artwork = moon;
  else if (kind === "mostly-clear" || kind === "partly-cloudy") artwork = `${sun}${cloud}`;
  else if (kind === "partly-cloudy-night") artwork = `${moon}${cloud}`;
  else if (kind === "fog") artwork = `${cloud}${fog}`;
  else if (kind === "drizzle") artwork = `${cloud}${raindrops}`;
  else if (kind === "freezing") artwork = `${cloud}${snowflakes}`;
  else if (kind === "snow") artwork = `${cloud}${snowflakes}`;
  else if (kind === "storm") artwork = `${cloud}${raindrops}${lightning}`;
  else artwork = cloud;
  return `<svg viewBox="0 0 48 52" class="weather-icon-svg" focusable="false">${artwork}</svg>`;
}

function renderCurrentWeather(current, hourForecast, location) {
  const now = new Date();
  const fallbackPosition = solarPosition(now, location.latitude, location.longitude);
  const isDay = Number.isFinite(current.is_day) ? current.is_day === 1 : fallbackPosition.altitude >= 0;
  const condition = weatherCondition(Number(current.weather_code), isDay);
  const temperature = Number.isFinite(current.temperature_2m) ? current.temperature_2m : hourForecast.temperature;
  elements.weatherCurrentTemperature.textContent = `${temperature.toFixed(1)}°C`;
  elements.weatherCurrentPrecipitation.textContent = `${hourForecast.precipitation < 0.05 ? "0" : hourForecast.precipitation.toFixed(1)} mm`;
  elements.weatherCurrentChance.textContent = Number.isFinite(hourForecast.precipitationProbability)
    ? `${hourForecast.precipitationProbability}% chance`
    : "Chance unavailable";
  elements.weatherCurrentHour.textContent = `${weatherTimeLabel(hourForecast.hour)}–${weatherTimeLabel(hourForecast.hour + 1)} forecast`;
  elements.weatherCurrentIcon.innerHTML = weatherIconMarkup(condition.icon);
  elements.weatherCurrentCondition.textContent = condition.name;
  elements.weatherCurrent.hidden = false;
}

function niceTemperatureStep(range) {
  const roughStep = Math.max(range / 4, 1);
  const magnitude = 10 ** Math.floor(Math.log10(roughStep));
  const fraction = roughStep / magnitude;
  const niceFraction = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return Math.max(1, niceFraction * magnitude);
}

function renderHourlyWeatherChart(data) {
  if (!data) return;
  elements.weatherDate.textContent = data.dateLabel;
  const chart = elements.weatherChart;
  chart.removeAttribute("hidden");
  const width = chart.clientWidth || 900;
  const height = chart.clientHeight || 280;
  const left = 48;
  const right = width - 48;
  const top = 22;
  const bottom = height - 44;
  const plotWidth = right - left;
  const temperatures = data.hours.map((hour) => hour.temperature);
  const rainAmounts = data.hours.slice(0, -1).map((hour) => hour.precipitation);
  const actualMinTemperature = Math.min(...temperatures);
  const actualMaxTemperature = Math.max(...temperatures);
  const temperatureStep = niceTemperatureStep(actualMaxTemperature - actualMinTemperature);
  let firstTemperatureTick = Math.floor(actualMinTemperature / temperatureStep);
  let lastTemperatureTick = Math.ceil(actualMaxTemperature / temperatureStep);
  if (firstTemperatureTick === lastTemperatureTick) { firstTemperatureTick -= 1; lastTemperatureTick += 1; }
  const minTemperature = firstTemperatureTick * temperatureStep;
  const maxTemperature = lastTemperatureTick * temperatureStep;
  const maxRain = Math.max(0.5, Math.ceil(Math.max(0, ...rainAmounts) * 2) / 2);
  const x = (hour) => left + (hour - 6) / 14 * plotWidth;
  const yTemperature = (value) => bottom - (value - minTemperature) / (maxTemperature - minTemperature) * (bottom - top);
  const yRain = (value) => bottom - Math.min(value, maxRain) / maxRain * (bottom - top);
  const temperaturePath = data.hours.map((hour, index) => `${index === 0 ? "M" : "L"}${x(hour.hour).toFixed(2)},${yTemperature(hour.temperature).toFixed(2)}`).join(" ");
  const temperatureArea = `${temperaturePath} L${x(20)},${bottom} L${x(6)},${bottom} Z`;
  const temperatureTicks = Array.from({ length: lastTemperatureTick - firstTemperatureTick + 1 }, (_, index) => (firstTemperatureTick + index) * temperatureStep);
  const tempGrid = temperatureTicks.map((value) => {
    const py = yTemperature(value);
    const zero = Math.abs(value) < 0.001;
    const roundedValue = Math.abs(value - Math.round(value)) < 0.001 ? Math.round(value) : Number(value.toFixed(1));
    const label = zero ? "" : `<text x="${left - 8}" y="${py + 4}" text-anchor="end" class="weather-axis-label">${roundedValue}°</text>`;
    return `<line x1="${left}" y1="${py}" x2="${right}" y2="${py}" class="weather-gridline"/>${label}`;
  }).join("");
  const rainGrid = [0, maxRain / 2, maxRain].map((value) => {
    const py = yRain(value);
    const label = value === 0 ? "0" : value.toFixed(value < 1 ? 1 : 0);
    return `<text x="${right + 6}" y="${py + 4}" text-anchor="start" class="weather-axis-label">${label}</text>`;
  }).join("");
  const barWidth = plotWidth / 14 * 0.85;
  const rainBars = data.hours.slice(0, -1).map((hour) => {
    const center = x(hour.hour + 0.5);
    const barY = yRain(hour.precipitation);
    const barHeight = hour.precipitation > 0 ? Math.max(1, bottom - barY) : 0;
    const chance = Number.isFinite(hour.precipitationProbability) ? ` · ${hour.precipitationProbability}% chance` : "";
    const accessible = `${weatherTimeLabel(hour.hour)} to ${weatherTimeLabel(hour.hour + 1)}: ${hour.precipitation.toFixed(1)} millimeters precipitation${chance}`;
    return `<rect x="${center - barWidth / 2}" y="${barY}" width="${barWidth}" height="${barHeight}" rx="${Math.min(3, barWidth / 3)}" class="weather-rain-bar" data-weather-hour="${hour.hour}" tabindex="0" role="button" aria-label="${accessible}"><title>${accessible}</title></rect>`;
  }).join("");
  const temperaturePoints = data.hours.map((hour) => {
    const pointX = x(hour.hour);
    const pointY = yTemperature(hour.temperature);
    const interval = hour.hour < 20 ? `; precipitation ${hour.precipitation.toFixed(1)} millimeters` : "";
    const accessible = `${weatherTimeLabel(hour.hour)}: ${hour.temperature.toFixed(1)} degrees Celsius${interval}`;
    return `<circle cx="${pointX}" cy="${pointY}" r="3.2" class="weather-temperature-point" data-weather-hour="${hour.hour}" tabindex="0" role="button" aria-label="${accessible}"><title>${accessible}</title></circle>`;
  }).join("");
  const timeTicks = [6, 9, 12, 15, 18, 20].map((hour, index) => {
    const anchor = index === 0 ? "start" : hour >= 18 ? "end" : "middle";
    return `<text x="${x(hour)}" y="${height - 10}" text-anchor="${anchor}" class="weather-time-label">${weatherTimeLabel(hour)}</text>`;
  }).join("");
  const nowParts = hourlyWeatherParts(Date.now() / 1000, data.timezone);
  const currentHour = Number(nowParts.hour) + Number(nowParts.minute) / 60;
  const currentHourInWindow = currentHour >= 6 && currentHour <= 20;
  const currentHourStart = Math.floor(currentHour);
  const nowBand = currentHour >= 6 && currentHour < 20
    ? `<rect x="${x(currentHourStart)}" y="${top}" width="${x(currentHourStart + 1) - x(currentHourStart)}" height="${bottom - top}" class="weather-current-hour"/>`
    : "";
  const nowLine = currentHourInWindow
    ? `<line x1="${x(currentHour)}" y1="${top}" x2="${x(currentHour)}" y2="${bottom}" class="weather-now-line"/>`
    : "";

  chart.setAttribute("viewBox", `0 0 ${width} ${height}`);
  chart.setAttribute("aria-label", `Hourly temperature and precipitation for ${data.dateLabel}, from 6 AM to 8 PM`);
  chart.innerHTML = `
    <defs><linearGradient id="weather-temperature-fill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stop-color="#e9a16c" stop-opacity=".15"/><stop offset="100%" stop-color="#e9a16c" stop-opacity=".01"/></linearGradient></defs>
    ${nowBand}
    ${tempGrid}${rainGrid}
    <path d="${temperatureArea}" fill="url(#weather-temperature-fill)"/>
    ${rainBars}
    <path d="${temperaturePath}" class="weather-temperature-line"/>
    ${temperaturePoints}${nowLine}${timeTicks}`;
  elements.weatherDetail.hidden = true;
  chart.querySelectorAll("[data-weather-hour]").forEach((marker) => {
    const showDetails = () => {
      const hour = data.hours.find((entry) => entry.hour === Number(marker.dataset.weatherHour));
      if (!hour) return;
      const time = weatherTimeLabel(hour.hour);
      elements.weatherDetail.textContent = hour.hour < 20
        ? `${time}–${weatherTimeLabel(hour.hour + 1)} · ${hour.temperature.toFixed(1)}°C · ${hour.precipitation.toFixed(1)} mm precipitation${Number.isFinite(hour.precipitationProbability) ? ` · ${hour.precipitationProbability}% chance` : ""}`
        : `${time} · ${hour.temperature.toFixed(1)}°C · end of forecast window`;
      elements.weatherDetail.hidden = false;
    };
    marker.addEventListener("click", showDetails);
    marker.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); showDetails(); }
    });
  });
  chart.removeAttribute("hidden");
  elements.weatherStatus.hidden = true;
  elements.weatherRetry.hidden = true;
  elements.weatherNote.hidden = false;
}

function showHourlyWeatherMessage(message, retry = false) {
  elements.weatherStatus.textContent = message;
  elements.weatherStatus.hidden = false;
  elements.weatherRetry.hidden = !retry;
  elements.weatherCurrent.hidden = true;
  elements.weatherChart.setAttribute("hidden", "");
  elements.weatherNote.hidden = true;
  elements.weatherDetail.hidden = true;
}

async function loadHourlyWeather(location, force = false) {
  if (!location || window.location.hash === "#ride") return;
  const locationKey = `${location.latitude.toFixed(3)},${location.longitude.toFixed(3)}`;
  if (!force && cachedHourlyWeather?.locationKey === locationKey && Date.now() - cachedHourlyWeather.fetchedAt < 15 * 60_000) {
    const nowParts = hourlyWeatherParts(Date.now() / 1000, cachedHourlyWeather.data.timezone);
    if (hourlyWeatherDateKey(nowParts) === cachedHourlyWeather.data.dateKey) {
      renderCurrentWeather(cachedHourlyWeather.data.current, cachedHourlyWeather.data.currentHourForecast, location);
      renderHourlyWeatherChart(cachedHourlyWeather.data);
      return;
    }
  }
  if (!force && pendingHourlyWeatherKey === locationKey) return;

  const requestId = ++hourlyWeatherRequest;
  pendingHourlyWeatherKey = locationKey;
  showHourlyWeatherMessage("Loading today’s hourly forecast…");
  try {
    const url = new URL("https://api.open-meteo.com/v1/forecast");
    url.search = new URLSearchParams({
      latitude: String(location.latitude),
      longitude: String(location.longitude),
      current: "temperature_2m,precipitation,weather_code,is_day",
      hourly: "temperature_2m,precipitation,precipitation_probability",
      forecast_days: "2",
      timezone: "auto",
      timeformat: "unixtime",
    }).toString();
    const response = await fetch(url, { headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`Weather service returned ${response.status}.`);
    const payload = await response.json();
    if (payload.error || !payload.hourly?.time?.length || !payload.timezone) throw new Error(payload.reason || "The forecast response was incomplete.");
    if (requestId !== hourlyWeatherRequest) return;

    const nowParts = hourlyWeatherParts(Date.now() / 1000, payload.timezone);
    const dateKey = hourlyWeatherDateKey(nowParts);
    const indexByLocalHour = new Map();
    payload.hourly.time.forEach((timestamp, index) => {
      const parts = hourlyWeatherParts(timestamp, payload.timezone);
      if (hourlyWeatherDateKey(parts) === dateKey) indexByLocalHour.set(Number(parts.hour), index);
    });
    const hours = Array.from({ length: 15 }, (_, index) => {
      const hour = index + 6;
      const temperatureIndex = indexByLocalHour.get(hour);
      const rainIndex = hour < 20 ? indexByLocalHour.get(hour + 1) : null;
      const temperature = payload.hourly.temperature_2m[temperatureIndex];
      if (!Number.isFinite(temperature)) throw new Error("The hourly temperature forecast is incomplete.");
      const precipitation = rainIndex === null ? null : payload.hourly.precipitation[rainIndex];
      const precipitationProbability = rainIndex === null ? null : payload.hourly.precipitation_probability?.[rainIndex];
      return {
        hour,
        temperature,
        precipitation: hour < 20 && Number.isFinite(precipitation) ? precipitation : null,
        precipitationProbability: Number.isFinite(precipitationProbability) ? precipitationProbability : null,
      };
    });
    const dateLabel = new Intl.DateTimeFormat(undefined, {
      weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: payload.timezone,
    }).format(new Date());
    const data = { timezone: payload.timezone, dateKey, dateLabel, hours };
    const currentHour = Number(nowParts.hour);
    const currentHourIndex = indexByLocalHour.get(currentHour);
    const currentRainIndex = Number.isInteger(currentHourIndex) ? currentHourIndex + 1 : null;
    const current = payload.current || {};
    const currentHourForecast = {
      hour: currentHour,
      temperature: Number.isFinite(current.temperature_2m)
        ? current.temperature_2m
        : data.hours.find((entry) => entry.hour === currentHour)?.temperature ?? 0,
      precipitation: Number.isInteger(currentRainIndex) && Number.isFinite(payload.hourly.precipitation[currentRainIndex])
        ? payload.hourly.precipitation[currentRainIndex]
        : Number.isFinite(current.precipitation) ? current.precipitation : 0,
      precipitationProbability: Number.isInteger(currentRainIndex)
        ? payload.hourly.precipitation_probability?.[currentRainIndex]
        : null,
    };
    data.current = current;
    data.currentHourForecast = currentHourForecast;
    cachedHourlyWeather = { locationKey, data, fetchedAt: Date.now() };
    renderCurrentWeather(current, currentHourForecast, location);
    renderHourlyWeatherChart(data);
  } catch (error) {
    if (requestId !== hourlyWeatherRequest) return;
    showHourlyWeatherMessage(error.message || "Couldn’t load the hourly forecast. Check your connection and try again.", true);
  } finally {
    if (pendingHourlyWeatherKey === locationKey) pendingHourlyWeatherKey = null;
  }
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
    if (window.location.hash !== "#ride") void loadHourlyWeather(currentLocation);
  }, 60_000);
}

  elements.locationButton.addEventListener("click", locate);
elements.emptyLocationButton.addEventListener("click", locate);
elements.weatherRetry.addEventListener("click", () => {
  if (currentLocation) void loadHourlyWeather(currentLocation, true);
});
window.addEventListener("daylight-page-active", () => {
  if (currentLocation) void loadHourlyWeather(currentLocation);
});
window.addEventListener("location-updated", () => {
  cachedHourlyWeather = null;
  if (currentLocation && window.location.hash !== "#ride") void loadHourlyWeather(currentLocation, true);
});
window.addEventListener("resize", () => {
  if (chartDays) renderChart(chartDays);
  if (currentLocation) renderSunPosition(currentLocation.latitude, currentLocation.longitude);
  if (cachedHourlyWeather) renderHourlyWeatherChart(cachedHourlyWeather.data);
});
elements.todayDate.textContent = dateFormatter.format(new Date());
document.title = "Daylight — your solar calendar";

currentLocation = readSavedLocation();
if (currentLocation) {
  render(currentLocation.latitude, currentLocation.longitude, currentLocation.name);
  setLocationButton("Update location");
  if (!currentLocation.name) void lookupPlace(currentLocation);
  if (window.location.hash !== "#ride") void loadHourlyWeather(currentLocation);
  startLiveUpdates();
}
