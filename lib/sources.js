const UA = 'GauleyReleaseLive/1.0 (public recreation information; contact via chrisizworski.com)';

async function fetchWithTimeout(url, options={}, ms=7000) {
  const controller = new AbortController();
  const t = setTimeout(()=>controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal:controller.signal, headers:{ 'User-Agent':UA, 'Accept':'application/json,text/html;q=0.9,*/*;q=0.8', ...(options.headers||{}) } });
  } finally { clearTimeout(t); }
}

export async function fetchJson(url, options={}) {
  const r = await fetchWithTimeout(url, options);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

export async function fetchText(url, options={}) {
  const r = await fetchWithTimeout(url, options);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.text();
}

// The public USGS continuous API returns GeoJSON, without a time ordering guarantee.
// Keep one source per response: never splice a legacy series into an onset calculation.
const GAUGES = ['03189600','03192000','03190000'];
const UNITS = { '00060':'ft^3/s', '00065':'ft', '00045':'in' };
const DAY_MS = 86400000;
function measuredNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !/^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseGauges(json, end, legacy) {
  const series = new Map();
  function add(site, code, unit, time, raw, qualifiers) {
    if (!GAUGES.includes(site) || !Object.hasOwn(UNITS,code)) return;
    if (unit !== UNITS[code] && !(code === '00060' && unit === 'ft3/s')) return;
    const stamp = Date.parse(time);
    const value = measuredNumber(raw);
    if (!Number.isFinite(stamp) || stamp > end || stamp < end - DAY_MS || value == null) return;
    if (value <= -9999 || (code !== '00065' && value < 0)) return;
    const key = site + ':' + code;
    if (!series.has(key)) series.set(key, new Map());
    const rows = series.get(key);
    const prior = rows.get(stamp);
    if (prior && prior.value !== value) throw new Error('Conflicting USGS observations');
    rows.set(stamp, {time:new Date(stamp).toISOString(),value,qualifiers:qualifiers || []});
  }
  if (legacy) {
    for (const ts of json?.value?.timeSeries || []) {
      const site = ts?.sourceInfo?.siteCode?.[0]?.value;
      const variable = ts?.variable;
      for (const row of ts?.values?.[0]?.value || []) {
        if (measuredNumber(row.value) === variable?.noDataValue) continue;
        add(site,variable?.variableCode?.[0]?.value,variable?.unit?.unitCode,row.dateTime,row.value,row.qualifiers);
      }
    }
  } else {
    if (json?.links?.some(link=>link.rel === 'next')) throw new Error('Incomplete USGS series');
    for (const feature of json?.features || []) {
      const p = feature?.properties;
      if (!p?.monitoring_location_id?.startsWith('USGS-')) continue;
      if (p.statistic_id != null && p.statistic_id !== '00011') continue;
      add(p.monitoring_location_id.slice(5),p.parameter_code,p.unit_of_measure,p.time,p.value,
        p.qualifier ? [p.qualifier] : []);
    }
  }
  const result = {};
  for (const [key,rows] of series) {
    const [site,code] = key.split(':');
    result[site] ||= {};
    result[site][code] = [...rows.values()].sort((a,b)=>a.time.localeCompare(b.time));
  }
  if (!result['03189600']?.['00065'] && !result['03192000']?.['00060'] && !result['03190000']?.['00060']) {
    throw new Error('No usable USGS gauge data');
  }
  return result;
}

async function readHydrology(url, ms) {
  const response = await fetch(url, { signal:AbortSignal.timeout(ms), headers:{'User-Agent':UA, Accept:'application/json'} });
  if (!response.ok) throw new Error('Hydrology HTTP ' + response.status);
  return response.json();
}

export async function getUSGS(now = new Date()) {
  const end = now.getTime();
  const range = new Date(end-DAY_MS).toISOString() + '/' + now.toISOString();
  const url = 'https://api.waterdata.usgs.gov/ogcapi/v1/collections/continuous/items?f=json' +
    '&monitoring_location_id=' + GAUGES.map(id=>'USGS-'+id).join(',') +
    '&parameter_code=00060,00065,00045&limit=2000&datetime=' + range;
  try {
    return {url, data:parseGauges(await readHydrology(url,4000),end,false)};
  } catch {
    const fallback = 'https://waterservices.usgs.gov/nwis/iv/?format=json&sites=03189600,03192000,03190000&parameterCd=00060,00065,00045&period=P1D&siteStatus=all';
    return {url:fallback, data:parseGauges(await readHydrology(fallback,4000),end,true)};
  }
}

function last(rows=[]) { return rows.length ? rows[rows.length-1] : null; }
export function latestUSGS(parsed, site, code) { return last(parsed?.[site]?.[code] || []); }
export function seriesUSGS(parsed, site, code) { return parsed?.[site]?.[code] || []; }

// Exact JSON exports under Data Sources on the official Summersville page.
// The Lake.Flow series is INFLOW and must never stand in for the dam release.
export async function getUSACE(now = new Date()) {
  const url = 'https://water.usace.army.mil/overview/lrh/locations/summersville';
  const apiUrl = 'https://water.usace.army.mil/cda/reporting/providers/lrh/timeseries';
  const begin = new Date(now.getTime()-12*3600000);
  async function read(name, unit) {
    const endpoint = apiUrl + '?name=' + name + '&begin=' + begin.toISOString() + '&end=' + now.toISOString();
    const series = await readHydrology(endpoint, 6500);
    if (series.key !== name || series.unit !== unit) return null;
    let latest = null;
    for (const row of series.values || []) {
      if (!Array.isArray(row)) continue;
      const stamp = Date.parse(row[0]);
      const value = measuredNumber(row[1]);
      if (!Number.isFinite(stamp) || stamp < begin.getTime() || stamp > now.getTime() ||
          value == null || value < 0) continue;
      if (!latest || stamp > latest.stamp) latest = {stamp,value,time:new Date(stamp).toISOString()};
    }
    return latest;
  }
  const outflowSeries = 'Summersville-Outflow.Flow.Inst.15Minutes.0.OBS';
  const [outflow,inflow,elevation] = await Promise.all([
    read(outflowSeries,'cfs').catch(()=>null),
    read('Summersville-Lake.Flow.Inst.15Minutes.0.OBS','cfs').catch(()=>null),
    read('Summersville-Lake.Elev.Inst.15Minutes.0.OBS','ft').catch(()=>null),
  ]);
  if (!outflow && !inflow && !elevation) throw new Error('Summersville observations unavailable');
  return {
    url, apiUrl, method:'USACE LRH reporting API', outflowSeries,
    outflowCfs:outflow?.value ?? null, outflowObservedAt:outflow?.time ?? null,
    inflowCfs:inflow?.value ?? null, inflowObservedAt:inflow?.time ?? null,
    lakeElevationFt:elevation?.value ?? null, elevationObservedAt:elevation?.time ?? null,
    fetchedAt:now.toISOString()
  };
}

function windToMph(s='') {
  const m = String(s).match(/(\d+)\s*(?:to\s*(\d+)\s*)?mph/i);
  if (!m) return null;
  const a=Number(m[1]), b=m[2]?Number(m[2]):a; return (a+b)/2;
}

function normalizeHourlyPeriod(h){
  return {
    startTime:h?.startTime ?? null,
    temperatureF:measuredNumber(h?.temperature),
    shortForecast:h?.shortForecast ?? null,
    wind:h?.windSpeed ?? null,
    windMph:windToMph(h?.windSpeed),
    precipProbability:measuredNumber(h?.probabilityOfPrecipitation?.value),
    isDaytime:Boolean(h?.isDaytime)
  };
}

export async function getWeather() {
  const point = await fetchJson('https://api.weather.gov/points/38.2151,-80.8882');
  const hourlyUrl = point?.properties?.forecastHourly;
  const alertsUrl = 'https://api.weather.gov/alerts/active?point=38.2151,-80.8882';
  const [hourly, alerts] = await Promise.all([
    hourlyUrl ? fetchJson(hourlyUrl).catch(()=>null) : Promise.resolve(null),
    fetchJson(alertsUrl).catch(()=>null)
  ]);
  const rawPeriods=hourly?.properties?.periods||[];
  const periods=rawPeriods.slice(0,72).map(normalizeHourlyPeriod);
  const h = periods[0] || null;
  return {
    sourceUrl:hourlyUrl || 'https://api.weather.gov',
    temperatureF:h?.temperatureF ?? null,
    shortForecast:h?.shortForecast ?? null,
    wind:h?.wind ?? null,
    windMph:h?.windMph ?? null,
    precipProbability:h?.precipProbability ?? null,
    observedAt:h?.startTime ?? null,
    periods,
    alertsAvailable:Array.isArray(alerts?.features),
    alerts:(Array.isArray(alerts?.features) ? alerts.features : []).map(a=>({ event:a?.properties?.event, severity:a?.properties?.severity, headline:a?.properties?.headline, ends:a?.properties?.ends }))
  };
}

export async function getNpsAlerts() {
  if (!process.env.NPS_API_KEY) return { enabled:false, alerts:[] };
  const url = `https://developer.nps.gov/api/v1/alerts?parkCode=gari&limit=50&api_key=${encodeURIComponent(process.env.NPS_API_KEY)}`;
  const j = await fetchJson(url);
  return { enabled:true, url:'https://www.nps.gov/gari/planyourvisit/conditions.htm', alerts:(j?.data||[]).map(a=>({ title:a.title, description:a.description, category:a.category, url:a.url })) };
}
