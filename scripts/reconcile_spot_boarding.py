#!/usr/bin/env python3
"""公開GTFSの改正で消失した乗り場の観光経路を新しい便から再構築する。"""

import argparse
import hashlib
import math
import re
from collections import defaultdict
from spot_gtfs_patterns import extract_gtfs_patterns_from_zip
import json
from pathlib import Path


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def pole_ids(index_path: Path, *, exclude_expired: bool = False) -> set[str]:
    if not index_path.is_file():
        return set()
    return {entry["pole_id"] for entry in read_json(index_path)["poles"]
            if not (exclude_expired and entry.get("feed_expired"))}


def matches_featured(pattern: dict, featured: dict) -> bool:
    for key in ("rid", "r"):
        if featured.get(key) and pattern.get(key) and pattern[key] != featured[key]:
            return False
    boarding = featured.get("from_id")
    route = featured.get("route_id")
    destination = str(featured.get("to_name") or "").strip()
    stops = pattern["s"]
    for index, stop in enumerate(stops):
        if stop[0] == boarding and (not route or not stop[4] or stop[4] == route):
            return any(not destination or str(next_stop[1]).strip() == destination
                       for next_stop in stops[index + 1:])
    return False


def reconcile_spots(data: dict, removed_poles: set[str]) -> tuple[int, int]:
    retained = []
    removed_patterns = {}
    new_indices = {}
    for index, pattern in enumerate(data["patterns"]):
        if any(stop[0] in removed_poles for stop in pattern["s"]):
            removed_patterns[index] = pattern
            continue
        new_indices[index] = len(retained)
        retained.append(pattern)
    if removed_patterns:
        data["patterns"] = retained

    removed_featured = 0
    for spot in data["spots"]:
        if removed_patterns:
            current_alights = spot["alights"]
            spot["alights"] = [[new_indices[alight[0]], *alight[1:]]
                               for alight in current_alights if alight[0] not in removed_patterns]
            if len(spot["alights"]) != len(current_alights):
                nearest = min(spot["alights"], key=lambda alight: alight[3], default=None)
                spot["nearest_stop"], spot["nearest_walk"] = (nearest[2], nearest[3]) if nearest else ("", 0)
        features = spot.get("featured", [])
        kept = []
        for feature in features:
            from_removed_pole = feature.get("from_id") in removed_poles
            loses_pattern = any(matches_featured(p, feature) for p in removed_patterns.values())
            if from_removed_pole or (loses_pattern and not any(matches_featured(p, feature) for p in retained)):
                removed_featured += 1
                continue
            kept.append(feature)
        if kept != features:
            spot["featured"] = kept
    return len(removed_patterns), removed_featured


def source_archives(raw_dir, pref):
    from extra_feeds_registry import EXTRA_PUBLIC_FEEDS
    sources = {f"nat_{p.name[:8]}": p for p in raw_dir.glob(f"p{pref:02}_???_*.zip")}
    if pref == 13:
        sources[""] = raw_dir / "ToeiBus-GTFS.zip"
    versions = read_json(raw_dir / "state.json")["extra_feed_versions"]
    for feed in EXTRA_PUBLIC_FEEDS:
        if feed["pref"] != pref or feed["id"] not in versions:
            continue
        fid = feed["id"]
        digest = versions[fid].split(":")[0]
        for path in (raw_dir / "extra_public").glob(f"extra_{fid}*.zip"):
            if hashlib.sha256(path.read_bytes()).hexdigest().startswith(digest):
                sources[feed["pole_prefix"]] = path
                break
    return sources


