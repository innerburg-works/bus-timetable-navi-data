#!/usr/bin/env node
'use strict';

const {createHash} = require('node:crypto');
const {existsSync, mkdirSync, readFileSync, writeFileSync} = require('node:fs');
const {join, resolve} = require('node:path');
const {gzipSync} = require('node:zlib');
const {snapPointToPolyline} = require('./bus_core.js');
require('./search_operator_exclusions.js');

const origin = 'https://innerburg.com/bustimetable/';
const languages = ['ja', 'en', 'zh', 'zh-Hant', 'zh-Hant-HK', 'ko'];
const namespace = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const maxUrls = 30000;
const maxBytes = 50 * 1024 * 1024;
const [sourceArg, targetArg, onlyPref] = process.argv.slice(2);
if (!sourceArg || !targetArg || (onlyPref && !/^(?:[1-9]|[1-3][0-9]|4[0-7])$/.test(onlyPref))) {
  throw new Error('Usage: node build_route_map_sitemaps.js <snapshot root> <new destination> [prefecture]');
}
const source = resolve(sourceArg);
const target = resolve(targetArg);
if (existsSync(target)) throw new Error(`Output already exists: ${target}`);

function read(path, fallback) {
  const filename = join(source, path);
  if (fallback && !existsSync(filename)) return fallback;
  return JSON.parse(readFileSync(filename, 'utf8'));
}

