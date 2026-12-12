#!/usr/bin/env python3
"""公開用の時刻表シャードに公式告知に基づく暫定パッチを適用する。"""

import argparse
import json
from datetime import date
from pathlib import Path
from unicodedata import normalize


def write_shard(path: Path, shard: dict) -> bool:
    payload = json.dumps(shard, ensure_ascii=False, separators=(",", ":"))
    if payload == path.read_text(encoding="utf-8"):
        return False
    pending_path = path.with_suffix(".json.tmp")
    pending_path.write_text(payload, encoding="utf-8")
    pending_path.replace(path)
    return True


def apply_patch(data_dir: Path, patch: dict) -> bool:
    # バケット数が変わった場合も、生成されたインデックスから対象を特定する。
    pref = f"pref_{patch['pref']:02d}"
    index_path = data_dir / "index" / f"{pref}.json"
    index = json.loads(index_path.read_text(encoding="utf-8"))
    pole_id = patch["pole_id"]
    meta = next((entry for entry in index["poles"] if entry["pole_id"] == pole_id), None)
    if meta is None:
        print(f"[SKIP] 停留所が現行GTFSにありません: {pole_id}")
        return False

    shard_path = data_dir / "timetables" / pref / f"{meta['b']}.json"
    shard = json.loads(shard_path.read_text(encoding="utf-8"))
    pole = shard[pole_id]
    route_id = patch["route_id"]
    route = next((entry for entry in pole["routes"] if entry["route_id"] == route_id), None)
    if route is None or route.get("destination_stop_name") != patch["destination"]:
        print(f"[SKIP] 行先に一致する系統が現行GTFSにありません: {pole_id}/{route_id}")
        return False

    day = patch["day"]
    times = route["timetable"][day]
    before, after = patch["before"], patch["after"]
    if route.get("timetable_patch") is None and (not times or times[0] != before):
        print(f"[SKIP] 暫定変更の前提と異なるため現行GTFSを使用: {pole_id}/{route_id}")
        return False
    if not times or times[0] not in (before, after):
        raise ValueError(f"暫定変更済み時刻表の始発が不一致: {pole_id}/{route_id}")

    metadata = {"day": day, "before": before, "after": after}
    if before == times[0]:
        route["timetable"][day] = sorted(set([after, *times[1:]]))
    route.update(
        revision_pending=True,
        revised_date=patch["revised_date"],
        revised_url=patch["revised_url"],
        timetable_patch=metadata,
    )
    if not write_shard(shard_path, shard):
        return False
    print(f"[PATCH] {pole_id}/{route_id}: {before} -> {after} ({patch['revised_date']})")
    return True


def service_runs(cal: dict, day: str, weekday: int) -> bool:
    return day not in cal.get("r", []) and (
        day in cal.get("a", [])
        or cal.get("s", "") <= day <= cal.get("e", "99999999")
        and cal.get("d", "0000000")[weekday] == "1"
    )


def remove_departures(pole: dict, route: dict, day: str, weekday: int, window: list[str] | None) -> int:
    count = 0
    calendars = pole["svc_cal"]
    services = route["svc_times"]
    for sid, times in list(services.items()):
        source = calendars[sid]
        if not service_runs(source, day, weekday):
            continue
        kept = [value for value in times if not window[0] <= value <= window[1]] if window else []
        if times == kept:
            continue
        # A service ID can be shared by several routes at this pole.
        # Give this route its own calendar before removing the date.
        base_sid = f"patch:{day}:{route['route_id']}:{sid}"
        calendars[base_sid] = {**source, "r": sorted({*source.get("r", []), day}), "source_sid": source.get("source_sid", sid)}
        services[base_sid] = services.pop(sid)
        if kept:
            keep_sid = base_sid + ":remaining"
            calendars[keep_sid] = {"d": "0000000", "a": [day], "source_sid": source.get("source_sid", sid)}
            services[keep_sid] = kept
        count += len(times) - len(kept)
    return count


def apply_service_alert(data_dir: Path, patch: dict) -> None:
    pref = f"pref_{patch['pref']:02d}"
    folder = data_dir / "timetables" / pref
    if not folder.is_dir():
        return
    alert_day = date.fromisoformat(patch["date"])
    day = alert_day.strftime("%Y%m%d")
    affected = {code: group for group in patch["routes"] for code in group["route_codes"]}
    matched = removed = 0
    for path in sorted(folder.glob("*.json")):
        shard = json.loads(path.read_text(encoding="utf-8"))
        changed = False
        for pole in shard.values():
            if pole.get("operator_short") != patch["operator_short"]:
                continue
            for route in pole["routes"]:
                group = affected.get(normalize("NFKC", route["route_name"]).strip())
                if group is None:
                    continue
                loop_origin = group.get("exclude_loop_at")
                if loop_origin and route.get("origin_stop_name") == loop_origin and (
                    route.get("destination_stop_name") in group["unaffected_destinations"]
                ):
                    continue
                matched += 1
                closed = "closed_stops" not in group or pole["stop_name"] in group["closed_stops"]
                alert = {"date": patch["date"], "notice_url": patch["notice_url"],
                         "kind": "cancelled" if "closed_stops" not in group else "changed"}
                changed |= route.get("service_alert") != alert
                route["service_alert"] = alert
                if closed and route.get("svc_times"):
                    count = remove_departures(pole, route, day, alert_day.weekday(),
                                              patch["window"] if "closed_stops" in group else None)
                    changed |= bool(count)
                    removed += count
        if changed:
            write_shard(path, shard)
    if not matched:
        raise ValueError(f"No routes match the service alert for {pref} on {alert_day}")
    print(f"[PATCH] {pref} {alert_day}: {matched} route entries, {removed} departures removed")


