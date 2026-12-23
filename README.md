# Daylight

A small, local-first sunrise and daylight app. It uses the browser's location permission and NOAA solar equations to calculate sunrise, sunset, current solar altitude, and day length across a full year centered on today. The daylight tab also shows current conditions and charts today's hourly temperature and precipitation from 06:00 to 20:00, and marks the shortest and longest days in the year view. A second tab checks Saturday bike-ride weather against a four-hour, 08:00–11:00 departure window, a 4–28°C temperature range, and heavy-rain limits.

The selected coordinates are saved in browser local storage so they are remembered on later visits. To show a city/place name, the app sends the coordinates to OpenStreetMap's Nominatim reverse-geocoding service; the place name is cached locally. The bike planner sends coordinates to Open-Meteo for hourly ensemble forecasts; the chance shown is an estimate based on ensemble scenarios, and the displayed weather bands cover the 10th–90th percentiles (middle 80%). Sunrise and sun-position calculations happen in the browser. No API key is needed.

## Run locally

From this directory, start a static server:

```sh
python3 -m http.server 5173
```

Open <http://localhost:5173> and choose **Use my location**. Browser geolocation is available on localhost (and on HTTPS sites).

Times are displayed in the computer's local timezone. Sunrise/sunset are approximate, using a standard solar horizon that accounts for atmospheric refraction. The sun-height diagram uses a linear angular scale relative to the horizon.

## GitHub Pages

The `Deploy static site to GitHub Pages` workflow publishes the app from the `main` branch. In the repository's **Settings → Pages**, choose **GitHub Actions** as the build and deployment source. Once enabled, pushes to `main` automatically deploy to <https://eugeneklyuchnikov.github.io/sun-app/>. The Pages website is publicly accessible even if its source repository remains private; publishing from a private repository depends on the GitHub plan.
