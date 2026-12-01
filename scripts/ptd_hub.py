"""Authenticated PTD-HS static GTFS acquisition. Credentials stay in request bodies."""
import json
import os
import shutil
import urllib.request
from pathlib import Path

BASE = "https://www.ptd-hs.jp/"


def post(endpoint, parameters):
    request = urllib.request.Request(
        BASE + endpoint, data=json.dumps(parameters).encode("utf-8"),
        headers={"Content-Type": "application/json", "User-Agent": "BusTimetableNavi/1.0"},
    )
    with urllib.request.urlopen(request, timeout=120) as response:
        return response.read()


def acquire(feed, raw_dir, ref, cached_dir=None):
    # Import lazily because extra_feeds_sync owns the existing validity checks.
    from extra_feeds_sync import inspect_gtfs_zip_validity
    target = raw_dir / f"extra_{feed['id']}.zip"
    try:
        if cached_dir:
            source = cached_dir / target.name
            if source.exists():
                validity = inspect_gtfs_zip_validity(source, ref, agency_id=feed["agency_id"])
                if validity["active_on_ref"] and validity["trip_count_on_ref"]:
                    if source.resolve() != target.resolve():
                        shutil.copy2(source, target)
                    return target, BASE, validity, ""
        key = os.environ.get("PTD_HS_API_KEY", "").strip()
        if not key:
            return None, BASE, {}, "PTD_HS_API_KEY is not configured"
        detail = json.loads(post("GetAgencyDetail", {"agency_id": feed["hub_agency_id"]}))
        metadata_path = target.with_suffix(".metadata.json")
        previous = json.loads(metadata_path.read_text()) if metadata_path.exists() else {}
        if not target.exists() or detail != previous.get("detail"):
            raw = post("GetContentData", {
                "uid": key, "agency_id": feed["hub_agency_id"], "type": "static",
            })
            if not raw.startswith(b"PK"):
                return None, BASE, {}, "HUB did not return a GTFS ZIP; check access permissions"
            pending = target.with_suffix(".zip.tmp")
            try:
                pending.write_bytes(raw)
                validity = inspect_gtfs_zip_validity(pending, ref, agency_id=feed["agency_id"])
                if not validity["active_on_ref"] or not validity["trip_count_on_ref"]:
                    return None, BASE, validity, "HUB GTFS is not valid on the service date"
                pending.replace(target)
            finally:
                pending.unlink(missing_ok=True)
            metadata_path.write_text(json.dumps({"detail": detail}, ensure_ascii=False))
        validity = inspect_gtfs_zip_validity(target, ref, agency_id=feed["agency_id"])
        if not validity["active_on_ref"] or not validity["trip_count_on_ref"]:
            return None, BASE, validity, "HUB GTFS is not valid on the service date"
        return target, BASE, validity, ""
    except Exception as error:
        # Never expose response bodies or authentication parameters in CI logs.
        return None, BASE, {}, f"HUB acquisition failed ({type(error).__name__})"
