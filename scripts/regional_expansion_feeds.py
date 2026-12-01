"""Verified current regional feeds; unverified HUB rights stay out of public sync."""


def public_feed(fid, pref, slot, label, agency, url, official, *, municipal=False):
    return dict(id=fid, pref=pref, label=label, area="佐賀県・福岡県の一部" if fid.startswith("saga_") else label,
                pole_prefix=f"nat_p{pref:02d}_{slot}_", agency_id=agency,
                urls=[url], official_url=official, default_url=official,
                license="CC BY 4.0", attribution=f"{'佐賀県・' if fid.startswith('saga_') else ''}{label}のGTFSを時刻表・路線図用に加工（CC BY 4.0）",
                operator_type="public" if municipal else "private",
                operator_short="市営" if municipal else label, badge_color="#1d4ed8" if municipal else "#496151",
                allowed_route_types=["3"], respect_feed_period=True, required=True)


REGIONAL_EXPANSION_FEEDS = [
    public_feed("kotoden_bus", 37, 910, "ことでんバス", "1470001001528",
                "https://www.kotoden.co.jp/publichtm/gtfs/gtfsdata/latest/gtfs_kb.zip",
                "https://www.kotoden.co.jp/publichtm/gtfs/index.html"),
]

# The provider's current alias follows official release changes. No dated ZIP fallback.
# Ureshino agency is listed in agency.txt but has no usable trips in the current ZIP.
for slot, fid, label, agency, municipal in [
    (910, "saga_city_bus", "佐賀市交通局（佐賀市営バス）", "3000020412015", True),
    (911, "saga_showa", "昭和自動車（昭和バス）", "9300001007204", False),
    (912, "saga_yutoku", "祐徳自動車", "6300001004996", False),
    (913, "saga_city_community", "佐賀市（コミュニティバス）", "3000020412025", True),
]:
    REGIONAL_EXPANSION_FEEDS.append(public_feed(fid, 41, slot, label, agency,
        "http://opendata.sagabus.info/saga-current.zip", "http://opendata.sagabus.info/", municipal=municipal))

# Michinori's CC BY 4.0 terms apply to Iwate Kenpoku as well as the existing four feeds.
iwate = public_feed("hub_iwate_kenpoku", 3, 910, "岩手県北バス", "2400001005014", "",
                    "https://www.ptd-hs.jp/")
iwate.update(hub_agency_id="0301", attribution="岩手県北バス・ジョルダン 公共交通データHUBシステムのGTFSを加工（CC BY 4.0）")
REGIONAL_EXPANSION_FEEDS.append(iwate)

# GetContentLicense and GetContentTerms both return NG/unregistered for Kobe.
# Technical preview only: never include this feed in EXTRA_PUBLIC_FEEDS or CI publication.
kobe = public_feed("hub_kobe", 28, 910, "神戸市バス", "2801", "",
                   "https://kotsu.city.kobe.lg.jp/company/overview/open-data/bus-opendata/", municipal=True)
kobe.update(hub_agency_id="9000020281000", license="利用条件確認中（非公開検証専用）",
            attribution="神戸市交通局・ジョルダン 公共交通データHUBシステムのGTFSを加工")
PENDING_HUB_FEEDS = [kobe]
