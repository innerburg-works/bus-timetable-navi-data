"""Regression checks for public sitemap revision polling."""
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

import verify_live as live


class Response(BytesIO):
    def __init__(self, revision, data=b''):
        super().__init__(data)
        self.headers = {'X-Bus-Route-Map-Revision': revision}


class VerificationTests(unittest.TestCase):
    def test_waits_for_target_revision_and_retries_transient_error(self):
        source = 'new'
        filename = 'pref-01-01.xml.gz'
        url = live.BASE + 'route-map-sitemaps/' + filename
        index = f'<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>{url}</loc></sitemap></sitemapindex>'.encode()
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'route-map-sitemaps').mkdir()
            (root / 'route-map-sitemaps' / filename).touch()
            responses = [URLError('temporary'), Response('old'), Response(source, index)]
            with patch.object(live, 'urlopen', side_effect=responses), patch.object(live, 'sleep'), patch.object(live, 'verify_part') as check:
                live.verify(root, source)
            check.assert_called_once_with(url, root, source)

    def test_reports_last_observed_revision_on_timeout(self):
        with patch.object(live, 'urlopen', return_value=Response('old')), patch.object(live, 'monotonic', side_effect=[0, 901]):
            with self.assertRaisesRegex(RuntimeError, 'last observed: old'):
                live.verify(Path('.'), 'new')

    def test_permanent_http_error_is_not_ignored(self):
        error = HTTPError(live.BASE, 404, 'Not Found', {}, None)
        with patch.object(live, 'urlopen', side_effect=error):
            with self.assertRaises(HTTPError):
                live.verify(Path('.'), 'new')


if __name__ == '__main__':
    unittest.main()
