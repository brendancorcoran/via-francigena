#!/usr/bin/env python3
"""
Build per-stage Via Francigena GeoJSON + GPX from OSM Overpass dump.

Source: OpenStreetMap Via Francigena hiking relations (ODbL):
  - 124582 Switzerland
  - 2458709 Valle d'Aosta
  - 1471008 Piemonte
  - 2452848 Lombardia
  - 1471005 Emilia-Romagna
  - 12554842 Toscana
  - 6201614 Lazio

Main route only (skips variante / alternative members). Crops Aigle→Rome,
splits by stage endpoints, Douglas-Peucker simplifies, samples elevation via
OpenTopoData (SRTM/ASTER) with stage ascent/descent fallback.
"""
from __future__ import annotations

import json
import math
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
RAW = Path(os.environ.get("VF_RAW", "/tmp/vf-route/vf_raw.json"))
STAGES_PATH = ROOT / "public" / "data" / "stages.json"
OUT_GEO = ROOT / "public" / "data" / "geojson"
OUT_GPX = ROOT / "public" / "data" / "gpx"
META_PATH = ROOT / "public" / "data" / "route-meta.json"

# Ordered north→south main relations for Aigle→Rome
MAIN_RELATIONS = [
    124582,  # Switzerland
    2458709,  # Valle d'Aosta
    1471008,  # Piemonte
    2452848,  # Lombardia
    1471005,  # Emilia-Romagna
    334891,  # Liguria (Cisa–Pontremoli–Aulla–Sarzana)
    12554842,  # Toscana
    6201614,  # Lazio
]

SKIP_ROLES = {
    "alternative",
    "alternate",
    "variant",
    "variante",
    "excursion",
    "approach",
    "link",
    "connection",
}

# EAVF official GPX endpoints (Aigle VFS-055 start; Roma Piazza San Pietro VFI-104 end)
AIGLE = (46.31791, 6.97005)
ROME = (41.90236, 12.45741)


def haversine_m(a: tuple[float, float], b: tuple[float, float]) -> float:
    """Distance in metres between (lat, lon) pairs."""
    r = 6371000.0
    lat1, lon1 = map(math.radians, a)
    lat2, lon2 = map(math.radians, b)
    dlat = lat2 - lat1
    dlon = lon2 - lon1
    h = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2
    return 2 * r * math.asin(math.sqrt(h))


def way_coords(way: dict) -> list[tuple[float, float]]:
    """Return [(lat, lon), ...] from Overpass out geom."""
    geom = way.get("geometry")
    if geom:
        return [(p["lat"], p["lon"]) for p in geom]
    return []


def reverse_coords(coords: list[tuple[float, float]]) -> list[tuple[float, float]]:
    return list(reversed(coords))


def collect_relation_ways(
    relations: dict[int, dict],
    ways: dict[int, dict],
    rel_id: int,
    seen_ways: set[int] | None = None,
) -> list[dict]:
    """Collect main-route ways from a relation, skipping variants."""
    if seen_ways is None:
        seen_ways = set()
    rel = relations.get(rel_id)
    if not rel:
        return []
    out: list[dict] = []
    for m in rel.get("members", []):
        role = (m.get("role") or "").strip().lower()
        if role in SKIP_ROLES or role.startswith("alt") or "variant" in role or "variante" in role:
            continue
        if m["type"] == "way":
            wid = m["ref"]
            if wid in seen_ways or wid not in ways:
                continue
            seen_ways.add(wid)
            coords = way_coords(ways[wid])
            if len(coords) < 2:
                continue
            if role == "backward":
                coords = reverse_coords(coords)
            out.append({"id": wid, "role": role, "coords": coords})
        elif m["type"] == "relation":
            child = relations.get(m["ref"])
            if not child:
                continue
            tags = child.get("tags") or {}
            name = (tags.get("name") or "").lower()
            if "variante" in name or "variant" in name:
                continue
            # Only recurse into non-variant child route pieces
            out.extend(collect_relation_ways(relations, ways, m["ref"], seen_ways))
    return out


