# ClimbGen beta

A simple climb generator for a fixed 40° Tension Board 2 Mirror problem. Choose a grade from V0 to V11 or leave it on Any. ClimbGen has its own dark-and-lime interface; the board map uses the authentic TB2 Mirror hold artwork and public community climbs from the BoardLib dataset.

## Run locally

Run `python3 scripts/build_standalone.py` to create self-contained `index.html`, `index.template.html`, and `index.source.html` files, then open `index.html` in a modern browser. `index.shell.html` is the shared build source. After editing the app, styles, data, or assets, rerun the standalone builder.

## Live generation with RNN and diffusion

Build and serve the TB2 app locally with Python 3.9+, Flask, NumPy and PyTorch 2.5+. The local server loads both checkpoints at startup.

```bash
python3 -m pip install flask numpy torch
python3 scripts/train_rnn.py
python3 scripts/build_pages.py
python3 scripts/serve_generation.py
```

If `models/tb2-spectrum-diffusion.pt` is missing, first run `python3 scripts/train_diffusion.py --epochs 50 --samples-per-grade 150`, which also refreshes the static diffusion seed pool. Pass `--db /path/to/tb2.sqlite` to `train_rnn.py` to include additional community climbs from a BoardLib snapshot. The training split groups routes by mirrored hand placements. Training derives a reachable hand order from each route's holds and orders footholds by height. The GRU learns next-hold probabilities conditioned on grade, previous holds and the next hold's role.

