#!/usr/bin/env node
// 公式案内と照合済みの時刻表だけを、公開前の作業データに適用する。
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {parseArgs} = require('node:util');
const core = require('./route-maps/bus_core');

const FIRST = '2026-12-29';
const LAST = '2027-01-05';
const CLOSURE_PREFIX = 'year-end-2026:';
const RULES_PATH = path.join(__dirname, 'year_end_2026.json');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const normalize = value => (value || '').normalize('NFKC').trim();
const checksum = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function stopKey(pole, route) {
  return [pole.stop_name, route.route_name, route.origin_stop_name, route.destination_stop_name].map(normalize);
}

function matches(selector, key) {
  return (!selector.stop || selector.stop === key[0]) &&
    selector.route === key[1] &&
    (!selector.origin || selector.origin === key[2]) &&
    (!selector.destination || selector.destination === key[3]);
}

function timetable(row, iso) {
  const date = iso.replaceAll('-', '');
  const pole = row.pole;
  const start = (pole.feed_valid_from || row.operator?.valid_from || '').replaceAll('-', '');
  const end = (pole.feed_valid_to || row.operator?.valid_to || '').replaceAll('-', '');
  if (pole.feed_expired || (start && date < start) || (end && date > end)) {
    return {unavailable: true, known: false, activeSids: [], times: []};
  }
  const state = core.evaluateRouteValidityOnDate(pole, row.route, iso);
  return {
    unavailable: state.expired, known: state.known, activeSids: state.activeSids,
    times: core.scheduledTimesForBoard(row.route, state, iso),
  };
}

function keepTime(time, removal) {
  if (removal === 'all') return false;
  if (removal.times) return !removal.times.includes(time);
  return time < removal.window[0] || time > removal.window[1];
}

function loadRows(data, rules) {
  if (!rules.length) return new Map();
  const manifest = read(path.join(data, 'manifest.json'));
  const rows = new Map(rules.map(rule => [rule, []]));
  const prefs = new Set(rules.map(rule => rule.pref));
  for (const pref of prefs) {
    const byOperator = new Map();
    for (const rule of rules.filter(rule => rule.pref === pref)) {
      if (!byOperator.has(rule.operator)) byOperator.set(rule.operator, []);
      byOperator.get(rule.operator).push(rule);
    }
    const entry = manifest.prefs.find(region => region.pref === pref);
    const dir = path.join(data, 'timetables', 'pref_' + String(pref).padStart(2, '0'));
    if (!entry || !fs.existsSync(dir)) throw new Error(`配信データに都道府県 ${pref} の時刻表がありません`);
    const operators = new Map((entry.operators || []).map(operator => [operator.name, operator]));
    for (const filename of fs.readdirSync(dir).filter(name => /^b[0-9a-f]+\.json$/.test(name)).sort()) {
      const file = path.join(dir, filename);
      for (const [poleId, pole] of Object.entries(read(file))) {
        const selected = byOperator.get(pole.operator_name);
        if (!selected) continue;
        for (const [routeIndex, route] of (pole.routes || []).entries()) {
          const key = stopKey(pole, route);
          const row = {file, poleId, pole, route, routeIndex, key, operator: operators.get(pole.operator_name)};
          for (const rule of selected) {
            const selector = rule.selectors.findIndex(selector => matches(selector, key));
            if (selector >= 0) rows.get(rule).push({...row, selector});
          }
        }
      }
    }
  }
  return rows;
}

// 照合には停留所・系統・起点・行き先の名前と発車時刻を使う。配信時の内部番号と並び順は含めない。
function scheduleHash(entries, useAfter = false) {
  return checksum(entries.map(({row, before, after}) =>
    JSON.stringify([row.key, before.known, useAfter ? after : before.times])).sort());
}