def refresh_source(data, archive, prefix, boards, belongs):
    """Replace this feed's connections to previously served alights with actual new trips."""
    previous = data["patterns"]
    indices = {i for i, pat in enumerate(previous) if belongs(pat["s"][0][0])}
    if not indices:
        return
    wanted = defaultdict(list)
    old_features = {}
    kept_indices = {}
    retained = []
    for i, pat in enumerate(previous):
        if i not in indices:
            kept_indices[i] = len(retained)
            retained.append(pat)
    for spot in data["spots"]:
        names = set()
        for i, j, name, _ in spot["alights"]:
            if i in indices:
                names.add(name)
        for name in names:
            wanted[name].append(spot)
        spot["alights"] = [[kept_indices[i], *rest] for i, *rest in spot["alights"] if i not in indices]
        old_features[spot["id"]] = [f for f in spot.get("featured", []) if belongs(f["from_id"])]
        spot["featured"] = [f for f in spot.get("featured", []) if not belongs(f["from_id"])]
    data["patterns"] = retained
    op = previous[min(indices)]["op"]
    _, routes = extract_gtfs_patterns_from_zip(archive, prefix, op)
    if not routes:
        raise ValueError(f"Empty GTFS patterns: {archive.name}")
    candidates = defaultdict(list)
    for pat in routes:
        rows, alights, blocked = [], [], []
        origin = None
        for j, (pid, name, lat, lng, pickup, drop, head) in enumerate(pat["s"]):
            if not drop:
                blocked.append(j)
            if origin and drop:
                for spot in wanted.get(name, []):
                    metres = distance_metres(spot["lat"], spot["lng"], lat, lng)
                    if metres <= data["alight_radius_m"]:
                        alights.append((spot, j, name, max(1, math.ceil(metres / 80)), origin))
            pole = boards.get(pid, {})
            routes_here = [r for r in pole.get("routes", []) if r["gtfs_route_id"] == pat["rid"]
                           and r["destination_stop_name"] == head and r["route_name"] == pat["r"]]
            rid = routes_here[0]["route_id"] if pickup and j+1 < len(pat["s"]) and len(routes_here) == 1 else ""
            rows.append([pid, name, lat, lng, rid])
            if rid and origin is None:
                origin = rows[-1]
        if alights:
            i = len(retained)
            retained.append({**pat, "s": rows, "no_dropoff": blocked})
            for spot, j, name, walk, board in alights:
                spot["alights"].append([i, j, name, walk])
                candidates[spot["id"]].append(dict(rid=pat["rid"], r=pat["r"], op=op,
                    from_id=board[0], from_name=board[1], route_id=board[4], to_name=name, walk=walk))
    by_route = defaultdict(list)
    for pat in retained[len(kept_indices):]:
        by_route[pat["rid"]].append(pat)
    for spot in data["spots"]:
        if not candidates[spot["id"]] and not old_features[spot["id"]]:
            continue
        spot["alights"].sort(key=lambda a: a[3])
        old = {(f["from_name"], f["to_name"], f["r"]) for f in old_features[spot["id"]]}
        for f in old_features[spot["id"]]:
            if any(any(pt[0] == f["from_id"] and pt[4] == f["route_id"] and
                       any(stop[1] == f["to_name"] and k not in p["no_dropoff"]
                           for k, stop in enumerate(p["s"][j+1:], j+1))
                       for j, pt in enumerate(p["s"])) for p in by_route[f["rid"]]):
                spot["featured"].append(f)
        options = sorted(candidates[spot["id"]], key=lambda f: (
            (f["from_name"], f["to_name"], f["r"]) not in old, f["walk"]))
        for f in options:
            if len(spot["featured"]) >= 8:
                break
            if f not in spot["featured"]:
                spot["featured"].append(f)
        first = next(iter(spot["alights"]), None)
        spot["nearest_stop"], spot["nearest_walk"] = (first[2], first[3]) if first else ("", 0)


def distance_metres(lat1, lon1, lat2, lon2):
    lat1, lat2 = map(math.radians, (lat1, lat2))
    h = math.sin((lat2-lat1)/2)**2 + math.cos(lat1)*math.cos(lat2)*math.sin(math.radians(lon2-lon1)/2)**2
    return 12742000 * math.asin(math.sqrt(h))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--published-data-dir", required=True, type=Path)
    parser.add_argument("--new-index-dir", required=True, type=Path)
    parser.add_argument("--raw-dir", required=True, type=Path)
    args = parser.parse_args()

    for path in sorted((args.published_data_dir / "spots").glob("pref_*.json")):
        removed = pole_ids(args.published_data_dir / "index" / path.name) - pole_ids(args.new_index_dir / path.name, exclude_expired=True)
        if not removed:
            continue
        data = read_json(path)
        affected = {pt[0] for pat in data["patterns"] for pt in pat["s"] if pt[0] in removed}
        if not affected and not any(f["from_id"] in removed for sp in data["spots"] for f in sp.get("featured", [])):
            continue
        pref = data["pref"]
        archives = source_archives(args.raw_dir, pref)
        def matches(pid, prefix):
            return pid.startswith(prefix) if prefix else bool(re.fullmatch(r"\d+-\d+", pid))
        affected.update(f["from_id"] for sp in data["spots"] for f in sp.get("featured", []) if f["from_id"] in removed)
        rebuilt = [prefix for prefix in archives if any(matches(pid, prefix) for pid in affected)]
        if rebuilt:
            boards = {}
            for shard in (args.new_index_dir.parent / "timetables" / path.stem).glob("*.json"):
                boards.update(read_json(shard))
            for prefix in rebuilt:
                refresh_source(data, archives[prefix], prefix, boards, lambda pid: matches(pid, prefix))
        unresolved = {pid for pid in removed if not any(matches(pid, prefix) for prefix in rebuilt)}
        patterns, featured = reconcile_spots(data, unresolved)
        if rebuilt or patterns or featured:
            pending_path = path.with_suffix(".json.tmp")
            pending_path.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
            pending_path.replace(path)
            print(f"{path.name}: GTFS再照合 {rebuilt}; 残りの消失経路{patterns}件、おすすめ乗車案内{featured}件を取り下げ")


if __name__ == "__main__":
    main()
