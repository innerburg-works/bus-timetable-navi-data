/**
 * バス時刻表ナビ — 共通コアロジック (WebView / Node テスト / リアルタイム試作共通)
 *
 * 1. 初回起動時の言語自動解決 (BCP-47 優先言語リスト + 手動選択優先 + 英語フォールバック)
 * 2. 位置情報の鮮度・精度バリデーション
 * 3. GTFS-RT (Protocol Buffers) 拡張デコーダ (VehiclePosition / TripUpdate / FeedHeader)
 * 4. リアルタイム到着予測エンジン (早着・遅延両対応、通過済み即除外、残距離・走行速度補正、鮮度管理)
 * 5. 路線図リアルタイム車両位置エンジン (マップマッチング・ルート補間・実測/推定区別)
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === "object") {
    root.BusNaviCore = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const SUPPORTED_LANGS = ["ja", "en", "zh", "zh-Hant", "zh-Hant-HK", "ko"];

  // =========================================================================
  // 1. 言語自動解決
  // =========================================================================

  /**
   * BCP-47 言語タグをアプリ対応言語コードへ正規化。未対応なら null。
   */
  function normalizeLanguageTag(tag) {
    if (!tag || typeof tag !== "string") return null;
    const cleaned = tag.trim().toLowerCase().replace(/_/g, "-");
    if (!cleaned) return null;
    const [primary, ...parts] = cleaned.split("-");
    if (primary === "ja" || primary === "jp") return "ja";
    if (primary === "en") return "en";
    if (["zh", "cmn", "yue", "wuu"].includes(primary)) {
      if (parts.includes("hans")) return "zh";
      if (parts.includes("hk") || parts.includes("mo")) return "zh-Hant-HK";
      if (parts.includes("hant") || parts.includes("tw")) return "zh-Hant";
      return primary === "yue" ? "zh-Hant-HK" : "zh";
    }
    if (primary === "ko" || primary === "kr") return "ko";
    return null;
  }

  /**
   * 初期表示言語を解決する。
   * 1) ユーザーが手動変更して保存した言語 (savedLang) を最優先
   * 2) 端末の優先言語リスト (preferredLanguages) を先頭から順に確認し最初の対応言語を採用
   * 3) すべて未対応・空の場合は英語 ("en") にフォールバック
   */
  function resolveAppLanguage(savedLang, preferredLanguages, supportedLangs) {
    const supported = Array.isArray(supportedLangs) && supportedLangs.length > 0
      ? new Set(supportedLangs)
      : new Set(SUPPORTED_LANGS);

    function match(tag) {
      const locale = normalizeLanguageTag(tag);
      if (supported.has(locale)) return locale;
      return locale?.startsWith("zh-") && supported.has("zh") ? "zh" : null;
    }

    if (savedLang && typeof savedLang === "string") {
      const normSaved = match(savedLang);
      if (normSaved) {
        return normSaved;
      }
      if (supported.has(savedLang)) {
        return savedLang;
      }
    }

    const list = Array.isArray(preferredLanguages)
      ? preferredLanguages
      : typeof preferredLanguages === "string" && preferredLanguages
        ? [preferredLanguages]
        : [];

    for (const entry of list) {
      const matched = match(entry);
      if (matched) {
        return matched;
      }
    }

    return supported.has("en") ? "en" : SUPPORTED_LANGS[0];
  }

  // =========================================================================
  // 2. 位置情報鮮度・精度バリデーション
  // =========================================================================

  const DEFAULT_LOCATION_OPTIONS = {
    maxAgeMs: 25000,
    maxFutureSkewMs: 10000,
    maxAccuracyM: 500,
    highAccuracyM: 100
  };

  /**
   * 取得した位置情報の座標・精度・鮮度を検証する。
   */
  function validateLocationSample(sample, nowMs, options) {
    const opts = Object.assign({}, DEFAULT_LOCATION_OPTIONS, options || {});
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (!sample || typeof sample !== "object") {
      return { valid: false, reason: "missing", ageMs: Infinity, accuracy: Infinity, isHighAccuracy: false };
    }
    const lat = Number(sample.lat);
    const lng = Number(sample.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return { valid: false, reason: "invalid_coords", ageMs: Infinity, accuracy: Infinity, isHighAccuracy: false };
    }
    if (Math.abs(lat) < 1e-6 && Math.abs(lng) < 1e-6) {
      return { valid: false, reason: "zero_coords", ageMs: Infinity, accuracy: Infinity, isHighAccuracy: false };
    }

    const accuracy = sample.accuracy === undefined || sample.accuracy === null ? NaN : Number(sample.accuracy);
    if (Number.isFinite(accuracy)) {
      if (accuracy < 0 || accuracy > opts.maxAccuracyM) {
        return { valid: false, reason: "inaccurate", ageMs: 0, accuracy, isHighAccuracy: false };
      }
    }

    const tsMs = sample.timestampMs === undefined || sample.timestampMs === null ? NaN : Number(sample.timestampMs);
    let ageMs = 0;
    if (Number.isFinite(tsMs) && tsMs > 0) {
      ageMs = now - tsMs;
      if (ageMs > opts.maxAgeMs) {
        return { valid: false, reason: "stale", ageMs, accuracy: Number.isFinite(accuracy) ? accuracy : null, isHighAccuracy: false };
      }
      if (ageMs < -opts.maxFutureSkewMs) {
        return { valid: false, reason: "future_timestamp", ageMs, accuracy: Number.isFinite(accuracy) ? accuracy : null, isHighAccuracy: false };
      }
    }

    if (Number.isFinite(opts.minTimestampMs) && Number.isFinite(tsMs) && tsMs > 0) {
      if (tsMs < opts.minTimestampMs) {
        return { valid: false, reason: "predates_request", ageMs, accuracy: Number.isFinite(accuracy) ? accuracy : null, isHighAccuracy: false };
      }
    }

    return {
      valid: true,
      reason: "ok",
      ageMs: Math.max(0, ageMs),
      accuracy: Number.isFinite(accuracy) ? accuracy : null,
      isHighAccuracy: Number.isFinite(accuracy) ? accuracy <= opts.highAccuracyM : true
    };
  }

  // =========================================================================
  // 3. 測地計算・GTFS-RT 拡張デコーダ
  // =========================================================================

  function calcDistanceMeters(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const toRad = Math.PI / 180;
    const p1 = lat1 * toRad;
    const p2 = lat2 * toRad;
    const dp = (lat2 - lat1) * toRad;
    const dl = (lng2 - lng1) * toRad;
    const a = Math.sin(dp / 2) * Math.sin(dp / 2) +
      Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  }

  function calcBearingDeg(lat1, lng1, lat2, lng2) {
    const toRad = Math.PI / 180;
    const p1 = lat1 * toRad;
    const p2 = lat2 * toRad;
    const dl = (lng2 - lng1) * toRad;
    const y = Math.sin(dl) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  }

  function decodeVarint(u8, pos) {
    let res = 0;
    let shift = 0;
    while (pos < u8.length) {
      const b = u8[pos++];
      res += (b & 0x7f) * Math.pow(2, shift);
      if ((b & 0x80) === 0) return [res, pos];
      shift += 7;
      if (shift > 56) break;
    }
    return [res, pos];
  }

  function decodeSignedVarint32(v) {
    // Protobuf int32 負値は 64bit two's complement varint でエンコードされる
    if (v > 0x7fffffff) {
      return v - 0x100000000;
    }
    return v;
  }

  function decodeProtoFields(u8) {
    const out = [];
    let i = 0;
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    while (i < u8.length) {
      const [tag, nextI] = decodeVarint(u8, i);
      i = nextI;
      const fnum = Math.floor(tag / 8);
      const wtype = tag & 7;
      if (wtype === 0) {
        const [v, ni] = decodeVarint(u8, i);
        out.push({ fnum, wtype, val: v });
        i = ni;
      } else if (wtype === 2) {
        const [len, ni] = decodeVarint(u8, i);
        if (ni + len > u8.length) break;
        out.push({ fnum, wtype, val: u8.subarray(ni, ni + len) });
        i = ni + len;
      } else if (wtype === 5 && i + 4 <= u8.length) {
        out.push({ fnum, wtype, val: view.getFloat32(i, true) });
        i += 4;
      } else if (wtype === 1 && i + 8 <= u8.length) {
        out.push({ fnum, wtype, val: view.getFloat64(i, true) });
        i += 8;
      } else {
        break;
      }
    }
    return out;
  }

  function decodeTripDescriptor(u8, dec) {
    const tf = decodeProtoFields(u8);
    let tripId = "";
    let startTime = "";
    let startDate = "";
    let scheduleRelationship = 0;
    let routeId = "";
    let directionId = null;
    for (const f of tf) {
      if (f.fnum === 1 && f.wtype === 2) tripId = dec.decode(f.val);
      else if (f.fnum === 2 && f.wtype === 2) startTime = dec.decode(f.val);
      else if (f.fnum === 3 && f.wtype === 2) startDate = dec.decode(f.val);
      else if (f.fnum === 4 && f.wtype === 0) scheduleRelationship = f.val;
      else if (f.fnum === 5 && f.wtype === 2) routeId = dec.decode(f.val);
      else if (f.fnum === 6 && f.wtype === 0) directionId = f.val;
    }
    return {
      trip_id: tripId,
      route_id: routeId,
      direction_id: directionId,
      start_time: startTime,
      start_date: startDate,
      schedule_relationship: scheduleRelationship
    };
  }

  function decodeStopTimeEvent(u8) {
    const sf = decodeProtoFields(u8);
    let delay = null;
    let time = null;
    let uncertainty = null;
    for (const f of sf) {
      if (f.fnum === 1 && f.wtype === 0) delay = decodeSignedVarint32(f.val);
      else if (f.fnum === 2 && f.wtype === 0) time = f.val;
      else if (f.fnum === 3 && f.wtype === 0) uncertainty = f.val;
    }
    return { delay, time, uncertainty };
  }

  /**
   * GTFS-RT FeedMessage (VehiclePosition / TripUpdate / Header) を完全デコードする。
   */
  function decodeGtfsRtFeed(arrayBuffer) {
    const dec = new TextDecoder("utf-8");
    const u8 = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
    const root = decodeProtoFields(u8);

    let headerTimestamp = 0;
    const vehicles = [];
    const tripUpdates = [];

    for (const f of root) {
      if (f.fnum === 1 && f.wtype === 2) {
        const hf = decodeProtoFields(f.val);
        const tsF = hf.find((x) => x.fnum === 3 && x.wtype === 0);
        if (tsF) headerTimestamp = tsF.val;
      } else if (f.fnum === 2 && f.wtype === 2) {
        const ent = decodeProtoFields(f.val);
        const idField = ent.find((x) => x.fnum === 1 && x.wtype === 2);
        const entityId = idField ? dec.decode(idField.val) : "";

        // TripUpdate (field 3)
        const tuField = ent.find((x) => x.fnum === 3 && x.wtype === 2);
        if (tuField) {
          const tu = decodeProtoFields(tuField.val);
          const tripF = tu.find((x) => x.fnum === 1 && x.wtype === 2);
          const tsF = tu.find((x) => x.fnum === 4 && x.wtype === 0);
          const delayF = tu.find((x) => x.fnum === 5 && x.wtype === 0);
          const trip = tripF ? decodeTripDescriptor(tripF.val, dec) : { trip_id: "", route_id: "", direction_id: null };
          const stopTimeUpdates = [];
          for (const stuF of tu) {
            if (stuF.fnum !== 2 || stuF.wtype !== 2) continue;
            const sf = decodeProtoFields(stuF.val);
            const seqF = sf.find((x) => x.fnum === 1 && x.wtype === 0);
            const arrF = sf.find((x) => x.fnum === 2 && x.wtype === 2);
            const depF = sf.find((x) => x.fnum === 3 && x.wtype === 2);
            const stopIdF = sf.find((x) => x.fnum === 4 && x.wtype === 2);
            const relF = sf.find((x) => x.fnum === 5 && x.wtype === 0);
            stopTimeUpdates.push({
              stop_sequence: seqF ? seqF.val : null,
              stop_id: stopIdF ? dec.decode(stopIdF.val) : "",
              arrival: arrF ? decodeStopTimeEvent(arrF.val) : null,
              departure: depF ? decodeStopTimeEvent(depF.val) : null,
              schedule_relationship: relF ? relF.val : 0
            });
          }
          tripUpdates.push({
            entity_id: entityId,
            trip_id: trip.trip_id,
            route_id: trip.route_id,
            direction_id: trip.direction_id,
            timestamp: tsF ? tsF.val : headerTimestamp,
            delay: delayF ? decodeSignedVarint32(delayF.val) : null,
            stop_time_updates: stopTimeUpdates
          });
        }

        // VehiclePosition (field 4)
        const vehField = ent.find((x) => x.fnum === 4 && x.wtype === 2);
        if (vehField) {
          const veh = decodeProtoFields(vehField.val);
          const tripF = veh.find((x) => x.fnum === 1 && x.wtype === 2);
          const posF = veh.find((x) => x.fnum === 2 && x.wtype === 2);
          const seqF = veh.find((x) => x.fnum === 3 && x.wtype === 0);
          const statusF = veh.find((x) => x.fnum === 4 && x.wtype === 0);
          const tsF = veh.find((x) => x.fnum === 5 && x.wtype === 0);
          const congF = veh.find((x) => x.fnum === 6 && x.wtype === 0);
          const stopF = veh.find((x) => x.fnum === 7 && x.wtype === 2);
          const vDescF = veh.find((x) => x.fnum === 8 && x.wtype === 2);
          const occF = veh.find((x) => x.fnum === 9 && x.wtype === 0);

          const trip = tripF ? decodeTripDescriptor(tripF.val, dec) : { trip_id: "", route_id: "", direction_id: null };

          let lat = null;
          let lng = null;
          let bearing = null;
          let speed = null;
          if (posF) {
            const pf = decodeProtoFields(posF.val);
            for (const p of pf) {
              if (p.fnum === 1) lat = p.val;
              else if (p.fnum === 2) lng = p.val;
              else if (p.fnum === 3) bearing = p.val;
              else if (p.fnum === 5) speed = p.val;
            }
          }

          let vehicleId = "";
          let vehicleLabel = "";
          if (vDescF) {
            const df = decodeProtoFields(vDescF.val);
            const d1 = df.find((x) => x.fnum === 1 && x.wtype === 2);
            const d2 = df.find((x) => x.fnum === 2 && x.wtype === 2);
            if (d1) vehicleId = dec.decode(d1.val);
            if (d2) vehicleLabel = dec.decode(d2.val);
          }

          vehicles.push({
            entity_id: entityId,
            vehicle_id: vehicleId || entityId,
            vehicle_label: vehicleLabel || vehicleId || entityId,
            trip_id: trip.trip_id,
            route_id: trip.route_id,
            direction_id: trip.direction_id,
            lat,
            lng,
            bearing,
            speed,
            current_stop_seq: seqF ? seqF.val : null,
            current_status: statusF ? statusF.val : null, // 0: INCOMING_AT, 1: STOPPED_AT, 2: IN_TRANSIT_TO
            congestion_level: congF ? congF.val : null,
            occupancy_status: occF ? occF.val : null,
            stop_id: stopF ? dec.decode(stopF.val) : "",
            timestamp: tsF ? tsF.val : 0
          });
        }
      }
    }

    return {
      headerTimestamp,
      vehicles,
      tripUpdates
    };
  }

  // =========================================================================
  // 4. リアルタイム到着予測エンジン（早着・遅延・通過済み除外・残距離速度補正）
  // =========================================================================

  function stripPoleIdPrefix(poleId) {
    return String(poleId || "").replace(/^(?:odpt_[a-z0-9_-]+?_|nat_p\d{2}_\d{3}_|nat_p\d{2}_)/, "");
  }

  function getJstPartsFromEpochMs(epochMs) {
    const jst = new Date(epochMs + 9 * 3600 * 1000);
    const h = jst.getUTCHours();
    const m = jst.getUTCMinutes();
    const s = jst.getUTCSeconds();
    return {
      hour: h,
      minute: m,
      second: s,
      secOfDay: h * 3600 + m * 60 + s,
      hhmm: `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`
    };
  }

  function parseSchedToSec(hhmm) {
    if (!hhmm || typeof hhmm !== "string") return null;
    const parts = hhmm.split(":").map(Number);
    if (parts.length < 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) return null;
    return parts[0] * 3600 + parts[1] * 60;
  }

  /**
   * 連続観測履歴から車両の実測速度 (m/s) を更新・取得する。
   * 停留所通過型 (座標が停留所固定で変化なし) では null を返す。
   */
  function updateMotionHistory(motionHistory, vehicles) {
    if (!motionHistory || !Array.isArray(vehicles)) return;
    const seen = new Set();
    for (const v of vehicles) {
      const key = v.vehicle_id || v.entity_id || v.trip_id;
      if (!key || !Number.isFinite(v.lat) || !Number.isFinite(v.lng) || !v.timestamp) continue;
      seen.add(key);
      const prev = motionHistory.get(key);
      if (prev && v.timestamp > prev.timestamp) {
        const dt = v.timestamp - prev.timestamp;
        const dist = calcDistanceMeters(prev.lat, prev.lng, v.lat, v.lng);
        let speedMps = prev.speedMps || null;
        if (dt >= 5 && dt <= 180) {
          const rawSpeed = dist / dt;
          // 路線バスの現実的な走行速度範囲 (0.5〜25 m/s = 1.8〜90 km/h)
          if (rawSpeed >= 0.5 && rawSpeed <= 25) {
            speedMps = prev.speedMps ? prev.speedMps * 0.4 + rawSpeed * 0.6 : rawSpeed;
          } else if (dist < 5 && dt >= 15) {
            // 停車中（信号待ち・停留所停車）
            speedMps = 0;
          }
        }
        motionHistory.set(key, {
          lat: v.lat,
          lng: v.lng,
          stop_id: v.stop_id,
          timestamp: v.timestamp,
          speedMps
        });
      } else if (!prev) {
        motionHistory.set(key, {
          lat: v.lat,
          lng: v.lng,
          stop_id: v.stop_id,
          timestamp: v.timestamp,
          speedMps: Number.isFinite(v.speed) && v.speed >= 0 ? v.speed : null
        });
      }
    }
    // 古い履歴を掃除（30分以上前）
    const nowSec = Math.floor(Date.now() / 1000);
    for (const [k, rec] of motionHistory.entries()) {
      if (!seen.has(k) && nowSec - rec.timestamp > 1800) {
        motionHistory.delete(k);
      }
    }
  }

  /**
   * 対象バス停 (pole) の特定系統 (route) について、運行中全車両から便ごとの到着予測マップを算出する。
   * 戻り値: Map<origSched ("HH:MM"), Prediction>
   *   Prediction = {
   *     matched: true,
   *     status: "passed" | "arriving" | "awaiting" | "early" | "ontime" | "delayed",
   *     delaySec: number,           // 負値=早着、0=定刻、正値=遅延
   *     estSec: number,             // 推計到着時刻 (secOfDay)
   *     targetSched: string,        // 対象停留所の定刻 "HH:MM"
   *     vehicleId: string,
   *     tripId: string,
   *     observedAt: string,         // "HH:MM"
   *     observedEpoch: number,
   *     ageSec: number,
   *     confidence: "high" | "medium" | "low",
   *     isStopSnapped: boolean,
   *     currentStopId: string,
   *     currentStopName: string,
   *     remainDistM: number | null,
   *     correctionMethod: "trip_update" | "stop_progress" | "distance_speed" | "schedule_offset"
   *   }
   */
  function evaluateLiveTripsForRoute(params) {
    const result = new Map();
    const {
      pole,
      route,
      vehicles,
      tripUpdates,
      feedTimestamp,
      nowEpoch,
      getPoleById,
      motionHistory
    } = params || {};

    if (!pole || !route || !route.trip_map || typeof getPoleById !== "function") {
      return result;
    }

    const nowSecEpoch = Number.isFinite(nowEpoch) ? nowEpoch : Math.floor(Date.now() / 1000);
    const nowJst = getJstPartsFromEpochMs(nowSecEpoch * 1000);
    const feedAgeSec = feedTimestamp > 0 ? Math.max(0, nowSecEpoch - feedTimestamp) : 0;

    // フィード自体が 180秒超古い場合はリアルタイム予測を一切採用しない（不確実な古い情報の誤表示防止）
    if (feedTimestamp > 0 && feedAgeSec > 180) {
      return result;
    }

    const targetRawStopId = stripPoleIdPrefix(pole.pole_id);
    const targetNextRawId = route.next_pole_id ? stripPoleIdPrefix(route.next_pole_id) : "";

    // TripUpdate がある事業者向けインデックス (trip_id -> StopTimeUpdate for pole)
    const tuByTrip = new Map();
    if (Array.isArray(tripUpdates)) {
      for (const tu of tripUpdates) {
        if (!tu || !tu.trip_id || !route.trip_map[tu.trip_id]) continue;
        if (tu.timestamp > 0 && nowSecEpoch - tu.timestamp > 180) continue;
        const matchedStu = (tu.stop_time_updates || []).find(
          (stu) => stu.stop_id === pole.pole_id || stripPoleIdPrefix(stu.stop_id) === targetRawStopId
        );
        if (matchedStu) {
          tuByTrip.set(tu.trip_id, { tu, stu: matchedStu });
        }
      }
    }

    const matchedVehicles = (Array.isArray(vehicles) ? vehicles : []).filter((v) => {
      if (!v || !v.trip_id || !route.trip_map[v.trip_id]) return false;
      if (route.gtfs_route_id && v.route_id && v.route_id !== route.gtfs_route_id) return false;
      return true;
    });

    for (const v of matchedVehicles) {
      const targetSched = route.trip_map[v.trip_id];
      const targetSchedSec = parseSchedToSec(targetSched);
      if (targetSchedSec === null) continue;

      const obsEpoch = v.timestamp; // A new feed header does not date an old vehicle observation.
      if (!Number.isFinite(obsEpoch) || obsEpoch <= 0) continue;
      const ageSec = nowSecEpoch - obsEpoch;
      if (ageSec < -30) continue; // 異常な未来タイムスタンプ

      const obsJst = getJstPartsFromEpochMs(obsEpoch * 1000);
      let obsSecOfDay = obsJst.secOfDay;
      let nowSecOfDay = nowJst.secOfDay;
      const targetHour = Math.floor(targetSchedSec / 3600);
      if (targetHour >= 24 && obsJst.hour < 4) obsSecOfDay += 86400;
      if (targetHour >= 24 && nowJst.hour < 4) nowSecOfDay += 86400;

      // 車両が報告している停留所情報を解決
      const vehPole = v.stop_id ? getPoleById(v.stop_id) : null;
      const vehRawStopId = stripPoleIdPrefix(v.stop_id);
      const isAtTargetStop = Boolean(
        v.stop_id && (v.stop_id === pole.pole_id || vehRawStopId === targetRawStopId)
      );

      // 停留所固定座標型 (都営バス等) か、連続GPS型 (西武・京王・関東・横浜・川崎等) かを自動判定
      const distToVehStop =
        vehPole && Number.isFinite(v.lat) && Number.isFinite(v.lng) && v.lat !== 0
          ? calcDistanceMeters(v.lat, v.lng, vehPole.lat, vehPole.lng)
          : Infinity;
      const isStopSnapped =
        v.bearing === null &&
        v.speed === null &&
        v.current_status === null &&
        distToVehStop <= 15;

      // 鮮度しきい値（停留所通過型は停留所間走行中に更新が止まるため 240秒まで許容、連続GPS型は 150秒まで）
      const maxPredictAgeSec = isStopSnapped ? 240 : 150;
      const highConfAgeSec = isStopSnapped ? 120 : 60;

      // 車両現在停留所における同一便の定刻を取得
      let vehSchedSec = null;
      if (vehPole && Array.isArray(vehPole.routes)) {
        const vehRoute = vehPole.routes.find((r) => r.trip_map && r.trip_map[v.trip_id]);
        if (vehRoute) {
          vehSchedSec = parseSchedToSec(vehRoute.trip_map[v.trip_id]);
        }
      }

      const distToTarget =
        Number.isFinite(v.lat) && Number.isFinite(v.lng) && v.lat !== 0 && Number.isFinite(pole.lat) && Number.isFinite(pole.lng)
          ? calcDistanceMeters(v.lat, v.lng, pole.lat, pole.lng)
          : null;

      // ---- 1. 通過済み判定（最重要：「あと5分なのに既に出発済み」を確実に除外） ----
      let isPassed = false;

      // 1-a. 車両が報告している停留所の定刻が、対象停留所の定刻より後ろ（＝下流停留所に到達済み）
      if (vehSchedSec !== null && vehSchedSec > targetSchedSec && ageSec <= 900) {
        isPassed = true;
      }

      // 1-b. 車両の stop_id が対象停留所の次停留所 (next_pole_id) と一致
      if (!isPassed && targetNextRawId && vehRawStopId === targetNextRawId && ageSec <= 900) {
        isPassed = true;
      }

      // 同じ停留所にいる秒数やGPSのずれだけでは、出発を確定できない。
      // 同名・同時刻の停留所を含む便ではGTFSの通過順を優先する。
      const calls = pole.onward?.trips?.[v.trip_id]?.slice(1).filter(call => call[1] === targetSched);
      if (calls?.length === 1 && Number.isInteger(v.current_stop_seq) && ageSec <= 900) {
        isPassed = v.current_stop_seq > calls[0][0];
      } else if (isAtTargetStop) {
        isPassed = false;
      }

      if (isPassed) {
        result.set(targetSched, {
          matched: true,
          status: "passed",
          delaySec: obsSecOfDay - targetSchedSec,
          estSec: Math.min(nowSecOfDay - 1, obsSecOfDay),
          targetSched,
          vehicleId: v.vehicle_label || v.vehicle_id || v.entity_id,
          tripId: v.trip_id,
          observedAt: obsJst.hhmm,
          observedEpoch: obsEpoch,
          ageSec,
          confidence: "high",
          isStopSnapped,
          currentStopId: v.stop_id,
          currentStopName: vehPole ? vehPole.stop_name : "",
          remainDistM: distToTarget !== null ? Math.round(distToTarget) : null,
          correctionMethod: "stop_progress"
        });
        continue;
      }

      // ---- 2. 鮮度切れ（予測には採用しない） ----
      if (ageSec > maxPredictAgeSec) {
        continue;
      }

      // ---- 3. 到着時刻予測（早着・遅延の両対応 + 残距離/速度補正） ----
      // stop_id can also mean the next stop, even when the GPS is still far away.
      const nearPlatform = distToTarget !== null && distToTarget <= 15;
      const atStop = isAtTargetStop && (isStopSnapped || v.current_status === 1 || nearPlatform);
      const approaching = isAtTargetStop && (v.current_status === 0 ||
        (distToTarget !== null && distToTarget <= 80));
      if (atStop || approaching) {
        const delaySec = obsSecOfDay - targetSchedSec;
        const travelSeconds = distToTarget !== null && Number.isFinite(v.speed) && v.speed >= 1.5 && v.speed <= 25
          ? Math.min(20, Math.ceil(distToTarget / v.speed)) : 20;
        const estSec = obsSecOfDay + (atStop ? 0 : travelSeconds);
        result.set(targetSched, {
          matched: true,
          status: atStop ? "awaiting" : "arriving",
          estimatedAtStop: atStop,
          reportedAtStop: v.current_status === 1,
          delaySec: Math.round(delaySec / 60) * 60,
          rawDelaySec: delaySec,
          estSec,
          targetSched,
          vehicleId: v.vehicle_label || v.vehicle_id || v.entity_id,
          tripId: v.trip_id,
          observedAt: obsJst.hhmm,
          observedEpoch: obsEpoch,
          ageSec,
          confidence: ageSec <= highConfAgeSec ? "high" : "medium",
          isStopSnapped,
          currentStopId: v.stop_id,
          currentStopName: vehPole ? vehPole.stop_name : pole.stop_name,
          remainDistM: distToTarget !== null ? Math.round(distToTarget) : 0,
          correctionMethod: "stop_progress"
        });
        continue;
      }

      // 3-b. TripUpdate がある場合（最優先で公式予測時刻を利用）
      const tuHit = tuByTrip.get(v.trip_id);
      if (tuHit && tuHit.stu) {
        const evt = tuHit.stu.arrival || tuHit.stu.departure;
        let estSecFromTu = null;
        if (evt && Number.isFinite(evt.time) && evt.time > 0) {
          const evJst = getJstPartsFromEpochMs(evt.time * 1000);
          estSecFromTu = evJst.secOfDay + (targetHour >= 24 && evJst.hour < 4 ? 86400 : 0);
        } else if (evt && Number.isFinite(evt.delay)) {
          estSecFromTu = targetSchedSec + evt.delay;
        }
        if (estSecFromTu !== null) {
          const rawDelay = estSecFromTu - targetSchedSec;
          if (rawDelay >= -900 && rawDelay <= 3600) {
            const roundedDelay = Math.round(rawDelay / 60) * 60;
            const status = roundedDelay <= -60 ? "early" : roundedDelay >= 60 ? "delayed" : "ontime";
            result.set(targetSched, {
              matched: true,
              status,
              delaySec: roundedDelay,
              rawDelaySec: rawDelay,
              estSec: estSecFromTu,
              targetSched,
              vehicleId: v.vehicle_label || v.vehicle_id || v.entity_id,
              tripId: v.trip_id,
              observedAt: obsJst.hhmm,
              observedEpoch: obsEpoch,
              ageSec,
              confidence: ageSec <= highConfAgeSec ? "high" : "medium",
              isStopSnapped,
              currentStopId: v.stop_id,
              currentStopName: vehPole ? vehPole.stop_name : "",
              remainDistM: distToTarget !== null ? Math.round(distToTarget) : null,
              correctionMethod: "trip_update"
            });
            continue;
          }
        }
      }

      // 3-c. 上流停留所からのダイヤ進捗＋残距離/走行速度によるハイブリッド補正
      if (vehSchedSec === null || isAtTargetStop) {
        // 車両現在停留所が未ロードの場合は無理に推測せずスキップ
        continue;
      }

      const scheduledGapSec = targetSchedSec - vehSchedSec;
      // 極端に遠い上流（45分以上手前）の車両は予測誤差が大きいため除外
      if (scheduledGapSec < 0 || scheduledGapSec > 2700) {
        continue;
      }

      // 早着（負値）も遅延（正値）もそのまま反映！
      const rawOffsetSec = obsSecOfDay - vehSchedSec;
      // 異常値ガード（15分超の早着や 60分超の遅延はデータ不整合の恐れあり）
      if (rawOffsetSec < -900 || rawOffsetSec > 3600) {
        continue;
      }

      let estSec = targetSchedSec + rawOffsetSec; // = obsSecOfDay + scheduledGapSec
      let correctionMethod = "schedule_offset";
      let confidence = ageSec <= highConfAgeSec && feedAgeSec <= 90 ? "high" : "medium";

      // 連続GPS型かつ残距離が分かる場合、直近走行速度・区間進行度で補正
      if (!isStopSnapped && distToTarget !== null && vehPole) {
        const hist = motionHistory ? motionHistory.get(v.vehicle_id || v.entity_id || v.trip_id) : null;
        const speedMps =
          Number.isFinite(v.speed) && v.speed >= 1.5 && v.speed <= 25
            ? v.speed
            : hist && Number.isFinite(hist.speedMps) && hist.speedMps >= 1.5 && hist.speedMps <= 25
              ? hist.speedMps
              : null;

        const stopGapDistM = calcDistanceMeters(vehPole.lat, vehPole.lng, pole.lat, pole.lng);
        if (stopGapDistM >= 80 && distToTarget <= stopGapDistM * 1.35) {
          // 1) 区間内進捗率による補正（現在停留所が直近通過停留所の場合）
          if (scheduledGapSec > 0 && scheduledGapSec <= 600) {
            const progressRatio = Math.max(0, Math.min(1, 1 - distToTarget / stopGapDistM));
            const progressEstSec = obsSecOfDay + scheduledGapSec * (1 - progressRatio);
            estSec = estSec * 0.5 + progressEstSec * 0.5;
            correctionMethod = "distance_speed";
          }
          // 2) 実測走行速度による残時間補正（近距離 1.5km 以内）
          if (speedMps !== null && distToTarget <= 1500) {
            // 市街地の交差点・停車ロスの補正係数 1.25
            const speedEtaSec = obsSecOfDay + (distToTarget / speedMps) * 1.25;
            // 極端な飛びを防ぐため、ダイヤ進捗予測と 60:40 でブレンド
            estSec = estSec * 0.6 + speedEtaSec * 0.4;
            correctionMethod = "distance_speed";
          }
        }
      }

      const finalDelaySec = Math.round((estSec - targetSchedSec) / 60) * 60;
      const status = finalDelaySec <= -60 ? "early" : finalDelaySec >= 60 ? "delayed" : "ontime";

      const existing = result.get(targetSched);
      // 同一便に対して複数レコードがある場合はより新しい観測を優先
      if (!existing || obsEpoch >= existing.observedEpoch) {
        result.set(targetSched, {
          matched: true,
          status,
          rawDelaySec: estSec - targetSchedSec,
          delaySec: Math.round((estSec - targetSchedSec) / 60) * 60,
          estSec: Math.round(estSec),
          targetSched,
          vehicleId: v.vehicle_label || v.vehicle_id || v.entity_id,
          tripId: v.trip_id,
          observedAt: obsJst.hhmm,
          observedEpoch: obsEpoch,
          ageSec,
          confidence,
          isStopSnapped,
          currentStopId: v.stop_id,
          currentStopName: vehPole ? vehPole.stop_name : "",
          remainDistM: distToTarget !== null ? Math.round(distToTarget) : null,
          correctionMethod
        });
      }
    }

    // ---- 4. TripUpdate 単独フィード（高知・群馬・千葉・青森・福井・京都・愛媛等の公式遅延配信） ----
    if (Array.isArray(tripUpdates) && tripUpdates.length > 0) {
      for (const tu of tripUpdates) {
        if (!tu || !tu.trip_id || !route.trip_map[tu.trip_id]) continue;
        const targetSched = route.trip_map[tu.trip_id];
        if (result.has(targetSched)) continue; // VehiclePosition 側で算出済みなら優先
        const targetSchedSec = parseSchedToSec(targetSched);
        if (targetSchedSec === null) continue;

        const obsEpoch = tu.timestamp > 0 ? tu.timestamp : feedTimestamp;
        if (!obsEpoch || obsEpoch <= 0) continue;
        const ageSec = nowSecEpoch - obsEpoch;
        if (ageSec < -30 || ageSec > 180) continue;

        const stus = Array.isArray(tu.stop_time_updates) ? tu.stop_time_updates : [];
        const exactStu = stus.find(
          (stu) => stu && stu.stop_id && (stu.stop_id === pole.pole_id || stripPoleIdPrefix(stu.stop_id) === targetRawStopId)
        );
        const fallbackStu = !exactStu
          ? stus.find((stu) => stu && !stu.stop_id && ((stu.arrival && Number.isFinite(stu.arrival.delay)) || (stu.departure && Number.isFinite(stu.departure.delay))))
          : null;
        const stu = exactStu || fallbackStu;
        const evt = stu ? (stu.arrival || stu.departure) : null;
        const targetHour = Math.floor(targetSchedSec / 3600);

        let estSec = null;
        if (evt && Number.isFinite(evt.time) && evt.time > 0) {
          const evJst = getJstPartsFromEpochMs(evt.time * 1000);
          estSec = evJst.secOfDay + (targetHour >= 24 && evJst.hour < 4 ? 86400 : 0);
        } else if (evt && Number.isFinite(evt.delay)) {
          estSec = targetSchedSec + evt.delay;
        } else if (Number.isFinite(tu.delay)) {
          estSec = targetSchedSec + tu.delay;
        }
        if (estSec === null) continue;

        const rawDelay = estSec - targetSchedSec;
        if (rawDelay < -900 || rawDelay > 3600) continue;

        const obsJst = getJstPartsFromEpochMs(obsEpoch * 1000);
        let nowSecOfDay = nowJst.secOfDay;
        if (targetHour >= 24 && nowJst.hour < 4) nowSecOfDay += 86400;
        if (nowSecOfDay - estSec > 180) continue;

        const roundedDelay = Math.round(rawDelay / 60) * 60;
        const status = roundedDelay <= -60 ? "early" : roundedDelay >= 60 ? "delayed" : "ontime";
        result.set(targetSched, {
          matched: true,
          status,
          delaySec: roundedDelay,
          rawDelaySec: rawDelay,
          estSec: Math.round(estSec),
          targetSched,
          vehicleId: tu.entity_id || tu.trip_id,
          tripId: tu.trip_id,
          observedAt: obsJst.hhmm,
          observedEpoch: obsEpoch,
          ageSec,
          confidence: exactStu ? "high" : "medium",
          isStopSnapped: false,
          currentStopId: exactStu ? exactStu.stop_id : "",
          currentStopName: "",
          remainDistM: null,
          correctionMethod: "trip_update"
        });
      }
    }

    // Freeze the ETA at the observation's prediction. An unchanged report must
    // never roll an expired ETA forward, including on TripUpdate-only feeds.
    for (const [time, pred] of result) {
      if (pred.status === "passed") continue;
      const remaining = pred.estSec - (nowJst.secOfDay +
        (parseSchedToSec(time) >= 86400 && nowJst.hour < 4 ? 86400 : 0));
      if (remaining < -90) {
        result.delete(time);
        continue;
      }
      if (remaining <= 0 || (remaining < 60 && pred.ageSec >= 60)) {
        pred.status = "awaiting";
      }
      const arrivalEpoch = nowSecEpoch + remaining;
      // Stop saying "arriving soon" once both the last minute and the
      // observation-age cutoff have been reached, or immediately at the ETA.
      const lastMinuteCutoff = Math.max(pred.observedEpoch + 60, arrivalEpoch - 59);
      pred.etaExpiresAt = Math.min(arrivalEpoch, lastMinuteCutoff);
    }

    return result;
  }

  // =========================================================================
  // 5. 路線図リアルタイム車両位置エンジン（マップマッチング・ルート補間）
  // =========================================================================

  /**
   * ポリライン各頂点の累積距離テーブル (m) を事前計算する。
   */
  function buildPolylineMetrics(pts) {
    if (!Array.isArray(pts) || pts.length === 0) {
      return { cumDist: [], totalDist: 0 };
    }
    const cumDist = [0];
    let total = 0;
    for (let i = 1; i < pts.length; i++) {
      total += calcDistanceMeters(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
      cumDist.push(total);
    }
    return { cumDist, totalDist: total };
  }

  /**
   * GPS座標 (lat, lng) を路線ポリライン上の最近傍点へマップマッチング（射影）する。
   * 戻り値: { lat, lng, distAlongM, perpDistM, bearingDeg, segIndex, t }
   */
  function snapPointToPolyline(lat, lng, pts, metrics) {
    if (!Array.isArray(pts) || pts.length < 2) return null;
    const m = metrics || buildPolylineMetrics(pts);
    const cosLat = Math.cos((lat * Math.PI) / 180);
    const mPerDegLat = 111132.92;
    const mPerDegLng = 111319.49 * Math.max(0.1, cosLat);

    let bestDistSq = Infinity;
    let best = null;

    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const ax = (a[1] - lng) * mPerDegLng;
      const ay = (a[0] - lat) * mPerDegLat;
      const bx = (b[1] - lng) * mPerDegLng;
      const by = (b[0] - lat) * mPerDegLat;
      const dx = bx - ax;
      const dy = by - ay;
      const segLenSq = dx * dx + dy * dy;

      let t = 0;
      if (segLenSq > 1e-6) {
        t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / segLenSq));
      }
      const px = ax + t * dx;
      const py = ay + t * dy;
      const distSq = px * px + py * py;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        const projLat = a[0] + t * (b[0] - a[0]);
        const projLng = a[1] + t * (b[1] - a[1]);
        const segDistM = (m.cumDist[i + 1] || 0) - (m.cumDist[i] || 0);
        best = {
          lat: projLat,
          lng: projLng,
          distAlongM: (m.cumDist[i] || 0) + t * segDistM,
          perpDistM: Math.sqrt(distSq),
          bearingDeg: calcBearingDeg(a[0], a[1], b[0], b[1]),
          segIndex: i,
          t
        };
      }
    }
    return best;
  }

  /**
   * ポリライン上の指定距離 (distAlongM) の座標と進行方向方位角を補間する。
   */
  function interpolateAlongPolyline(pts, metrics, targetDistM) {
    if (!Array.isArray(pts) || pts.length === 0) return null;
    if (pts.length === 1) return { lat: pts[0][0], lng: pts[0][1], bearingDeg: 0 };
    const m = metrics || buildPolylineMetrics(pts);
    const clamped = Math.max(0, Math.min(m.totalDist, targetDistM));

    // 二分探索で対象セグメントを特定
    let lo = 0;
    let hi = m.cumDist.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (m.cumDist[mid] <= clamped) lo = mid;
      else hi = mid;
    }

    const d0 = m.cumDist[lo];
    const d1 = m.cumDist[lo + 1];
    const span = Math.max(1e-6, d1 - d0);
    const t = Math.max(0, Math.min(1, (clamped - d0) / span));
    const a = pts[lo];
    const b = pts[lo + 1];
    return {
      lat: a[0] + t * (b[0] - a[0]),
      lng: a[1] + t * (b[1] - a[1]),
      bearingDeg: calcBearingDeg(a[0], a[1], b[0], b[1]),
      distAlongM: clamped
    };
  }

  // 地図のピンは観測された地点にのみ置く。停留所単位の報告と車両の位置報告を区別する。
  function vehicleMapObservation(vehicle, { nowEpoch, feedTimestamp, feed, reportedStop }) {
    if (!vehicle) return null;
    const { lat, lng, timestamp, bearing, speed, current_status: status } = vehicle;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 ||
        lat === 0 || lng === 0 || !Number.isFinite(timestamp) || timestamp <= 0) return null;
    if (feedTimestamp > 0 && (nowEpoch - feedTimestamp > 180 || feedTimestamp - nowEpoch > 30)) return null;
    const atReportedStop = reportedStop && Number.isFinite(reportedStop.lat) && Number.isFinite(reportedStop.lng) &&
      calcDistanceMeters(lat, lng, reportedStop.lat, reportedStop.lng) <= 15;
    const stopReport = Boolean(vehicle.stop_id && bearing == null && speed == null && status == null &&
      (atReportedStop || (feed === "toei" && !reportedStop)));
    const age = nowEpoch - timestamp;
    const maxAge = stopReport ? 45 : 90;
    if (age < -30 || age > maxAge) return null;
    return {
      lat, lng, stopReport, expiresAt: Math.min(timestamp + maxAge + 1, feedTimestamp > 0 ? feedTimestamp + 181 : Infinity),
      time: getJstPartsFromEpochMs(timestamp * 1000).hhmm,
      bearing: !stopReport && Number.isFinite(bearing) && bearing >= 0 && bearing < 360 ? bearing : null,
      stopped: status === 1 || (Number.isFinite(speed) && speed < 0.5)
    };
  }

  function selectVehiclesForSingleRoute(vehicles, route) {
    if (!Array.isArray(vehicles) || !route) return [];
    const trips = route.trip_map || {};
    const hasTrips = Object.keys(trips).length > 0;
    return vehicles.filter(v => {
      if (!v || (route.gtfs_route_id && v.route_id && v.route_id !== route.gtfs_route_id)) return false;
      if (hasTrips) return Boolean(v.trip_id && Object.hasOwn(trips, v.trip_id));
      return Boolean(route.gtfs_route_id && v.route_id === route.gtfs_route_id &&
        (v.direction_id === 0 || v.direction_id === 1) && String(v.direction_id) === String(route.direction_id));
    });
  }

  // =========================================================================
  // 5. GTFS有効期間判定 & 配信連動4言語エリア集計（期限切れ誤案内防止・配信実態連動）
  // =========================================================================

  function formatYmdDash(ymd) {
    const s = String(ymd || "");
    if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    return s;
  }

  // Cabinet Office public holidays, including substitute and intervening holidays.
  const publicHolidays = new Set([
    "2025:0101 0113 0211 0223 0224 0320 0429 0503 0504 0505 0506 0721 0811 0915 0923 1013 1103 1123 1124",
    "2026:0101 0112 0211 0223 0320 0429 0503 0504 0505 0506 0720 0811 0921 0922 0923 1012 1103 1123",
    "2027:0101 0111 0211 0223 0321 0322 0429 0503 0504 0505 0719 0811 0920 0923 1011 1103 1123"
  ].flatMap(row => row.slice(5).split(" ").map(md => row.slice(0, 4) + md)));

  function holidayStatus(ymd) {
    const key = String(ymd).replace(/-/g, "");
    return key >= "20250101" && key <= "20271231" ? publicHolidays.has(key) : null;
  }

  function isServiceActiveOnYmd(cal, ymd, dowSun0) {
    if (!cal) return false;
    const d = String(ymd).replace(/-/g, "");
    if (cal.r?.includes(d)) return false;
    if (cal.a?.includes(d)) return true;
    if ((cal.s && d < cal.s) || (cal.e && d > cal.e)) return false;
    return cal.d?.[(dowSun0 + 6) % 7] === "1";
  }

  // Determine the weekday from the service date in Japan, independent of the device timezone.
  function evaluateRouteValidityOnDate(pole, route, ymd) {
    const day = String(ymd).replace(/-/g, "");
    const iso = formatYmdDash(day);
    const date = new Date(iso + "T00:00:00Z");
    const dow = date.getUTCDay();
    const validDate = Number.isFinite(dow) && date.toISOString().slice(0, 10) === iso;
    const feedStart = String(pole?.feed_valid_from || "").replace(/-/g, "");
    const feedEnd = String(pole?.feed_valid_to || "").replace(/-/g, "");
    const services = Object.entries(route?.svc_times || {});
    const times = new Set(), activeSids = [], baseSids = [];
    let known = validDate && services.length > 0;
    let start = "", end = "", openEnd = false, openStart = false;
    let changed = false, weekly = false, hasCal = false, referenceOnly = false;
    const holiday = holidayStatus(day);
    for (const [sid, departures] of services) {
      const cal = pole?.svc_cal?.[sid];
      if (!cal || !Array.isArray(departures) || !(cal.d == null ? (cal.a?.length || cal.r?.length) : /^[01]{7}$/.test(cal.d))) {
        known = false;
        continue;
      }
      if (!cal.d?.includes("1") && !cal.a?.length && !cal.r?.length && !(cal.s && cal.e)) {
        known = false;
        continue;
      }
      hasCal = true;
      // Both importers store sorted, deduplicated exception dates.
      const bounds = [cal.s, cal.e, cal.a?.[0], cal.a?.at(-1), cal.r?.[0], cal.r?.at(-1)].filter(Boolean).sort();
      if (bounds.length) {
        if (!start || start > bounds[0]) start = bounds[0];
        if (end < bounds.at(-1)) end = bounds.at(-1);
      }
      if (cal.d?.includes("1")) {
        if ((!cal.s || day >= cal.s) && (!cal.e || day <= cal.e)) weekly = true;
        if (!cal.e) openEnd = true;
        if (!cal.s) openStart = true;
      }
      const odpt = cal.odpt || (["sotetsu_jsonld","tokyu_jsonld"].includes(pole.feed_source_id) && sid.split("_")[0]);
      if (odpt && !cal.a?.includes(day) && !cal.r?.includes(day) &&
          (!cal.s || day >= cal.s) && (!cal.e || day <= cal.e)) referenceOnly = true;
      let serviceDow = dow;
      if (odpt && !["Everyday","Daily","Sunday"].includes(odpt) && dow !== 0) {
        if (holiday === null && (!cal.s || day >= cal.s) && (!cal.e || day <= cal.e)) {
          known = false;
          continue;
        }
        if (holiday) serviceDow = 0;
      }
      const active = isServiceActiveOnYmd(cal, day, serviceDow);
      const base = (!cal.s || day >= cal.s) && (!cal.e || day <= cal.e) && cal.d?.[(serviceDow + 6) % 7] === "1";
      if (base) baseSids.push(sid);
      if (active !== Boolean(base)) changed = true;
      if (active) {
        activeSids.push(sid);
        for (const time of departures) times.add(time);
      }
    }
    // For date-only feeds a missing date inside the published coverage means no trips.
    // Beyond the last known service day it cannot establish a future cancellation.
    const validUntil = feedEnd || (openEnd ? "" : end);
    const validFrom = feedStart || (openStart ? "" : start);
    const expired = Boolean(pole?.feed_expired || (validUntil && day > validUntil));
    known = known && !expired && (!validFrom || day >= validFrom) && (!referenceOnly || times.size > 0);
    return {hasCal, known, expired, validFrom:formatYmdDash(validFrom) || null, validUntil:formatYmdDash(validUntil) || null,
      activeTimes:known ? [...times].sort() : [], activeSids:known ? activeSids : [], baseSids, changed, weekly, referenceOnly};
  }

  function scheduledTimesForBoard(route, result, iso) {
    const times = result.activeTimes, patch = route.timetable_patch;
    if (!patch || result.changed || iso < route.revised_date || times[0] !== patch.before) return times;
    const dow = new Date(iso + "T00:00:00Z").getUTCDay();
    const kind = dow === 0 || holidayStatus(iso) ? "holiday" : dow === 6 ? "saturday" : "weekday";
    return kind === patch.day ? [...new Set([patch.after,...times.slice(1)])].sort() : times;
  }

  const calendarWords = {
    today:["今日","Today","今天","今天","오늘"],
    weekday:["平日","Weekdays","工作日","平日","평일"],
    saturday:["土曜","Saturday","周六","週六","토요일"],
    sunday:["日曜","Sunday","周日","週日","일요일"],
    publicHoliday:["祝日","Public holidays","法定节假日","國定假日","공휴일"],
    sunHoliday:["日祝","Sundays & holidays","周日及节假日","週日及假日","일요일·공휴일"],
    weekendHoliday:["土日祝","Weekends & holidays","周末及节假日","週末及假日","주말·공휴일"],
    special:["特別ダイヤ","Special timetable","特别时刻表","特別時刻表","특별 시간표"],
    allPattern:["{day}の時刻表をすべてみる","View the full timetable for {day}","查看{day}的完整时刻表","查看{day}的完整時刻表","{day} 전체 시간표 보기"],
    chooseDate:["日付を選ぶ","Choose a date","选择日期","選擇日期","날짜 선택"],
    reference:["曜日別の時刻表です。特別日の運行は公式案内をご確認ください。","This is the regular timetable. Check the operator’s notices for special dates.","此处为常规时刻表。特殊日期的安排请查看运营方公告。","此處為一般時刻表。特殊日期的班次請查看營運單位公告。","정규 시간표입니다. 특별 운행일에는 운송사 공지를 확인하세요."],
    noService:["この日の運行はありません","No service on this date","当天没有班次","當天沒有班次","해당 날짜에는 운행하지 않습니다"],
    unknown:["この日の時刻は確認できません","Timetable unavailable for this date","当天的时刻表尚未确认","無法確認當天的時刻表","해당 날짜의 시간표를 확인할 수 없습니다"]
  };
  function calendarLabel(key, locale = "ja") {
    if (/^dow[0-6]$/.test(key)) {
      if (locale === "ja") return "日月火水木金土"[key[3]] + "曜";
      return new Intl.DateTimeFormat(locale, {weekday:"short", timeZone:"UTC"}).format(Date.UTC(2026,0,4+Number(key[3])));
    }
    const lang = locale.startsWith("zh-Hant") ? 3 : ({ja:0,en:1,zh:2,ko:4}[locale] ?? 1);
    return calendarWords[key]?.[lang] || "";
  }

  // Compare actual departures and boarding restrictions at this stop in this direction.
  // Shortcuts always select a concrete date. The date input covers other days and editions.
  const profileCache = new WeakMap();
  function routeCalendarProfile(pole, route, anchor, edition, members = [route]) {
    const cached = profileCache.get(route);
    if (cached?.pole === pole && cached.edition === edition?.route && cached.members.length === members.length && members.every((r,i) => r === cached.members[i]) && cached.dates.has(anchor)) return cached.dates.get(anchor);
    const origin = Date.parse(anchor + "T00:00:00Z");
    const buckets = new Map(), samples = new Map(), signatures = new Map();
    function signature(sourceRoute, ids, revised) {
      const key = JSON.stringify([sourceRoute.route_id, Boolean(revised),ids]);
      if (!signatures.has(key)) {
        const times = new Set(ids.flatMap(id => sourceRoute.svc_times[id]));
        const booking = ids.flatMap(id => Object.entries(sourceRoute.svc_booking?.[id] || {})).map(pair => JSON.stringify(pair));
        signatures.set(key, JSON.stringify([[...times].sort(), [...new Set(booking)].sort()]));
      }
      return signatures.get(key);
    }
    function sample(offset) {
      if (samples.has(offset)) return samples.get(offset);
      const date = new Date(origin + offset * 86400000);
      const iso = date.toISOString().slice(0, 10), dow = date.getUTCDay();
      const holiday = holidayStatus(iso);
      const key = holiday ? "publicHoliday" : "dow" + dow;
      const revised = edition && iso >= edition.from;
      const family = revised ? (edition.members || [edition.route]) : members;
      const parts = family.map(member => {
        const validity = evaluateRouteValidityOnDate(revised ? edition.pole : pole, member, iso);
        const normal = signature(member,validity.baseSids,revised);
        let actual = signature(member,validity.activeSids,revised);
        const corrected = scheduledTimesForBoard(member,validity,iso);
        if (corrected !== validity.activeTimes) actual = JSON.stringify([corrected, actual]);
        return {validity, actual, changed:validity.changed && actual !== normal};
      });
      const actual = JSON.stringify(parts.map(p => p.actual));
      const changed = parts.some(p => p.changed);
      const ev = {known:parts.some(p => p.validity.known), weekly:parts.some(p => p.validity.weekly),
        activeTimes:parts.flatMap(p => p.validity.activeTimes), referenceOnly:parts.some(p => p.validity.referenceOnly)};
      const record = {iso,key,holiday,signature:actual,ev,changed};
      samples.set(offset, record);
      return record;
    }
    function temporaryTable(offset) {
      const target = sample(offset);
      if (!target.ev.known) return false;
      const before = sample(offset - 7), after = sample(offset + 7);
      return [before,after].every(r => r.ev.known && r.key === target.key) &&
        before.signature === after.signature && before.signature !== target.signature;
    }
    // Sample nearby normal weekdays and holidays (including a previous holiday near an edition end).
    for (let n = 0; n <= 120; n++) {
      for (const offset of n ? [n,-n] : [0]) {
        if (n > 14 && !holidayStatus(new Date(origin + offset * 86400000).toISOString().slice(0,10))) continue;
        const r = sample(offset);
        if (!r.ev.known || (!r.holiday && ((r.ev.weekly && r.changed) || temporaryTable(offset)))) continue;
        if (!buckets.has(r.key)) buckets.set(r.key, []);
        buckets.get(r.key).push(r);
      }
    }
    // A holiday months into another timetable period must not redefine the current
    // weekend. Use nearby holidays, or the next published example when none is near.
    const holidays = buckets.get("publicHoliday");
    if (holidays?.length) {
      const nearby = holidays.filter(r => Math.abs(Date.parse(r.iso) - origin) <= 35 * 86400000);
      buckets.set("publicHoliday", nearby.length ? nearby : [holidays.find(r => r.iso >= anchor) || holidays[0]]);
    }
    function group(key, keys) {
      const lists = keys.map(k => buckets.get(k));
      if (lists.some(list => !list?.length)) return null;
      const records = lists.flat();
      if (keys.length > 1 && new Set(records.map(r => r.signature)).size !== 1) return null;
      const upcoming = records.filter(r => r.iso >= anchor).sort((a,b) => a.iso.localeCompare(b.iso));
      const previous = records.filter(r => r.iso < anchor).sort((a,b) => b.iso.localeCompare(a.iso));
      const representative = upcoming.find(r => r.ev.activeTimes.length) || previous.find(r => r.ev.activeTimes.length) || upcoming[0] || previous[0];
      return representative ? {key, iso:representative.iso, kinds:keys, hasTrips:representative.ev.activeTimes.length > 0} : null;
    }
    const options = [];
    const weekdays = [1,2,3,4,5].map(i => "dow"+i);
    const ordinary = group("weekday", weekdays);
    if (ordinary && holidayStatus(anchor) !== null) options.push(ordinary);
    else for (const key of weekdays) options.push(group(key,[key]));
    const weekend = group("weekendHoliday", ["dow6","dow0","publicHoliday"]);
    if (weekend) options.push(weekend);
    else {
      const satSun = group("weekend",["dow6","dow0"]);
      if (satSun) options.push(satSun, group("publicHoliday",["publicHoliday"]));
      else {
        options.push(group("saturday",["dow6"]));
        const sunHol = group("sunHoliday",["dow0","publicHoliday"]);
        if (sunHol) options.push(sunHol);
        else options.push(group("sunday",["dow0"]),group("publicHoliday",["publicHoliday"]));
      }
    }
    const today = samples.get(0);
    function isSpecial(offset) {
      const r = sample(offset);
      if (!r.ev.known) return false;
      if (r.holiday) {
        const peers = [...(buckets.get("dow0") || []), ...(buckets.get("publicHoliday") || [])];
        if (peers.some(other => other.iso !== r.iso && other.signature === r.signature)) return false;
      }
      return (r.ev.weekly && r.changed) || temporaryTable(offset);
    }
    const special = isSpecial(0);
    const regular = options.filter(Boolean);
    const dayKey = regular.find(o => o.kinds.includes(today.key))?.key || today.key;
    const actualKey = special ? "special" : dayKey;
    const operating = regular.filter(o => o.hasTrips);
    const links = today.ev.activeTimes.length ? [{key:actualKey, iso:anchor}, ...operating.filter(o => o.key !== actualKey)] : operating.slice();
    const seenSpecial = new Set(special ? [today.signature] : []);
    for (let offset = 1; offset <= 35; offset++) {
      const r = sample(offset);
      if (r.ev.activeTimes.length && !seenSpecial.has(r.signature) && isSpecial(offset)) {
        links.push({key:"special",iso:r.iso,dated:true});
        seenSpecial.add(r.signature);
      }
    }
    const alternatives = new Map();
    for (const item of links) {
      const sig = sample(Math.round((Date.parse(item.iso) - origin) / 86400000)).signature;
      if (sig === today.signature) continue;
      if (!alternatives.has(sig)) alternatives.set(sig, {...item, labels:[item.key]});
      else if (!alternatives.get(sig).labels.includes(item.key)) alternatives.get(sig).labels.push(item.key);
    }
    const profile = {options:regular, links, alternatives:[...alternatives.values()], dayKey, referenceOnly:today.ev.referenceOnly, special:today.ev.known && special};
    const dates = cached?.pole === pole && cached.edition === edition?.route && cached.members.length === members.length && members.every((r,i) => r === cached.members[i]) ? cached.dates : new Map();
    if (dates.size >= 4) dates.delete(dates.keys().next().value);
    dates.set(anchor,profile);
    profileCache.set(route, {pole, members, edition:edition?.route, dates});
    return profile;
  }

  const REGION_GROUP_DEFS = [
    { key: "hokkaido_tohoku", codes: [1, 2, 3, 4, 5, 6, 7] },
    { key: "kanto", codes: [8, 9, 10, 11, 12, 13, 14] },
    { key: "chubu", codes: [15, 16, 17, 18, 19, 20, 21, 22, 23, 24] },
    { key: "kinki", codes: [25, 26, 27, 28, 29, 30] },
    { key: "chugoku_shikoku", codes: [31, 32, 33, 34, 35, 36, 37, 38, 39] },
    { key: "kyushu_okinawa", codes: [40, 41, 42, 43, 44, 45, 46, 47] }
  ];

  // 一部収録・新規収録県で「県内全域」と誤解されないよう事業者・対象地域を併記する定義
  const PARTIAL_SCOPE_LABELS = {
    18: { ja: "京福バス", en: "Keifuku Bus", zh: "京福巴士", ko: "게이후쿠 버스" },
    26: { ja: "京都市営バス・京都バス", en: "Kyoto City Bus & Kyoto Bus", zh: "京都市营巴士・京都巴士", ko: "교토 시영버스・교토 버스" },
    27: { ja: "一部路線のみ", en: "Selected routes only", zh: "仅部分路线", ko: "일부 노선만" },
    31: { ja: "日本交通・日ノ丸・県内11市町営", en: "Nihon Kotsu, Hinomaru & 11 Municipal Buses", zh: "日本交通・日之丸・县内11市町营", ko: "니혼교통・히노마루・현내 11시정영" },
    34: { ja: "広電バス・広島バス・広島交通など17社", en: "Hiroden, Hiroshima Bus, Hirokou & 14 more", zh: "广电巴士・广岛巴士・广岛交通等17家", ko: "히로덴・히로시마버스・히로시마교통 등 17개사" },
    35: { ja: "宇部・山陽小野田・美祢（船木鉄道）", en: "Ube/Sanyo-Onoda/Mine (Sentetsu Bus)", zh: "宇部・山阳小野田・美祢（船木铁道）", ko: "우베・산요오노다・미네(센테쓰 버스)" },
    38: { ja: "松山・愛媛（伊予鉄バス）", en: "Matsuyama (Iyotetsu Bus)", zh: "松山（伊予铁巴士）", ko: "마쓰야마(이요테쓰 버스)" },
    45: { ja: "日向市・南部ぷらっとバス", en: "Hyuga City (Nanbu Puratto Bus)", zh: "日向市・南部Puratto巴士", ko: "휴가시・난부 프라토 버스" }
  };

  /**
   * 公開リモートmanifestとアプリ内同梱ODPT manifestを統合し、都道府県別実配信状況を返す。
   */
  function mergeDeliveryManifests(remotePrefs, bundledPrefs) {
    const byCode = new Map();
    const ingest = (list, sourceKind) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        const code = Number(item && item.pref);
        if (!code || code < 1 || code > 47) continue;
        const poles = Number(item.pole_count) || 0;
        if (poles <= 0) continue;
        let rec = byCode.get(code);
        if (!rec) {
          rec = {
            pref: code,
            name: item.name || "",
            pole_count: 0,
            sources: [],
            operators: [],
            bounds: item.bounds ? { ...item.bounds } : null
          };
          byCode.set(code, rec);
        }
        rec.pole_count += poles;
        if (!rec.sources.includes(sourceKind)) rec.sources.push(sourceKind);
        if (item.bounds) {
          if (!rec.bounds) {
            rec.bounds = { ...item.bounds };
          } else {
            rec.bounds.min_lat = Math.min(rec.bounds.min_lat, item.bounds.min_lat);
            rec.bounds.max_lat = Math.max(rec.bounds.max_lat, item.bounds.max_lat);
            rec.bounds.min_lng = Math.min(rec.bounds.min_lng, item.bounds.min_lng);
            rec.bounds.max_lng = Math.max(rec.bounds.max_lng, item.bounds.max_lng);
          }
        }
        if (Array.isArray(item.operators)) {
          for (const op of item.operators) {
            if (!op || !op.name) continue;
            if (!rec.operators.some((x) => x.id === op.id && x.name === op.name)) {
              rec.operators.push({ ...op, source: sourceKind });
            }
          }
        }
      }
    };
    ingest(remotePrefs, "remote");
    ingest(bundledPrefs, "bundled_odpt");
    return Array.from(byCode.values()).sort((a, b) => a.pref - b.pref);
  }

  /**
   * 実際の配信内容から「対応エリア」モーダル用の4言語データ構造を動的生成する。
   * - 時刻表収録都道府県 / 観光スポット(47) / リアルタイム接近情報 を独立した意味で保持
   * - 初回の取得失敗を未収録扱いにしない (remoteStatus === "initial_failed")
   * - オフラインキャッシュ時は最終確認日を添えて案内
   */
  function buildDynamicAreasCoverage(options) {
    const opts = options || {};
    const locale = normalizeLanguageTag(opts.lang) || "ja";
    const lang = locale.startsWith("zh") ? "zh" : locale;
    const getPrefName = typeof opts.getPrefName === "function" ? opts.getPrefName : (c) => String(c);
    const merged = mergeDeliveryManifests(opts.remotePrefs || [], opts.bundledPrefs || []);
    const coveredSet = new Set(merged.map((m) => m.pref));
    const remoteStatus = opts.remoteStatus || "live"; // "live" | "cached_offline" | "initial_failed"
    const confirmedDate = opts.confirmedDate || "";

    const missingCodes = [];
    if (remoteStatus !== "initial_failed") {
      for (let c = 1; c <= 47; c++) {
        if (!coveredSet.has(c)) missingCodes.push(c);
      }
    }

    const regionLines = REGION_GROUP_DEFS.map((g) => {
      const codes = g.codes.filter((c) => coveredSet.has(c));
      return {
        key: g.key,
        codes,
        text: codes.map((c) => getPrefName(c)).join(lang === "en" ? ", " : "・")
      };
    }).filter((g) => g.codes.length > 0);

    // 事業者・対象地域の明記対象（収録済み県のうち部分収録・特定事業者収録の県）
    const scopedNotes = [];
    for (const rec of merged) {
      const c = rec.pref;
      const custom = PARTIAL_SCOPE_LABELS[c];
      if (custom) {
        const scopeTxt = custom[lang] || custom.ja;
        const prefTxt = getPrefName(c);
        const sep = lang === "en" ? ": " : "　";
        scopedNotes.push({ pref: c, text: `${prefTxt}${sep}${scopeTxt}` });
      } else if (rec.pole_count < 300 && rec.operators.length > 0 && rec.operators.length <= 3) {
        const opNames = rec.operators.map((o) => o.name).join(lang === "en" ? ", " : "・");
        const prefTxt = getPrefName(c);
        const sep = lang === "en" ? ": " : "　";
        scopedNotes.push({ pref: c, text: `${prefTxt}${sep}${opNames}` });
      }
    }

    const count = coveredSet.size;
    const missCount = missingCodes.length;
    const missNames = missingCodes.map((c) => getPrefName(c)).join(lang === "en" ? ", " : "・");

    const titleByLang = {
      ja: remoteStatus === "initial_failed"
        ? `🚌 時刻表・路線図 対応（現在確認済み ${count}都道府県・全国一覧未取得）`
        : `🚌 時刻表・路線図 対応（${count}都道府県・1路線以上収録）`,
      en: remoteStatus === "initial_failed"
        ? `🚌 Timetables & Route Maps (${count} prefectures confirmed; full list pending)`
        : `🚌 Timetables & Route Maps (${count} of 47 Prefectures)`,
      zh: remoteStatus === "initial_failed"
        ? `🚌 时刻表与路线图支持（已确认${count}个都道府县・待获取全国列表）`
        : `🚌 时刻表与路线图支持（已收录${count}个都道府县）`,
      ko: remoteStatus === "initial_failed"
        ? `🚌 시간표・노선도 지원 (${count}개 도도부현 확인・전국 목록 미수신)`
        : `🚌 시간표・노선도 지원 (${count}개 도도부현 수록)`
    };

    const sightseeingByLang = {
      ja: "⛩️ 観光スポット案内：全国47都道府県に対応（時刻表の収録状況とは独立して利用可能）",
      en: "⛩️ Sightseeing Spots: All 47 prefectures (independent of bus timetable coverage)",
      zh: "⛩️ 观光景点导览：覆盖全国47个都道府县（独立于公交时刻表收录范围）",
      ko: "⛩️ 관광 명소 안내: 전국 47개 도도부현 지원 (버스 시간표 수록 범위와 별도)"
    };

    let statusNote = "";
    if (remoteStatus === "initial_failed") {
      statusNote = lang === "ja"
        ? "※ 通信未接続のため最新の全国配信一覧を取得できていません。未取得の府県は「未収録」ではなく確認待ちです。オンライン復帰後に再確認してください。"
        : lang === "zh"
          ? "※ 尚未获取到最新的全国发布列表。未确认的地区并非未收录，请在联网后重新确认。"
          : lang === "ko"
            ? "※ 최신 전국 배포 목록을 아직 불러오지 못했습니다. 미확인 지역은 미수록이 아니며 온라인 연결 후 다시 확인해 주세요."
            : "Note: The latest nationwide delivery list could not be fetched yet. Unlisted prefectures are pending verification, not necessarily unsupported.";
    } else if (remoteStatus === "cached_offline" && confirmedDate) {
      statusNote = lang === "ja"
        ? `※ オフラインのため最終取得済みの配信一覧を表示しています（確認日: ${confirmedDate}）。`
        : lang === "zh"
          ? `※ 当前离线，显示最近一次获取的发布列表（确认日期：${confirmedDate}）。`
          : lang === "ko"
            ? `※ 오프라인 상태이므로 마지막으로 확인된 배포 목록을 표시합니다 (확인일: ${confirmedDate}).`
            : `Note: Offline mode — showing last fetched delivery list (verified: ${confirmedDate}).`;
    } else if (confirmedDate) {
      statusNote = lang === "ja"
        ? `配信確認日: ${confirmedDate}（各県とも公開データ・連携対象事業者のみ収録）`
        : lang === "zh"
          ? `发布确认日期：${confirmedDate}（仅收录已公开或合作运营商路线）`
          : lang === "ko"
            ? `배포 확인일: ${confirmedDate} (공개 데이터 및 연계 운수사 노선만 수록)`
            : `Verified: ${confirmedDate} (includes open-data and supported operators only)`;
    }

    let prepTitle = "";
    let prepDesc = "";
    if (remoteStatus === "initial_failed") {
      prepTitle = lang === "ja"
        ? "📡 全国配信一覧の確認待ち"
        : lang === "zh"
          ? "📡 等待获取全国发布列表"
          : lang === "ko"
            ? "📡 전국 배포 목록 확인 대기"
            : "📡 Pending Nationwide List";
      prepDesc = statusNote;
    } else if (missCount === 0) {
      prepTitle = lang === "ja"
        ? "✅ 全国47都道府県で時刻表を収録（一部県は対象事業者限定）"
        : lang === "zh"
          ? "✅ 已覆盖全部47个都道府县（部分县仅收录指定运营商）"
          : lang === "ko"
            ? "✅ 전국 47개 도도부현 시간표 수록 (일부 지역은 대상 운수사 한정)"
            : "✅ Timetables Available in All 47 Prefectures (selected operators in some areas)";
      prepDesc = lang === "ja"
        ? "未収録の都道府県はありません。ただし一部の県では主要路線バスが未公開のため、対象事業者以外は各画面の公式時刻表リンクをご利用ください。"
        : lang === "zh"
          ? "目前没有完全未收录的都道府县。但部分地区仅收录部分运营商，未收录路线请使用各页面中的官方时刻表链接。"
          : lang === "ko"
            ? "미수록 도도부현은 없습니다. 다만 일부 지역은 주요 노선이 미공개일 수 있으므로 각 화면의 공식 시간표 링크를 이용해 주세요."
            : "All 47 prefectures have at least one timetable feed. For unlisted operators, please use the official timetable links shown in the app.";
    } else {
      prepTitle = lang === "ja"
        ? `🚧 現在バス時刻表データ準備中（${missCount}府県）`
        : lang === "zh"
          ? `🚧 暂未收录公交时刻表（${missCount}个府县）`
          : lang === "ko"
            ? `🚧 현재 버스 시간표 준비 중 (${missCount}개 부현)`
            : `🚧 Timetables In Preparation (${missCount} prefectures)`;
      prepDesc = lang === "ja"
        ? `未収録の${missCount}府県：${missNames}`
        : lang === "zh"
          ? `未收录的${missCount}个府县：${missNames}`
          : lang === "ko"
            ? `미수록 ${missCount}개 부현: ${missNames}`
            : `Not yet listed (${missCount}): ${missNames}`;
    }

    return {
      coveredCount: count,
      coveredCodes: Array.from(coveredSet).sort((a, b) => a - b),
      missingCount: missCount,
      missingCodes,
      remoteStatus,
      confirmedDate,
      openTitle: titleByLang[lang] || titleByLang.ja,
      sightseeingText: sightseeingByLang[lang] || sightseeingByLang.ja,
      statusNote,
      regionLines,
      scopedNotes,
      prepTitle,
      prepDesc
    };
  }

  // =========================================================================
  // 8. 観光スポット同梱オーバーレイ結合・路面電車判定・県インデックス部分取得判定
  // =========================================================================

  /**
   * 公開スポットJSONとアプリ同梱専用(ODPT基本ライセンス)オーバーレイを安全に結合する。
   * パターン添字(alights[i][0])のオフセット加算・featuredの重複排除・最寄り停留所の最短選択を行う。
   */
  // A stop name can cover opposite-side poles. Use the same 150 m limit
  // as a same-name transfer, so distant homonyms never acquire the badge.
  function nearestSpotPoles(spot, patterns, radius, excludedPoles) {
    const candidates = new Map();
    if (![spot.lat, spot.lng].every(Number.isFinite)) return [];
    let nearest;
    for (const [pi, i, name] of spot.alights || []) {
      const pattern = patterns?.[pi];
      const point = pattern?.s?.[i];
      if (!point || !name || point[1] !== name || !point[0] || excludedPoles?.has(point[0]) ||
          pattern.no_dropoff?.includes(i) || candidates.has(point[0])) continue;
      const [id, , lat, lng] = point;
      if (![lat, lng].every(Number.isFinite)) continue;
      const meters = calcDistanceMeters(spot.lat, spot.lng, lat, lng);
      if (meters > radius) continue;
      const candidate = {id, name, lat, lng, meters};
      candidates.set(id, candidate);
      if (!nearest || meters < nearest.meters || (meters === nearest.meters && id < nearest.id)) nearest = candidate;
    }
    if (!nearest) return [];
    return [nearest, ...Array.from(candidates.values()).filter(p => p !== nearest && p.name === nearest.name &&
      calcDistanceMeters(p.lat, p.lng, nearest.lat, nearest.lng) <= 150)];
  }

  function walkingAlightsByPattern(data, walks, excludedPoles) {
    const byPattern = new Map();
    const pointKey = (lat, lng) => Math.round(lat*100000) + "," + Math.round(lng*100000);
    for (const spot of data?.spots || []) {
      const distances = walks?.[pointKey(spot.lat, spot.lng)];
      if (!distances) continue;
      for (const [pi, i, name] of spot.alights || []) {
        const pattern = data.patterns[pi], stop = pattern?.s?.[i];
        if (!stop || stop[1] !== name || excludedPoles?.has(stop[0]) || pattern.no_dropoff?.includes(i)) continue;
        const meters = distances[pointKey(stop[2], stop[3])];
        if (!Number.isFinite(meters) || meters < 0 || meters > 1000) continue;
        if (!byPattern.has(pi)) byPattern.set(pi, []);
        byPattern.get(pi).push({spot, index:i, meters});
      }
    }
    return byPattern;
  }

  function forwardDirectionSpots(alights, board) {
    // Do not recommend going back to a sight whose closest stop on this
    // direction was passed before boarding, even if another stop is within 1 km.
    const closest = new Map();
    for (const alight of alights) {
      const prev = closest.get(alight.spot.id);
      if (!prev || alight.meters < prev.meters || (alight.meters === prev.meters && alight.index > prev.index)) {
        closest.set(alight.spot.id, alight);
      }
    }
    return [...closest.values()].filter(a => a.index > board).map(a => a.spot);
  }

  function popularDirectionSpots(candidates) {
    const unique = new Map(candidates.filter(spot => spot.pop_rank > 0 || spot.pop_views > 0).map(spot => [spot.id, spot]));
    return [...unique.values()].sort((a,b) =>
      (b.pop_views || 0) - (a.pop_views || 0) || (a.pop_rank || Infinity) - (b.pop_rank || Infinity) ||
      a.id.localeCompare(b.id)).slice(0,5);
  }

  function mergeSpotBundledOverlay(publicData, overlayData) {
    if (!publicData || !Array.isArray(publicData.spots)) return publicData || null;
    if (!overlayData || typeof overlayData !== "object") return publicData;
    const overlayPatterns = Array.isArray(overlayData.patterns) ? overlayData.patterns : [];
    const spotOverlays = overlayData.spot_overlays && typeof overlayData.spot_overlays === "object"
      ? overlayData.spot_overlays
      : {};
    if (overlayPatterns.length === 0 && Object.keys(spotOverlays).length === 0) return publicData;

    const basePatterns = Array.isArray(publicData.patterns) ? publicData.patterns : [];
    const patOffset = basePatterns.length;
    const mergedPatterns = basePatterns.concat(overlayPatterns);

    const mergedSpots = publicData.spots.map((sp) => {
      const ov = spotOverlays[sp.id];
      if (!ov) return sp;
      const baseAlights = Array.isArray(sp.alights) ? sp.alights : [];
      const ovAlights = Array.isArray(ov.alights)
        ? ov.alights
            .filter((a) => Array.isArray(a) && Number.isInteger(a[0]) && a[0] >= 0 && a[0] < overlayPatterns.length)
            .map((a) => [a[0] + patOffset, a[1], a[2], a[3]])
        : [];
      const baseFeatured = Array.isArray(sp.featured) ? sp.featured : [];
      const ovFeatured = Array.isArray(ov.featured) ? ov.featured : [];
      const seenFeat = new Set(
        baseFeatured.map((f) => `${f.op || ""}:${f.rid || ""}:${f.r || ""}:${f.from_id || ""}:${f.route_id || ""}`)
      );
      const mergedFeatured = baseFeatured.slice();
      for (const f of ovFeatured) {
        if (!f || !f.from_id) continue;
        const key = `${f.op || ""}:${f.rid || ""}:${f.r || ""}:${f.from_id || ""}:${f.route_id || ""}`;
        if (!seenFeat.has(key)) {
          seenFeat.add(key);
          mergedFeatured.push(f);
        }
      }
      let nearestStop = sp.nearest_stop || "";
      let nearestWalk = Number(sp.nearest_walk || 0);
      if (ov.nearest_stop && (!nearestStop || (Number(ov.nearest_walk || 0) > 0 && (nearestWalk === 0 || Number(ov.nearest_walk) < nearestWalk)))) {
        nearestStop = ov.nearest_stop;
        nearestWalk = Number(ov.nearest_walk || 0);
      }
      return Object.assign({}, sp, {
        nearest_stop: nearestStop,
        nearest_walk: nearestWalk,
        alights: baseAlights.concat(ovAlights),
        featured: mergedFeatured.slice(0, 12)
      });
    });

    return Object.assign({}, publicData, {
      spots: mergedSpots,
      patterns: mergedPatterns
    });
  }

  // 路面電車フィードのプレフィックス一覧
  // 注意: nat_p39_477_ はとさでん交通の空港連絡バス（路線バス）であり路面電車ではないため含めない。
  // 正しいとさでん路面電車は nat_p39_478_。
  const TRAM_FEED_PREFIXES = [
    "nat_p16_145_",
    "nat_p16_152_",
    "nat_p33_901_",
    "nat_p39_478_",
    "nat_p43_527_",
    "odpt_toei-toden_",
    "odpt_hakodate-tram_"
  ];

  function isTramPoleOrRoute(obj, route) {
    if (!obj && !route) return false;
    if (obj && (obj.vt === "tram" || obj.vehicle_type === "tram")) return true;
    if (route && route.vehicle_type === "tram") return true;
    const pid = String((obj && obj.pole_id) || "");
    const rid = String((obj && obj.id) || (route && route.route_id) || "");
    if (TRAM_FEED_PREFIXES.some((p) => pid.startsWith(p) || rid.startsWith(p))) return true;
    const hay = `${(obj && obj.operator_name) || ""} ${(obj && obj.op_name) || ""} ${(route && route.route_name) || ""}`;
    if (/バス|bus/i.test(hay)) return false;
    return /市内電車|市内軌道線|路面電車|熊本市電|とさでん路面電車|万葉線|富山港線|東京さくらトラム|都電荒川線|函館市電/.test(hay);
  }

  /**
   * 県別インデックス読み込み結果が「完全取得」か「一部のみ取得（公開分欠落・ローカルフォールバック）」かを判定する。
   * - 公開データと同梱ODPTが併存する県（例: 北海道）で公開分の取得に失敗し同梱分だけ成功した場合は partial=true。
   * - 同梱ODPTのみで完結する県（例: 京都・山口・愛媛）でリモートmanifest確認済み (isRemoteListed=false) の場合は partial=false。
   */
  function evaluatePrefIndexLoadState(params) {
    const p = params || {};
    const isBundledPref = Boolean(p.isBundledPref);
    const preferRemoteBundledData = Boolean(p.preferRemoteBundledData);
    const isRemoteListed = Boolean(p.isRemoteListed);
    const manifestSource = p.manifestSource || "none";
    const hasRemoteBase = Boolean(p.hasRemoteBase);
    const hasLocalBase = Boolean(p.hasLocalBase);
    const hasPackedOdpt = Boolean(p.hasPackedOdpt);

    const remoteExpected = isRemoteListed || (!hasPackedOdpt) || (manifestSource !== "remote" && !isBundledPref);
    const remoteMissing = Boolean(remoteExpected && !hasRemoteBase);
    const fromBundle = Boolean(!hasRemoteBase && hasLocalBase);
    const isPartialBundle = Boolean(fromBundle && (preferRemoteBundledData || !isBundledPref || manifestSource !== "remote"));
    const isPartial = Boolean(remoteMissing || isPartialBundle);
    return {
      hasAnyData: Boolean(hasRemoteBase || hasLocalBase || hasPackedOdpt),
      fromBundle,
      remoteExpected,
      remoteMissing,
      isPartial
    };
  }

  // trips[tripId] = [serviceId, [stopSequence, departure, legIndex, ...arrivals], ...].
  const tripsByDeparture = new WeakMap();
  const communityBoardings = new WeakMap();
  function communityCallsAt(onward, variant, departure) {
    let byVariant = communityBoardings.get(onward);
    if (!byVariant) {
      byVariant = onward.variants.map(() => new Map());
      for (const [tripId, [service, ...calls]] of Object.entries(onward.trips)) {
        for (const call of calls) {
          const times = byVariant[call.at(-1)];
          if (!times.has(call[1])) times.set(call[1], []);
          times.get(call[1]).push({tripId, service, call, turnback:onward.turnbacks?.[tripId]});
        }
      }
      communityBoardings.set(onward, byVariant);
    }
    return byVariant[variant]?.get(departure) || [];
  }

  function matchBoardingCall(pole, route, departure, activeServices) {
    if (!pole.onward || !activeServices?.length) return null;
    if (pole.onward.variants) {
      const variant = pole.onward.variants.findIndex(([id, dest]) =>
        id === route.gtfs_route_id && dest === route.destination_stop_name);
      const candidates = communityCallsAt(pole.onward, variant, departure)
        .filter(candidate => activeServices.includes(candidate.service));
      return candidates.length === 1 ? candidates[0] : null;
    }
    if (!route.trip_map) return null;
    let match = null;
    if (!tripsByDeparture.has(route)) {
      const byTime = new Map();
      for (const [id, time] of Object.entries(route.trip_map)) {
        if (!byTime.has(time)) byTime.set(time, []);
        byTime.get(time).push(id);
      }
      tripsByDeparture.set(route, byTime);
    }
    for (const tripId of tripsByDeparture.get(route).get(departure) || []) {
      const record = pole.onward.trips[tripId];
      if (!record || !activeServices.includes(record[0])) continue;
      for (const call of record.slice(1)) {
        if (call[1] !== departure) continue;
        if (match) return null;
        match = {tripId, service:record[0], call, turnback:pole.onward.turnbacks?.[tripId]};
      }
    }
    return match;
  }

  // Old public shards lack onward calls. Borrow them only for an identical timetable.
  function sameLegacyTimetable(pole, bundled) {
    if (!bundled?.onward || !pole?.svc_cal || pole.pole_id !== bundled.pole_id ||
        !Array.isArray(pole.routes) || pole.routes.length !== bundled.routes.length) return false;
    if (pole.operator_type === "community" && (pole.feed_source_id !== bundled.feed_source_id ||
        pole.feed_version !== bundled.feed_version || pole.operator_name !== bundled.operator_name)) return false;
    return JSON.stringify(pole.svc_cal) === JSON.stringify(bundled.svc_cal) &&
      JSON.stringify(pole.routes) === JSON.stringify(bundled.routes);
  }

  async function followTripCalls(pole, match, loadPole, destination) {
    const stops = [];
    const version = pole.onward.version;
    let call = match.call;
    while (call) {
      const leg = pole.onward.legs[call[2]];
      if (!leg?.length) break;
      let sequence = call[0];
      for (const [i, [seq, poleId, stopName, terminal]] of leg.entries()) {
        if (seq <= sequence) return {stops, partial:true};
        sequence = seq;
        const stop = {poleId, stopName, timeStr:call[3+i], isDest:Boolean(terminal)};
        if (match.turnback?.[0] === seq && destination === match.turnback[1]) {
          stop.turnsTo = match.turnback[2];
          stop.isDest = true;
        }
        stops.push(stop);
        if (stop.isDest) return {stops, partial:false};
      }
      const continuation = candidate => {
        if (!candidate?.onward || candidate.onward.version !== version) return null;
        const record = candidate.onward.trips[match.tripId];
        return record?.[0] === match.service && record.slice(1).find(c => c[0] === sequence);
      };
      try {
        pole = await loadPole(stops[stops.length-1].poleId, continuation);
      } catch (_) {
        return {stops, partial:true};
      }
      call = continuation(pole);
    }
    return {stops, partial:true};
  }

  function destinationName(value, stopNames) {
    const raw = String(value || "").trim();
    if (stopNames?.has(raw) || /(?:銀行|急行|運行|直行|徐行|旅行|発行|通行|並行|代行|先行)$/.test(raw)) return raw;
    return raw.replace(/行き?$/, "").trimEnd() || raw;
  }

  function otherLinesAtPole(pole, selected) {
    if (!selected || !Array.isArray(pole?.routes)) return [];
    const normalize = value => String(value || "").normalize("NFKC").toLowerCase().replace(/\s+/g, "");
    const destination = r => normalize(r.destination_stop_name).replace(/\([^()]*経由\)/g, "").replace(/行き?$|ゆき$/, "");
    const line = normalize(selected.route_name);
    const dest = destination(selected);
    if (!dest) return [];
    return pole.routes.filter(r => {
      if (!r || r === selected) return false;
      const otherLine = normalize(r.route_name);
      const otherDest = destination(r);
      if (!otherDest || otherDest === dest) return false;
      // route_id は同一系統でも乗り場・行き先ごとに異なるため、系統判定には使わない。
      const comparableIds = Boolean(selected.gtfs_route_id && r.gtfs_route_id);
      if (comparableIds && r.gtfs_route_id === selected.gtfs_route_id) return false;
      return (line && otherLine) ? line !== otherLine : comparableIds;
    });
  }

  function upcomingDepartures(candidates, nowSec) {
    return candidates.filter(item => !item.noLongerUpcoming && !item.isPassedLive && (item.isLiveTrip || item.awaitingReport || item.estSec >= nowSec))
      .sort((a,b) => a.estSec-b.estSec || a.schedSec-b.schedSec);
  }

  function departureKey(poleId, routeId, date, time, tripId = "") {
    return JSON.stringify([poleId, routeId, date, time, tripId]);
  }

  function bookingLabelKey(code) {
    return code === 2 ? "bookingShortPhone" : code === 3 ? "bookingShortDriver" : "";
  }

  return {
    destinationName, otherLinesAtPole, sameLegacyTimetable, matchBoardingCall, followTripCalls, upcomingDepartures, departureKey, bookingLabelKey,
    SUPPORTED_LANGS,
    normalizeLanguageTag,
    resolveAppLanguage,
    validateLocationSample,
    calcDistanceMeters,
    calcBearingDeg,
    decodeGtfsRtFeed,
    stripPoleIdPrefix,
    getJstPartsFromEpochMs,
    parseSchedToSec,
    updateMotionHistory,
    evaluateLiveTripsForRoute,
    buildPolylineMetrics,
    snapPointToPolyline,
    interpolateAlongPolyline,
    vehicleMapObservation,
    selectVehiclesForSingleRoute,
    isServiceActiveOnYmd, holidayStatus, routeCalendarProfile, calendarLabel, scheduledTimesForBoard,
    evaluateRouteValidityOnDate,
    mergeDeliveryManifests,
    buildDynamicAreasCoverage,
    TRAM_FEED_PREFIXES,
    isTramPoleOrRoute,
    nearestSpotPoles, walkingAlightsByPattern, forwardDirectionSpots, popularDirectionSpots, mergeSpotBundledOverlay,
    evaluatePrefIndexLoadState
  };
});
