"""Publish a single snapshot of Japanese Wikipedia views for all sightseeing spots."""
import argparse
import datetime as dt
import json
import time
import urllib.parse
import urllib.request
from pathlib import Path

API = "https://ja.wikipedia.org/w/api.php"
ROOT = Path(__file__).resolve().parents[1]


def fetch(params):
    url = API + "?" + urllib.parse.urlencode(params)
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "BusTimetableNavi/1.0 (https://innerburg.com/works/bustimetable/support.html)"})
            with urllib.request.urlopen(req, timeout=30) as response:
                data = json.load(response)
            if "error" in data:
                raise ValueError(data["error"])
            return data
        except (OSError, ValueError):
            if attempt == 3:
                raise
            time.sleep(2 ** attempt)


def views_for(titles, days):
    params = dict(action="query", format="json", formatversion=2, redirects=1,
                  titles="|".join(titles), prop="pageviews", pvipdays=35)
    aliases, values = {}, {}
    while True:
        data = fetch(params)
        query = data["query"]
        for row in query.get("normalized", []) + query.get("redirects", []):
            aliases[row["from"]] = row["to"]
        for page in query["pages"]:
            counts = page.get("pageviews") or {}
            values.setdefault(page["title"], {}).update(counts)
        if "continue" not in data:
            break
        params.update(data["continue"])
    result = {}
    for title in titles:
        canonical, seen = title, set()
        while canonical in aliases and canonical not in seen:
            seen.add(canonical)
            canonical = aliases[canonical]
        counts = values.get(canonical, {})
        if all(isinstance(counts.get(day), int) for day in days):
            result[title] = sum(counts[day] for day in days)
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--spots", type=Path, default=ROOT / "data/spots")
    parser.add_argument("--output", type=Path, default=ROOT / "data/spots/rankings.json")
    args = parser.parse_args()
    today = dt.datetime.now(dt.timezone.utc).date()
    end = today - dt.timedelta(days=2)
    days = [(end - dt.timedelta(days=d)).isoformat() for d in reversed(range(30))]
    prefs = {}
    for file in sorted(args.spots.glob("pref_??.json")):
        pref = json.loads(file.read_text())
        prefs[pref["pref"]] = [(s["id"], s.get("wiki_ja")) for s in pref["spots"]]
    if set(prefs) != set(range(1,48)):
        raise ValueError("47 prefectures required")
    titles = sorted({title for spots in prefs.values() for _, title in spots if title})
    counts = {}
    for i in range(0,len(titles),40):
        counts.update(views_for(titles[i:i+40], days))
        time.sleep(0.15)
    if len(counts) < len(titles) / 2:
        raise ValueError("Incomplete Wikipedia response, retaining the previous snapshot")
    ranking = {}
    for pref, spots in prefs.items():
        valid = sorted(((sid, counts[t]) for sid,t in spots if t in counts), key=lambda item:(-item[1],item[0]))
        ranking[str(pref)] = {sid: [i+1, views] for i,(sid,views) in enumerate(valid)}
    snapshot = dict(source="ja.wikipedia.org", start=days[0], end=days[-1], updated=today.isoformat(), prefectures=ranking)
    temp = args.output.with_suffix(".tmp")
    temp.write_text(json.dumps(snapshot,ensure_ascii=False,separators=(",",":"))+"\n")
    temp.replace(args.output)
    print(f"{days[0]} through {days[-1]}: {len(counts)} of {len(titles)} articles with complete counts")


if __name__ == "__main__":
    main()
