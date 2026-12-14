// --- STATE MANAGEMENT ---
let isSidebarOpen = false;
let highlightedLayer = null;

// Leaflet positions individual markers on each zoom frame, even during a resize.
const stationIcon = L.divIcon({ className: 'station-marker', iconSize: [14, 14] });

// --- LEAFLET & MAP SETUP ---
const texasCoast = [[25.95, -97.65], [30.1, -93.6]];
const map = L.map('map', { zoomControl: false, zoomSnap: 0.25 })
    .fitBounds(texasCoast, { padding: [20, 24] });
const basemap = L.tileLayer('https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19,
    attribution: '<a href="https://www.usgs.gov/programs/national-geospatial-program/national-map">USGS The National Map</a>'
});
const backupMap = L.tileLayer('https://{s}.basemaps.cartocdn.com/light_nolabels/{z}/{x}/{y}{r}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>'
});
const mapStatus = document.getElementById('map-status');
function checkTiles({ target }) {
    const tiles = target.getContainer().querySelectorAll('img.leaflet-tile');
    const missing = [...tiles].filter(tile => tile.complete && !tile.naturalWidth);
    // Don't discard a working map just because a single request failed.
    if (target === basemap && missing.length && missing.length === tiles.length) {
        // Leaflet still needs the layer until its load handler returns.
        queueMicrotask(() => {
            basemap.remove();
            backupMap.addTo(map);
        });
        return;
    }
    mapStatus.hidden = !missing.length;
}
basemap.on('load', checkTiles);
backupMap.on('load', checkTiles);
document.getElementById('retry-map').addEventListener('click', () => {
    mapStatus.hidden = true;
    backupMap.remove();
    if (map.hasLayer(basemap)) basemap.redraw();
    else basemap.addTo(map);
});
basemap.addTo(map);

const resizeObserver = new ResizeObserver(() => {
    map.invalidateSize({ debounceMoveend: true });
});
resizeObserver.observe(document.getElementById('map'));

const searchableStations = [];
const searchInput = document.getElementById('station-search');
const resultsContainer = document.getElementById('search-results');
const sidebarContent = document.getElementById('sidebar-content');

// --- DATA FETCHING LOGIC ---
const TIDE_CONFIG = {
    app: 'WebGIS_Tide_App',
    base: 'https://api.tidesandcurrents.noaa.gov/api/prod/datagetter'
};

const dayMs = 86400000;
const deviceTime = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function noaaDate(time) {
    return new Date(time).toISOString().slice(0, 10).replaceAll('-', '');
}

function parseNOAATime(timeStr) {
    return Date.parse(timeStr.replace(' ', 'T') + 'Z');
}

