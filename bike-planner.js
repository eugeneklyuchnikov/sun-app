const LOCATION_KEY = "daylight.location";
const DEPARTURE_HOURS = [8, 9, 10, 11];
const PREFERRED_DEPARTURE_HOUR = 9;
const PREFERRED_TIME_ADVANTAGE = 5;
const MIN_TEMPERATURE = 4;
const MAX_TEMPERATURE = 28;
const HEAVY_RAIN_MM_PER_HOUR = 2.5;
const HEAVY_WEATHER_CODES = new Set([65, 67, 82, 95, 96, 97, 99]);

const elements = {
  daylightPage: document.querySelector("#daylight-panel"),
  ridePage: document.querySelector("#ride-page"),
  daylightTab: document.querySelector("#daylight-tab"),
  rideTab: document.querySelector("#ride-tab"),
  loading: document.querySelector("#ride-loading"),
  noLocation: document.querySelector("#ride-no-location"),
  error: document.querySelector("#ride-error"),
  errorMessage: document.querySelector("#ride-error-message"),
  retry: document.querySelector("#ride-retry"),
  date: document.querySelector("#ride-date"),
  results: document.querySelector("#ride-results"),
  outlook: document.querySelector("#ride-outlook"),
  category: document.querySelector("#ride-category"),
  percent: document.querySelector("#ride-percent"),
  summary: document.querySelector("#ride-summary"),
  best: document.querySelector("#ride-best"),
  bestTime: document.querySelector("#ride-best-time"),
  bestDetail: document.querySelector("#ride-best-detail"),
  hourlyForecast: document.querySelector("#ride-hourly-forecast"),
  hourlyCaption: document.querySelector("#ride-hourly-caption"),
  hourly: document.querySelector("#ride-hourly"),
  weatherSummary: document.querySelector("#ride-weather-summary"),
  windows: document.querySelector("#ride-windows"),
};

let cachedForecast = null;
let pendingKey = null;
let requestSequence = 0;
const localFormatters = new Map();

function readLocation() {
  try {
    const location = JSON.parse(localStorage.getItem(LOCATION_KEY));
    if (location && Number.isFinite(location.latitude) && Number.isFinite(location.longitude)) return location;
  } catch { /* Location storage may be unavailable in a private browsing mode. */ }
  return null;
}

function activatePage() {
  const showRide = window.location.hash === "#ride";
  elements.daylightPage.hidden = showRide;
  elements.ridePage.hidden = !showRide;
  elements.daylightTab.setAttribute("aria-current", showRide ? "false" : "page");
  elements.rideTab.setAttribute("aria-current", showRide ? "page" : "false");
  if (showRide) void loadForecast();
  else window.dispatchEvent(new Event("daylight-page-active"));
}

function localParts(unixSeconds, timezone) {
  const date = new Date(unixSeconds * 1000);
  let formatter = localFormatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    localFormatters.set(timezone, formatter);
  }
  const parts = formatter.formatToParts(date);
  return Object.fromEntries(parts.filter((part) => part.type !== "literal").map(({ type, value }) => [type, value]));
}

function localDateKey(parts) {
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function nextRideSaturday(timezone) {
  const now = localParts(Date.now() / 1000, timezone);
  const weekdayNumber = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[now.weekday];
  let daysAhead = (6 - weekdayNumber + 7) % 7;
  if (daysAhead === 0 && Number(now.hour) >= 12) daysAhead = 7;

  const date = new Date(Date.UTC(Number(now.year), Number(now.month) - 1, Number(now.day) + daysAhead));
  const dateKey = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
  const dateLabel = new Intl.DateTimeFormat(undefined, {
    weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC",
  }).format(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 12)));
  return {
    dateKey,
    dateLabel,
    isToday: daysAhead === 0,
    currentMinute: Number(now.hour) * 60 + Number(now.minute),
  };
}

function probabilityCategory(probability) {
  if (probability <= 5) return { label: "Definitely not", slug: "definitely-not" };
  if (probability < 25) return { label: "Unlikely", slug: "unlikely" };
  if (probability < 60) return { label: "Unsure", slug: "unsure" };
  if (probability < 85) return { label: "Likely", slug: "likely" };
  return { label: "Most certainly", slug: "most-certainly" };
}

function formatTime(hour) {
  return `${String(hour).padStart(2, "0")}:00`;
}

function categoryMarkup(probability) {
  const category = probabilityCategory(probability);
  return `<span class="ride-window-rating ${category.slug}">${probability}% · ${category.label}</span>`;
}

