// 公開データとWebの運行日判定を使い、初詣・年末年始の代表例を確認する。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const core = require('./route-maps/bus_core');

const data = process.env.BUS_YEAR_END_TEST_DATA || 'data';
const read = file => JSON.parse(fs.readFileSync(path.join(data, file), 'utf8'));
const manifest = read('manifest.json');
const shardCache = new Map();

function times(pref, stop, operator, routeName, destination, date) {
  const region = manifest.prefs.find(item => item.pref === pref);
  const index = read(region.index_url.replace(/^data\//, ''));
  const rows = [];
  for (const {b, pole_id} of index.poles.filter(pole => pole.stop_name === stop)) {
    const file = region.timetable_base.replace(/^data\//, '') + '/' + b + '.json';
    if (!shardCache.has(file)) shardCache.set(file, read(file));
    const pole = shardCache.get(file)[pole_id];
    if (pole.operator_name !== operator) continue;
    for (const route of pole.routes) {
      if (route.route_name.normalize('NFKC') !== routeName || route.destination_stop_name.normalize('NFKC') !== destination) continue;
      const result = core.evaluateRouteValidityOnDate(pole, route, date);
      rows.push(core.scheduledTimesForBoard(route, result, date));
    }
  }
  assert.ok(rows.length, [stop, routeName, destination].join(' '));
  return [...new Set(rows.flat())].sort();
}

const toei = '東京都交通局（都営バス）';
test('草63の大晦日は通常の便を残し、池袋方面の21時35分と巣鴨止まりの21時55分を除外', () => {
  const query = (stop, destination) => times(13, stop, toei, '草63', destination, '2026-12-31');
  assert.ok(query('雷門一丁目', '池袋駅東口').includes('21:17'));
  assert.ok(!query('雷門一丁目', '池袋駅東口').includes('21:35'));
  assert.ok(!query('雷門一丁目', '巣鴨駅前').includes('21:55'));
  assert.ok(!query('浅草雷門', '巣鴨駅前').includes('21:57'));
});

test('草63の三が日は休止時間帯の前後と反対方面の運行が残る', () => {
  for (const date of ['2027-01-01', '2027-01-02', '2027-01-03']) {
    const scheduled = times(13, '雷門一丁目', toei, '草63', '池袋駅東口', date);
    assert.ok(scheduled.includes('09:15') && scheduled.includes('19:06'));
    assert.ok(scheduled.every(time => time < '09:29' || time > '18:52'));
    assert.ok(times(13, '池袋駅東口', toei, '草63', '浅草寿町', date).length > 0);
  }
});

test('国立病院シャトルは12月29・30日に消え、12月28日と1月4日は運行', () => {
  const query = date => times(43, '水道町', '熊本都市バス', '-:水道町→桜町バスターミナル→国立病院', '国立病院構内', date);
  assert.ok(query('2026-12-28').length > 0);
  assert.deepEqual(query('2026-12-29'), []);
  assert.deepEqual(query('2026-12-30'), []);
  assert.deepEqual(query('2027-01-04'), query('2026-12-28'));
});

test('明山台循環は元日と1月2日だけ消え、12月31日と1月3日は時刻が残る', () => {
  const query = date => times(34, '西広島駅北口', 'エイチ・ディー西広島（ボン・バス）',
    '明山台循環線(時計回り)', 'みどり幼稚園', date);
  assert.ok(query('2026-12-31').length > 0);
  assert.deepEqual(query('2027-01-01'), []);
  assert.deepEqual(query('2027-01-02'), []);
  assert.ok(query('2027-01-03').length > 0);
});

test('シーハットおおむらの時刻は休止期間だけ消える', () => {
  const query = date => times(42, 'シーハットおおむら', '長崎県営バス', '萱瀬線', '1・3向木場入口[イオン大村]', date);
  assert.ok(query('2026-12-28').length > 0);
  assert.deepEqual(query('2026-12-29'), []);
  assert.deepEqual(query('2027-01-03'), []);
  assert.ok(query('2027-01-04').length > 0);
});
