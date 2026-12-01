#!/usr/bin/env python3
"""公開GTFSからなくなった乗り場に依存する観光経路を取り下げる。"""

import argparse
import json
from pathlib import Path


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def pole_ids(index_path: Path) -> set[str]:
    if not index_path.is_file():
        return set()
    return {entry["pole_id"] for entry in read_json(index_path)["poles"]}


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
            spot["alights"] = [[new_indices[alight[0]], *alight[1:]]
                               for alight in spot["alights"] if alight[0] not in removed_patterns]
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


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--published-data-dir", required=True, type=Path)
    parser.add_argument("--new-index-dir", required=True, type=Path)
    args = parser.parse_args()

    for path in sorted((args.published_data_dir / "spots").glob("pref_*.json")):
        removed = pole_ids(args.published_data_dir / "index" / path.name) - pole_ids(args.new_index_dir / path.name)
        if not removed:
            continue
        data = read_json(path)
        patterns, featured = reconcile_spots(data, removed)
        if patterns or featured:
            pending_path = path.with_suffix(".json.tmp")
            pending_path.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
            pending_path.replace(path)
            print(f"{path.name}: 公開乗り場消失により観光経路{patterns}件、おすすめ乗車案内{featured}件を取り下げ")


if __name__ == "__main__":
    main()