function percentile(values, fraction) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function formatRain(amount) {
  return amount < 0.05 ? "0" : amount.toFixed(1);
}

function formatRainRange(low, high) {
  const roundedLow = formatRain(low);
  const roundedHigh = formatRain(high);
  return roundedLow === roundedHigh ? `${roundedLow} mm` : `${roundedLow}–${roundedHigh} mm`;
}

function formatTemperatureRange(low, high) {
  const roundedLow = Math.round(low);
  const roundedHigh = Math.round(high);
  return roundedLow === roundedHigh ? `${roundedLow}°C` : `${roundedLow}–${roundedHigh}°C`;
}

function windowWeatherSummary(samples) {
  const temperatureLows = samples.map((sample) => Math.min(...sample.temperatures));
  const temperatureHighs = samples.map((sample) => Math.max(...sample.temperatures));
  const totalRainValues = samples.map((sample) => sample.rain.reduce((total, amount) => total + amount, 0));
  const peakRainValues = samples.map((sample) => Math.max(...sample.rain));
  const hourly = Array.from({ length: 4 }, (_, hour) => ({
    temperatureLow: percentile(samples.map((sample) => sample.temperatures[hour]), 0.1),
    temperatureHigh: percentile(samples.map((sample) => sample.temperatures[hour]), 0.9),
    rainLow: percentile(samples.map((sample) => sample.rain[hour]), 0.1),
    rainHigh: percentile(samples.map((sample) => sample.rain[hour]), 0.9),
  }));
  return {
    temperatureLow: percentile(temperatureLows, 0.1),
    temperatureHigh: percentile(temperatureHighs, 0.9),
    totalRainLow: percentile(totalRainValues, 0.1),
    totalRainHigh: percentile(totalRainValues, 0.9),
    peakRainLow: percentile(peakRainValues, 0.1),
    peakRainHigh: percentile(peakRainValues, 0.9),
    hourly,
  };
}

function summarizeHourlyTimeline(hourly, members, indexByLocalHour, rideDay) {
  return Array.from({ length: 7 }, (_, offset) => {
    const hour = 8 + offset;
    const temperatureIndex = indexByLocalHour.get(`${rideDay.dateKey}T${String(hour).padStart(2, "0")}`);
    const rainIndex = indexByLocalHour.get(`${rideDay.dateKey}T${String(hour + 1).padStart(2, "0")}`);
    if (!Number.isInteger(temperatureIndex) || !Number.isInteger(rainIndex)) return { hour, weather: null, past: false };

    const samples = members.flatMap((member) => {
      const temperature = hourly[member.temperature]?.[temperatureIndex];
      const rain = hourly[member.precipitation]?.[rainIndex];
      return Number.isFinite(temperature) && Number.isFinite(rain) ? [{ temperature, rain }] : [];
    });
    if (!samples.length) return { hour, weather: null, past: false };
    return {
      hour,
      past: rideDay.isToday && (hour + 1) * 60 <= rideDay.currentMinute,
      weather: {
        temperatureLow: percentile(samples.map((sample) => sample.temperature), 0.1),
        temperatureHigh: percentile(samples.map((sample) => sample.temperature), 0.9),
        rainLow: percentile(samples.map((sample) => sample.rain), 0.1),
        rainHigh: percentile(samples.map((sample) => sample.rain), 0.9),
      },
    };
  });
}

function renderWindows(windows, bestHour) {
  elements.windows.innerHTML = windows.map((window) => {
    const classes = ["ride-window"];
    if (window.hour === bestHour) classes.push("is-best");
    if (window.past) classes.push("is-past");
    if (window.past) {
      return `<article class="${classes.join(" ")}">
        <div class="ride-window-top"><strong>${formatTime(window.hour)}</strong><span>→ ${formatTime(window.hour + 4)}</span></div>
        <span class="ride-window-rating">Departure passed</span>
      </article>`;
    }
    if (window.probability === null) {
      return `<article class="${classes.join(" ")}">
        <div class="ride-window-top"><strong>${formatTime(window.hour)}</strong><span>→ ${formatTime(window.hour + 4)}</span></div>
        <span class="ride-window-rating">Forecast unavailable</span>
      </article>`;
    }
    return `<article class="${classes.join(" ")}">
      <div class="ride-window-top"><strong>${formatTime(window.hour)}</strong><span>→ ${formatTime(window.hour + 4)}</span></div>
      ${categoryMarkup(window.probability)}
      ${window.weather ? `<div class="ride-window-weather"><span>${formatTemperatureRange(window.weather.temperatureLow, window.weather.temperatureHigh)}</span><span>Peak rain ${formatRainRange(window.weather.peakRainLow, window.weather.peakRainHigh)}/h</span></div>` : ""}
      ${window.hour === bestHour ? `<span class="ride-window-note">${window.hour === PREFERRED_DEPARTURE_HOUR ? "Preferred start" : "Best forecast"}</span>` : ""}
    </article>`;
  }).join("");
}