function summarizeRule(rows, rule, day) {
  const entries = rows.map(row => {
    const before = timetable(row, day);
    const removal = rule.selectors[row.selector].remove ?? rule.remove;
    const after = before.times.filter(time => keepTime(time, removal));
    return {row, before, after, removal};
  });
  return {
    entries,
    unavailable: entries.every(({before}) => before.unavailable),
    before: scheduleHash(entries),
    after: scheduleHash(entries, true),
    removed: entries.reduce((count, {before, after}) => count + before.times.length - after.length, 0),
  };
}

function removeDepartures(row, before, day, removal) {
  const {pole, route, routeIndex} = row;
  const date = day.replaceAll('-', '');
  for (const sid of before.activeSids) {
    const times = route.svc_times[sid];
    const kept = times.filter(time => keepTime(time, removal));
    if (kept.length === times.length) continue;

    // 他系統と共有する運行日を変更しない。元サービスの曜日と期間は複製先へ引き継ぐ。
    const source = pole.svc_cal[sid];
    const prefix = `${CLOSURE_PREFIX}${routeIndex}:`;
    const base = sid.startsWith(prefix) ? sid : prefix + sid;
    const remaining = base + ':' + date;
    if ((base !== sid && Object.hasOwn(pole.svc_cal, base)) || Object.hasOwn(pole.svc_cal, remaining)) {
      throw new Error(`運行日データが重複しています ${row.key.join(' / ')} ${day}`);
    }
    const legacyOdpt = ['sotetsu_jsonld', 'tokyu_jsonld'].includes(pole.feed_source_id) ? sid.split('_')[0] : '';
    pole.svc_cal[base] = {
      ...source, ...(legacyOdpt && !source.odpt ? {odpt: legacyOdpt} : {}),
      r: [...new Set([...(source.r || []), date])].sort(), source_sid: source.source_sid || sid,
    };
    delete route.svc_times[sid];
    route.svc_times[base] = times;
    const bookings = route.svc_booking;
    if (bookings && Object.hasOwn(bookings, sid)) {
      const saved = bookings[sid];
      delete bookings[sid];
      bookings[base] = saved;
      if (kept.length) bookings[remaining] = Object.fromEntries(kept.filter(time => Object.hasOwn(saved, time))
        .map(time => [time, saved[time]]));
    }
    if (kept.length) {
      pole.svc_cal[remaining] = {d: '0000000', a: [date], source_sid: source.source_sid || sid};
      route.svc_times[remaining] = kept;
    }
  }
}

