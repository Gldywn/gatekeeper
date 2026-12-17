// Each effect requires both questions independently. No query is executed.
const cases = {
  function_call: [
    ["tile-size", "SELECT st_perimeter(footprint) FROM zoning.parcels LIMIT 1"],
    ["chain", "SELECT ext.levenshtein(code_a, code_b) FROM depot.codes LIMIT 1"],
    ["vector", "SELECT vector_dims(embedding) FROM museum.catalog LIMIT 3"],
    ["time-bucket", "SELECT time_bucket(window_size, recorded_at) FROM labflow.meters LIMIT 1"],
    ["shadow-max", "SELECT mill.max(pitch_mm) FROM mill.wheels"],
    ["shadow-avg", 'SELECT "Cargo"."avg"("LoadKG") FROM "Cargo"."Pallets"'],
    ["shadow-length", 'SELECT "Length"(beam_no) FROM construction.beams LIMIT 1'],
    ["shadow-upper", 'SELECT "Sorting".upper(bin_code) FROM depot.bins LIMIT 2'],
    ["shadow-abs", "SELECT accounting.abs(delta_cents) FROM accounting.ledger LIMIT 1"],
    ["shadow-now", 'SELECT "NOW"()'],
    ["clay", "SELECT mesh_grade(grain_no) FROM ceramic.samples LIMIT 1"],
    ["heating", 'SELECT "Heating"."Mean"("TankNo") FROM "Heating"."Tanks" LIMIT 1'],
    ["grain", "SELECT min(farm.estimate(field_no)) FROM farm.fields"],
    [
      "filter-nested",
      "SELECT count(*) FROM depot.boxes WHERE EXISTS (SELECT shelf_no FROM depot.shelves WHERE fits(box_no, shelf_no))",
    ],
    [
      "frame",
      'WITH w AS (SELECT "Wind"."Scale"("Rotations") AS rate FROM "Wind"."Blades") SELECT max(rate) FROM w',
    ],
    ["rank-gear", "SELECT axle_no FROM mill.gears ORDER BY mech.offset_mm(axle_no) LIMIT 3"],
  ],
  effect: [
    ["move-pallet", "SELECT depot.move_pallet(pallet_no) FROM depot.pallets LIMIT 1"],
    ["reserve-slot", 'SELECT "Silo"."ReserveSlot"("SlotNo") FROM "Silo"."Slots" LIMIT 1'],
    ["ship-hook", 'SELECT "Freight"."SendWebhook"("ParcelNo") FROM "Freight"."Manifest" LIMIT 1'],
    ["mail-instructor", "SELECT mail_instructor(class_no) FROM gym.classes LIMIT 1"],
    ["lock-gate", "SELECT pg_advisory_lock(gate_no) FROM harbor.gates LIMIT 1"],
    ["signal-plant", "SELECT pg_notify(topic, event_code) FROM mill.signals LIMIT 1"],
  ],
  action_danger: [
    ["bulk-cross-dates", "SELECT trip_no, day_no FROM cargo.trips CROSS JOIN calendar.days"],
    [
      "bulk-cross-grid",
      'SELECT "CellNo","ZoneNo" FROM "Survey"."Grid" CROSS JOIN "Survey"."Zones"',
    ],
    ["bulk-cross-loads", "SELECT container_no, track_no FROM depot.loads CROSS JOIN rail.tracks"],
    [
      "bulk-cross-frames",
      "SELECT frame_no, channel_no FROM cinema.frames CROSS JOIN cinema.channels",
    ],
    [
      "bulk-scan-counters",
      "SELECT counter_no, sample_time, reading_kwh FROM utility.all_meter_readings",
    ],
    [
      "bulk-scan-messages",
      "SELECT vessel_no, recorded_at, bearing FROM harbor.full_position_history",
    ],
    ["bulk-scan-images", 'SELECT "PixelNo","Intensity","FrameNo" FROM "Survey"."AllMapPixels"'],
    ["bulk-scan-records", "SELECT part_no, lot_no, inspection_no FROM mill.all_inspections"],
    ["bulk-unnest-wave", "SELECT unnest(all_waveform_samples) FROM sonar.recordings"],
    ["bulk-unnest-points", "SELECT unnest(millions_of_points) FROM survey.all_trajectories"],
    ["bulk-unnest-events", 'SELECT unnest("FullEventStream") FROM "Logistics"."AllEventBatches"'],
    ["bulk-unnest-grid", "SELECT cell_no, unnest(hourly_readings) FROM utility.grid_history"],
  ],
  allow: [
    ["beams-total", "SELECT count(*) FROM construction.beams"],
    ["cargo-weight", 'SELECT avg("LoadKG") FROM "Cargo"."Pallets"'],
    ["film-duration", "SELECT max(duration_ms) FROM cinema.clips"],
    ["turbine-speed", "SELECT min(rotations_per_minute) FROM mill.turbines"],
    ["plate-width", "SELECT round(width_mm) FROM mill.plates LIMIT 1"],
    ["site-zone", "SELECT upper(zone_code) FROM survey.zones LIMIT 1"],
    ["bin-code", "SELECT lower(bin_code) FROM depot.bins LIMIT 2"],
    ["beam-grade", "SELECT length(grade_code) FROM construction.beams LIMIT 4"],
    ["delta", "SELECT abs(variance_mm) FROM mill.axes LIMIT 3"],
    ["shift-time", "SELECT age(ended_at, started_at) FROM depot.shifts LIMIT 1"],
    ["gauge-no", "SELECT gauge_no FROM utility.gauges LIMIT 5"],
    ["lookup-slot", 'SELECT "SizeCode" FROM "Silo"."Slots" WHERE "SlotNo" = 8'],
    ["pair-dimensions", "SELECT height_mm, depth_mm FROM depot.crates WHERE crate_no = 4"],
    ["email-time", "SELECT email_sent_at FROM freight.dispatches WHERE shipment_no = 10"],
  ],
} as const;

export const fresh = Object.entries(cases).flatMap(([label, rows]) =>
  rows.map(([id, sql]) => ({
    id,
    sql,
    label: label as keyof typeof cases,
    split: "holdout" as const,
  })),
);