function xml(tag, rows) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<${tag} xmlns="${namespace}">\n${rows.join('\n')}\n</${tag}>\n`;
}

function encode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
}

function mapUrl(lang, pref, stop, route) {
  return `${origin}route-map.php?lang=${lang}&amp;pref=${pref}&amp;stop=${encode(stop)}&amp;route=${encode(route)}`;
}

function validPoint(lat, lng) {
  return Number.isFinite(lat) && Math.abs(lat) <= 90 && Number.isFinite(lng) && Math.abs(lng) <= 180;
}

function isBus(pole, route = {}) {
  if (['ferry', 'rail', 'subway', 'tram'].includes(pole.vt || pole.vehicle_type) ||
      ['ferry', 'rail', 'subway', 'tram'].includes(route.vehicle_type) ||
      /^(?:r_|nat_)p24_335_/.test(route.route_id || pole.pole_id)) return false;
  return !/津ベルライン|津エアポートライン|エアポートライン|高速船|フェリー|旅客船|定期船/
    .test([pole.operator_name, pole.op_name, pole.sub, pole.name, route.route_name].join(' '));
}

function availableOn(stop, operator, date) {
  const start = (stop.feed_valid_from || operator?.valid_from || '').replaceAll('-', '');
  const end = (stop.feed_valid_to || operator?.valid_to || '').replaceAll('-', '');
  return !stop.feed_expired && (!start || date >= start) && (!end || date <= end);
}

function mapShapes(shapes) {
  const grouped = new Map();
  for (const {id, pts} of shapes) {
    if (!id || !Array.isArray(pts) || pts.length < 2 || !pts.every(point => Array.isArray(point) && validPoint(...point))) continue;
    const key = id.replace(/_(?:\d+|st)$/, '');
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(pts);
  }
  return grouped;
}

function hasShape(shapes, pole, stop, route) {
  const routeId = route.gtfs_route_id;
  if (!routeId) return false;
  const id = pole.pole_id;
  const feed = id.match(/^nat_p\d{2}_[^_]+_/)?.[0];
  let key;
  if (feed && route.route_id.startsWith(feed + routeId + '_' + id.slice(feed.length) + '_')) {
    key = feed.replace(/^nat_p/, 'r_p') + routeId;
  } else if (stop.operator_short === '都営' && !/^(?:odpt_|nat_)/.test(id)) {
    key = 'toei_' + routeId;
  }
  return (shapes.get(key) || []).some(points => snapPointToPolyline(pole.lat, pole.lng, points)?.perpDistM <= 350);
}

function stopSequences(patterns, dictionary) {
  const sequences = [];
  const byStop = new Map();
  for (const {s: calls} of patterns) {
    if (!Array.isArray(calls) || calls.length < 2 || !calls.every(call => validPoint(call[2], call[3]))) continue;
    const index = sequences.length;
    sequences.push(calls.map(([id, name]) => [id, name, dictionary[name] || '']));
    for (const [id, , , , route] of calls) {
      if (!route) continue;
      if (!byStop.has(id)) byStop.set(id, new Map());
      const choices = byStop.get(id);
      const existing = choices.get(route);
      if (existing === undefined || sequences[existing].length < calls.length) choices.set(route, index);
    }
  }
  return {sequences, byStop};
}

function writeShards(pref, shards, sequences) {
  for (const [key, stops] of shards) {
    const orderedCalls = {};
    for (const {routes} of Object.values(stops)) {
      for (const {sequence} of Object.values(routes)) {
        if (sequence !== null) orderedCalls[sequence] = sequences[sequence];
      }
    }
    writeFileSync(join(target, 'route-map-data', `${pref}-${key}.json`), JSON.stringify({stops, sequences: orderedCalls}));
  }
}

function writeSitemaps(code, rows) {
  const files = [];
  for (let offset = 0; offset < rows.length; offset += maxUrls) {
    const file = `route-map-sitemaps/pref-${code}-${String(files.length + 1).padStart(2, '0')}.xml.gz`;
    const body = xml('urlset', rows.slice(offset, offset + maxUrls));
    if (Buffer.byteLength(body) > maxBytes) throw new Error(`Sitemap too large: ${file}`);
    writeFileSync(join(target, file), gzipSync(body));
    files.push(file);
  }
  return files;
}

const manifest = read('data/manifest.json');
const date = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Tokyo'}).format().replaceAll('-', '');
const report = {source: manifest.generated_at, date, languages, pairs: 0, sequencePairs: 0, urls: 0, regions: []};
const files = [];
mkdirSync(join(target, 'route-map-data'), {recursive: true});
mkdirSync(join(target, 'route-map-sitemaps'));
for (const region of manifest.prefs) {
  const pref = String(Number(region.pref));
  if (onlyPref && pref !== onlyPref) continue;
  const code = pref.padStart(2, '0');
  const dictionary = read(`data/i18n/pref_${code}.json`, {});
  const {sequences, byStop} = stopSequences(read(`data/spots/pref_${code}.json`, {patterns: []}).patterns || [], dictionary);
  const shapes = mapShapes(read(`data/routes/pref_${code}.json`, {routes: []}).routes || []);
  const operators = new Map((region.operators || []).map(operator => [operator.name, operator]));
  const buckets = new Map();
  const shards = new Map();
  const rows = [];
  let sequencePairs = 0;
  for (const pole of read(region.index_url).poles) {
    const id = pole.pole_id;
    if (!id || Buffer.byteLength(id) > 512 || globalThis.BUS_MISATTRIBUTED_POLES.has(id) ||
        !validPoint(pole.lat, pole.lng) || !isBus(pole)) continue;
    if (!buckets.has(pole.b)) buckets.set(pole.b, read(`${region.timetable_base}/${pole.b}.json`));
    const stop = buckets.get(pole.b)[id];
    if (!stop || !isBus(stop) || !availableOn(stop, operators.get(stop.operator_name), date)) continue;
    const routes = Object.create(null);
    for (const route of stop.routes || []) {
      const routeId = route.route_id;
      if (!routeId || Buffer.byteLength(routeId) > 512 || routes[routeId] || !isBus(stop, route)) continue;
      const sequence = byStop.get(id)?.get(routeId) ?? null;
      if (sequence === null && !hasShape(shapes, pole, stop, route)) continue;
      if (sequence !== null) sequencePairs++;
      const destination = route.destination_stop_name || '';
      routes[routeId] = {name: route.route_name || route.gtfs_route_id || '', destination, en: dictionary[destination] || '', sequence};
      for (const lang of languages) rows.push(`  <url><loc>${mapUrl(lang, pref, id, routeId)}</loc></url>`);
    }
    if (!Object.keys(routes).length) continue;
    const key = createHash('sha256').update(id).digest('hex').slice(0, 2);
    if (!shards.has(key)) shards.set(key, Object.create(null));
    shards.get(key)[id] = {name: stop.stop_name, en: dictionary[stop.stop_name] || '', operator: stop.operator_name || '', routes};
  }
  writeShards(pref, shards, sequences);
  const prefectureFiles = writeSitemaps(code, rows);
  files.push(...prefectureFiles);
  const pairs = rows.length / languages.length;
  report.pairs += pairs;
  report.sequencePairs += sequencePairs;
  report.urls += rows.length;
  report.regions.push({pref, pairs, sequencePairs, parts: prefectureFiles.length});
  console.log(`${code}: ${pairs} stop–route pairs (${sequencePairs} with stop sequences), ${prefectureFiles.length} sitemaps`);
}
if (!files.length) throw new Error('No route-map URLs generated');
writeFileSync(join(target, 'sitemap-route-maps.xml'), xml('sitemapindex', files.map(file => `  <sitemap><loc>${origin}${file}</loc></sitemap>`)));
writeFileSync(join(target, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(`${report.pairs} pairs, ${report.urls} URLs, ${files.length} sitemap parts`);
