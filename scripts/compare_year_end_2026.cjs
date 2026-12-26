// 変更されたすべての配信ファイルと、利用者が選ぶ日付での表示を前後比較する。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('./route-maps/bus_core');

const START = '2026-12-29';
const END = '2027-01-05';
const dates = Array.from({length: 19}, (_, i) => new Date(Date.UTC(2026, 11, 26 + i)).toISOString().slice(0, 10));
const allowedDay = day => day >= START.replaceAll('-', '') && day <= END.replaceAll('-', '');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function files(root, parent = '') {
  return fs.readdirSync(path.join(root, parent), {withFileTypes: true})
    .flatMap(entry => {
      const file = path.join(parent, entry.name);
      return entry.isDirectory() ? files(root, file) : [file];
    }).sort();
}

function view(pole, route, iso) {
  const state = core.evaluateRouteValidityOnDate(pole, route, iso);
  const entries = core.scheduledTimesForBoard(route, state, iso).map(time => {
    const codes = new Set(state.activeSids.filter(sid => route.svc_times[sid]?.includes(time))
      .map(sid => Number(route.svc_booking?.[sid]?.[time]) || 0));
    return [time, [...codes].sort()];
  });
  return {known: state.known, expired: state.expired, entries};
}

function calendarEquivalence(oldPole, newPole, oldRoute, newRoute, index) {
  const prefix = 'year-end-2026:' + index + ':';
  const {svc_times: original, svc_booking: oldBooking, ...oldAttributes} = oldRoute;
  const {svc_times: changed, svc_booking: newBooking, ...newAttributes} = newRoute;
  assert.deepEqual(newAttributes, oldAttributes);
  for (const [sid, times] of Object.entries(original)) {
    const currentId = Object.hasOwn(changed, sid) ? sid : prefix + sid;
    assert.deepEqual(changed[currentId], times);
    assert.deepEqual(newBooking?.[currentId], oldBooking?.[sid]);
    const oldCalendar = oldPole.svc_cal[sid];
    const currentCalendar = newPole.svc_cal[currentId];
    if (currentId === sid) {
      assert.deepEqual(currentCalendar, oldCalendar);
    } else {
      const {r: exceptions, source_sid, ...rest} = currentCalendar;
      const {r: originalExceptions = [], ...oldRest} = oldCalendar;
      if (Object.hasOwn(oldRest, 'source_sid')) delete oldRest.source_sid;
      assert.deepEqual(rest, oldRest);
      assert.equal(source_sid, oldCalendar.source_sid || sid);
      assert.deepEqual(exceptions.filter(day => !allowedDay(day)), originalExceptions.filter(day => !allowedDay(day)));
      for (const day of originalExceptions) assert.ok(exceptions.includes(day));
    }
  }
  for (const sid of Object.keys(changed).filter(sid => !Object.hasOwn(original, sid))) {
    if (Object.hasOwn(original, sid.slice(prefix.length))) continue;
    assert.ok(sid.startsWith(prefix));
    const cal = newPole.svc_cal[sid];
    assert.equal(cal.d, '0000000');
    assert.ok(cal.a.length === 1 && allowedDay(cal.a[0]));
    assert.deepEqual(Object.keys(cal).sort(), ['a', 'd', 'source_sid']);
  }
}

function compare(beforeRoot, afterRoot, sync) {
  const oldFiles = files(beforeRoot);
  const newFiles = files(afterRoot);
  assert.deepEqual(newFiles, oldFiles);
  const changedFiles = [];
  const totals = new Map();
  let comparedRoutes = 0, changedRoutes = 0;
  for (const file of oldFiles) {
    const beforeBytes = fs.readFileSync(path.join(beforeRoot, file));
    const afterBytes = fs.readFileSync(path.join(afterRoot, file));
    if (beforeBytes.equals(afterBytes)) continue;
    assert.match(file, /^timetables\/pref_\d\d\/b[0-9a-f]+\.json$/);
    changedFiles.push(file);
    const before = JSON.parse(beforeBytes), after = JSON.parse(afterBytes);
    assert.deepEqual(Object.keys(after), Object.keys(before));
    for (const [key, oldPole] of Object.entries(before)) {
      const newPole = after[key];
      const {routes: oldRoutes, svc_cal: oldCalendar, ...oldAttributes} = oldPole;
      const {routes: newRoutes, svc_cal: newCalendar, ...newAttributes} = newPole;
      assert.deepEqual(newAttributes, oldAttributes);
      assert.equal(newRoutes.length, oldRoutes.length);
      for (const [sid, value] of Object.entries(oldCalendar || {})) assert.deepEqual(newCalendar[sid], value);
      for (const [index, oldRoute] of oldRoutes.entries()) {
        comparedRoutes++;
        const newRoute = newRoutes[index];
        if (JSON.stringify(oldRoute) === JSON.stringify(newRoute)) continue;
        changedRoutes++;
        calendarEquivalence(oldPole, newPole, oldRoute, newRoute, index);
        for (const iso of dates) {
          const oldView = view(oldPole, oldRoute, iso);
          const newView = view(newPole, newRoute, iso);
          if (iso < START || iso > END) {
            assert.deepEqual(newView, oldView, [oldPole.stop_name, oldRoute.route_name, iso].join(' '));
            continue;
          }
          const key = JSON.stringify([oldPole.operator_name, iso]);
          if (!totals.has(key)) totals.set(key, {removed: 0, added: 0});
          const counts = totals.get(key);
          const oldTimes = new Set(oldView.entries.map(([time]) => time));
          const newTimes = new Set(newView.entries.map(([time]) => time));
          counts.removed += [...oldTimes].filter(time => !newTimes.has(time)).length;
          counts.added += [...newTimes].filter(time => !oldTimes.has(time)).length;
        }
      }
    }
  }
  assert.deepEqual(changedFiles.sort(), sync.files);
  const reported = new Map();
  for (const row of sync.report) {
    const key = JSON.stringify([row.operator, row.date]);
    if (!reported.has(key)) reported.set(key, {removed: 0, added: 0});
    reported.get(key).removed += row.removed;
    reported.get(key).added += row.added;
  }
  for (const [key, count] of new Map([...reported, ...totals])) {
    const zero = {removed: 0, added: 0};
    assert.deepEqual(totals.get(key) || zero, reported.get(key) || zero, key);
  }
  return {
    comparedFiles: oldFiles.length, changedFiles: changedFiles.length, comparedRoutes, changedRoutes,
    outsideDateComparisons: changedRoutes * dates.filter(iso => iso < START || iso > END).length,
    totals: [...reported].sort().map(([key, counts]) => {
      const [operator, date] = JSON.parse(key);
      return {operator, date, ...counts};
    }),
  };
}

const [beforeRoot, afterRoot, firstSync] = process.argv.slice(2);
console.log(JSON.stringify(compare(beforeRoot, afterRoot, read(firstSync)), null, 2));
