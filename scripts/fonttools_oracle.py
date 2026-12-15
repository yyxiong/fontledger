#!/usr/bin/env python3
"""FontTools oracle for EXT-14 technical profiles (no binaries are stored)."""
import json
import math
import sys


def full_name(font, name_id):
    try:
        return font["name"].getDebugName(name_id)
    except Exception:
        return None


def feature_tags(font, tag):
    if tag not in font:
        return []
    table = font[tag].table
    feature_list = getattr(table, "FeatureList", None)
    if feature_list is None:
        return []
    return [record.FeatureTag for record in feature_list.FeatureRecord]


def build_profile(path):
    from fontTools.ttLib import TTFont

    font = TTFont(path, lazy=False, recalcBBoxes=False, recalcTimestamp=False)
    tables = sorted(tag for tag in font.keys() if tag != "GlyphOrder")

    head = font["head"]
    maxp = font["maxp"]
    hhea = font["hhea"] if "hhea" in font else None
    os2 = font["OS/2"] if "OS/2" in font else None

    x_height = None
    cap_height = None
    fs_type = None
    if os2 is not None:
        fs_type = getattr(os2, "fsType", None)
        version = getattr(os2, "version", 0)
        if version >= 2:
            x_height = getattr(os2, "sxHeight", None)
            cap_height = getattr(os2, "sCapHeight", None)

    features = set()
    for tag in ("GSUB", "GPOS"):
        if tag in font:
            features.update(feature_tags(font, tag))
    features = sorted(features)

    axes = []
    instances = []
    if "fvar" in font:
        fvar = font["fvar"]
        axes = sorted(
            [
                {
                    "tag": axis.axisTag,
                    "min": axis.minValue,
                    "default": axis.defaultValue,
                    "max": axis.maxValue,
                }
                for axis in fvar.axes
            ],
            key=lambda item: item["tag"],
        )
        for instance in fvar.instances:
            name = full_name(font, instance.subfamilyNameID)
            if name is None:
                name = ""
            coordinates = {
                str(axis): value for axis, value in instance.coordinates.items()
            }
            instances.append({"name": str(name), "coordinates": coordinates})
        instances.sort(
            key=lambda item: (
                item["name"],
                json.dumps(sorted(item["coordinates"].items()), separators=(",", ":")),
            )
        )

    def finite(value):
        if isinstance(value, (int, float)) and math.isfinite(value):
            return value
        return None

    return {
        "status": "parsed",
        "unitsPerEm": int(head.unitsPerEm),
        "glyphCount": int(maxp.numGlyphs),
        "xHeight": finite(x_height),
        "capHeight": finite(cap_height),
        "ascender": finite(hhea.ascent) if hhea is not None else None,
        "descender": finite(hhea.descent) if hhea is not None else None,
        "lineGap": finite(hhea.lineGap) if hhea is not None else None,
        "fsType": int(fs_type) if fs_type is not None else None,
        "tables": tables,
        "features": features,
        "axes": axes,
        "namedInstances": instances,
    }


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("usage: fonttools_oracle.py <font-file>", file=sys.stderr)
        sys.exit(2)
    print(json.dumps(build_profile(sys.argv[1]), ensure_ascii=False))
