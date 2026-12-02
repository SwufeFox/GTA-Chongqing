export const LAND_COVER = {
  unknown: 0,
  developed: 1,
  fields: 2,
  grass: 3,
  forest: 4,
};

export function landCoverForKind(kind) {
  if (/^(landuse:forest|natural:wood)$/.test(kind)) return LAND_COVER.forest;
  if (/^landuse:(farmland|orchard|vineyard|farmyard)$/.test(kind)) return LAND_COVER.fields;
  if (/^(leisure:(park|garden|playground|nature_reserve|recreation_ground)|landuse:(grass|meadow|cemetery|recreation_ground|village_green)|natural:(grassland|scrub))$/.test(kind)) {
    return LAND_COVER.grass;
  }
  if (/^(landuse:(residential|commercial|industrial|retail|construction|brownfield|railway|institutional|religious)|leisure:(pitch|track|stadium|sports_centre)|aeroway:aerodrome)$/.test(kind)) {
    return LAND_COVER.developed;
  }
  return LAND_COVER.unknown;
}
