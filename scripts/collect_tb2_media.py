"""Build a local catalogue of public TB2 beta posts and reference images."""

import argparse
import csv
import hashlib
import json
import re
import sqlite3
import time
from collections import Counter
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import parse_qs, quote, urlencode, urljoin, urlsplit
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUTPUT = ROOT / "data/media-research"
TENSION = "https://tensionclimbing.com"
APP = "https://tensionboardapp2.com"
VIDEO_BLOG = TENSION + "/blogs/tension-board-videos"
OFFICIAL_PAGES = [
    TENSION + "/products/tension-board-2",
    TENSION + "/products/tb2-details",
    TENSION + "/blogs/blog/tension-board-2-built-for-progression",
    TENSION + "/pages/tension-studio-series",
]
IMAGE_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/avif": ".avif"}
HEADERS = {"User-Agent": "ClimbGen media catalog/1.0"}
HTML_LIMIT = 12 * 1024 * 1024
IMAGE_LIMIT = 8 * 1024 * 1024


class OversizeResponse(ValueError):
    pass


def fetch(url, limit):
    with urlopen(Request(url, headers=HEADERS), timeout=20) as response:
        length = response.headers.get("Content-Length")
        if length and int(length) > limit:
            raise OversizeResponse("response exceeds size limit")
        data = response.read(limit + 1)
        if len(data) > limit:
            raise OversizeResponse("response exceeds size limit")
        return data, response.headers.get_content_type()


def media_url(raw, page=""):
    url = urlsplit(urljoin(page, raw or ""))
    if url.scheme not in ("https", "http") or not url.hostname or url.username or url.password:
        return None
    return url._replace(fragment="").geturl()


def video_key(raw):
    url = urlsplit(raw)
    host = url.hostname.removeprefix("www.") if url.hostname else ""
    parts = url.path.strip("/").split("/")
    if host in ("youtube.com", "m.youtube.com", "youtube-nocookie.com", "youtu.be"):
        if host == "youtu.be":
            video = parts[0]
        elif len(parts) > 1 and parts[0] in ("embed", "shorts", "live"):
            video = parts[1]
        else:
            video = parse_qs(url.query).get("v", [""])[0]
        if re.fullmatch(r"[A-Za-z0-9_-]{11}", video):
            return "youtube:" + video, "https://www.youtube.com/watch?v=" + video, "video"
    if host == "instagram.com" and len(parts) > 1 and parts[0] in ("p", "reel", "tv"):
        if re.fullmatch(r"[A-Za-z0-9_-]+", parts[1]):
            product = parts[0]
            kind = "video" if product in ("reel", "tv") else "beta_post"
            return "instagram:" + parts[1], f"https://www.instagram.com/{product}/{parts[1]}/", kind
    return None


def timestamp(raw):
    query = parse_qs(urlsplit(raw).query)
    value = (query.get("t") or query.get("start") or [None])[0]
    if value is None:
        return None
    if value.isdigit():
        return int(value)
    match = re.fullmatch(r"(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?", value)
    return sum(int(part or 0) * unit for part, unit in zip(match.groups(), (3600, 60, 1))) if match else None


class Catalogue:
    def __init__(self):
        self.records = {}

    def add_video(self, raw, source):
        parsed = video_key(raw)
        if not parsed:
            return
        key, url, kind = parsed
        record = self.add(key, url, kind, source)
        if kind == "video":
            record.update(url=url, kind=kind)

    def add_image(self, raw, source, category):
        url = media_url(raw, source["url"])
        if not url:
            return
        parsed = urlsplit(url)
        # Shopify dimensions and revision numbers often identify the same photo.
        key = parsed._replace(scheme="https", netloc=parsed.netloc.removeprefix("www."), query="").geturl()
        record = self.add("image:" + key, url, "image", source)
        if category not in record.setdefault("categories", []):
            record["categories"].append(category)

    def add(self, key, url, kind, source):
        record = self.records.setdefault(key, {
            "id": key, "kind": kind, "url": url, "sources": [],
            "rights": {"training_permitted": False, "status": "unreviewed"},
        })
        if source not in record["sources"]:
            record["sources"].append(source)
        return record


def seed_images(catalogue):
    with (ROOT / "docs/hold-references/tb2_online_image_sources.csv").open(newline="") as stream:
        for row in csv.DictReader(stream):
            catalogue.add_image(row["image_url"], {
                "dataset": "ClimbGen TB2 references", "url": row["page_url"], "title": row["title"],
            }, row["category"])