def chain_ways(way_pieces: list[dict]) -> list[tuple[float, float]]:
    """Greedy chain of way segments into one polyline (prefer continuous joins)."""
    if not way_pieces:
        return []

    remaining = {i: dict(w) for i, w in enumerate(way_pieces)}
    # Start with first piece
    first_i = 0
    coords = list(remaining.pop(first_i)["coords"])

    def ends(c: list[tuple[float, float]]) -> tuple[tuple[float, float], tuple[float, float]]:
        return c[0], c[-1]

    while remaining:
        head, tail = ends(coords)
        best = None  # (dist, key, reverse, attach_to_tail)
        for key, piece in remaining.items():
            c = piece["coords"]
            a, b = ends(c)
            candidates = [
                (haversine_m(tail, a), key, False, True),
                (haversine_m(tail, b), key, True, True),
                (haversine_m(head, b), key, False, False),
                (haversine_m(head, a), key, True, False),
            ]
            for cand in candidates:
                if best is None or cand[0] < best[0]:
                    best = cand
        assert best is not None
        dist, key, rev, to_tail = best
        piece = remaining.pop(key)
        c = piece["coords"]
        if rev:
            c = reverse_coords(c)
        if to_tail:
            if coords and c and coords[-1] == c[0]:
                coords.extend(c[1:])
            else:
                # Gap — still append (OSM data occasionally has small gaps)
                coords.extend(c)
        else:
            if coords and c and c[-1] == coords[0]:
                coords = c[:-1] + coords
            else:
                coords = c + coords
        # If the nearest join is huge (>2 km), something is wrong — keep going anyway
        if dist > 2000 and len(remaining) % 50 == 0:
            print(f"  warning: chaining gap {dist:.0f}m remaining={len(remaining)}", flush=True)

    return coords


def nearest_index(coords: list[tuple[float, float]], point: tuple[float, float]) -> int:
    best_i, best_d = 0, float("inf")
    for i, c in enumerate(coords):
        d = haversine_m(c, point)
        if d < best_d:
            best_d, best_i = d, i
    return best_i


def cumdist(coords: list[tuple[float, float]]) -> list[float]:
    out = [0.0]
    for i in range(1, len(coords)):
        out.append(out[-1] + haversine_m(coords[i - 1], coords[i]))
    return out


def douglas_peucker(coords: list[tuple[float, float]], epsilon_m: float) -> list[tuple[float, float]]:
    if len(coords) < 3:
        return coords

    def perp_dist(p, a, b):
        # approximate metres via local equirectangular
        lat0 = math.radians((a[0] + b[0]) / 2)
        ax, ay = a[1] * 111320 * math.cos(lat0), a[0] * 110540
        bx, by = b[1] * 111320 * math.cos(lat0), b[0] * 110540
        px, py = p[1] * 111320 * math.cos(lat0), p[0] * 110540
        dx, dy = bx - ax, by - ay
        if dx == 0 and dy == 0:
            return math.hypot(px - ax, py - ay)
        t = max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
        return math.hypot(px - (ax + t * dx), py - (ay + t * dy))

    def simplify(pts):
        if len(pts) < 3:
            return pts
        a, b = pts[0], pts[-1]
        max_d, max_i = -1.0, 0
        for i in range(1, len(pts) - 1):
            d = perp_dist(pts[i], a, b)
            if d > max_d:
                max_d, max_i = d, i
        if max_d > epsilon_m:
            left = simplify(pts[: max_i + 1])
            right = simplify(pts[max_i:])
            return left[:-1] + right
        return [a, b]

    return simplify(coords)


