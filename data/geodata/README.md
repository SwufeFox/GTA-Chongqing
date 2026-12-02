# Real map geodata

This directory holds the checked-in offline snapshot used by
`assets/maps/chongqing-central.js`. The game never fetches map data at runtime.

## Sources

| Layer | Source | Snapshot / file | License |
|---|---|---|---|
| Roads, buildings, water, land cover, boundaries, POIs | OpenStreetMap via Overpass API | `source/chongqing-overpass.json`, timestamp `2026-11-24T21:21:23Z`, SHA-256 `821c4647160567ff482024733e046ef4cab19aa0b718919f0e9fed6fcc665dca` | ODbL 1.0 |
| Elevation | USGS SRTM 1 arc-second global (SRTMGL1), tile `N29E106` | `source/srtm/N29E106.hgt`, 3601 × 3601 signed big-endian samples, SHA-256 `dcc56a916c281a8e9599344cbf5d3569df56ad24c736f745bf7fdbab3d1dc8ba` | Publicly distributed USGS data |

OSM source URL used for the snapshot: `https://ovp.dresel.systems/api-as/interpreter`.
The bounded query covers `(29.497, 106.440, 29.741, 106.668)` and requests ways,
relations, and tagged nodes for highways, buildings, waterways, water, land use,
leisure, administrative boundaries, transport, amenity, historic, tourism, and
aeroway features.

SRTM source URL: `https://s3.amazonaws.com/elevation-tiles-prod/skadi/N29/N29E106.hgt.gz`.
The HGT tile has no SRTM void samples in this coverage (`hgtVoidSamplesFilled: 0`).

## Projection and coordinate convention

- Horizontal CRS: WGS84 / UTM zone 48N (`EPSG:32648`).
- Origin: Jiefangbei, `29.5601078, 106.5733671` (OSM node `12076308918`).
- Game coordinates: `x = easting - origin.eastingMeters`,
  `z = origin.northingMeters - northing`.
- Raster: 30 m cells, 724 × 903, row 0 on the north edge.
- Vertical datum: median SRTM elevation inside the mapped Yangtze and Jialing
  riverbanks (`terrain.datumMeters` in the generated module).

## Regeneration

```bash
npm run map:import
```

The importer reads:

- `data/geodata/story-anchors.json`
- `data/geodata/source/chongqing-overpass.json`
- `data/geodata/source/srtm/N29E106.hgt`

and writes `assets/maps/chongqing-central.js`. It validates bounds, finite
elevations, closed rings, duplicate IDs, stable sorting, story-anchor
reachability, and the UTM control-point round trip before writing.

Determinism: the importer sorts every feature collection by stable OSM ID,
uses no `Math.random`, and packs coordinates/rasters into fixed-order base64
buffers. Two runs on the same inputs produce the same module hash.

## Ground and water

- Land elevation comes from the SRTM sample at each 30 m cell centre. The terrain
  mesh, collision height, and map relief share those samples.
- The Yangtze and Jialing use OSM bank and island polygons. The runtime blends
  the near-bank profile into the SRTM heights and uses a 5 m mesh at the shore.
  Other mapped water areas use their local SRTM median. Waterways mapped only as
  lines follow the surface with their tagged or class-default width.
- Tagged woodland, grass, farmland, and developed areas determine ground cover.
  Building geometry preserves mapped corners and courtyard rings at decimeter
  resolution. The building entries retain tagged roof shapes, roof height,
  surface materials and minimum heights where available. The named landmarks
  use authored geometry on the measured footprints.
  Landmark proportions follow the Chongqing construction archives for
  [洪崖洞](https://zfcxjw.cq.gov.cn/cqcjdag/csjy/202504/t20250416_14526589.html)
  and [解放碑](https://zfcxjw.cq.gov.cn/cqcjdag/csjy/202505/t20250515_14624256.html),
  and the municipal heritage listing for [人民大礼堂](https://whlyw.cq.gov.cn/zjwl/yzq/cqwlzy/zqwwzy/202405/t20240514_13203775.html).

## Road grading

- Off-road terrain keeps the sampled SRTM elevation.
- Land road cells are relaxed so adjacent same-level road cells differ by at
  most `MAX_CLIMB = 4.5 m / 30 m`.
- Water crossings with at least 3 raster cells store their deck elevations
  separately from the terrain. Shorter culverts are graded to the nearby road.
- `bridge=viaduct` is retained in the exported roads. Marked riverbank viaducts
  use a separate deck profile with piers and guardrails. Unspecified carriageway
  widths on one-way viaducts are derived from the tagged lane count.
- The import preserves `man_made=pier` and `floating=yes` on mapped footways.
  Riverside docks have a deck for walking above the normal river datum.
- Steep sections of mapped `highway=steps` use the local terrain profile to lay
  out treads shared by the mesh and the walking surface.
- Bridge abutment grades follow transitions along the mapped road centreline.
  Remaining bridge-deck or abutment steps above 4.5 m appear in
  `MAP_DATA.roadStats.bridgeGradeExceptions` with the OSM feature ID.

## Rail transit

- The game imports both tracks for Lines 1 and 2 by shared OSM way-node IDs.
  The playable area covers 磁器口–朝天门 (17 stops) and 较场口–马王场 (15 stops).
- Track and stop positions come from the snapshot. The runtime estimates rail
  elevations from terrain, bridge and tunnel tags. Both tracks through the
  李子坝 station building share the elevated passage treatment.
- The snapshot has no tagged subway entrances. Connected mapped station
  approaches are used when available. Other game entrances are placed on safe
  ground near the station. Service frequency and interiors are gameplay designs.

## Story anchors

`story-anchors.json` records the real OSM reference for each fictional mission
site. Anchors are snapped to the largest connected road component and to a
land parcel beside it; the generated module stores both the requested WGS84
point and the snapped `x/z/cx/cy`. The importer fails if an anchor cannot be
placed in bounds or on the connected network.

## License notices

OpenStreetMap data is © OpenStreetMap contributors and is distributed under the
Open Database License (ODbL) 1.0: <https://www.openstreetmap.org/copyright>.
The generated map database (`assets/maps/chongqing-central.js` and the source
files in this directory) is offered under ODbL 1.0. The game code remains under
the repository's MIT license.

USGS SRTM elevation data is publicly distributed by the U.S. Geological Survey;
see <https://www.usgs.gov/centers/eros/science/usgs-eros-archive-digital-elevation-shuttle-radar-topography-mission-srtm-1>.