function renderHourlyForecast(timeline, recommendedWindow, rideDay) {
  if (!timeline?.some((hour) => hour.weather)) {
    elements.hourlyForecast.hidden = true;
    return;
  }
  elements.hourlyCaption.textContent = "08:00–15:00 window";
  elements.hourly.innerHTML = timeline.map((hour) => {
    const start = hour.hour;
    if (!hour.weather) {
      return `<article class="ride-hour"><span class="ride-hour-period">${formatTime(start)}–${formatTime(start + 1)}</span><span class="ride-hour-rain">Forecast unavailable</span></article>`;
    }
    const classes = hour.past ? "ride-hour is-past" : "ride-hour";
    return `<article class="${classes}">
      <span class="ride-hour-period">${formatTime(start)}–${formatTime(start + 1)}</span>
      <strong>${formatTemperatureRange(hour.weather.temperatureLow, hour.weather.temperatureHigh)}</strong>
      <span class="ride-hour-rain">Rain ${formatRainRange(hour.weather.rainLow, hour.weather.rainHigh)}</span>
    </article>`;
  }).join("");
  elements.weatherSummary.textContent = recommendedWindow?.weather
    ? `For the recommended ${formatTime(recommendedWindow.hour)} start: ${formatTemperatureRange(recommendedWindow.weather.temperatureLow, recommendedWindow.weather.temperatureHigh)} · total rain ${formatRainRange(recommendedWindow.weather.totalRainLow, recommendedWindow.weather.totalRainHigh)} over the ride. Hourly bands show the middle 80% of scenarios.`
    : `No allowed departure currently meets all ride limits. Hourly bands show the middle 80% of forecast scenarios for ${rideDay.dateLabel}.`;
  elements.hourlyForecast.hidden = false;
}

function isHeavyWeather(amount, code) {
  return (Number.isFinite(amount) && amount >= HEAVY_RAIN_MM_PER_HOUR)
    || (Number.isFinite(code) && HEAVY_WEATHER_CODES.has(code));
}

function memberPassesWindow(hourly, member, indices) {
  const temperatures = hourly[member.temperature];
  const precipitation = hourly[member.precipitation];
  const codes = hourly[member.weatherCode];
  if (!temperatures || !precipitation || !codes) return false;

  // Check the temperature at the start, each hour, and at the four-hour finish.
  const temperatureIndices = indices;
  if (!temperatureIndices.every((index) => Number.isFinite(temperatures[index])
    && temperatures[index] >= MIN_TEMPERATURE && temperatures[index] <= MAX_TEMPERATURE)) return false;

  // Hourly precipitation is accumulated over the preceding hour, so skip the start timestamp.
  return indices.slice(1).every((index) => Number.isFinite(precipitation[index])
    && !isHeavyWeather(precipitation[index], codes[index]));
}