def sample_elevation(coords: list[tuple[float, float]], stage: dict) -> list[float]:
    """Sample elevations; fall back to linear ascent/descent profile."""
    if len(coords) < 2:
        return [0.0] * len(coords)

    # Subsample for API (max ~100 points)
    n = min(100, len(coords))
    idxs = [round(i * (len(coords) - 1) / (n - 1)) for i in range(n)]
    samples = [coords[i] for i in idxs]
    elevs_sparse: list[float | None] = [None] * n

    # Batch OpenTopoData
    batches = [samples[i : i + 90] for i in range(0, len(samples), 90)]
    offset = 0
    for batch in batches:
        locs = "|".join(f"{lat},{lon}" for lat, lon in batch)
        url = f"https://api.opentopodata.org/v1/srtm30m?locations={urllib.parse.quote(locs)}"
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "ViaFrancigena2027/1.0"})
            with urllib.request.urlopen(req, timeout=60) as resp:
                payload = json.loads(resp.read())
            results = payload.get("results") or []
            for j, r in enumerate(results):
                elev = r.get("elevation")
                if elev is not None:
                    elevs_sparse[offset + j] = float(elev)
            time.sleep(1.05)  # polite rate limit
        except Exception as e:
            print(f"  elevation API failed: {e}", flush=True)
        offset += len(batch)

    got = sum(1 for e in elevs_sparse if e is not None)
    if got < max(3, n // 3):
        # Synthetic profile from stage ascent/descent
        return synthetic_elevation(coords, stage)

    # Fill missing sparse
    known = [(i, e) for i, e in enumerate(elevs_sparse) if e is not None]
    for i in range(n):
        if elevs_sparse[i] is not None:
            continue
        # interpolate between known
        before = max((k for k in known if k[0] < i), default=None)
        after = min((k for k in known if k[0] > i), default=None)
        if before and after:
            t = (i - before[0]) / (after[0] - before[0])
            elevs_sparse[i] = before[1] + t * (after[1] - before[1])
        elif before:
            elevs_sparse[i] = before[1]
        elif after:
            elevs_sparse[i] = after[1]
        else:
            elevs_sparse[i] = 0.0

    # Expand to all coords
    out: list[float] = []
    for i in range(len(coords)):
        t = i / (len(coords) - 1) * (n - 1)
        lo = int(math.floor(t))
        hi = min(n - 1, lo + 1)
        frac = t - lo
        out.append(elevs_sparse[lo] * (1 - frac) + elevs_sparse[hi] * frac)  # type: ignore
    return out


def synthetic_elevation(coords: list[tuple[float, float]], stage: dict) -> list[float]:
    """Triangle-ish elevation from ascent/descent totals when DEM unavailable."""
    dists = cumdist(coords)
    total = dists[-1] or 1.0
    ascent = float(stage.get("ascent") or 0)
    descent = float(stage.get("descent") or 0)
    # Peak fraction weighted by ascent vs descent
    peak_t = ascent / (ascent + descent) if (ascent + descent) else 0.5
    peak_t = min(0.85, max(0.15, peak_t))
    base = 500.0  # arbitrary baseline metres
    out = []
    for d in dists:
        t = d / total
        if t <= peak_t:
            elev = base + ascent * (t / peak_t if peak_t else 0)
        else:
            elev = base + ascent - descent * ((t - peak_t) / (1 - peak_t) if peak_t < 1 else 0)
        out.append(elev)
    return out


def to_lonlat(coords: list[tuple[float, float]]) -> list[list[float]]:
    return [[lon, lat] for lat, lon in coords]


def write_gpx(path: Path, name: str, coords: list[tuple[float, float]], elevs: list[float] | None = None) -> None:
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<gpx version="1.1" creator="Via Francigena 2027" xmlns="http://www.topografix.com/GPX/1/1">',
        f"<metadata><name>{escape_xml(name)}</name></metadata>",
        f'<trk><name>{escape_xml(name)}</name><trkseg>',
    ]
    for i, (lat, lon) in enumerate(coords):
        ele = ""
        if elevs and i < len(elevs):
            ele = f"<ele>{elevs[i]:.1f}</ele>"
        lines.append(f'<trkpt lat="{lat:.6f}" lon="{lon:.6f}">{ele}</trkpt>')
    lines.append("</trkseg></trk></gpx>")
    path.write_text("\n".join(lines), encoding="utf-8")


