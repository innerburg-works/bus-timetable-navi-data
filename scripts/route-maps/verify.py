"""Check URL canonical form, coverage and catalog membership before publishing."""
from collections import Counter
from hashlib import sha256
import gzip
import json
from pathlib import Path
import sys
from urllib.parse import parse_qsl, quote, urlencode, urlsplit
from xml.etree import ElementTree

NS = '{http://www.sitemaps.org/schemas/sitemap/0.9}'
BASE = 'https://innerburg.com/bustimetable/'


def verify(root):
    report = json.loads((root / 'report.json').read_text())
    index = ElementTree.parse(root / 'sitemap-route-maps.xml').getroot()
    assert index.tag == NS + 'sitemapindex'
    parts = [x.text.removeprefix(BASE) for x in index.iter(NS + 'loc')]
    assert len(parts) == len(set(parts)) and parts
    assert set(parts) == {p.relative_to(root).as_posix() for p in (root / 'route-map-sitemaps').glob('*.xml.gz')}
    current_pref = None
    shards = {}
    seen = set()
    totals = Counter()
    for part in parts:
        contents = gzip.decompress((root / part).read_bytes())
        assert len(contents) <= 50 * 1024**2
        document = ElementTree.fromstring(contents)
        assert document.tag == NS + 'urlset' and 0 < len(document) <= 50000
        for loc in document.iter(NS + 'loc'):
            assert loc.text.startswith(BASE + 'route-map.php?')
            link = urlsplit(loc.text)
            params = parse_qsl(link.query, strict_parsing=True)
            assert [k for k, _ in params] == ['lang', 'pref', 'stop', 'route']
            assert not link.fragment and urlencode(params, quote_via=quote) == link.query
            lang, pref, stop, route = (value for _, value in params)
            assert lang in report['languages']
            if current_pref != pref:
                current_pref = pref
                shards.clear()
                seen.clear()
            key = (lang, stop, route)
            assert key not in seen
            seen.add(key)
            shard = sha256(stop.encode()).hexdigest()[:2]
            if shard not in shards:
                shards[shard] = json.loads((root / 'route-map-data' / f'{pref}-{shard}.json').read_text())
            catalog = shards[shard]
            record = catalog['stops'][stop]['routes'][route]
            if record['sequence'] is not None:
                assert any(call[0] == stop for call in catalog['sequences'][str(record['sequence'])])
            totals[lang] += 1
    assert totals == {lang: report['pairs'] for lang in report['languages']}
    assert sum(totals.values()) == report['urls']
    print(f"{len(parts)} sitemaps and {sum(totals.values())} catalog URLs verified")


if __name__ == '__main__':
    verify(Path(sys.argv[1]))