function evaluateForecast(data, rideDay, nowParts) {
  const hourly = data.hourly;
  const timezone = data.timezone || "UTC";
  const indexByLocalHour = new Map();
  hourly.time.forEach((timestamp, index) => {
    const parts = localParts(timestamp, timezone);
    indexByLocalHour.set(`${localDateKey(parts)}T${parts.hour}`, index);
  });

  const suffixes = Object.keys(hourly)
    .filter((key) => /^temperature_2m(?:_member\d+)?$/.test(key))
    .map((key) => key.slice("temperature_2m".length));
  const members = suffixes
    .map((suffix) => ({
      temperature: `temperature_2m${suffix}`,
      precipitation: `precipitation${suffix}`,
      weatherCode: `weather_code${suffix}`,
    }))
    .filter((member) => hourly[member.temperature] && hourly[member.precipitation] && hourly[member.weatherCode]);
  const hourlyTimeline = summarizeHourlyTimeline(hourly, members, indexByLocalHour, rideDay);

  const windows = DEPARTURE_HOURS.map((hour) => {
    const past = rideDay.isToday && hour * 60 < rideDay.currentMinute;
    const indices = Array.from({ length: 5 }, (_, offset) => indexByLocalHour.get(`${rideDay.dateKey}T${String(hour + offset).padStart(2, "0")}`));
    const hasForecast = indices.every((index) => Number.isInteger(index));
    if (past || !hasForecast || members.length === 0) return { hour, past, indices, hasForecast, passing: new Set(), valid: new Set(), probability: null };

    const valid = new Set();
    const passing = new Set();
    const samples = [];
    members.forEach((member, memberIndex) => {
      const temperatures = hourly[member.temperature];
      const precipitation = hourly[member.precipitation];
      const codes = hourly[member.weatherCode];
      const hasValues = indices.every((index) => Number.isFinite(temperatures[index]))
        && indices.slice(1).every((index) => Number.isFinite(precipitation[index]) && Number.isFinite(codes[index]));
      if (!hasValues) return;
      valid.add(memberIndex);
      samples.push({
        memberIndex,
        temperatures: indices.map((index) => temperatures[index]),
        rain: indices.slice(1).map((index) => precipitation[index]),
      });
      if (memberPassesWindow(hourly, member, indices)) passing.add(memberIndex);
    });
    const probability = valid.size ? Math.round(passing.size / valid.size * 100) : null;
    const weather = samples.length ? windowWeatherSummary(samples) : null;
    return { hour, past, indices, hasForecast: true, passing, valid, probability, weather };
  });

  const activeWindows = windows.filter((window) => !window.past);
  const eligibleWindows = activeWindows.filter((window) => window.hasForecast && window.valid.size);
  const anyValidMembers = new Set(eligibleWindows.flatMap((window) => [...window.valid]));
  const anyPassingMembers = new Set(eligibleWindows.flatMap((window) => [...window.passing]));
  const overallProbability = anyValidMembers.size
    ? Math.round(anyPassingMembers.size / anyValidMembers.size * 100)
    : eligibleWindows.length === 0 && activeWindows.length === 0 ? 0 : null;

  const highestProbability = Math.max(0, ...eligibleWindows.map((window) => window.probability));
  const preferredWindow = eligibleWindows.find((window) => window.hour === PREFERRED_DEPARTURE_HOUR);
  const bestWindow = preferredWindow?.probability > 0 && highestProbability - preferredWindow.probability <= PREFERRED_TIME_ADVANTAGE
    ? preferredWindow
    : eligibleWindows.reduce((best, window) => {
      if (!best || window.probability > best.probability) return window;
      return best;
    }, null);
  return { windows, activeWindows, eligibleWindows, overallProbability, bestWindow, membersCount: anyValidMembers.size, hourlyTimeline };
}

function showNoEligibleStart(rideDay, results) {
  const category = probabilityCategory(0);
  elements.outlook.dataset.category = category.slug;
  elements.category.textContent = category.label;
  elements.percent.textContent = "0%";
  elements.best.hidden = true;
  renderHourlyForecast(null);
  elements.summary.textContent = rideDay.isToday
    ? "All allowed departure times have passed for today. The planner switches to next Saturday at noon."
    : "No valid departure time is available in the forecast.";
  renderWindows(results.windows, null);
}

function renderForecast(data, rideDay, results) {
  elements.date.textContent = rideDay.dateLabel;
  elements.results.hidden = false;
  elements.loading.hidden = true;
  elements.noLocation.hidden = true;
  elements.error.hidden = true;
  renderHourlyForecast(null);

  if (results.overallProbability === null) {
    elements.outlook.dataset.category = "unsure";
    elements.category.textContent = "Forecast unavailable";
    elements.percent.textContent = "—";
    elements.best.hidden = true;
    elements.summary.textContent = "The ensemble forecast doesn’t cover the full ride window yet. Try again later.";
    renderWindows(results.windows, null);
    return;
  }

  if (!results.activeWindows.length) {
    showNoEligibleStart(rideDay, results);
    return;
  }

  const category = probabilityCategory(results.overallProbability);
  elements.outlook.dataset.category = category.slug;
  elements.category.textContent = category.label;
  elements.percent.textContent = `${results.overallProbability}% estimated chance`;
  elements.summary.textContent = `Across ${results.membersCount} available forecast scenarios, ${results.overallProbability}% include at least one start time that meets your temperature and heavy-rain limits.`;

  if (results.bestWindow && results.bestWindow.probability > 0) {
    const start = results.bestWindow.hour;
    const preferredWindow = results.windows.find((window) => window.hour === PREFERRED_DEPARTURE_HOUR);
    let recommendation;
    if (start === PREFERRED_DEPARTURE_HOUR) {
      recommendation = `09:00 is your preferred departure; another start must improve the forecast by more than ${PREFERRED_TIME_ADVANTAGE} percentage points to override it.`;
    } else if (preferredWindow && preferredWindow.probability !== null) {
      recommendation = `${formatTime(start)} improves the forecast by ${results.bestWindow.probability - preferredWindow.probability} percentage points over your preferred 09:00 start.`;
    } else {
      recommendation = `09:00 is unavailable, so ${formatTime(start)} is the best remaining start.`;
    }
    elements.best.hidden = false;
    elements.bestTime.textContent = `${formatTime(start)}–${formatTime(start + 4)}`;
    elements.bestDetail.textContent = `${recommendation} ${results.bestWindow.probability}% of scenarios pass · temperature ${formatTemperatureRange(results.bestWindow.weather.temperatureLow, results.bestWindow.weather.temperatureHigh)} · total rain ${formatRainRange(results.bestWindow.weather.totalRainLow, results.bestWindow.weather.totalRainHigh)}.`;
    renderWindows(results.windows, start);
    renderHourlyForecast(results.hourlyTimeline, results.bestWindow, rideDay);
  } else {
    elements.best.hidden = true;
    elements.summary.textContent = "None of the available ensemble scenarios show a start time that meets all your conditions.";
    renderWindows(results.windows, null);
    renderHourlyForecast(results.hourlyTimeline, null, rideDay);
  }
}

