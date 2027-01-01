"""Regression tests for expired catalog feeds and explicitly suspended service."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from build_national_shards import write_pref_shards
import extra_feeds_sync as sync


def pole(pid, operator, end="20261231", license="CC BY 4.0"):
    data = {
        "pole_id": pid, "operator_name": operator, "stop_name": "Test stop",
        "lat": 35.0, "lng": 139.0, "feed_license": license,
        "supports_realtime": True, "rt_feed": "old", "onward": {"old": 1},
        "routes": [{"route_id": pid + "r", "route_name": "route", "departures": ["12:00"]}],
    }
    if end:
        data["svc_cal"] = {"1": {"s": "20260101", "e": end}}
    return data


def dataset(root, by_pref):
    root.mkdir()
    entries = [write_pref_shards(pref, poles, root) for pref, poles in by_pref.items()]
    (root / "manifest.json").write_text(json.dumps({"prefs": entries}))


class CatalogRecoveryTests(unittest.TestCase):
    def test_official_notice_has_no_departures(self):
        prefix = "nat_p02_022_"
        old = {prefix + "a": pole(prefix + "a", "operator"),
               prefix + "b": pole(prefix + "b", "operator", end=None)}
        rows = sync.expired_catalog_notice(old, {}, prefix, "20270101", "https://example.com/")
        self.assertEqual(len(rows), 2)
        for stop in rows.values():
            self.assertTrue(stop["feed_expired"])
            self.assertEqual(stop["feed_valid_to"], "20261231")
            self.assertFalse(stop["supports_realtime"])
            for key in ("svc_cal", "onward", "onward_z", "rt_feed"):
                self.assertNotIn(key, stop)
            self.assertNotIn("departures", stop["routes"][0])

    def test_does_not_replace_live_or_unknown_or_unlicensed_data(self):
        prefix = "nat_p02_022_"
        for end, license in (("20270105", "CC BY 4.0"), (None, "CC BY 4.0"),
                             ("20261231", "unknown")):
            old = {prefix + "a": pole(prefix + "a", "operator", end, license)}
            self.assertEqual(sync.expired_catalog_notice(old, {}, prefix, "20270101", "https://example.com/"), {})
        old = {prefix + "a": pole(prefix + "a", "operator")}
        self.assertEqual(sync.expired_catalog_notice(old, {prefix+"new": {}}, prefix, "20270101", "https://example.com/"), {})

    def test_exact_suspension_and_no_other_removal_allowed(self):
        prefix = "nat_p40_498_"
        old = {prefix+"a": pole(prefix+"a", "suspended", "20261130")}
        self.assertTrue(sync.confirmed_catalog_suspension(40, old, {}, "20270101"))
        self.assertFalse(sync.confirmed_catalog_suspension(40, old, {}, "20261130"))
        self.assertFalse(sync.confirmed_catalog_suspension(40, old, {prefix+"new": {}}, "20270101"))
        old["nat_p40_999_a"] = pole("nat_p40_999_a", "unrelated")
        self.assertFalse(sync.confirmed_catalog_suspension(40, old, {}, "20270101"))

    def test_all_seven_notice_feeds_and_suspension_pass_preservation(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            previous, staging = {}, {}
            for key, (pref, prefix, url) in sync.CATALOG_OFFICIAL_NOTICE.items():
                if key[0] == "nagadenbus":
                    continue
                previous.setdefault(pref, []).extend(
                    pole(prefix+str(i), key[0]) for i in range(5))
            previous[40] = [pole("nat_p40_498_"+str(i), "suspended", "20261130") for i in range(5)]
            for pref in previous:
                common = pole(f"nat_p{pref:02d}_999_other", "still-running", "20271231")
                previous[pref].append(common)
                staging[pref] = [common]
            dataset(root/"old", previous)
            dataset(root/"new", staging)
            catalog = root/"catalog.json"
            catalog.write_text(json.dumps([{"organization_id":"unrelated", "feed_id":"live"}]))
            report = sync.run_public_sync(root/"new", root/"old", root/"raw",
                catalog_file=catalog, ref_ymd="20270101", feeds=[])
            self.assertEqual(sum(f["status"] == "official_notice_only" for f in report["feeds"]), 7)
            with patch.object(sync, "today_jst_ymd", return_value="20270101"):
                self.assertEqual(sync.verify_preservation(root/"old", root/"new"), (True, []))
            previous[40].extend(pole("nat_p40_888_"+str(i), "unrelated missing") for i in range(5))
            extra_old = root/"extra_old"
            dataset(extra_old, previous)
            with patch.object(sync, "today_jst_ymd", return_value="20270101"):
                ok, issues = sync.verify_preservation(extra_old, root/"new")
            self.assertFalse(ok)
            self.assertTrue(any("unrelated missing" in issue for issue in issues))


if __name__ == "__main__":
    unittest.main()
