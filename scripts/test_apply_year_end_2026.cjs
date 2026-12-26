const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {apply, loadRows, summarizeRule} = require('./apply_year_end_2026.cjs');
const core = require('./route-maps/bus_core');

const day = '2026-12-31';

function fixture(t, dates = [day], times = ['08:00','09:00','10:00']) {
  const dir = fs.mkdtempSync(path.join(path.resolve('build_codex'), 'test-year-end-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const pref = path.join(dir, 'timetables/pref_13');
  fs.mkdirSync(pref, {recursive: true});
  const manifest = path.join(dir, 'manifest.json');
  const shard = path.join(pref, 'b00.json');
  const write = (file, obj) => fs.writeFileSync(file, JSON.stringify(obj));
  write(manifest, {prefs: [{pref: 13, operators: [{name: '都営バス', valid_to: '20270120'}]}]});
  const route = {
    route_id: '旧系統', route_name: '草６３', origin_stop_name: '雷門一丁目', destination_stop_name: '池袋駅東口',
    svc_times: {holiday: times}, svc_booking: {holiday: {'08:00': 2, '09:00': 3}},
  };
  const shared = {...structuredClone(route), route_id: '別の系統', destination_stop_name: '巣鴨駅前'};
  const pole = {
    pole_id: '旧乗り場', stop_name: '雷門一丁目', operator_name: '都営バス',
    svc_cal: {holiday: {d: '1111111', s: '20261201', e: '20270120'}}, routes: [route, shared],
  };
  const save = () => write(shard, {[pole.pole_id]: pole});
  save();
  const rule = {
    pref: 13, operator: pole.operator_name, label: '試験用の運休', rows: 1, url: 'https://example.test/',
    selectors: [{stop: '雷門一丁目', route: '草63', origin: '雷門一丁目', destination: '池袋駅東口'}],
    remove: {times: times.includes('24:10') ? ['24:10'] : ['09:00']}, expected: {},
  };
  const rows = loadRows(dir, [rule]).get(rule);
  for (const date of dates) {
    const {before, after, removed} = summarizeRule(rows, rule, date);
    rule.expected[date] = {before, after, removed};
  }
  return {dir, shard, manifest, pole, route, rule, save, config: {rules: [rule]}};
}

function snapshot(file) {
  return fs.readFileSync(file, 'utf8');
}

function active(pole, route, day) {
  return core.evaluateRouteValidityOnDate(pole, route, day).activeTimes;
}

fs.mkdirSync('build_codex', {recursive: true});

test('運行日を共有する別方面と対象日外の便・予約条件を維持', t => {
  const {dir, shard, config} = fixture(t, [day, '2027-01-01']);
  const result = apply(dir, config, '2026-12-26');
  assert.equal(result.files.length, 1);
  assert.deepEqual(result.report.map(row => row.removed), [1, 1]);
  const pole = Object.values(JSON.parse(snapshot(shard)))[0];
  const [route, shared] = pole.routes;
  for (const date of [day, '2027-01-01']) {
    const {activeSids} = core.evaluateRouteValidityOnDate(pole, route, date);
    assert.deepEqual(active(pole, route, date), ['08:00','10:00']);
    assert.deepEqual(route.svc_booking[activeSids[0]], {'08:00': 2});
    assert.deepEqual(active(pole, shared, date), ['08:00','09:00','10:00']);
  }
  for (const date of ['2026-12-26','2026-12-28','2027-01-06','2027-01-12']) {
    const {activeSids} = core.evaluateRouteValidityOnDate(pole, route, date);
    assert.deepEqual(active(pole, route, date), ['08:00','09:00','10:00']);
    assert.deepEqual(route.svc_booking[activeSids[0]], {'08:00': 2, '09:00': 3});
  }
});

test('乗り場・系統の番号とサービス番号が変わっても名前と時刻で照合', t => {
  const {dir, pole, route, save, config} = fixture(t);
  pole.pole_id = '新乗り場';
  route.route_id = '新系統';
  pole.svc_cal.new = pole.svc_cal.holiday;
  route.svc_times = {new: route.svc_times.holiday};
  route.svc_booking = {new: route.svc_booking.holiday};
  save();
  assert.equal(apply(dir, config, '2026-12-26').report[0].removed, 1);
});

test('2回目は出力内容も更新時刻も変わらない', t => {
  const {dir, shard, config} = fixture(t);
  apply(dir, config, '2026-12-26');
  const content = snapshot(shard);
  const mtime = fs.statSync(shard).mtimeMs;
  const second = apply(dir, config, '2026-12-26');
  assert.deepEqual(second.files, []);
  assert.equal(second.report[0].status, '反映済み');
  assert.equal(fs.statSync(shard).mtimeMs, mtime);
  assert.equal(snapshot(shard), content);
});

test('後継データの運休が反映済みなら既存の運行日を編集しない', t => {
  const {dir, shard, pole, route, save, config} = fixture(t);
  const original = pole.svc_cal.holiday;
  pole.svc_cal.newBase = {...original, r: ['20261231']};
  pole.svc_cal.special = {d: '0000000', a: ['20261231']};
  route.svc_times = {newBase: ['08:00','09:00','10:00'], special: ['08:00','10:00']};
  save();
  const originalShard = snapshot(shard);
  const result = apply(dir, config, '2026-12-26');
  assert.deepEqual(result.files, []);
  assert.equal(result.report[0].status, '反映済み');
  assert.equal(snapshot(shard), originalShard);
});

test('照合対象が見つからなければ事業者と公式URLを示し、ファイルを変更しない', t => {
  const {dir, shard, route, save, config} = fixture(t);
  route.destination_stop_name = '変更された行き先';
  save();
  const original = snapshot(shard);
  assert.throws(() => apply(dir, config, '2026-12-26'), /都営バス.*照合対象.*https:\/\/example.test/);
  assert.equal(snapshot(shard), original);
});

test('除外件数が見込みと同じでも時刻が違えば変更しない', t => {
  const {dir, shard, route, save, config} = fixture(t);
  route.svc_times.holiday = ['08:01','09:00','10:00'];
  save();
  const original = snapshot(shard);
  assert.throws(() => apply(dir, config, '2026-12-26'), /発車時刻が照合結果と異なります/);
  assert.equal(snapshot(shard), original);
});

test('配信の有効期間外は運休扱いにせず、期間経過後も書き込まない', t => {
  const {dir, manifest, shard, config} = fixture(t);
  fs.writeFileSync(manifest, '{"prefs":[{"pref":13,"operators":[{"name":"都営バス","valid_to":"20261230"}]}]}');
  const original = snapshot(shard);
  assert.equal(apply(dir, config, '2026-12-26').report[0].status, '配信データの有効期間外');
  assert.deepEqual(apply(dir, config, '2027-01-06'), {files: [], report: []});
  assert.equal(snapshot(shard), original);
});

test('対象最終日の24時台を消して翌日の表示を変える設定は拒否', t => {
  const {dir, shard, config} = fixture(t, ['2027-01-05'], ['23:50','24:10']);
  const original = snapshot(shard);
  assert.throws(() => apply(dir, config, '2026-12-26'), /翌日の対象期間外/);
  assert.equal(snapshot(shard), original);
});

test('1件が見込みと違っても、残りの事業者は適用して同期を続ける', t => {
  const {dir, shard, rule} = fixture(t);
  const wrong = structuredClone(rule);
  wrong.label = '見込みと違う運休';
  wrong.expected[day].removed += 1;
  const missing = {...structuredClone(rule), label: '対象が無い運休', rows: 5};
  const skipped = [];
  const result = apply(dir, {rules: [wrong, missing, rule]}, '2026-12-26', false, message => skipped.push(message));
  assert.equal(skipped.length, 2);
  assert.deepEqual(result.report.map(row => row.status), ['見送り', '見送り', '運休反映']);
  assert.ok(Object.values(JSON.parse(snapshot(shard)))[0].svc_cal['year-end-2026:0:holiday']);
  assert.throws(() => apply(dir, {rules: [missing]}, '2026-12-26'), /見込みと一致しません/);
});

test('照合表は公開される場所にあり、保存対象から外れていない', () => {
  assert.ok(fs.existsSync(path.join(__dirname, 'year_end_2026.json')));
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, 'apply_year_end_2026.cjs'), 'utf8'), /_shiryo/);
});