async function loadForecast(force = false) {
  const location = readLocation();
  if (!location) {
    requestSequence += 1;
    elements.loading.hidden = true;
    elements.results.hidden = true;
    elements.error.hidden = true;
    elements.noLocation.hidden = false;
    return;
  }

  const key = `${location.latitude.toFixed(3)},${location.longitude.toFixed(3)}`;
  if (!force && cachedForecast?.key === key && Date.now() - cachedForecast.fetchedAt < 15 * 60_000) {
    cachedForecast.rideDay = nextRideSaturday(cachedForecast.data.timezone);
    cachedForecast.results = evaluateForecast(cachedForecast.data, cachedForecast.rideDay);
    renderForecast(cachedForecast.data, cachedForecast.rideDay, cachedForecast.results);
    return;
  }
  if (!force && pendingKey === key) return;

  const requestId = ++requestSequence;
  pendingKey = key;
  elements.loading.hidden = false;
  elements.noLocation.hidden = true;
  elements.error.hidden = true;
  elements.results.hidden = true;
  elements.loading.textContent = "Checking hourly ensemble forecasts…";

  try {
    const url = new URL("https://ensemble-api.open-meteo.com/v1/ensemble");
    url.search = new URLSearchParams({
      latitude: String(location.latitude),
      longitude: String(location.longitude),
      hourly: "temperature_2m,precipitation,weather_code",
      models: "dwd_icon_seamless_eps",
      forecast_days: "8",
      timezone: "auto",
      timeformat: "unixtime",
    }).toString();
    const response = await fetch(url, { headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`Weather service returned ${response.status}.`);
    const data = await response.json();
    if (data.error || !data.hourly?.time?.length || !data.timezone) throw new Error(data.reason || "The forecast response was incomplete.");
    if (requestId !== requestSequence) return;

    const rideDay = nextRideSaturday(data.timezone);
    const results = evaluateForecast(data, rideDay);
    cachedForecast = { key, data, rideDay, results, fetchedAt: Date.now() };
    renderForecast(data, rideDay, results);
  } catch (error) {
    if (requestId !== requestSequence) return;
    elements.loading.hidden = true;
    elements.results.hidden = true;
    elements.noLocation.hidden = true;
    elements.errorMessage.textContent = error.message || "Couldn’t load the forecast. Check your connection and try again.";
    elements.error.hidden = false;
  } finally {
    if (pendingKey === key) pendingKey = null;
  }
}

elements.retry.addEventListener("click", () => void loadForecast(true));
for (const tab of [elements.daylightTab, elements.rideTab]) {
  tab.addEventListener("click", (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const hash = tab.getAttribute("href");
    if (window.location.hash !== hash) history.pushState(null, "", hash);
    activatePage();
    window.scrollTo(0, 0);
  });
}
window.addEventListener("hashchange", activatePage);
window.addEventListener("popstate", activatePage);
window.addEventListener("location-updated", () => {
  cachedForecast = null;
  if (window.location.hash === "#ride") void loadForecast(true);
});
setInterval(() => {
  if (window.location.hash === "#ride") void loadForecast();
}, 60_000);
activatePage();
