# Asset Contract — 雾层九重

Every asset placed under `assets/` and registered in `assets/manifest.json` must follow
this contract. The runtime (`js/assets.js`) treats missing keys as "use procedural
fallback", so a bad asset degrades instead of crashing — but it will look wrong.

## Units & orientation

- **Unit: metres.** 1 Blender unit = 1 m. No unit scaling in the exporter.
- **Up axis: Y-up.** glTF default; do not bake a Z-up rotation into the node.
- **Vehicle forward: +Z.** The nose of the car points down +Z, roof up +Y.
- **Origin: ground-contact centre.** The model sits on Y = 0, centred on X/Z.
  Wheels touch Y = 0 with no offset; buildings and props rest on Y = 0.

## Budgets

| Kind | Triangles | Notes |
|---|---|---|
| Car | ≤ 15 000 | includes wheels and interior shell |
| Ped | ≤ 3 000 | one skinned mesh, ≤ 40 bones |
| Building part | ≤ 2 000 | one reusable module (floor, facade panel, stair) |
| Prop | ≤ 1 500 | street furniture, signs, debris |

## Textures

- Max **1024 × 1024**. Larger images are rejected at review.
- **WebP** preferred, **PNG** accepted (alpha). No JPEG, no TGA, no PSD.
- **PBR metal/rough workflow** only: `baseColor`, `metallicRoughness`, `normal`, optional
  `emissive`. Keep the texture count per asset minimal.
- **No baked lighting.** Do not bake AO, sun shadows, or neon glow into base colour;
  the game lights the world at runtime (night neon is emissive, not baked).

## Naming

```
car_<type>              e.g. car_sedan, car_taxi, car_van
ped_<role>_<a|b|c>      e.g. ped_courier_a, ped_street_b
bld_<kind>              e.g. bld_tower, bld_shopfront, bld_stilt_house
prop_<name>             e.g. prop_streetlamp, prop_ramp_sign
```

Each model also needs a `_lod1` sibling key (e.g. `car_sedan` → `car_sedan_lod1`)
registered in the manifest, with the reduced mesh at roughly half the triangle budget.
