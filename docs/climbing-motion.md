# Climbing motion and biomechanics

## What runs in ClimbGen

The TB2 planner proposes a sequence of contacts with explicit moving limbs and stable hold IDs. For a larger alternative search it can retain stances with the same contacts and different torso positions. The physics solver produces release, catch, and settled keyframes with modeled friction, hold directions, limb lengths, joint ranges, and static load sharing.

Replay compiles one move at a time and yields to the browser between moves. Controlled reaches, crossovers, high steps, flags, recoveries, matches, and approximate dynamic reaches have different preparation, drive, grip, and gaze phases. A small median pelvis trajectory from annotated climbing footage biases the in-plane motion. The optimizer compares candidate whole-body tracks for curvature, collision, joint limits, and wall clearance. Contact-aware IK solves every replay sample, including fingers and shoe orientation. Matched hands keep distinct surface anchors. A high swinging toe can rise above the hip during replay when the knee leads it and it stays clear of the head. The conservative static keyframe solver retains its below-hip restriction.

The renderer builds continuous surfaces through knees and elbows around the same skeletal points. Upper body and pelvic articulation can differ within bounded ranges. The pelvis shifts while the reach and gaze prepare. Load participation fades out before release and builds after contact. The UI suppresses static force estimates during fast center-of-mass acceleration and marks dynamic reaches and modeled limit warnings.

**Dynamic** replay models the crouch, push-off, catch, and recovery. A suitable upward reach can cut both feet, with a brief all-limb release on some dynos. The loose feet swing outward before returning to their original holds. Planted contacts carry through to the next move, and replay suppresses static load estimates during the swing. The trajectory uses a gravity-shaped rise as a kinematic approximation. **Static** replay uses controlled reaches and favors a beta with fewer modeled catch-balance failures. It reports any unresolved catches in the selected beta.

The lumbar and thoracic joints bend relative to the pelvis and rib cage as the climber loads, reaches, or catches. That curve also affects the modeled center of mass and the frame used by the legs. The renderer follows the changing curve while the hand and foot constraints keep contacts attached.