def apply_service_dates(data_dir: Path, patch: dict) -> None:
    """Apply official changes to one route code or a specified boarding pole."""
    pref = f"pref_{patch['pref']:02d}"
    index = json.loads((data_dir / "index" / f"{pref}.json").read_text(encoding="utf-8"))
    pole_id = patch.get("pole_id")
    gtfs_id = patch.get("gtfs_route_id")
    buckets = {entry["b"] for entry in index["poles"]
               if entry.get("op_short") == patch["operator_short"]
               and (pole_id is None or entry["pole_id"] == pole_id)
               and (gtfs_id is None or gtfs_id in entry.get("rids", []))}
    matched = 0
    for bucket in sorted(buckets):
        path = data_dir / "timetables" / pref / f"{bucket}.json"
        shard = json.loads(path.read_text(encoding="utf-8"))
        changed = False
        for pole in shard.values():
            if pole.get("operator_short") != patch["operator_short"] or (pole_id and pole["pole_id"] != pole_id):
                continue
            for route in pole["routes"]:
                if patch.get("route_code") and normalize("NFKC", route["route_name"]).strip() != patch["route_code"]:
                    continue
                matched += 1
                alert = patch["alert"]
                changed |= route.get("service_alert") != alert
                route["service_alert"] = alert
                reference = patch.get("weekday_reference")
                for iso in patch.get("days", []):
                    target = date.fromisoformat(iso)
                    ymd = target.strftime("%Y%m%d")
                    services = route.get("svc_times")
                    if not services:
                        continue
                    if reference and iso in reference["days"]:
                        ref = date.fromisoformat(reference["date"])
                        ref_ymd = ref.strftime("%Y%m%d")
                        calendar = pole["svc_cal"]
                        expected = {sid: times for sid, times in services.items()
                                    if service_runs(calendar[sid], ref_ymd, ref.weekday())}
                        if not expected:
                            continue
                        active = {time for sid, times in services.items()
                                  if service_runs(calendar[sid], ymd, target.weekday()) for time in times}
                        if active == {time for times in expected.values() for time in times}:
                            continue
                        remove_departures(pole, route, ymd, target.weekday(), None)
                        for sid, times in expected.items():
                            override = f"patch:{ymd}:{route['route_id']}:{sid}:reference"
                            calendar[override] = {"d": "0000000", "a": [ymd],
                                                  "source_sid": calendar[sid].get("source_sid", sid)}
                            services[override] = times
                        changed = True
                    else:
                        changed |= bool(remove_departures(pole, route, ymd, target.weekday(), patch.get("window")))
        if changed:
            write_shard(path, shard)
    if not matched:
        raise ValueError(f"No routes match the service date patch: {pref}/{pole_id or patch.get('route_code')}")
    print(f"[PATCH] {pref}/{pole_id or patch.get('route_code')}: {matched} route entries")


def apply_successor_link(data_dir: Path, patch: dict) -> None:
    folder = data_dir / "timetables" / f"pref_{patch['pref']:02d}"
    matched = 0
    for path in sorted(folder.glob("*.json")):
        shard = json.loads(path.read_text(encoding="utf-8"))
        changed = False
        for pole in shard.values():
            if pole.get("operator_name") != patch["operator_name"]:
                continue
            for route in pole["routes"]:
                ends = [pole["svc_cal"][sid].get("e", "") for sid in route.get("svc_times", {})]
                end = pole.get("feed_valid_to") or (max(ends) if ends and all(ends) else "")
                if not end or end.replace("-", "") >= patch["date"].replace("-", ""):
                    continue
                alert = {"date": patch["date"], "notice_url": patch["notice_url"], "kind": "successor"}
                if route.get("service_alert") != alert or route.get("timetable_url") != patch["notice_url"]:
                    route.update(service_alert=alert, timetable_url=patch["notice_url"])
                    changed = True
                    matched += 1
        if changed:
            write_shard(path, shard)
    print(f"[PATCH] {patch['operator_name']}: {matched} official successor links added")


def main() -> None:
    site = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=site / "data")
    parser.add_argument("--patches", type=Path, default=site / "scripts" / "timetable_patches.json")
    args = parser.parse_args()
    patches = json.loads(args.patches.read_text(encoding="utf-8"))
    for patch in patches:
        kind = patch.get("kind", "first_departure")
        if kind == "service_alert":
            apply_service_alert(args.data_dir, patch)
        elif kind == "service_dates":
            apply_service_dates(args.data_dir, patch)
        elif kind == "successor_link":
            apply_successor_link(args.data_dir, patch)
        elif kind == "first_departure":
            apply_patch(args.data_dir, patch)
        else:
            raise ValueError(f"Unknown timetable patch: {kind}")


if __name__ == "__main__":
    main()
