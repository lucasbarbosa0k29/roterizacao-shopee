"""Build the local Shopee GPS municipal pack from the IBGE 2025 ZIP; no network."""

import argparse
from array import array
import gzip
import hashlib
import json
from pathlib import Path
import struct
import sys
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data/localfirst/shopee-gps-municipalities"
SOURCE = "https://geoftp.ibge.gov.br/organizacao_do_territorio/malhas_territoriais/malhas_municipais/municipio_2025/Brasil/BR_Municipios_2025.zip"
SCALE = 100_000


def records(archive):
    with archive.open("BR_Municipios_2025.dbf") as dbf, archive.open("BR_Municipios_2025.shp") as shp:
        header = dbf.read(32)
        count, header_size, record_size = struct.unpack_from("<IHH", header, 4)
        fields = dbf.read(header_size - 32)
        if fields[:11].split(b"\0")[0] != b"CD_MUN" or fields[16] != 7:
            raise ValueError("Expected the 7-digit CD_MUN as the first DBF field")
        shp_header = shp.read(100)
        if struct.unpack_from("<i", shp_header, 32)[0] != 5:
            raise ValueError("Expected a Polygon shapefile")
        for _ in range(count):
            record = dbf.read(record_size)
            _, length = struct.unpack(">ii", shp.read(8))
            shape = shp.read(length * 2)
            if record[0:1] != b" " or len(shape) != length * 2:
                raise ValueError("Incomplete or deleted municipal record")
            yield record[1:8].decode("ascii"), shape
        if shp.read(1):
            raise ValueError("Shapefile and DBF have different record counts")


def encode_polygon(shape):
    kind, west, south, east, north, ring_count, point_count = struct.unpack_from("<i4d2i", shape)
    if kind != 5 or ring_count < 1 or point_count < 4 or len(shape) != 44 + 4 * ring_count + 16 * point_count:
        raise ValueError("Invalid polygon record")
    rings = struct.unpack_from(f"<{ring_count}i", shape, 44) + (point_count,)
    if rings[0] != 0:
        raise ValueError("Invalid first ring offset")
    data = array("i", [ring_count])
    points = struct.iter_unpack("<dd", memoryview(shape)[44 + 4 * ring_count:])
    for start, end in zip(rings, rings[1:]):
        if end - start < 4:
            raise ValueError("Invalid ring length")
        data.append(end - start)
        previous_x = previous_y = 0
        for _ in range(start, end):
            lng, lat = next(points)
            x, y = round(lng * SCALE), round(lat * SCALE)
            data.extend((x - previous_x, y - previous_y))
            previous_x, previous_y = x, y
    if sys.byteorder != "little":
        data.byteswap()
    return [west, south, east, north], gzip.compress(data.tobytes(), compresslevel=6, mtime=0)


def build(source, output):
    catalog = json.loads((ROOT / "experiments/national-address-memory/municipalities.json").read_text(encoding="utf-8"))
    codes = {record[0] for record in catalog["municipalities"]}
    with source.open("rb") as raw:
        checksum = hashlib.file_digest(raw, "sha256").hexdigest()
    output.mkdir(parents=True, exist_ok=True)
    entries = {}
    with ZipFile(source) as archive, (output / "municipalities.pack").open("xb") as pack:
        for code, shape in records(archive):
            if code not in codes:  # The mesh also contains two operational lagoon areas.
                continue
            if code in entries:
                raise ValueError(f"Duplicate municipal polygon: {code}")
            bounds, block = encode_polygon(shape)
            entries[code] = [pack.tell(), len(block), *bounds]
            pack.write(block)
        if codes != entries.keys():
            raise ValueError(f"Missing catalog codes: {sorted(codes - entries.keys())}")
    manifest = {"version": 1, "scale": SCALE, "source": SOURCE, "sourceSha256": checksum, "municipalities": entries}
    with (output / "municipalities.json").open("x", encoding="utf-8", newline="\n") as index:
        json.dump(manifest, index, separators=(",", ":"), sort_keys=True)
        index.write("\n")
    print(f"{len(entries)} geometries, {sum(entry[1] for entry in entries.values())} packed bytes, SHA-256 {checksum}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ibge_zip", type=Path)
    parser.add_argument("--output", type=Path, default=OUT)
    args = parser.parse_args()
    build(args.ibge_zip, args.output)