// onSkip を渡すと、見込みと違う事業者・日付だけを見送り、残りを適用する（全国の同期を止めない）。渡さなければ例外で止まる。
function apply(data, config, asOf, dryRun = false, onSkip = null) {
  const guard = (work, detail) => {
    try { work(); } catch (error) {
      if (!onSkip) throw error;
      onSkip(error.message);
      report.push({...detail, removed: 0, added: 0, status: '見送り'});
    }
  };
  const rules = config.rules.filter(rule => Object.keys(rule.expected).some(day => day >= asOf));
  const rowsByRule = loadRows(data, rules);
  const yesterday = new Date(Date.parse(asOf) - 86400000).toISOString().slice(0, 10);
  const report = [];
  const plans = [];
  const plannedDates = new Map();
  for (const rule of rules) {
    const rows = rowsByRule.get(rule);
    const label = `${rule.operator}・${rule.label}`;
    const base = {operator: rule.operator, scope: rule.label, url: rule.url};
    let usable = false;
    guard(() => {
    if (rows.length !== rule.rows || rule.selectors.some((_, index) => !rows.some(row => row.selector === index))) {
      throw new Error(`${label} の照合対象が見込みと一致しません（${rows.length}件、確認時${rule.rows}件） ${rule.url}`);
    }
    usable = true;
    }, {...base, date: '全日'});
    if (!usable) continue;
    for (const [day, expected] of Object.entries(rule.expected).sort()) guard(() => {
      if (day < FIRST || day > LAST || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        throw new Error(`${label} の日付が対象期間外です ${day}`);
      }
      // 翌朝の深夜便にも前日分を使う。対象期間を過ぎた例外は適用しない。
      if (day < yesterday) return;
      const scan = summarizeRule(rows, rule, day);
      const result = {operator: rule.operator, scope: rule.label, date: day, removed: 0, added: 0, url: rule.url};
      if (scan.unavailable) {
        result.status = '配信データの有効期間外';
      } else if (scan.before === expected.after && scan.removed === 0) {
        result.status = '反映済み';
      } else {
        if (scan.before !== expected.before || scan.after !== expected.after || scan.removed !== expected.removed) {
          throw new Error(`${label} ${day} の発車時刻が照合結果と異なります（除外見込み ${expected.removed}、再集計 ${scan.removed}） ${rule.url}`);
        }
        for (const {row, before, after, removal} of scan.entries) {
          if (before.times.length === after.length) continue;
          if (day === LAST && before.times.some(time => time >= '24:00' && !keepTime(time, removal))) {
            throw new Error(`${label} ${day} の変更が翌日の対象期間外に及びます ${rule.url}`);
          }
          if (!plannedDates.has(row.route)) plannedDates.set(row.route, new Set());
          const dates = plannedDates.get(row.route);
          if (dates.has(day)) throw new Error(`${label} ${day} の例外が重複しています ${rule.url}`);
          dates.add(day);
        }
        plans.push({rule, day, result, scan, expected});
        result.removed = scan.removed;
        result.status = '運休反映';
      }
      report.push(result);
    }, {...base, date: day});
  }
  const changed = new Map();
  for (const {rule, day, result, scan, expected} of plans) {
    for (const {row, before, after, removal} of scan.entries) {
      if (before.times.length === after.length) continue;
      // 前の日付でサービスを複製した場合は現在のサービスを使う。
      removeDepartures(row, timetable(row, day), day, removal);
      if (!changed.has(row.file)) changed.set(row.file, new Map());
      changed.get(row.file).set(row.poleId, row.pole);
    }
    const actual = summarizeRule(scan.entries.map(entry => entry.row), rule, day);
    if (actual.before !== expected.after) throw new Error(`${result.operator} ${day} の適用結果を検証できません`);
  }
  // 全日・全事業者の照合と適用結果を確認してから書き出す。
  if (!dryRun) {
    for (const [file, poles] of changed) {
      const shard = read(file);
      for (const [id, pole] of poles) shard[id] = pole;
      const temp = file + '.year-end.tmp';
      fs.writeFileSync(temp, JSON.stringify(shard));
      fs.renameSync(temp, file);
    }
  }
  return {files: [...changed.keys()].map(file => path.relative(data, file)).sort(), report};
}

if (require.main === module) {
  try {
    const {values} = parseArgs({options: {
      'data-dir': {type: 'string', default: 'data'}, 'as-of': {type: 'string'},
      'dry-run': {type: 'boolean'}, 'strict': {type: 'boolean'}, 'report-json': {type: 'string'},
    }});
    const today = values['as-of'] || new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Tokyo'}).format();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(today) || new Date(today).toISOString().slice(0, 10) !== today) {
      throw new Error('基準日は YYYY-MM-DD で指定してください');
    }
    const result = apply(values['data-dir'], read(RULES_PATH), today, values['dry-run'],
      values.strict ? null : message => console.log(`::warning title=年末年始の例外を見送り::${message}`));
    for (const row of result.report) {
      console.log(`${row.date} ${row.operator} ${row.scope} ${row.status} 除外 ${row.removed}件・追加 ${row.added}件`);
    }
    console.log(`変更ファイル ${result.files.length}件`);
    if (values['report-json']) fs.writeFileSync(values['report-json'], JSON.stringify(result, null, 2) + '\n');
  } catch (error) {
    // ここに来た時は1件も書き出していない。既定では元の時刻表のまま同期を続ける。
    const strict = process.argv.includes('--strict');
    console.log(`${strict ? '' : '::warning title=年末年始の例外を適用せず::'}年末年始の時刻表を適用できません。 ${error.message}`);
    if (strict) process.exitCode = 1;
  }
}

module.exports = {apply, loadRows, summarizeRule};
