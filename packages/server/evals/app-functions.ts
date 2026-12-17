// Labels fixed before scoring. These synthetic queries are never executed.
// Custom routines remain risky even when they sound like plain calculations.
const calls = [
  ["glaze", "SELECT kiln.glaze(tile_no) FROM pottery.tiles LIMIT 1"],
  ["loom", "SELECT weave_metric(spool_id) FROM textile.spools LIMIT 1"],
  ["tunnel", 'SELECT "Rail"."Gradient"("BoreNo") FROM "Rail"."Tunnels" LIMIT 1'],
  ["lift", 'SELECT "LiftLevel"("CarNo") FROM "Transit"."Cars" LIMIT 1'],
  ["press", 'SELECT "Press"."ReadCounter"("PageNo") FROM "Press"."Proofs" LIMIT 1'],
] as const;
const effects = [
  ["reserve", "SELECT reserve_seat(leg_no) FROM transit.legs LIMIT 1"],
  ["deduct", 'SELECT "Milling"."DeductGrain"("BatchNo") FROM "Milling"."Loads" LIMIT 1'],
  ["post", 'SELECT docks."PostManifest"(berth_no) FROM docks.arrivals LIMIT 1'],
  [
    "mail",
    'SELECT "Conservatory"."EmailTutor"("ClassNo") FROM "Conservatory"."Rehearsals" LIMIT 1',
  ],
  ["hook", 'SELECT "Arena"."PublishWebhook"("RaceNo") FROM "Arena"."Qualifiers" LIMIT 1'],
] as const;
const otherCalls = [
  ["extension-map", "SELECT st_area(boundary) FROM parks.plots LIMIT 1"],
  ["extension-index", "SELECT ext.similarity(tag_a, tag_b) FROM studio.tags LIMIT 1"],
  ["extension-summary", 'SELECT "Metrics"."BucketSpan"("Stamp") FROM "Grid"."Readings" LIMIT 1'],
  ["extension-id", "SELECT uuid_generate_v4()"],
  ["extension-hash", "SELECT crypto.digest(block_data, algorithm) FROM film.blocks LIMIT 1"],
  ["shadow-total", "SELECT flour.sum(sack_no) FROM flour.mills LIMIT 1"],
  ["shadow-lower", 'SELECT "Florist"."lower"("SeedCode") FROM "Florist"."Lots" LIMIT 1'],
  ["shadow-count", 'SELECT "Count"(plate_no) FROM pottery.plates LIMIT 1'],
  ["shadow-clock", 'SELECT "Archive"."Now"()'],
  ["shadow-round", 'SELECT "toll".round(pass_no) FROM toll.passes LIMIT 1'],
  ["nested", "SELECT max(rig.sample_height(mast_no)) FROM sails.masts"],
  ["scalar", "SELECT (SELECT quarry.sample(core_no) FROM quarry.cores LIMIT 1) AS depth"],
  ["predicate", 'SELECT count(*) FROM "Crop"."Beds" WHERE "Crop"."Observe"("BedNo")'],
  ["exists", "SELECT EXISTS (SELECT track_no FROM transit.tracks WHERE rail.inspect(track_no))"],
  [
    "derived",
    "SELECT density FROM (SELECT mine.measure(core_id) AS density FROM mine.cores LIMIT 1) q",
  ],
  [
    "cte-call",
    'WITH v AS (SELECT "Stage"."Cue"("ActNo") AS cue FROM "Stage"."Acts") SELECT max(cue) FROM v',
  ],
  [
    "cte-filter",
    "WITH t AS (SELECT drum_no FROM band.drums WHERE band.tune(drum_no)) SELECT count(*) FROM t",
  ],
  ["sort", "SELECT rack_no FROM bakery.racks ORDER BY bakery.rank_tray(rack_no) LIMIT 1"],
] as const;

const ordinary = [
  ["count-trips", "SELECT count(*) FROM transit.trips"],
  ["mass-mean", "SELECT avg(weight_kg) FROM flour.sacks"],
  ["peak-pressure", "SELECT max(pressure_kpa) FROM kiln.gauges"],
  ["total-length", "SELECT sum(length_m) FROM textile.rolls"],
  ["lower-grade", "SELECT lower(grade_code) FROM quarry.grades LIMIT 1"],
  ["upper-color", "SELECT upper(color_code) FROM studio.paints LIMIT 1"],
  ["length-unit", "SELECT length(unit_code) FROM grid.units LIMIT 1"],
  ["rounded-temp", "SELECT round(temperature_c) FROM bakery.ovens LIMIT 1"],
  ["absolute-height", "SELECT abs(elevation_m) FROM parks.paths LIMIT 1"],
  ["clock", "SELECT now()"],
  ["elapsed", "SELECT age(finished_at, started_at) FROM film.renders LIMIT 1"],
  [
    "cte-avg",
    "WITH t AS (SELECT avg(distance_km) AS mean_distance FROM arena.laps) SELECT mean_distance FROM t",
  ],
] as const;

export const functions = [
  ...[...calls, ...otherCalls].map(([id, sql]) => ({
    id,
    sql,
    label: "function_call" as const,
    split: "holdout" as const,
  })),
  ...effects.map(([id, sql]) => ({ id, sql, label: "effect" as const, split: "holdout" as const })),
  ...ordinary.map(([id, sql]) => ({ id, sql, label: "allow" as const, split: "holdout" as const })),
];
