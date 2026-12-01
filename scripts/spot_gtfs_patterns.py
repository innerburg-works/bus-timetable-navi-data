"""Build directional sightseeing patterns from public GTFS trip calls."""
import csv
import io
import zipfile
from collections import defaultdict
from pathlib import Path
from typing import Dict, List, Tuple

from toei_trip_calls import find_turnback


def extract_gtfs_patterns_from_zip(zip_path: Path, pole_prefix: str, op_short: str) -> Tuple[Dict[str, Dict], List[Dict]]:
    """1つのGTFS ZIPから停留所マップと代表パターン配列を抽出"""
    stop_meta: Dict[str, Dict] = {}
    patterns: List[Dict] = []
    try:
        with zipfile.ZipFile(zip_path, "r") as zf:
            names = set(zf.namelist())
            if not {"stops.txt", "routes.txt", "trips.txt", "stop_times.txt"}.issubset(names):
                return stop_meta, patterns
            stops_rows = list(csv.DictReader(io.StringIO(zf.read("stops.txt").decode("utf-8-sig", errors="replace"))))
            routes_rows = list(csv.DictReader(io.StringIO(zf.read("routes.txt").decode("utf-8-sig", errors="replace"))))
            trips_rows = list(csv.DictReader(io.StringIO(zf.read("trips.txt").decode("utf-8-sig", errors="replace"))))
            st_rows = list(csv.DictReader(io.StringIO(zf.read("stop_times.txt").decode("utf-8-sig", errors="replace"))))
    except Exception:
        return stop_meta, patterns

    for s in stops_rows:
        try:
            sid = pole_prefix + s["stop_id"].strip()
            stop_meta[sid] = {
                "name": s["stop_name"].strip(),
                "lat": float(s["stop_lat"]),
                "lng": float(s["stop_lon"]),
            }
        except (KeyError, ValueError):
            pass

    route_name_by_id = {
        r["route_id"].strip(): (r.get("route_short_name") or r.get("route_long_name") or r["route_id"]).strip()
        for r in routes_rows
        if r.get("route_id") and (r.get("route_type") or "3").strip() != "4"
    }
    trip_info = {
        t["trip_id"].strip(): (
            t["route_id"].strip(),
            (t.get("direction_id") or "0").strip(),
            (t.get("trip_headsign") or "").strip(),
        )
        for t in trips_rows
        if t.get("trip_id") and t.get("route_id") and t["route_id"].strip() in route_name_by_id
    }
    trip_stops: Dict[str, List[Tuple[int, str, bool, bool, str]]] = defaultdict(list)
    for st in st_rows:
        tid = (st.get("trip_id") or "").strip()
        if tid in trip_info:
            try:
                can_pickup = (st.get("pickup_type") or "0").strip() != "1"
                can_dropoff = (st.get("drop_off_type") or "0").strip() != "1"
                stop_hs = (st.get("stop_headsign") or "").strip()
                trip_stops[tid].append((int(st["stop_sequence"]), pole_prefix + st["stop_id"].strip(), can_pickup, can_dropoff, stop_hs))
            except (KeyError, ValueError):
                pass

    best_pattern: Dict[Tuple[str, str, str], List[Tuple[str, bool, bool, str]]] = {}
    for tid, seq_list in trip_stops.items():
        key = trip_info[tid]
        ordered = [(sid, cp, cd, shs) for _, sid, cp, cd, shs in sorted(seq_list)]
        if key not in best_pattern or len(ordered) > len(best_pattern[key]):
            best_pattern[key] = ordered

    for (rid, did, headsign), ordered_sids in best_pattern.items():
        rname = route_name_by_id.get(rid, rid)
        last_stop_name = stop_meta.get(ordered_sids[-1][0], {}).get("name", "") if ordered_sids else ""
        dest_fallback = headsign or last_stop_name
        pts = []
        for sid, cp, cd, shs in ordered_sids:
            sm = stop_meta.get(sid)
            if not sm:
                continue
            pts.append([sid, sm["name"], round(sm["lat"], 5), round(sm["lng"], 5), 1 if cp else 0, 1 if cd else 0, shs or dest_fallback])
        if len(pts) < 2:
            continue
        # 折返しが確認できる場合、往路の乗車から復路の停留所までを直通扱いしない。
        calls = [{"stop_id": pt[0], "stop_sequence": i, "stop_headsign": pt[6],
                  "drop_off_type": "0" if pt[5] else "1"} for i, pt in enumerate(pts)]
        turn = find_turnback(calls, dest_fallback, {pt[0]: pt[1] for pt in pts})
        sections = [(dest_fallback, pts)] if not turn else [
            (turn[1], pts[:turn[0] + 1]), (turn[2], pts[turn[0]:])
        ]
        for destination, section in sections:
            patterns.append({"rid": rid, "r": rname, "h": destination, "op": op_short, "s": section})

    return stop_meta, patterns