def read_database(catalogue, path):
    query = """
        SELECT c.uuid, c.name, c.layout_id, c.edge_left, c.edge_right, c.edge_bottom,
               c.edge_top, b.angle, b.link, b.thumbnail, g.boulder_name
        FROM beta_links b JOIN climbs c ON c.uuid=b.climb_uuid
        LEFT JOIN climb_stats s ON s.climb_uuid=c.uuid AND s.angle=b.angle
        LEFT JOIN difficulty_grades g ON g.difficulty=round(s.display_difficulty)
        WHERE c.layout_id IN (10, 11) AND b.is_listed=1 AND c.is_listed=1 AND c.is_draft=0
        ORDER BY c.uuid, b.link
    """
    image_query = """
        SELECT ll.image_filename, ll.layout_id, p.name
        FROM product_sizes_layouts_sets ll JOIN product_sizes p ON p.id=ll.product_size_id
        WHERE ll.layout_id IN (10, 11) AND ll.is_listed=1 AND p.is_listed=1
        ORDER BY ll.id
    """
    with sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True) as db:
        for uuid, name, layout, left, right, bottom, top, angle, link, thumb, grade in db.execute(query):
            route = {
                "dataset": "Tension Board 2 public beta index", "url": f"{APP}/climbs/{uuid.upper()}",
                "climb_id": uuid, "climb_name": name, "layout": "Mirror" if layout == 10 else "Spray",
                "angle_deg": angle, "grade": grade.split("/")[-1] if grade else None,
                # The extrema describe the climb's holds rather than the board shown in the video.
                "fits_12x12": -68 <= left <= right <= 68 and 0 <= bottom <= top <= 144,
            }
            if link:
                catalogue.add_video(link, route)
            if thumb and urlsplit(thumb).hostname == "api.tensionboardapp2.com":
                catalogue.add_image(thumb, route, "community beta thumbnail")
        for filename, layout, size in db.execute(image_query):
            catalogue.add_image("https://api.tensionboardapp2.com/img/" + quote(filename), {
                "dataset": "Tension Board 2 public layout index",
                "url": TENSION + "/products/tension-board-2",
                "layout": "Mirror" if layout == 10 else "Spray", "board_size": size,
            }, "board layout layer")


class Page(HTMLParser):
    def __init__(self, url):
        super().__init__(convert_charrefs=True)
        self.url = url
        self.links = set()
        self.images = set()
        self.title = ""
        self.description = ""
        self.in_content = 0

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag == "main":
            self.in_content += 1
        if tag == "meta":
            key, value = attributes.get("property"), attributes.get("content", "")
            if key == "og:title":
                self.title = value
            if key == "og:description":
                self.description = value
            if key in ("og:image:secure_url", "og:image") and value:
                self.images.add(value.replace("http:", "https:", 1))
        if tag in ("a", "iframe", "video", "source"):
            link = media_url(attributes.get("href") or attributes.get("src") or attributes.get("data-src"), self.url)
            if link:
                self.links.add(link)
        if tag == "img" and self.in_content:
            link = media_url(attributes.get("src") or attributes.get("data-src"), self.url)
            if link and "/cdn/shop/" in urlsplit(link).path:
                self.images.add(link)

    def handle_endtag(self, tag):
        if tag == "main":
            self.in_content = max(0, self.in_content - 1)


def official_pages(catalogue, failures):
    def read(url):
        try:
            time.sleep(.2)
            body, _ = fetch(url, HTML_LIMIT)
        except (OSError, ValueError) as exc:
            failures.append({"url": url, "error": str(exc)})
            return None
        result = Page(url)
        result.feed(body.decode("utf-8", errors="replace"))
        return result

    pages = set(OFFICIAL_PAGES)
    for index in (VIDEO_BLOG, VIDEO_BLOG + "?page=2", VIDEO_BLOG + "?page=3"):
        parsed = read(index)
        if parsed:
            pages.update(link for link in parsed.links if link.startswith(VIDEO_BLOG + "/"))
    for url in sorted(pages):
        page = read(url)
        if page is None:
            continue
        description = (page.title + " " + page.description + " " + url).lower()
        if not re.search(r"tb2|tension.board.2|board.lords|studio.series", description):
            continue
        source = {"dataset": "Tension Climbing", "url": url, "title": page.title}
        for link in sorted(page.links):
            parsed = video_key(link)
            if parsed and parsed[0].startswith("youtube:"):
                catalogue.add_video(link, {**source, "timestamp_sec": timestamp(link)})
        for image in sorted(page.images):
            if not re.search(r"logo|social_logo|favicon|footer|icon", image, re.I):
                catalogue.add_image(image, source, "manufacturer reference")


