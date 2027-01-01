"""Check the public sitemap index, all files, and one route URL per sitemap."""
from concurrent.futures import ThreadPoolExecutor
import gzip
from html.parser import HTMLParser
from pathlib import Path
import sys
from time import monotonic, sleep
from urllib.error import HTTPError, URLError
from urllib.request import urlopen
from xml.etree import ElementTree

BASE = 'https://innerburg.com/bustimetable/'
NS = '{http://www.sitemaps.org/schemas/sitemap/0.9}'


class Head(HTMLParser):
    canonical = None
    revision = None
    has_route = False

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'link' and attrs.get('rel') == 'canonical':
            self.canonical = attrs.get('href')
        if tag == 'meta' and attrs.get('name') == 'bus-route-map-data-revision':
            self.revision = attrs.get('content')
        if attrs.get('id') == 'route-map-summary':
            self.has_route = bool(attrs.get('data-route-map-id'))


def verify_part(url, root, source):
    filename = url.rsplit('/', 1)[1]
    with urlopen(url, timeout=20) as response:
        content = response.read()
    assert content == (root / 'route-map-sitemaps' / filename).read_bytes(), url
    first = next(ElementTree.fromstring(gzip.decompress(content)).iter(NS + 'loc')).text
    with urlopen(first, timeout=20) as response:
        head = Head()
        head.feed(response.read().decode())
    assert head.has_route and head.canonical == first and head.revision == source, first


def verify(root, source):
    index = BASE + 'sitemap-route-maps.xml'
    deadline = monotonic() + 900
    observed = 'no response'
    while True:
        try:
            with urlopen(index, timeout=15) as response:
                observed = response.headers.get('X-Bus-Route-Map-Revision') or 'missing revision header'
                if observed == source:
                    parts = [x.text for x in ElementTree.parse(response).getroot().iter(NS + 'loc')]
                    break
        except HTTPError as error:
            if error.code not in (408, 429) and not 500 <= error.code < 600:
                raise
            observed = f'HTTP {error.code}'
        except (URLError, TimeoutError) as error:
            observed = f'{type(error).__name__}: {error}'
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise RuntimeError(f'The production sitemap did not switch to {source}; last observed: {observed}')
        sleep(min(10, remaining))
    expected = {p.name for p in (root / 'route-map-sitemaps').glob('*.xml.gz')}
    assert expected, 'No expected sitemap files found'
    assert len(parts) == len(expected) and {url.rsplit('/', 1)[1] for url in parts} == expected
    assert all(url.startswith(BASE + 'route-map-sitemaps/') for url in parts)
    with ThreadPoolExecutor(max_workers=4) as executor:
        list(executor.map(lambda url: verify_part(url, root, source), parts))
    print(f'Public sitemap files and {len(parts)} representative self-canonical route pages verified')


if __name__ == '__main__':
    verify(Path(sys.argv[1]), sys.argv[2])