Open [ClimbGen locally](http://127.0.0.1:8765). The app samples candidates from the GRU and the diffusion model, then selects a route after simulated forerunning. The climb name helps seed the sampling. GitHub Pages and standalone builds use bundled TB2 data and diffusion seeds with the same forerunning checks.

Run `python3 scripts/benchmark_generation.py` to compare combined and diffusion-only sampling on matched requests covering V0–V11. Both modes found a complete beta in 12 of 12 cases and matched 11 of 11 requested styles in the comparison. The combined model's mean gap to the learned grade estimate was 0.74 V grades versus 1.00 for diffusion alone. These estimates use modeled routes and a learned grader. Grade and movement quality still benefit from testing on the physical board.

## Dataset

`data/tb2-mirror-40.js` contains the 498 actual base-set placements in the selected 12 × 12 Mirror layout and 3,027 eligible 40° community climbs. The route slice keeps listed single-frame climbs with at least three ascents and a quality average of 2.4 or higher, then filters to routes whose holds all exist in the selected layout and have one or two starts, three to five middle holds, one finish, and one to four foot holds. The authentic transparent wood and plastic placement images are in `assets/`; the standalone builder embeds them along with the data so both pages work offline.

The database and placement images were downloaded using BoardLib’s documented public data flow. BoardLib extracts the bundled database from the Tension Board Android app and downloads layout images from the Board API; syncing newer rows requires a Tension account, so this bundled slice reflects the app database version available at acquisition time. See [BoardLib](https://github.com/lemeryfertitta/BoardLib).

## Interactive 3D board

Choose **3D view** on the TB2 card, then reveal beta for a generated problem. Drag or use the arrow keys to orbit. Shift + drag pans, and scroll, pinch or the zoom buttons adjust distance. **Front**, **Side**, and **Reset** switch camera angles. The playback position slider pauses at the selected time, and the same playback position is used in both board views.

The 12 × 12 ft panel is set at 40° from vertical. All 498 holds use the app's installed Mirror coordinates. The [Tension Climbing installation index and CAD archive](https://tensionclimbing.com/pages/led-installation-guides) publish installation locations and planar panel drawings. The archive contains four planar DXF files. The hold meshes use footprints and surface images from the aligned board artwork, including two footprints rotated from the matching hold shape using its installation marker. Their depths and relief are estimated. Playback anchors the articulated climber's hands and toes to the modeled contact surfaces. Use **Climber** during replay to frame the current pose more closely. Rebuild the footprints with `python3 scripts/build_hold_geometry.py` (OpenCV and NumPy).

## On-demand climb generation

Each candidate starts with a grade and an intended movement. A shortlist balances grade fit, geometry and variety across recent routes. The contact planner then checks each finalist from the starting stance to a controlled finish. The selector scores the setup, crux and exit using the actual beta, including reach, support, grip difficulty and foothold use. Sustained climbs favor a more even effort profile. Dyno-like climbs favor one longer move with a shorter setup and a positive catch. On static, compression and footwork climbs the app can try one grade-matched foothold swap and keep it only if the new beta scores better. This follows the iterative draft-and-forerun workflow described by [Movement's routesetters](https://movementgyms.com/boulder/climbing/routesetting/).

The standalone browser composes fresh lines on demand. `route_generator.js` lays out a low start, a setup, a crux and an exit, then picks grade-matched holds and sets footholds for the setup and ascent. It varies the width, rise and direction of each line. If the composed candidates exhaust their planner budget, the generator can also try variations of community and screened DDPM routes. All candidates retain the low-start, reach, rise, and spacing checks. The generator screens against the full snapshot for duplicate hand layouts and against bundled reference lines for single-hand edits, including mirrored versions. It avoids repeating the last two movement themes in the current session.

`scripts/train_diffusion.py` trains the offline grade-conditioned DDPM from TB2 routes labeled V0–V11. Each route's grade is supplied to a learned grade embedding during denoising training; the model also receives classifier-free grade dropout so sampling can apply explicit target-grade guidance. The train/validation split is stratified by grade, underrepresented grades receive inverse-square-root sampling weight, and checkpoint selection uses macro-averaged per-grade validation loss. Sampling requests the selected grade, then rejects candidates that fail the same start, progress, spacing, and reachability checks used by the app. The browser does not need PyTorch or a backend: the fresh checkpoint's screened samples are bundled as grade-specific seeds, and on-demand variations draw replacement holds only from that same grade's TB2 statistics. `scripts/train_route_evaluator.py` separately trains a compact grade classifier and community-rating regressor from the route geometry and TB2 labels, and writes `data/tb2-route-evaluator.js` for browser inference. The expanded model was trained on 7,821 routes with at least three ascents. On 1,128 unseen routes grouped by mirrored hand layout, grade MAE was 1.07 V grades, down from 1.11 for the previous model on the same sample.

The generator aims for a direction change, rising traverse, setup and reach, compression, foot-led reach, or cross-through. Compression uses the spacing between the two planted hands. A foot-led reach scores a step up that directly sets up the next hand move. The selector ranks actual beta, rewards use of the intended crux, and checks promising sequences against the raised 3D hold anchors. The route display distinguishes a movement found in the plan from the original setting target. [Rebuild instructions and source details](docs/motion-data-schema.md).

Choose a style and grade first, then name and generate the climb. The board opens on the result and beta controls appear on demand.

| Style | What the setter and beta planner look for |
| --- | --- |
| Any style | Rotates movement themes between climbs. |
| Static | Shorter reaches with better support before each release. |
| Dyno-like | A compact run-up, one standout reach, and a favorable catch where the hold tier is known. At most three intermediate handholds and two footholds. |
| Traverse | Consecutive sideways moves before gaining height. |
| Compression | A usable squeeze between two hands, with a preference for compatible inward pull directions where hold data supports it. |
| Technical footwork | An upward foot placement that sets up a reach. The setter uses known directional foothold tiers when available. |
| Cross-through | One hand crosses the other to establish a new intermediate hold. |
| Power | More than one long hand move. The second-longest reach matters more than the single longest reach. |
| Sustained | A longer sequence with similar estimated effort across moves, taking reach length, hold tier, and support into account. |

The presets use the 40° Mirror geometry and are applied at runtime. They adapt the routesetting practice of planning a movement skeleton, choosing holds and feet that support it, and checking the realized sequence. The board's graded handholds and approach-dependent footholds inform the hold preferences. Style fits use modeled beta, and a **Closest fit** result means no candidate met the style threshold within the search budget. A real dyno can release contacts and use momentum. This replay models a long reach with planted support. [TJ Jania's home-wall setting guide](https://www.rei.com/learn/expert-advice/how-to-set-home-climbing-wall.html) · [Louie Anderson on movement, opposition, and hold orientation](https://climbingbusinessjournal.com/ask-a-setter-tricks-for-setting-harder-climbs/) · [Ruth Jang on setting for the TB2](https://tensionclimbing.com/blogs/tension-board-videos/set-like-a-pro-with-professional-routesetter-ruth-jang) · [Tension's hand and foothold design](https://tensionclimbing.com/blogs/blog/tension-board-2-built-for-progression) · [IFSC routesetting guidelines](https://images.ifsc-climbing.org/ifsc/image/private/t_q_good/prd/uvufx16fgbjp31naov8h.pdf).

## Deploy with GitHub Pages

The `.github/workflows/pages.yml` workflow builds the app and deploys it to GitHub Pages whenever a change is pushed to `main`. It can also be run manually from the repository’s Actions tab. `scripts/build_pages.py` serves the app code, TB2 data, and board images as separate same-origin files. Use `python3 -m http.server` to preview that build locally; `scripts/build_standalone.py` makes offline copies instead.

## Climb names and beta planning

The name entered in the app is the route title and one input to a per-session random seed. It does not have learned semantic meaning: the bundled BoardLib route rows do not contain climb names. Retraining on a dataset with route names would be needed for text-guided holds.

“Reveal beta animation” runs a bounded beam search over left and right hand and foot contacts. Each node includes the four contacts and a torso pose. The objective combines limb reach, joint-angle awkwardness, approximate support, body movement, repeated-limb moves, and move count; weights can be overridden through the planner API's `options.weights`. The planner supports hand matches, foot swaps, cross-through reaches, and high, lateral, or downward foot repositioning. It may return an explicit no-plan result when the search budget expires or it cannot satisfy the modeled reach constraints; it never substitutes the candidate's precomputed hand sequence.

`ik.js` contains the configurable body dimensions and two-bone IK solver. Reachable link lengths are solved exactly. The optimizer estimates torso position, joint angles, center of mass, and a support polygon; the 40° overhang scales a heuristic penalty only. `planner.js` is independent of the page DOM and yields between expanded states. During playback the climber shifts onto a supporting foot, rotates the hips and shoulders, then reaches or lifts a shoe and settles onto the new contact. The other contacts stay planted. The planner scores support at release and requires a two-hand finish match.

The result panel separates modeled kinematic checks from the approximate support score and states that physical feasibility is unverified. Debug details are hidden by default; open “Planner diagnostics” to view explored states, rejected transitions, timing, weighted cost, center of mass, and support hull. The planner retains up to three distinct low-cost contact sequences from the completed beam and lets the climber cycle through them. These are alternative outputs of the same geometric cost function, not learned or expert-validated beta.

## Reproducible evaluation

Run `node --test tests/planner.test.js` for IK, deterministic route, and explicit failure tests. Run `node scripts/evaluate_planner.js` to benchmark a deterministic stratified sample (indices 0, 11, 22, …, 111) spanning V0–V11. On the current local run, the planner found a contact plan for 11 of 12 routes, with an average of 8.7 contact actions and 29 foot moves across those 11 plans. Search time ranged from a few milliseconds to 1.57 seconds on this machine. One case returned no plan within the configured model/search limits.

The evaluation also records the previous approach's prewritten hand-move count and simple hand-to-hand reach excursions. That baseline had 19 moves over a 36 board-unit point-to-point reach threshold across the same 12 routes. This is only a diagnostic of the old fixed sequence, not a learned or hand-labeled beta-quality benchmark. No ground-truth contact sequences are available in the bundled community rows, so these results do not establish that the new sequences match expert beta or are safe to climb.

### Limits and next research step

The contact search uses the board plane. Playback solves a spatial rig and projects it onto the same hold map. It uses geometric constraints and an approximate center of mass. Grip, friction, and dynamic forces remain unmeasured. The search state stores torso pose, but equivalent contact/visited states are canonicalized during pruning to control runtime. Explicit foot flags, temporary unweighting, force transfer, and 3D cross-through motion are not modeled. Names remain titles and deterministic route-pool seeds, not learned text conditioning.

### Motion-data direction

[ClimbingCap / AscendMotion](https://openaccess.thecvf.com/content/CVPR2025/html/Yan_ClimbingCap_Multi-Modal_Dataset_and_Method_for_Rock_Climbing_in_World_CVPR_2025_paper.html) is a possible future source for a learned movement prior. It is not integrated here; the next useful research milestone is to hand-label plausible four-limb sequences for a small TB2 route set and compare the geometric planner against those annotations before adding a learned motion model.

The [motion-data workflow](docs/motion-data-schema.md) collects public TB2 references, benchmarks pose tracking against licensed climbing footage, and imports reviewed TB2 clips as wall-relative 3D annotations. The collection stays local under `data/media-research/`.

## Hold references and articulated climber

The supplied screenshot archive is imported by `scripts/import_hold_profiles.py` (requires Pillow). It joins all 498 crop/metadata rows to existing placement IDs 304–801, checks board coordinates at runtime, and converts image-space downward Y vectors to board-space upward Y. Full crops and the original metadata remain in `assets/hold-crops` and `docs/hold-references`; Pages uses a compact preview atlas. The supplied online CSV/gallery are reference links, not new training labels or downloaded imagery.

Hand-direction costs depend on the shoulder position relative to the hold. Unknown/rounded holds receive no directional penalty. Resolved screenshot estimates use a broad 80° unpenalized cone and 0.08 weight; reviewed directions use a 55° cone and weight 1. These are soft pose preferences; neither is a measured force capacity or a unique grip normal. Foot force directions are not inferred from hand-grip annotations. The planner uses these costs when scoring beta and therefore selecting playable generated routes. The diffusion and grade evaluator have been retrained with the separate provisional hold-spectrum metadata; screenshot pull-vector estimates remain runtime pose preferences.

Open **Hold direction references** under the board to inspect crops or show direction arrows. Import the supplied editor's exported JSON to apply reviewed directions; imports validate layout/IDs/numeric vectors, persist locally when storage permits, and invalidate cached beta for replanning. Screenshot-derived default estimates are never automatically marked reviewed.

Playback gives the pelvis a hanging position based on the wall angle and the active holds. The stance sets hip rotation, the knee joints bend toward the wall within a clearance limit, and the shoes keep their orientation while planted. The solver keeps the pelvis above the floor and adjusts it in three dimensions to preserve limb lengths. It favors flexed knees where the footholds allow and lets the climber extend on a wide stance.

The contact planner leaves room below the head for foot movement. Replay enforces five inches of clearance between the head center and the toes, heels and ankles in both the board projection and world height. It scores shoulder, elbow, wrist, hip, knee, ankle, spine, neck and finger angles when choosing the posture and movement path. Replay steers elbows around the head and chest and favors knees that bend toward the wall on compact stances. It smooths the elbow and knee bend planes without moving planted contacts. The joint limits are simplified ranges for the avatar and allow movement preferences to differ from full passive mobility. [CDC joint range study](https://archive.cdc.gov/www_cdc_gov/ncbddd/jointrom/index.html) · [Climbing wrist and finger motion study](https://pmc.ncbi.nlm.nih.gov/articles/PMC11048272/).

In **3D view**, turn on **Show hold loads**. Cyan shows hand pull, purple shows foot push, and gold shows gravity. Select a contact row to pause and focus the camera on that hold. The hand and load arrow share a grip patch on the reconstructed hold. The patch uses the hold outline and any reviewed pull direction. Estimated patch width changes finger curl and the force direction model. The model fits gravity and torque about the center of mass at each pose and compares solutions with different contact loading assumptions. The panel reports magnitudes as percentages of body weight. These are model ranges for static balance. Actual forces during a move also depend on acceleration, grip, friction and climber strength. Frames without a plausible balance omit the contact estimates. [Measured climbing force distribution](https://doi.org/10.1007/s00421-025-06047-y).

Replay timing uses 731 annotated hand and foot transfers from a licensed vertical-wall dataset as a pacing prior. The 40° TB2 rig still determines posture, reachable trajectories, and joint speed. It can try a shallower or deeper path for a reach or high step when the default swing clips the body or overextends a limb. Playback tests check contact drift, limb and shoe lengths, and joint continuity. TB2-specific motion fitting needs calibrated footage of climbers on the board. [The Way Up](https://zenodo.org/records/15196867).

### Animation regression checks

`node --test tests/animation.test.js` samples a bundled climb at 60 frames per second, checks planted-contact drift and limb lengths, verifies consistent bend branches and continuous move boundaries, and limits per-frame joint displacement. It also covers pause/resume, speed changes and background delays. These are geometric continuity checks; they do not establish expert movement quality or full physical feasibility.

## Manufacturer difficulty spectrum

`data/tb2-hold-spectrum.js` joins Tension's official [Mirror hold index](https://tensionclimbing.com/pages/hold-details-table-mirror-layout) and [Spray hold index](https://tensionclimbing.com/pages/hold-details-table-spray-layout) to all 498 BoardLib coordinates using `x=8*column, y=8*row-4`. Colored handhold circles from the user-supplied [manufacturer spectrum chart](https://tensionclimbing.com/blogs/blog/tension-board-2-built-for-progression) are transferred by material and physical hold family, including mirrored plastic pairs. The current extraction assigns provisional easy/intermediate/advanced/hard tiers to 364 placements. Missing or conflicting observations leave the other 134 hand tiers unknown. These are ordinal hold tiers, not V grades, and their 0.7 confidence values are heuristic influence weights, not calibrated probabilities. Installation compass markers orient the templates; they are not grip-force normals.

The chart's 11 foothold shapes were matched manually against named indexed hold crops. Their 20 approach options cover 98 placements, with provisional board-space angles pointing from the contact toward the hip. Foothold effort changes with body position and installed orientation. The planner uses this as a soft effort cost and keeps geometric reach constraints independent. It does not infer grip strength or friction from these tiers. The hold inspector shows tier coverage, unknowns, shape names and directional foot categories.

The evaluator now uses 28 features, including tier proportions, maximum hand tier, coverage, foot best/worst tiers, directional spread and material. Training and browser feature vectors are checked for numeric parity. On the identical seeded 603-route validation split, the 16-feature geometry baseline's grade MAE was 1.524 and the spectrum model's was 1.095; exact-grade accuracy rose from 19.4% to 26.2%. This is an initial internal holdout result on accepted community routes, not validation of individual hold labels or generated climb quality. Details are in `docs/hold-spectrum-training.json`.

The denoiser receives the target-grade embedding plus 12 static context channels per hold (confidence-weighted tier/coverage features, directional foot range, material, installation orientation). It aggregates the noisy role grid against these channels at each denoising step, so spectrum information participates during training and sampling. `models/tb2-spectrum-diffusion.pt` was trained for 50 epochs with the original grade-stratified split and classifier-free grade dropout. The regenerated browser pool contains eight screened diffusion variants plus two clearly marked community examples per grade. A lower denoising loss is not a measure of movement realism.

To reproduce labels, run `scripts/extract_chart_tiers.py` with the original 4338×4339 image (Pillow/OpenCV/SciPy required), then `python3 scripts/build_hold_spectrum.py`. Observation coordinates, official identity indexes and provenance are committed. Train with `python3 scripts/train_route_evaluator.py` and `python3 scripts/train_diffusion.py --epochs 50 --samples-per-grade 150`. Checkpoint weights remain in the local `models` directory; Pages serves the trained evaluator and screened diffusion seeds.

## Analyze a TB2 climbing video

1. Open **TB2 Climb Analysis** from the home screen and choose an MP4, MOV, or WebM your browser can decode. Use a fixed camera that shows the full 12 × 12 TB2 Mirror face at 40°, including the bottom corners. Aim for good lighting and keep other people out of the frame.
2. Enter the climber's height, with weight optional. Pause on a clear frame and choose **Mark board corners**. Click upper left, upper right, lower right, then lower left on the plywood face. Check the hold preview and choose **Apply corners**. To adjust the alignment later, select a handle and click its new position.
3. Select **Analyze climb**, or scrub to the beginning and end of the section you want and use **Set start here** and **Set end here** before analyzing. Playback still uses the original video timestamps. Dashed orange skeleton links indicate lower visibility. Gold marks projected center of mass. The optional blue and orange arrows represent image velocity and acceleration.
4. Review the contact timeline against the video. Each limb has its own row. Select an interval or use **Next uncertain** to check automatic contacts below the review threshold. Choose **No contact** to clear an interval or **Undo last correction** to restore it. Corrections carry over if you analyze the same open clip again. Changing height updates the 3D fit from cached landmarks.
5. Click a technique timestamp to jump to the footage. If enough placements were found, **Suggest alternative beta** can run ClimbGen's planner on those holds. **Download analysis JSON** saves the review without the video. To pick up again, open the original clip and use **Load saved review**. This restores the alignment, corrections, playhead and pose samples and recomputes the derived results locally.

The video stays local. The first analysis downloads Google's pinned MediaPipe Tasks Vision 0.10.21, its WASM runtime, and the version 1 Pose Landmarker Lite task. Google publishes the runtime under Apache 2.0 and identifies its underlying models as Apache 2.0. ClimbGen tries worker inference first and falls back to the main thread. The standalone HTML still needs network access for analysis assets. [Runtime package](https://www.npmjs.com/package/@mediapipe/tasks-vision/v/0.10.21), [official model configuration](https://github.com/google-ai-edge/mediapipe-samples-web/blob/main/src/tasks/pose-landmarker.ts), [runtime license](https://github.com/google-ai-edge/mediapipe/blob/master/LICENSE), [model license guidance](https://github.com/google-ai-edge/mediapipe-samples/issues/407).

MediaPipe samples about 12 frames per second. Intermediate video frames interpolate when adjacent tracked poses are available. Frame stepping uses presented media timestamps where supported and shows **Stepped by sample time** when it falls back. Motion estimates stop at tracking gaps. Camera movement, occlusion, overlapping holds, and nearby hands that have not gripped a hold can all produce false contacts. The board corners calibrate the face. The 3D model combines estimated landmark depth, height-based body proportions, and contact anchors, so poses and world COM depth remain approximate.

Cyan represents hand loads and purple represents foot loads in 3D. Gold shows gravity. The direction selector swaps the contact vectors between forces on the climber and forces on the holds. The estimates use body-weight units, an approximate static equilibrium, and temporal regularization across an unchanged stance. The equations allow multiple load distributions. Poorly observed, fast, and imbalanced frames show a reason when estimates are unavailable. Optional weight is retained in the export. Force values remain in body-weight units.

### Validation

Run `node --test tests/*.test.js` and `python3 scripts/build_pages.py`. To try the built app locally, run `python3 -m http.server 8765 --directory dist` and open `http://localhost:8765`. The regression suite covers projected board coordinates, variable timestamp stepping, missing landmarks, contact correction, COM, body constraints, force residuals, and existing generation and planning.

For a repeatable accuracy check, export the session before making corrections. Save manual labels with the media timestamps from the original video. Use contact intervals with `limb`, `id`, `start` and `end`; use `id: null` for a labeled gap. Use event labels with `category` and `start`, and optionally a `reviewedEvents` array of `[start,end]` ranges where event annotation is exhaustive. Then run `node scripts/evaluate_climb_analysis.cjs session.json annotations.json`. It reports coverage, sample-level contact accuracy and precision/recall, and event precision, recall and timing error within a 0.4-second matching window. Record separate runs for well lit, oblique, and occluded clips and label both static and dynamic moves. Re-export and rerun after corrections to check the effect of manual edits.

## Climbing motion replay

Select **Reveal beta** to run the contact-conditioned replay. The 3D view includes movement-specific preparation, a local climbing-motion prior, contact-locked limbs, and steady-stance load estimates. Open `?beta=procedural` to compare the previous interpolator on the same plan. See the [motion architecture and reproducible workflow](docs/climbing-motion.md) for dataset permissions, preprocessing, training and evaluation commands.