def prioritize(record):
    sources = record["sources"]
    target = any(s.get("layout") == "Mirror" and s.get("angle_deg") == 40 and s.get("fits_12x12") for s in sources)
    thumbnail = "community beta thumbnail" in record.get("categories", [])
    return (thumbnail and not target, thumbnail, hashlib.sha256(record["id"].encode()).hexdigest())


def fetch_image(url):
    try:
        return fetch(url, IMAGE_LIMIT), url
    except OversizeResponse:
        parts = urlsplit(url)
        if parts.hostname != "tensionclimbing.com" or "/cdn/shop/" not in parts.path:
            raise
        reduced = parts._replace(query=urlencode({"width": 1920})).geturl()
        return fetch(reduced, IMAGE_LIMIT), reduced


def download_images(records, output, limit):
    images_dir = output / "images"
    images_dir.mkdir(exist_ok=True)
    failures = []
    result = {}
    for record in sorted((r for r in records if r["kind"] == "image"), key=prioritize):
        if len(result) >= limit:
            break
        name = hashlib.sha256(record["id"].encode()).hexdigest()[:24]
        cached = next((path for path in images_dir.glob(name + ".*") if path.suffix in IMAGE_TYPES.values()), None)
        variant = images_dir / (name + ".url")
        try:
            if cached is None:
                time.sleep(.15)
                (data, content_type), source_url = fetch_image(record["url"])
                if content_type not in IMAGE_TYPES or not data:
                    raise ValueError(f"unexpected image content type {content_type}")
                cached = images_dir / (name + IMAGE_TYPES[content_type])
                partial = cached.with_suffix(".part")
                partial.write_bytes(data)
                partial.replace(cached)
                if source_url != record["url"]:
                    variant.write_text(source_url, encoding="utf-8")
            data = cached.read_bytes()
            result[record["id"]] = {
                "path": str(cached.relative_to(output)), "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
            }
            if variant.is_file():
                result[record["id"]]["download_url"] = variant.read_text(encoding="utf-8")
        except (OSError, ValueError) as exc:
            failures.append({"url": record["url"], "error": str(exc)})
            # A retired or blocked thumbnail host should not trigger thousands of retries.
            if len(failures) >= min(100, max(20, limit)):
                break
    return result, failures


def write_json(path, value):
    temporary = path.with_suffix(".part")
    temporary.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    temporary.replace(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, help="Read-only public TB2 SQLite export")
    parser.add_argument("--official", action="store_true", help="Scan the manufacturer's TB2 pages and video article index")
    parser.add_argument("--download-images", type=int, default=0, help="Cache at most this many linked reference images")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    if args.download_images < 0:
        parser.error("--download-images must be nonnegative")
    catalogue = Catalogue()
    failures = []
    seed_images(catalogue)
    if args.db:
        read_database(catalogue, args.db)
    if args.official:
        official_pages(catalogue, failures)
    records = sorted(catalogue.records.values(), key=lambda r: r["id"])
    args.output.mkdir(parents=True, exist_ok=True)
    downloaded, image_failures = download_images(records, args.output, args.download_images) if args.download_images else ({}, [])
    target = lambda r: any(s.get("layout") == "Mirror" and s.get("angle_deg") == 40
                           and s.get("fits_12x12") for s in r["sources"])
    with (args.output / "tb2-media.jsonl.part").open("w", encoding="utf-8") as stream:
        for record in records:
            if record["id"] in downloaded:
                record["local"] = downloaded[record["id"]]
            stream.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")
    (args.output / "tb2-media.jsonl.part").replace(args.output / "tb2-media.jsonl")
    summary = {
        "media_by_kind": dict(Counter(r["kind"] for r in records)),
        "target_media_by_kind": dict(Counter(r["kind"] for r in records if target(r))),
        "unique_climbs": len({s["climb_id"] for r in records for s in r["sources"] if "climb_id" in s}),
        "local_reference_images": len(downloaded),
        "source_errors": failures,
        "image_errors": image_failures,
    }
    write_json(args.output / "tb2-summary.json", summary)
    print(json.dumps({k: v for k, v in summary.items() if not k.endswith("errors")}, indent=2))
    print(f"{len(failures)} page errors and {len(image_failures)} image errors. See {args.output / 'tb2-summary.json'}.")


if __name__ == "__main__":
    main()