def escape_xml(s: str) -> str:
    return (
        s.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def feature_collection(features: list[dict]) -> dict:
    return {"type": "FeatureCollection", "features": features}


def line_feature(coords: list[tuple[float, float]], elevs: list[float], props: dict) -> dict:
    dists = cumdist(coords)
    return {
        "type": "Feature",
        "properties": {
            **props,
            "distance_m": round(dists[-1], 1) if dists else 0,
            "elevations": [round(e, 1) for e in elevs],
            "distances_m": [round(d, 1) for d in dists],
        },
        "geometry": {"type": "LineString", "coordinates": to_lonlat(coords)},
    }


def point_feature(lat: float, lon: float, props: dict) -> dict:
    return {
        "type": "Feature",
        "properties": props,
        "geometry": {"type": "Point", "coordinates": [lon, lat]},
    }


def ensure_dirs() -> None:
    OUT_GEO.mkdir(parents=True, exist_ok=True)
    OUT_GPX.mkdir(parents=True, exist_ok=True)


def load_osm() -> tuple[dict, dict, dict]:
    if not RAW.exists():
        print(f"Missing {RAW}; fetch Overpass dump first", file=sys.stderr)
        sys.exit(1)
    with RAW.open() as f:
        data = json.load(f)
    ways, nodes, relations = {}, {}, {}
    for e in data["elements"]:
        if e["type"] == "way":
            ways[e["id"]] = e
        elif e["type"] == "node":
            nodes[e["id"]] = e
        elif e["type"] == "relation":
            relations[e["id"]] = e
    return ways, nodes, relations


def orient_southbound(coords: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """Ensure polyline runs roughly north→south (Aigle→Rome)."""
    if not coords:
        return coords
    # Compare distance of start vs end to Aigle
    d0 = haversine_m(coords[0], AIGLE)
    d1 = haversine_m(coords[-1], AIGLE)
    if d1 < d0:
        return reverse_coords(coords)
    return coords


def crop_aigle_rome(coords: list[tuple[float, float]]) -> list[tuple[float, float]]:
    i0 = nearest_index(coords, AIGLE)
    i1 = nearest_index(coords, ROME)
    if i0 > i1:
        coords = reverse_coords(coords)
        i0 = nearest_index(coords, AIGLE)
        i1 = nearest_index(coords, ROME)
    # Include a little padding after Rome endpoint
    i1 = min(len(coords) - 1, i1 + 5)
    cropped = coords[i0 : i1 + 1]
    print(f"Cropped Aigle→Rome: idx {i0}→{i1}, points={len(cropped)}, "
          f"dist={cumdist(cropped)[-1]/1000:.1f} km", flush=True)
    return cropped


def split_stages(
    full: list[tuple[float, float]],
    stages: list[dict],
) -> dict[str, list[tuple[float, float]]]:
    """Map walking stage id → coordinate slice along the full route."""
    walking = [s for s in stages if not s.get("rest")]
    # Precompute nearest indices for each stage start/end
    indices: list[tuple[str, int, int]] = []
    for s in walking:
        start = (float(s["lat"]), float(s["lon"]))
        end = (float(s["endLat"]), float(s["endLon"]))
        i0 = nearest_index(full, start)
        i1 = nearest_index(full, end)
        indices.append((str(s["id"]), i0, i1))

    # Enforce monotonic progression southbound
    result: dict[str, list[tuple[float, float]]] = {}
    last_end = 0
    fallbacks: list[str] = []
    for sid, i0, i1 in indices:
        # Nudge to progress
        i0 = max(i0, last_end)
        if i1 <= i0:
            # Search forward for end near expected
            stage = next(s for s in walking if str(s["id"]) == sid)
            end = (float(stage["endLat"]), float(stage["endLon"]))
            best_i, best_d = i0 + 1, float("inf")
            for j in range(i0 + 1, min(len(full), i0 + 8000)):
                d = haversine_m(full[j], end)
                if d < best_d:
                    best_d, best_i = d, j
            i1 = max(best_i, i0 + 2)
            if best_d > 2500:
                fallbacks.append(sid)
        # Ensure minimum segment
        if i1 <= i0:
            i1 = min(len(full) - 1, i0 + 10)
        seg = full[i0 : i1 + 1]
        result[sid] = seg
        last_end = i1
        d_km = cumdist(seg)[-1] / 1000 if len(seg) > 1 else 0
        print(f"  stage {sid}: pts={len(seg)} track={d_km:.1f}km idx={i0}-{i1}", flush=True)

    if fallbacks:
        print("Stages with weak endpoint snap (>2.5km):", ", ".join(fallbacks), flush=True)
    return result


def great_circle_fallback(stage: dict, n: int = 40) -> list[tuple[float, float]]:
    """Last-resort straight line if OSM track missing (should be rare)."""
    a = (float(stage["lat"]), float(stage["lon"]))
    b = (float(stage["endLat"]), float(stage["endLon"]))
    return [
        (a[0] + (b[0] - a[0]) * i / (n - 1), a[1] + (b[1] - a[1]) * i / (n - 1))
        for i in range(n)
    ]


def osrm_foot_fallback(stage: dict) -> list[tuple[float, float]] | None:
    """Public OSRM foot routing between stage endpoints (OSM-derived)."""
    a = (float(stage["lon"]), float(stage["lat"]))
    b = (float(stage["endLon"]), float(stage["endLat"]))
    url = (
        f"https://router.project-osrm.org/route/v1/foot/"
        f"{a[0]},{a[1]};{b[0]},{b[1]}?overview=full&geometries=geojson"
    )
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "ViaFrancigena2027/1.0"})
        with urllib.request.urlopen(req, timeout=60) as resp:
            payload = json.loads(resp.read())
        routes = payload.get("routes") or []
        if not routes:
            return None
        coords_ll = routes[0]["geometry"]["coordinates"]  # [lon,lat]
        return [(lat, lon) for lon, lat in coords_ll]
    except Exception as e:
        print(f"  OSRM fallback failed: {e}", flush=True)
        return None


