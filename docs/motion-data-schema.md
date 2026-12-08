# Motion annotation import format

## Collect TB2 media

`scripts/collect_tb2_media.py` imports beta links and board layers from a read-only public Tension Board 2 SQLite dump. It also scans the manufacturer's TB2 pages and reads the project's existing photo references. [BoardLib's database documentation](https://github.com/lemeryfertitta/BoardLib#databases-) describes the bundled SQLite dump in the public Android app.

```sh
python3 scripts/collect_tb2_media.py \
  --db data/media-research/sources/tb2-public-5.0.7.sqlite --official --download-images 350
```

`data/media-research/tb2-media.jsonl` holds one row per unique media item. A row may reference several climbs. Each relation retains the climb ID and title, layout, reported angle, and grade at that angle when available. `fits_12x12` indicates that the route's hold extents fit the 12×12 wall. The footage may show a different board size. An Instagram post whose media type is unknown stays a `beta_post`. The images cache includes diagrams, photos, and thumbnails. Public references carry an unreviewed rights status and stay outside the training input.

## Build the generator and replay references

```sh
python3 scripts/build_tb2_setting_data.py
python3 scripts/train_route_evaluator.py \
  --db data/media-research/sources/tb2-public-5.0.7.sqlite --epochs 550
python3 scripts/build_pages.py
```

The setting asset indexes 21,782 mapped community problems at 40°, including versions considered equivalent under left/right reflection. It includes 423 additional examples distributed by grade and route shape. The media catalogue is used to prioritize templates that have beta available for review. Video and image files are absent from the browser build. The grade and rating evaluator trains on SQLite route metadata and tests on previously unbundled hand layouts, grouped with their mirrors.

The same setting asset includes pacing medians calculated from the licensed contact intervals. It uses consecutive distinct grips on the same limb and transfer gaps from 120 ms to 3 seconds. The medians are 680 ms for 417 hand transfers and 920 ms for 314 foot transfers. These describe vertical-wall pacing. The replay constrains timing and joint paths using the TB2 geometry and keeps its planted contacts fixed.

## Benchmark tracking on labeled climbing footage

[The Way Up](https://zenodo.org/records/15196867) by Anna Maschek and David Schedl publishes its compact videos and contact annotations under CC BY 4.0. The fetcher requests the compact 720×1280 videos and their annotations from the archive. A rerun checks the size and ZIP checksum before reusing each local file.

```sh
python3 scripts/fetch_way_up.py --clips 22 --budget-mib 600
python3 -m pip install 'mediapipe==0.10.21' 'opencv-contrib-python<4.12'
python3 scripts/benchmark_climbing_pose.py \
  --model data/media-research/sources/pose-landmarker-lite.task --clips 4
```

The benchmark writes image landmarks, body-relative model landmarks, author-labeled contact IDs and occlusion flags at the sampled source timestamps. Its report measures whether a confident limb endpoint lands within 15 pixels of its annotated active hold. The denominator includes every sampled, visible, labeled hold contact, including ones where the tracker missed the pose. The clips share two routes on a vertical wall. Use the benchmark to check tracking and contact visibility. Keep this footage out of the TB2-specific replay-validation set. Group clips by `participant_group` before comparing results across splits.

## Import reviewed TB2 clips

Save a ClimbGen analysis review after marking the four board corners and manually confirming contact intervals. Provide a version-1 manifest with a `reviews` array. Paths are relative to the manifest.

```json
{
  "schema_version": 1,
  "reviews": [{
    "review": "clip-001-analysis.json",
    "sequence_id": "clip-001",
    "source": {
      "dataset": "Consented TB2 sessions",
      "license": "Participant-approved model training",
      "participant_group": "climber-001",
      "rights": { "training_permitted": true }
    }
  }]
}
```

```sh
node scripts/import_tb2_reviews.cjs review-manifest.json annotations.json
python3 scripts/prepare_motion_data.py annotations.json motion.jsonl
```

The importer recomputes the board calibration and pose from the saved landmarks. It carries through manually confirmed hold IDs and drops frames with poor tracking or body fit. Depth remains a single-camera estimate. The manifest supplies permission and participant grouping without adding names or raw video to the output.

## Canonical annotations

`scripts/prepare_motion_data.py` converts explicitly permitted motion annotations to wall-relative JSONL.

The input is UTF-8 JSON with `schema_version: 1` and a `sequences` array. Each sequence has:

```json
{
  "sequence_id": "clip-001",
  "source": {
    "dataset": "dataset name",
    "license": "license identifier or owner-approved terms",
    "rights": {
      "training_permitted": true,
      "source_video_redistribution_permitted": false
    }
  },
  "body_scale_m": 0.5,
  "wall_frame": {
    "origin_world_m": [0, 0, 0],
    "horizontal_axis_world": [1, 0, 0],
    "vertical_axis_world": [0, 1, 0],
    "board_units_per_meter": 100
  },
  "frames": [
    {
      "t_sec": 0.0,
      "joints_world_m": {"pelvis": [0, 0, 1], "left_hand": [0.2, 0.8, 1.5]},
      "contacts": {
        "left_hand": {"hold_id": 123, "world_m": [0.2, 0.8, 1.5]},
        "right_hand": null,
        "left_foot": {"hold_id": 234},
        "right_foot": null
      }
    }
  ]
}
```

The wall axes are orthogonalized. Their cross product gives the positive depth axis. `joints_wall` contains three-dimensional coordinates at the supplied board scale, and `joints_pelvis_body_3d` reports three-dimensional displacement from the pelvis divided by the body scale. The existing 2D outputs retain their original units for compatibility. Exact supplied `hold_id` values pass through unchanged. Position-only contacts carry coordinates. Frame timestamps must increase and each frame needs a pelvis joint. Run:

```sh
python3 scripts/prepare_motion_data.py input.json output.jsonl
```

Keep source media and annotations subject to their original terms. The emitted JSONL repeats dataset/license provenance on every frame so downstream training manifests can retain it.