The **Grip** camera shows a thumb with opposition and four individually articulated fingers. Finger lengths, curl, and grip timing vary by digit. The available hold profile guides finger curl. The 3D hold models use scaled photographic outlines, [Tension’s Mirror hold placement and orientation data](https://tensionclimbing.com/pages/hold-details-table-mirror-layout), and estimated surface relief for edges, jugs, pinches, pockets, slopers, and feet. The 24S lip and the 40L/R, 48L/R and 58S pinches use the supplied hold crops as visual references. Tension publishes [CAD and installation guides for the wall panels](https://tensionclimbing.com/pages/led-installation-guides). Depth and incut geometry are modeled estimates pending measurements or per-hold scans.

The WebGL view uses a filtered shadow map for the moving figure and holds, following the same depth-comparison technique used by [Three.js](https://github.com/mrdoob/three.js/blob/dev/src/renderers/shaders/ShaderChunk/shadowmap_pars_fragment.glsl.js). Hold art and material highlights remain visible in the shadows. The existing articulated mesh retains the solver’s actual joint positions and requires no network asset to draw the climber.

`?beta=procedural` compares the previous interpolator on the same contacts and keyframes. `?beta=legacy` retains the earlier scripted replay. The page builds bundle a roughly 20 kB open motion asset. Playback requires neither a separate motion download nor an inference server. The motion-data tools and their outputs live outside the serving path.

## Data and permissions

| Source | Role in this implementation | Access |
|---|---|---|
| [The Way Up](https://zenodo.org/records/15196867) | Visible contact labels and confidence-filtered pelvis motion on two vertical routes. The authors are Anna Maschek and David Schedl. The distributed asset contains normalized features and aggregate curves derived under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). | Public with attribution |
| [Kilter Climb Real2Sim](https://huggingface.co/datasets/knightnemo/kilter-climb-real2sim) | 22-joint world trajectories, reconstructed contacts, board frames, calibration, and confidence/quality metadata. Kilter placements have their own namespace. | [Derived annotations for local research](https://huggingface.co/datasets/knightnemo/kilter-climb-real2sim/blob/main/LICENSE.md). The original footage retains its uploader rights. |
| [CIMI4D](https://arxiv.org/abs/2303.17948) | Relevant scene and instrumented 3D climbing motion for a future wall-relative validation set. | The official dataset endpoint did not supply a usable, verified download during this run. |
| [ClimbingCap / AscendMotion](https://arxiv.org/abs/2503.21268) | A stronger reference for overhung depth and complex poses, using synchronized LiDAR, IMUs, and video. | The official dataset endpoint did not supply a usable, verified download during this run. |
| TB2 public beta links | Candidate discovery from the local board database and manufacturer references. | Source permissions require review before processing or reuse. |

`scripts/fetch_board_motion.py` pins the Kilter revision, scores clips near the requested angle, deduplicates source URLs, and downloads only allowlisted human annotations within a clip and request budget. Each completed download has a checksum and resumable cache. Its local manifest records grade, route, uploader and upload date, video metadata where available, attribution, redistribution eligibility, processing state, and exclusions. `scripts/fetch_way_up.py` fetches explicit members of the licensed archive with ZIP checksum verification. TB2 link collection already uses `scripts/collect_tb2_media.py` and preserves unknown rights.

A Kilter source uploader is only a grouping proxy for identity. A local corpus row uses meters in the calibrated panel frame for Kilter and image pixels on a vertical wall for The Way Up. Coordinate axes run across the wall and up it, with positive depth toward the climber when known. Kilter basis vectors are the columns of the supplied panel frame. The runtime board frame uses inches and converts center-of-mass derivatives to SI. The corpus separates acquired clip metadata from derived movement windows.

`windows.jsonl` contains one nontrivial limb transfer per row. Every row has provenance, timestamps in seconds, limb and category, support and overlapping contact intervals, optional hold normal, fixed joint names, sampled joints, source type, and source-specific position units. Kilter samples preserve the available local axis-angle joint rotations in radians. Only reliable joint observations appear. Geometry and the nine-sample pelvis residual are normalized by torso length. The residual is quantized in hundredths of torso length. Lateral comparison mirrors both descriptors and residuals by limb side. No reflected duplicate recordings are added to a split.

Windows require a valid annotated release and catch and continuous support through at least two other limbs. Calibration and reprojection gates are applied to Kilter, with validity and extreme motion checks on both sources. Raw MediaPipe observations, author contact annotations, and normalized motion are saved separately. Board calibration for user TB2 clips still takes four corners and projects known hold positions. The current research workflow covers fixed/calibrated clips and screened derived trajectories. Uncontrolled camera motion, cuts, and recovering full metric depth from a single view remain open.

## Motion model decision

The local study fits a 220-parameter ridge model to body-scale-normalized pelvis trajectories and transfer time. It uses grouped splits and evaluates a straight path, per-limb median, five nearest references, and ridge regression against the same held-out windows. The open split holds out one climber and an entire route together. The Kilter split holds out source uploaders and their routes.

| Held-out pelvis path error in torso lengths | Straight path | Per-limb median | Five nearest | Ridge |
|---|---:|---:|---:|---:|
| The Way Up, 35 transfers | 0.125 | **0.107** | 0.133 | 0.142 |
| Kilter, 198 transfers | 0.158 | **0.150** | 0.164 | 0.162 |

The median was selected for browser replay. The ridge model improved duration error on The Way Up from 330 to 301 ms while producing larger trajectory error. Kilter model weights stay in the research directory. The dataset contains 259 screened Way Up transfers across eight recordings, six tracked participants and two routes, with 5,651 sampled frames. Of 48 cached Kilter recordings, 47 passed preprocessing, yielding 298 transfers across 46 routes and 44,791 frames. Both sources together yield 557 movement windows. The browser library uses 92 open training transfers and the kinematic solver.

Vetted components for subsequent experiments include explicit [contact constraints](https://proceedings.neurips.cc/paper_files/paper/2022/file/3018804d037cc101b73624f381bed0cb-Paper-Conference.pdf) and temporal [WHAM](https://wham.is.tue.mpg.de/) contact refinement. ViTPose and RTMPose provide 2D comparison points. [SAM 3D Body](https://github.com/facebookresearch/sam-3d-body) and [GVHMR](https://github.com/zju3dv/GVHMR) would need an offline comparison against calibrated overhangs. [SMPL-X](https://smpl-x.is.tue.mpg.de/), [AMASS](https://amass.is.tue.mpg.de/), and [HumanML3D](https://github.com/d3ac/HumanML3D) are valuable for skeleton adapters and general motion priors. Their data and model licenses and their upright motion distributions need separate consideration.

A contact-conditioned temporal Transformer or [motion diffusion](https://arxiv.org/abs/2209.14916) is a candidate for a larger, reviewed corpus. Physics imitation with [DeepMimic](https://doi.org/10.1145/3197517.3201311) or [AMP](https://xbpeng.github.io/projects/AMP/) and [MuJoCo](https://mujoco.readthedocs.io/en/stable/computation/index.html) would need an articulated TB2 model with unilateral foot contacts, explicit hook constraints, hand adhesion and measured comparison. The existing static contact solver is used for preview loads. Measured dyno trajectories and forces, explicit heel and toe hooks, an authored skinned rig, and blinded ratings remain unverified.

## TB2 replay benchmark

The benchmark attempted 36 bundled TB2 problems spanning V0–V11. The planner found a complete beta for 33. All three replay modes used the same successful plans and static keyframes. Percentages use each replay's own number of 30 Hz samples. This benchmark predates the articulated spine and airborne replay changes.

| Metric | Previous interpolator | New primitives | Primitives with measured prior |
|---|---:|---:|---:|
| Frames with a tracked body joint behind the board | 6.06% | 1.20% | 1.25% |
| Frames over the body-overlap proxy threshold | 12.16% | 10.46% | 10.36% |
| Frames over one degree beyond a modeled joint limit | 4.72% | 5.00% | 5.16% |
| Median route's 95th-percentile joint jerk, m/s³ | 240.6 | 246.2 | 246.0 |
| Maximum observed planted-contact drift | 0 mm | 0 mm | 0 mm |
| Maximum sampled segment-length error | 10.52 mm | 9.92 mm | 10.40 mm |
| Median trajectory preparation time | 314 ms | 455 ms | 445 ms |
| Median trajectory sampling cost | 0.051 ms | 0.051 ms | 0.051 ms |

No sampled replay put a shoe within the modeled head-clearance envelope. The worst segment error and residual collisions still fail the stricter geometric targets. Peak observed Node RSS was 321 MiB with data and all three modes loaded. Preparation and sampling timings describe this desktop process. They exclude WebGL rendering and are separate from a mobile frame-rate or battery benchmark. A Chrome smoke test generated a named route, opened the 3D view, solved beta, and sought into replay. It reported no WebGL errors.

## Reproduce

Use Node 22 or later and a Python environment with NumPy. For pose extraction install MediaPipe and OpenCV in a virtual environment.

```sh
python3 -m venv .venv-motion
. .venv-motion/bin/activate
python -m pip install 'mediapipe==0.10.21' 'opencv-contrib-python<4.12'
python scripts/fetch_way_up.py --clips 22 --budget-mib 600
mkdir -p data/media-research/sources
curl -L --fail 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_heavy/float16/1/pose_landmarker_heavy.task' -o data/media-research/sources/pose-landmarker-heavy.task
python scripts/benchmark_climbing_pose.py --model data/media-research/sources/pose-landmarker-heavy.task --output data/media-research/way-up-poses-heavy --clips 4 --stride 2
python scripts/benchmark_climbing_pose.py --model data/media-research/sources/pose-landmarker-heavy.task --output data/media-research/way-up-poses-heavy --sequences p8-green,p9-green,p4-green,p1-green --clips 4 --stride 3
python scripts/fetch_board_motion.py --discover-only
python scripts/fetch_board_motion.py --clips 48 --budget-mib 150
python scripts/build_climbing_motion.py
python scripts/train_climbing_motion.py
node --test tests/*.test.js
node scripts/evaluate_motion.cjs --out=local/motion-benchmark.json
node scripts/render_beta_poses.js --label=before --procedural --routes=0,33,66
node scripts/render_beta_poses.js --label=after --routes=0,33,66
node scripts/compare_replay.cjs 33
python scripts/build_standalone.py
python scripts/build_pages.py
python -m http.server 8765 --directory dist
```

The comparator writes a self-contained animation into `local/motion-review/`. It labels the matched contact sequences A and B until the viewer reveals the version. This supports blinded review. No human preference ratings were collected. Add `--nearest` to the numerical benchmark to run the retrieval ablation. Production uses the median trajectory plus contact-aware retargeting. The procedural baseline shares the same planner and static keyframes and excludes the new between-keyframe motion pipeline.