async function getWeatherData(lat, lon) {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&daily=sunrise,sunset&timezone=auto&timeformat=unixtime&past_days=2&forecast_days=2`;
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
        if (!response.ok) return null;
        const { daily } = await response.json();
        return ['sunrise', 'sunset'].flatMap(type => daily[type]
            .filter(Number.isFinite)
            .map(seconds => ({ type, time: seconds * 1000 })))
            .sort((a, b) => a.time - b.time);
    } catch {
        return null;
    }
}

// NOAA solar equations for stations where the weather service is unavailable.
// https://gml.noaa.gov/grad/solcalc/solareqns.PDF
function estimateSunEvents(lat, lon, start, end) {
    const rad = Math.PI / 180;
    const events = [];
    let polarNight = false;
    const midnight = Math.floor(start / dayMs) * dayMs;
    for (let day = midnight - dayMs; day <= end + dayMs; day += dayMs) {
        const year = new Date(day).getUTCFullYear();
        const jan = Date.UTC(year, 0, 1);
        const g = 2 * Math.PI * (day - jan) / (Date.UTC(year + 1, 0, 1) - jan);
        const correction = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g)
            - 0.014615 * Math.cos(2*g) - 0.040849 * Math.sin(2*g));
        const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g)
            - 0.006758 * Math.cos(2*g) + 0.000907 * Math.sin(2*g)
            - 0.002697 * Math.cos(3*g) + 0.00148 * Math.sin(3*g);
        const cosHour = Math.cos(90.833 * rad) / (Math.cos(lat * rad) * Math.cos(decl))
            - Math.tan(lat * rad) * Math.tan(decl);
        const noon = day + (720 - 4 * lon - correction) * 60000;
        if (Math.abs(cosHour) > 1) {
            if (Math.abs(noon - start) <= dayMs / 2) polarNight = cosHour > 1;
            continue;
        }
        const halfDay = 4 * Math.acos(cosHour) / rad * 60000;
        events.push({ type: 'sunrise', time: noon - halfDay }, { type: 'sunset', time: noon + halfDay });
    }
    return { events, polarNight };
}

async function getTideData(stationId, greatLakes = false) {
    const now = Date.now();
    const start = now - dayMs / 2;
    const end = now + dayMs / 2;

    async function request(product, datum) {
        const observations = product === 'water_level';
        const beginDate = noaaDate(observations ? now - dayMs : start);
        const endDate = noaaDate(observations ? now : end);
        const url = `${TIDE_CONFIG.base}?product=${product}&begin_date=${beginDate}&end_date=${endDate}&station=${stationId}&time_zone=gmt&units=english&datum=${datum}&format=json&application=${TIDE_CONFIG.app}`;
        try {
            const response = await fetch(url);
            // NOAA lists supported datums in the JSON body of a 400 response.
            if (!response.ok && response.status !== 400) return null;
            return await response.json();
        } catch {
            // Each product can still be displayed if another request fails.
            return null;
        }
    }

    function readings(rows, from, to) {
        return (rows || []).filter(row => {
            if (!row.t || !Number.isFinite(parseFloat(row.v))) return false;
            const time = parseNOAATime(row.t);
            return time >= from && time <= to;
        });
    }

    // Great Lakes gauges report observed levels relative to Low Water Datum.
    // Elsewhere, keep the chart and high/low list on the same vertical datum.
    const datums = greatLakes ? ['LWD'] : ['MSL', 'MLLW'];
    for (const datum of datums) {
        const products = [request('water_level', datum)];
        if (!greatLakes) {
            products.push(request('predictions', datum), request('predictions&interval=hilo', datum));
        }
        const [levels, predictions, extrema] = await Promise.all(products);
        if (!levels && !predictions && !extrema) return null;

        const pred = readings(predictions?.predictions, start, end);
        const hilo = readings(extrema?.predictions, start, end);
        const observedOnly = !pred.length && !hilo.length;
        const window = observedOnly
            ? { start: now - dayMs, end: now, total: dayMs }
            : { start, end, total: dayMs };
        const obs = readings(levels?.data, window.start, now);
        if (obs.length || !observedOnly) {
            return { obs, pred, hilo, datum, observedOnly, window };
        }
    }
    return null;
}

function drawChart(data, weatherData, container, polarNight = false) {
    const { obs, pred, window, observedOnly } = data;
    if (!obs.length && !pred.length) {
        container.textContent = 'Only high and low tide predictions are available.';
        return;
    }

    const width = 370, height = 167, padL = 40, padB = 25, padT = 37, padR = 22;
    const drawW = width - padL - padR, drawH = height - padT - padB;

    const timeToX = (time) => ((time - window.start) / window.total) * drawW + padL;

    const allVals = [...obs.map(d => parseFloat(d.v)), ...pred.map(d => parseFloat(d.v))];
    let min = Math.min(...allVals), max = Math.max(...allVals);
    if (min === max) {
        min -= 0.01;
        max += 0.01;
    }
    const range = max - min;
    const nowTick = observedOnly ? 4 : 2;
    const nowX = padL + drawW * nowTick / 4;

    const mapToTimeline = (array) => array.map(d => ({
        x: timeToX(parseNOAATime(d.t)),
        y: drawH - ((parseFloat(d.v) - min) / range) * drawH + padT
    }));
    
    const obsPoints = mapToTimeline(obs);
    const predPoints = mapToTimeline(pred);

    const getPath = (p) => {
        if (!p.length) return "";
        let d = `M ${p[0].x} ${p[0].y}`;
        for (let i = 0; i < p.length - 1; i++) {
            const xc = (p[i].x + p[i + 1].x) / 2;
            const yc = (p[i].y + p[i + 1].y) / 2;
            d += ` Q ${p[i].x} ${p[i].y} ${xc} ${yc}`;
        }
        d += ` L ${p[p.length-1].x} ${p[p.length-1].y}`;
        return d;
    };

    // Use the last transition before the chart, or infer it from the next one.
    const previous = weatherData.filter(event => event.time <= window.start).at(-1);
    const next = weatherData.find(event => event.time > window.start);
    const startsAtNight = previous ? previous.type === 'sunset' : next?.type === 'sunrise' || polarNight;
    let nightStart = startsAtNight ? window.start : null;
    let nightRects = '';
    for (const event of [...weatherData, { type: 'end', time: window.end }]) {
        if (event.time <= window.start || event.time > window.end) continue;
        if (event.type === 'sunset') {
            if (event.time < window.end) nightStart = event.time;
        } else if (nightStart !== null) {
            const x = timeToX(nightStart);
            nightRects += `<rect x="${x}" y="${padT}" width="${timeToX(event.time) - x}" height="${drawH}" fill="#1e293b" fill-opacity="0.08" />`;
            nightStart = null;
        }
    }

    container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet">
        ${nightRects}
        ${[min, (min+max)/2, max].map(v => {
            const y = drawH - ((v - min) / range) * drawH + padT;
            return `<line class="grid-line" x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" /><text class="axis-label" x="${padL-5}" y="${y+3}" text-anchor="end">${v.toFixed(2)}</text>`;
        }).join('')}
        ${[0, 1, 2, 3, 4].map(i => {
            const tickT = new Date(window.start + i * (6 * 60 * 60 * 1000));
            const x = (i / 4) * drawW + padL;
            const label = i === nowTick ? 'NOW' : deviceTime.format(tickT);
            return `<text class="axis-label" x="${x}" y="${height - 5}" text-anchor="middle">${label}</text>`;
        }).join('')}
        <line x1="${nowX}" y1="${padT}" x2="${nowX}" y2="${drawH + padT}" stroke="#e2e8f0" stroke-dasharray="2 2" />

        ${weatherData.map(e => {
            if (e.time < window.start || e.time > window.end) return '';
            const x = timeToX(e.time);
            const label = e.type.charAt(0).toUpperCase() + e.type.slice(1);
            return `<g text-anchor="middle">
                <line x1="${x}" y1="${padT}" x2="${x}" y2="${drawH + padT}" stroke-dasharray="2 2" stroke="${e.type === 'sunrise' ? '#f59e0b' : '#4f46e5'}" stroke-width="1" />
                <text class="axis-label" x="${x}" y="${padT - 24}">${label}</text>
                <text class="sun-time" x="${x}" y="${padT - 7}">${deviceTime.format(e.time)}</text>
            </g>`;
        }).join('')}

        ${predPoints.length ? `<path d="${getPath(predPoints)}" fill="none" stroke="#94a3b8" stroke-width="2" stroke-dasharray="4 4" />` : ''}
        ${obsPoints.length ? `<path d="${getPath(obsPoints)}" fill="none" stroke="#3b82f6" stroke-width="3" />` : ''}
        ${observedOnly ? `<circle cx="${obsPoints.at(-1).x}" cy="${obsPoints.at(-1).y}" r="3.5" fill="#3b82f6" />` : ''}
    </svg>`;
}


function renderList(hilo, container) {
    if (!hilo || hilo.length === 0) { container.innerHTML = "<p style='text-align:center; padding:10px;'>No high/low tides in window.</p>"; return; }
    container.innerHTML = hilo.map(p => `
        <div class="tide-row">
            <div>
                <span class="tide-type ${p.type}">${p.type === 'H' ? '▲ High' : '▼ Low'}</span>
                <span class="tide-time">${deviceTime.format(parseNOAATime(p.t))}</span>
            </div>
            <div class="tide-val">${parseFloat(p.v).toFixed(2)} <small>ft</small></div>
        </div>
    `).join('');
}

function renderError(msg, container) {
    container.textContent = msg;
    container.classList.add('chart-error');
}

async function initTideWidget(station, container, isSidebarContext = false) {
    const { id, name: stationName, lat, lon } = station;
    container.innerHTML = `
        <div class="app-container">
            <header>
                <h1>${stationName}</h1>
                <p class="subtitle">Loading water levels…</p>
            </header>
            <div class="card-content">
                <div class="legend"></div>
                <div class="chart-container"><div class="loader"></div></div>
                <div class="tide-display"></div>
                ${!isSidebarContext ? `<button class="btn-more-data">More Data &rarr;</button>` : ''}
            </div>
        </div>`;

    // Keep each request tied to its own DOM nodes, even if the sidebar is reused.
    const chart = container.querySelector('.chart-container');
    const subtitle = container.querySelector('.subtitle');
    const legend = container.querySelector('.legend');
    const list = container.querySelector('.tide-display');
    const button = container.querySelector('.btn-more-data');
    if (button) button.addEventListener('click', () => openSidebar(station, container));

    const weather = getWeatherData(lat, lon);
    const tides = await getTideData(id, station.greatLakes);
    if (!chart.isConnected) return;
    if (!tides) {
        subtitle.textContent = 'Water levels';
        renderError('No water levels or tide predictions are available right now.', chart);
        return;
    }

    const { obs, pred, hilo, datum, observedOnly } = tides;
    if (observedOnly) {
        subtitle.textContent = `Last 24 hours (${datum})`;
        legend.innerHTML = '<span class="legend-item"><span class="dot obs"></span> Observed water levels only</span>';
        const latest = obs.at(-1);
        list.innerHTML = `<div class="tide-row">
            <div>Latest observation<span class="tide-time">${deviceTime.format(parseNOAATime(latest.t))}</span></div>
            <div class="tide-val">${parseFloat(latest.v).toFixed(2)} <small>ft ${datum}</small></div>
        </div>`;
    } else {
        const title = obs.length ? 'Observed vs. Predicted' : 'Tide predictions';
        subtitle.textContent = `${title} (${datum})`;
        if (obs.length) legend.innerHTML = '<span class="legend-item"><span class="dot obs"></span> Observed</span>';
        if (pred.length) legend.insertAdjacentHTML('beforeend', '<span class="legend-item"><span class="dot pred"></span> Predicted</span>');
        renderList(hilo, list);
    }
    const { start, end } = tides.window;
    const estimate = estimateSunEvents(lat, lon, start, end);
    drawChart(tides, estimate.events, chart, estimate.polarNight);
    const events = await weather;
    if (events?.length && chart.isConnected) drawChart(tides, events, chart);
}

// --- MAP & UI LOGIC ---
function setHighlight(layer) {
    if (highlightedLayer) {
        highlightedLayer.getElement().classList.remove('is-selected');
        highlightedLayer.setZIndexOffset(0);
    }
    highlightedLayer = layer;
    if (layer) {
        layer.getElement().classList.add('is-selected');
        layer.setZIndexOffset(1000);
    }
}

function openSidebar(station, popupContent) {
    isSidebarOpen = true;
    document.body.classList.add('show-sidebar');
    // Move the existing widget, including any pending requests, into the sidebar.
    popupContent.querySelector('.btn-more-data').remove();
    sidebarContent.replaceChildren(popupContent);
    sidebarContent.scrollTop = 0;
    map.closePopup();
    map.flyTo(station.layer.getLatLng(), Math.max(8, map.getZoom()), { duration: 1 });
}

document.getElementById('close-sidebar').addEventListener('click', (e) => {
    e.preventDefault();
    isSidebarOpen = false;
    document.body.classList.remove('show-sidebar');
    sidebarContent.replaceChildren();
    setHighlight(null);
});

function selectStation(station, fromSearch = false) {
    const latlng = station.layer.getLatLng();
    // Leaflet fires popupclose synchronously. Clear the old selection first.
    map.closePopup();
    setHighlight(station.layer);
    if (isSidebarOpen) {
        map.flyTo(latlng, 8, { duration: 0.8 });
        sidebarContent.scrollTop = 0;
        initTideWidget(station, sidebarContent, true);
        return;
    }

    const zoom = fromSearch ? 8 : map.getZoom();
    const center = map.project(latlng, zoom);
    center.y -= Math.min(300, map.getSize().y / 2 - 48);
    map.flyTo(map.unproject(center, zoom), zoom, { duration: 0.8 });
    const popupContent = document.createElement('div');
    L.popup({ className: 'tide-widget-popup', autoPan: false })
        .setLatLng(latlng).setContent(popupContent).openOn(map);
    initTideWidget(station, popupContent);
}

map.on('popupclose', () => {
    if (!isSidebarOpen) setHighlight(null);
});

fetch('./data/stationIndex.geojson?v=regional-datums')
    .then(response => {
        if (!response.ok) throw new Error("Failed to load GeoJSON.");
        return response.json();
    })
    .then(data => {
        L.geoJSON(data, {
            pointToLayer: (feature, latlng) => L.marker(latlng, {
                icon: stationIcon,
                title: feature.properties.name
            }),
            onEachFeature: (feature, layer) => {
                const { stationId, id, name, greatlakes: greatLakes = false } = feature.properties;
                const [lon, lat] = feature.geometry.coordinates;
                const station = { id: String(stationId || id), name, lat, lon, greatLakes, layer };
                searchableStations.push(station);
                layer.on('click', () => selectStation(station));
            }
        }).addTo(map);
    })
    .catch(error => console.error(error));

searchInput.addEventListener('input', function(e) {
    const query = e.target.value.toLowerCase();
    resultsContainer.innerHTML = '';
    if (!query) { resultsContainer.style.display = 'none'; return; }

    const matches = searchableStations.filter(s => 
        s.name.toLowerCase().includes(query) || s.id.toLowerCase().includes(query)
    ).slice(0, 6);

    if (matches.length > 0) {
        resultsContainer.style.display = 'block';
        matches.forEach(match => {
            const div = document.createElement('div');
            div.className = 'result-item';
            div.innerHTML = `<span class="result-name">${match.name}</span><span class="result-id">ID: ${match.id}</span>`;
            div.onclick = () => {
                searchInput.value = match.name;
                searchInput.blur();
                resultsContainer.style.display = 'none';
                selectStation(match, true);
            };
            resultsContainer.appendChild(div);
        });
    } else {
        resultsContainer.style.display = 'none';
    }
});

document.addEventListener('click', (e) => {
    if (!document.getElementById('ui-header').contains(e.target)) {
        resultsContainer.style.display = 'none';
    }
});
