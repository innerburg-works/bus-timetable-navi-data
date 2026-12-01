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

# Direct public downloads checked against the publisher's current terms on 2026-12-01.
# HODaP's purpose-of-use form has already been submitted by the app owner.
# Dounan and Akan remain excluded: the embedded terms differ from their listing.
CATALOG_EXPANSION_FEEDS = [
    public_feed("akita_chuo", 5, 910, "秋田中央交通", "0000001028454",
                "https://ajt-mobusta-gtfs.mcapps.jp/static/52/latest.zip",
                "https://www.akita-bus.or.jp/pages/38/"),
    public_feed("niigata_toki_liner", 15, 910, "新潟交通（ときライナー）", "7110001003728",
                "https://loc.bus-vision.jp/gtfs_v2/niigatakotsu/gtfsFeed",
                "https://loc.bus-vision.jp/toki-liner/view/opendataNiigata.html"),
]
for slot, fid, label, agency, resource, filename in [
    (910, "niseko_bus", "ニセコバス", "5430001051804", "c46f9cd8-4c92-42eb-89a5-26e3fabb1dce", "niseko_bus.zip"),
    (911, "asahikawa_denki", "旭川電気軌道", "9450001000251", "41ea2ac6-c6e4-47b2-9c1c-b482feaee17c", "asahikawa_denki.zip"),
    (912, "dohoku_bus", "道北バス", "8450001002208", "a89a7707-f346-45e7-8f98-0da0f3332531", "dohoku_bus.zip"),
    (913, "soya_bus", "宗谷バス", "8450001008147", "04e3efd7-29fd-4295-ab8d-d27933f94bbc", "soya_bus.zip"),
    (914, "engan_bus", "沿岸バス", "2450001009068", "0dd30c37-4d45-4a23-8f86-12b74f6e65e1", "engan_bus.zip"),
]:
    feed = public_feed(fid, 1, slot, label, agency,
        f"https://ckan.hoda.jp/dataset/24d1dd70-5395-4d6b-b41f-0d83e8eabdb9/resource/{resource}/download/{filename}",
        f"https://ckan.hoda.jp/dataset/gtfs-data/resource/{resource}")
    feed["attribution"] = f"{label}・HODaP配信のGTFSを時刻表・路線図用に加工（CC BY 4.0）"
    if fid in {"soya_bus", "engan_bus"}:
        feed["attribution"] = f"{label}・ジョルダン株式会社・HODaP配信のGTFSを時刻表・路線図用に加工（CC BY 4.0）"
    CATALOG_EXPANSION_FEEDS.append(feed)

for slot, fid, label, agency in [
    (910, "okinawa_bus", "沖縄バス", "2360001000457"),
    (911, "toyo_bus", "東陽バス", "2360001015810"),
]:
    feed = public_feed(fid, 47, slot, label, agency,
        f"https://api3.ottop.org/download/gtfs/ooXuXei4op7y/{agency}",
        "https://www.ottop.org/gtfs-opendata")
    # OTTOP's current (2024-08) terms specify CC BY 4.0, superseding old catalog text.
    feed["attribution"] = f"バス時刻表ナビはOTTOP・{label}のGTFSデータを改変して利用しています（CC BY 4.0）"
    CATALOG_EXPANSION_FEEDS.append(feed)

CATALOG_EXPANSION_FEEDS[0]["attribution"] = "秋田中央交通・秋田県バス協会配信のGTFSを時刻表・路線図用に加工（CC BY 4.0）"
CATALOG_EXPANSION_FEEDS[1]["area"] = "新潟県内高速バス・長岡線／上越線（市内一般路線は含まない）"
CATALOG_EXPANSION_FEEDS[1]["attribution"] = "新潟交通・Bus-Vision配信のときライナーGTFSを時刻表・路線図用に加工（CC BY 4.0）"
for feed in CATALOG_EXPANSION_FEEDS:
    feed["source_url"] = feed["official_url"]
    feed["official_url"] = {
        "akita_chuo": "https://www.akita-chuoukotsu.co.jp/",
        "niigata_toki_liner": "https://www.niigata-kotsu.co.jp/",
        "niseko_bus": "https://www.nisekobus.co.jp/",
        "asahikawa_denki": "https://www.asahikawa-denkikidou.jp/",
        "dohoku_bus": "https://www.dohokubus.com/",
        "soya_bus": "https://www.soyabus.co.jp/",
        "engan_bus": "https://www.engan-bus.co.jp/",
        "okinawa_bus": "http://okinawabus.com/wp/",
        "toyo_bus": "https://toyo-bus.com/",
    }[feed["id"]]
    feed["default_url"] = feed["official_url"]
REGIONAL_EXPANSION_FEEDS.extend(CATALOG_EXPANSION_FEEDS)

# GetContentLicense and GetContentTerms both return NG/unregistered for Kobe.
# Technical preview only: never include this feed in EXTRA_PUBLIC_FEEDS or CI publication.
kobe = public_feed("hub_kobe", 28, 910, "神戸市バス", "2801", "",
                   "https://kotsu.city.kobe.lg.jp/company/overview/open-data/bus-opendata/", municipal=True)
kobe.update(hub_agency_id="9000020281000", license="利用条件確認中（非公開検証専用）",
            attribution="神戸市交通局・ジョルダン 公共交通データHUBシステムのGTFSを加工")
PENDING_HUB_FEEDS = [kobe]
