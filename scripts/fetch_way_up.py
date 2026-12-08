"""Fetch compact copies and contact annotations from the CC BY 4.0 Way Up dataset."""

import argparse
import io
import json
import re
import shutil
import time
import zipfile
from pathlib import Path, PurePosixPath
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from zlib import crc32

from collect_tb2_media import DEFAULT_OUTPUT, HEADERS, write_json

SOURCE = "https://zenodo.org/records/15196867"
ARCHIVE = SOURCE + "/files/dataset.zip?download=1"
SIZE = 20889661515  # Version 1.0.0 archive advertised by Zenodo.
MIB = 1024 * 1024


class RemoteZip(io.RawIOBase):
    """A small seekable view of a pinned archive, using HTTP byte ranges."""

    def __init__(self, budget):
        self.position = 0
        self.start = 0
        self.buffer = b""
        self.budget = budget
        self.bytes_received = 0

    def seekable(self):
        return True

    def readable(self):
        return True

    def tell(self):
        return self.position

    def seek(self, offset, whence=io.SEEK_SET):
        if whence == io.SEEK_CUR:
            offset += self.position
        elif whence == io.SEEK_END:
            offset += SIZE
        if offset < 0:
            raise OSError("cannot seek before ZIP start")
        self.position = offset
        return offset

    def read(self, count=-1):
        available = max(0, SIZE - self.position)
        count = available if count < 0 else min(count, available)
        if not count:
            return b""
        if not self.start <= self.position <= self.position + count <= self.start + len(self.buffer):
            start = max(SIZE - MIB, 0) if self.position >= SIZE - MIB else self.position
            self.prefetch(start, max(self.position + count - start, min(4096, SIZE - start)))
        offset = self.position - self.start
        self.position += count
        return self.buffer[offset:offset + count]

    def prefetch(self, start, length):
        end = min(start + length, SIZE) - 1
        if self.start <= start and end < self.start + len(self.buffer):
            return
        length = end - start + 1
        if length > 80 * MIB or self.bytes_received + length > self.budget:
            raise OSError("download budget reached")
        headers = {**HEADERS, "Range": f"bytes={start}-{end}", "Accept-Encoding": "identity"}
        for attempt in range(3):
            try:
                with urlopen(Request(ARCHIVE, headers=headers), timeout=90) as response:
                    if response.status != 206 or response.headers.get("Content-Range") != f"bytes {start}-{end}/{SIZE}":
                        raise OSError("ZIP server did not return the requested byte range")
                    data = response.read(length + 1)
                if len(data) != length:
                    raise OSError("incomplete ZIP range")
                break
            except OSError as exc:
                retryable = not isinstance(exc, HTTPError) or exc.code in (429, 500, 502, 503, 504)
                if not retryable or attempt == 2:
                    raise
                time.sleep(8 * (attempt + 1))
        self.bytes_received += length
        self.start, self.buffer = start, data


def matches_archive(path, info):
    if not path.is_file() or path.stat().st_size != info.file_size:
        return False
    checksum = 0
    with path.open("rb") as stream:
        for data in iter(lambda: stream.read(MIB), b""):
            checksum = crc32(data, checksum)
    return checksum == info.CRC


def save_member(archive, remote, info, output):
    parts = PurePosixPath(info.filename).parts
    if len(parts) != 2 or not re.fullmatch(r"p\d+[a-z]?", parts[0]) or not re.fullmatch(r"\w+\.(csv|json|mp4)", parts[1]):
        raise ValueError(f"unsupported archive member {info.filename}")
    path = output.joinpath(*parts)
    if not matches_archive(path, info):
        path.parent.mkdir(parents=True, exist_ok=True)
        remote.prefetch(info.header_offset, info.compress_size + 1024)
        temporary = path.with_suffix(".part")
        try:
            with archive.open(info) as src, temporary.open("wb") as dst:
                shutil.copyfileobj(src, dst, length=MIB)
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)
    return path.relative_to(output).as_posix()


def collect(output, count, budget):
    output.mkdir(parents=True, exist_ok=True)
    manifest = output / "manifest.json"
    rows = {}
    if manifest.is_file():
        saved = json.loads(manifest.read_text())
        if saved.get("schema_version") != 1:
            raise ValueError("unsupported existing Way Up manifest")
        rows = {row["sequence_id"]: row for row in saved["clips"]}
    with RemoteZip(budget) as remote, zipfile.ZipFile(remote) as archive:
        members = archive.infolist()
        clips = sorted((info for info in members if re.fullmatch(r"p\d+[a-z]?/(green|orange)\.mp4", info.filename)),
                       key=lambda info: (info.file_size, info.filename))
        # Pick the smallest available clips first. A failed run keeps the clips it completed.
        for info in clips[:count]:
            clip = info.filename.removesuffix(".mp4")
            member_names = [f"{clip}{suffix}" for suffix in ("_holdUsage.csv", "_routeAnnotation.json", "_bolt_holes.json")]
            row = {
                "sequence_id": clip.replace("/", "-"),
                "participant_group": re.match(r"p\d+", clip).group(),
                "board": "vertical indoor wall", "wall_angle_deg": 0,
                "source": {"dataset": "The Way Up", "authors": ["Anna Maschek", "David Schedl"], "version": "1.0.0",
                           "url": SOURCE, "license": "CC-BY-4.0", "rights": {"training_permitted": True}},
                "video": save_member(archive, remote, info, output),
                "annotations": [save_member(archive, remote, archive.getinfo(name), output) for name in member_names],
            }
            rows[row["sequence_id"]] = row
            write_json(manifest, {"schema_version": 1, "clips": list(rows.values())})
            print(f"{row['video']} with 3 annotations ({remote.bytes_received / MIB:.1f} MiB transferred)", flush=True)
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--clips", type=int, default=4, help="Number of compact benchmark videos, 1–22")
    parser.add_argument("--budget-mib", type=int, default=128, help="Maximum bytes transferred for this run, in MiB")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT / "way-up")
    args = parser.parse_args()
    if not 1 <= args.clips <= 22 or args.budget_mib <= 0:
        parser.error("choose 1–22 clips and a positive download budget")
    try:
        collect(args.output, args.clips, args.budget_mib * MIB)
    except (OSError, zipfile.BadZipFile, ValueError) as exc:
        parser.exit(1, f"Download paused: {exc}. Rerun with the same output path to reuse completed files.\n")


if __name__ == "__main__":
    main()