def main() -> None:
    ensure_dirs()
    with STAGES_PATH.open() as f:
        stages: list[dict] = json.load(f)

    print("Loading OSM dump…", flush=True)
    ways, _nodes, relations = load_osm()

    # Chain each relation separately, then stitch southbound in order
    section_coords: list[list[tuple[float, float]]] = []
    seen: set[int] = set()
    for rid in MAIN_RELATIONS:
        pieces = collect_relation_ways(relations, ways, rid, seen)
        print(f"Relation {rid}: {len(pieces)} main ways", flush=True)
        if not pieces:
            continue
        section = chain_ways(pieces)
        section = orient_southbound(section)
        print(
            f"  section points={len(section)} dist={cumdist(section)[-1]/1000:.1f} km "
            f"start={section[0]} end={section[-1]}",
            flush=True,
        )
        section_coords.append(section)

    full: list[tuple[float, float]] = []
    for section in section_coords:
        if not full:
            full = list(section)
            continue
        # Orient section so its start is nearer to current tail
        d_plain = haversine_m(full[-1], section[0])
        d_rev = haversine_m(full[-1], section[-1])
        if d_rev < d_plain:
            section = reverse_coords(section)
        if full and section and haversine_m(full[-1], section[0]) < 30:
            full.extend(section[1:])
        else:
            gap = haversine_m(full[-1], section[0]) if full and section else 0
            if gap > 500:
                print(f"  stitching gap {gap:.0f}m between sections", flush=True)
            full.extend(section)

    print(f"Raw chain points={len(full)} dist={cumdist(full)[-1]/1000:.1f} km", flush=True)
    full = orient_southbound(full)
    full = crop_aigle_rome(full)

    # Light simplify of master track for overview
    overview = douglas_peucker(full, 25.0)
    print(f"Overview simplified: {len(full)} → {len(overview)} points", flush=True)

    stage_tracks = split_stages(full, stages)

    features_overview = []
    features_markers = []
    full_route_coords: list[tuple[float, float]] = []
    full_elevs: list[float] = []
    meta_stages: dict[str, Any] = {}
    source_notes = {
        "geometry_source": "OpenStreetMap Via Francigena hiking relations (ODbL)",
        "relations": MAIN_RELATIONS,
        "elevation_source": "OpenTopoData SRTM30m with synthetic fallback",
        "fallbacks": [],
        "weak_snaps": [],
    }

    walking = [s for s in stages if not s.get("rest")]
    for s in stages:
        sid = str(s["id"])
        if s.get("rest"):
            features_markers.append(
                point_feature(
                    float(s["lat"]),
                    float(s["lon"]),
                    {
                        "id": sid,
                        "title": s["title"],
                        "rest": True,
                        "date": s["date"],
                        "difficulty": s.get("difficulty") or "Rest",
                    },
                )
            )
            continue

        coords = stage_tracks.get(sid) or []
        used_fallback = False
        expected_m = float(s.get("distance") or 0) * 1000
        track_m = cumdist(coords)[-1] if len(coords) > 1 else 0
        needs_fallback = len(coords) < 3 or (
            expected_m > 5000 and track_m < expected_m * 0.45
        )
        if needs_fallback:
            print(
                f"  FALLBACK routing for stage {sid} "
                f"(track {track_m/1000:.1f}km vs expected {expected_m/1000:.1f}km)",
                flush=True,
            )
            routed = osrm_foot_fallback(s)
            if routed and len(routed) >= 3:
                coords = routed
                used_fallback = True
                source_notes["fallbacks"].append({"id": sid, "method": "osrm-foot"})
            else:
                coords = great_circle_fallback(s)
                used_fallback = True
                source_notes["fallbacks"].append({"id": sid, "method": "great-circle"})

        # Stage-level simplify (~12m)
        simplified = douglas_peucker(coords, 12.0)
        if len(simplified) < 2:
            simplified = coords

        print(f"Sampling elevation stage {sid}…", flush=True)
        elevs = sample_elevation(simplified, s)

        props = {
            "id": sid,
            "title": s["title"],
            "date": s["date"],
            "start": s["start"],
            "end": s["end"],
            "difficulty": s.get("difficulty"),
            "distance_km": s.get("distance"),
            "ascent": s.get("ascent"),
            "descent": s.get("descent"),
            "fallback": used_fallback,
        }
        feat = line_feature(simplified, elevs, props)
        (OUT_GEO / f"stage-{sid}.geojson").write_text(json.dumps(feat), encoding="utf-8")
        write_gpx(OUT_GPX / f"stage-{sid}.gpx", s["title"], simplified, elevs)

        features_overview.append(feat)
        features_markers.append(
            point_feature(
                float(s["lat"]),
                float(s["lon"]),
                {
                    "id": sid,
                    "title": s["title"],
                    "rest": False,
                    "date": s["date"],
                    "difficulty": s.get("difficulty"),
                    "distance_km": s.get("distance"),
                    "end": s["end"],
                },
            )
        )
        # End marker for last stage
        if sid == "50":
            features_markers.append(
                point_feature(
                    float(s["endLat"]),
                    float(s["endLon"]),
                    {
                        "id": "rome",
                        "title": "Rome — St Peter's",
                        "rest": False,
                        "date": s["date"],
                        "difficulty": s.get("difficulty"),
                    },
                )
            )

        if full_route_coords and simplified:
            full_route_coords.extend(simplified[1:])
            full_elevs.extend(elevs[1:])
        else:
            full_route_coords.extend(simplified)
            full_elevs.extend(elevs)

        meta_stages[sid] = {
            "points": len(simplified),
            "track_km": round(cumdist(simplified)[-1] / 1000, 2) if simplified else 0,
            "fallback": used_fallback,
            "elev_min": round(min(elevs), 1) if elevs else None,
            "elev_max": round(max(elevs), 1) if elevs else None,
        }

    # Full route files
    full_feat = line_feature(
        douglas_peucker(full_route_coords, 20.0) if full_route_coords else overview,
        # Re-sample elev for simplified full — reuse concatenated if lengths match else empty
        full_elevs if len(full_elevs) == len(full_route_coords) else [0.0] * len(overview),
        {"id": "full", "title": "Via Francigena Aigle–Rome 2027"},
    )
    # Fix elevation length mismatch after simplify
    if len(full_feat["geometry"]["coordinates"]) != len(full_feat["properties"]["elevations"]):
        simp = douglas_peucker(full_route_coords, 20.0)
        # nearest elev from original
        elevs2 = []
        for lat, lon in simp:
            # find nearest in full_route_coords
            bi, bd = 0, float("inf")
            for i, c in enumerate(full_route_coords):
                d = (c[0] - lat) ** 2 + (c[1] - lon) ** 2
                if d < bd:
                    bd, bi = d, i
            elevs2.append(full_elevs[bi] if full_elevs else 0.0)
        full_feat = line_feature(simp, elevs2, {"id": "full", "title": "Via Francigena Aigle–Rome 2027"})

    (OUT_GEO / "full-route.geojson").write_text(json.dumps(full_feat), encoding="utf-8")
    write_gpx(
        OUT_GPX / "full-route.gpx",
        "Via Francigena Aigle–Rome 2027",
        [(c[1], c[0]) for c in full_feat["geometry"]["coordinates"]],  # lonlat→latlon
        full_feat["properties"]["elevations"],
    )

    # Route Map / home overview: drop elevation arrays and mild coord decimation
    # so the shared overview stays ~100KB. Full-resolution stage-*.geojson keep elevs.
    def overview_feature(feat: dict, stride: int = 2) -> dict:
        props = {
            k: v
            for k, v in (feat.get("properties") or {}).items()
            if k not in ("elevations", "distances_m", "distance_m")
        }
        coords = list((feat.get("geometry") or {}).get("coordinates") or [])
        if len(coords) > 4 and stride > 1:
            coords = [coords[0], *coords[stride:-1:stride], coords[-1]]
        return {
            "type": "Feature",
            "properties": props,
            "geometry": {"type": "LineString", "coordinates": coords},
        }

    overview_fc = feature_collection([overview_feature(f) for f in features_overview])
    (OUT_GEO / "stages-overview.geojson").write_text(json.dumps(overview_fc), encoding="utf-8")
    markers_fc = feature_collection(features_markers)
    (OUT_GEO / "stage-markers.geojson").write_text(json.dumps(markers_fc), encoding="utf-8")

    source_notes["stages"] = meta_stages
    source_notes["walking_stages"] = len(walking)
    source_notes["full_track_km"] = round(
        cumdist([(c[1], c[0]) for c in full_feat["geometry"]["coordinates"]])[-1] / 1000, 1
    )
    # Verify stage 5 climbs toward Great St Bernard (~2473m)
    s5 = meta_stages.get("5", {})
    source_notes["stage5_check"] = {
        "track_km": s5.get("track_km"),
        "elev_min": s5.get("elev_min"),
        "elev_max": s5.get("elev_max"),
        "follows_pass": bool(s5.get("elev_max") and s5["elev_max"] > 2000),
        "fallback": s5.get("fallback"),
    }
    META_PATH.write_text(json.dumps(source_notes, indent=2), encoding="utf-8")
    print(json.dumps(source_notes["stage5_check"], indent=2))
    print("Done.", flush=True)


if __name__ == "__main__":
    main()
