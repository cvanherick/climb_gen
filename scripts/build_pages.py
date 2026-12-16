import base64
import json
import hashlib
import shutil
from pathlib import Path
from analysis_assets import ANALYSIS_SCRIPTS

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"

# Keep the large TB2 data and board images as separate same-origin resources.
# The grade-conditioned model pool is prepared by train_diffusion.py.

html = (ROOT / "index.shell.html").read_text()
def cache_version(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()[:12]

def analysis_version(name):
    source = (ROOT / "analysis" / name).read_bytes()
    if name == "pose_tracker.js":
        source += b"".join((ROOT / "analysis" / file).read_bytes() for file in ("pose_worker.js", "whole_body_pose.js"))
    return hashlib.sha256(source).hexdigest()[:12]

data_path = ROOT / "data/tb2-mirror-40.js"
setting_data_path = ROOT / "data/tb2-setting-data.js"
motion_library_path = ROOT / "data/tb2-motion-library.js"
move_prior_path = ROOT / "data/tb2-move-prior.js"
transformer_pool_path = ROOT / "data/tb2-transformer-pool.js"
route_evaluator_data_path = ROOT / "data/tb2-route-evaluator.js"
spectrum_path = ROOT / "data/tb2-hold-spectrum.js"
spectrum_api_path = ROOT / "hold_spectrum.js"
profiles_path = ROOT / "data/tb2-hold-profiles.js"
vectors_data_path = ROOT / "data/tb2-hold-vectors.js"
hold_geometry_path = ROOT / "data/tb2-hold-geometry.js"
board_3d_path = ROOT / "board_3d.js"
hold_profiles_path = ROOT / "hold_profiles.js"
hold_vectors_path = ROOT / "hold_vectors.js"
app_path = ROOT / "app.js"
animation_path = ROOT / "animation.js"
motion_path = ROOT / "motion.js"
ik_path = ROOT / "ik.js"
pose_physics_path = ROOT / "pose_physics.js"
planner_path = ROOT / "planner.js"
route_generator_path = ROOT / "route_generator.js"
route_evaluator_path = ROOT / "route_evaluator.js"
style_path = ROOT / "styles.css"
replacements = {
    "<!-- INLINE_STYLES -->": f'<link rel="stylesheet" href="./styles.css?v={cache_version(style_path)}" />',
    "<!-- INLINE_DATA -->": (
        f'<script src="./data/tb2-hold-spectrum.js?v={cache_version(spectrum_path)}"></script>'
        f'<script src="./data/tb2-hold-profiles.js?v={cache_version(profiles_path)}"></script>'
        f'<script src="./data/tb2-hold-vectors.js?v={cache_version(vectors_data_path)}"></script>'
        f'<script src="./data/tb2-hold-geometry.js?v={cache_version(hold_geometry_path)}"></script>'
        f'<script src="./data/tb2-mirror-40.js?v={cache_version(data_path)}"></script>'
        f'<script src="./data/{setting_data_path.name}?v={cache_version(setting_data_path)}"></script>'
        f'<script src="./data/{motion_library_path.name}?v={cache_version(motion_library_path)}"></script>'
        f'<script src="./data/{move_prior_path.name}?v={cache_version(move_prior_path)}"></script>'
        f'<script src="./data/tb2-route-evaluator.js?v={cache_version(route_evaluator_data_path)}"></script>'
        f'<script src="./data/{transformer_pool_path.name}?v={cache_version(transformer_pool_path)}"></script>'
    ),
    "<!-- INLINE_MODELS -->": (
        f'<script src="./hold_spectrum.js?v={cache_version(spectrum_api_path)}"></script>'
        f'<script src="./hold_profiles.js?v={cache_version(hold_profiles_path)}"></script>'
        f'<script src="./hold_vectors.js?v={cache_version(hold_vectors_path)}"></script>'
        f'<script src="./route_evaluator.js?v={cache_version(route_evaluator_path)}"></script>'
        f'<script src="./route_generator.js?v={cache_version(route_generator_path)}"></script>'
        f'<script src="./ik.js?v={cache_version(ik_path)}"></script>'
        f'<script src="./pose_physics.js?v={cache_version(pose_physics_path)}"></script>'
        f'<script src="./motion.js?v={cache_version(motion_path)}"></script>'
        f'<script src="./animation.js?v={cache_version(animation_path)}"></script>'
        f'<script src="./board_3d.js?v={cache_version(board_3d_path)}"></script>'
        f'<script src="./planner.js?v={cache_version(planner_path)}"></script>'
    ),
    "<!-- INLINE_ANALYSIS -->": "\n    ".join(
        f'<script src="./analysis/{name}?v={analysis_version(name)}"></script>'
        for name in ANALYSIS_SCRIPTS
    ),
    "<!-- INLINE_APP -->": f'<script src="./app.js?v={cache_version(app_path)}"></script>',
}
for marker, content in replacements.items():
    if html.count(marker) != 1:
        raise SystemExit(f"Expected exactly one {marker} marker in index.shell.html")
    html = html.replace(marker, content)

# Chrome isolates adjacent file:// images from WebGL. Embed just the two
# board textures in the local entry point and keep Pages resources cacheable.
textures = {kind:"data:image/png;base64," + base64.b64encode(
    (ROOT / f"assets/tb2-12x12-mirror-{kind}.png").read_bytes()).decode("ascii")
    for kind in ("plastic","wood")}
local_assets = f'<script>if(location.protocol==="file:")window.CLIMBGEN_ASSETS={json.dumps(textures)};</script>'
(ROOT / "index.html").write_text(html.replace('<script src="./app.js?', local_assets + '<script src="./app.js?'))
if DIST.exists():
    shutil.rmtree(DIST)
(DIST / "data").mkdir(parents=True)
(DIST / "assets").mkdir()
for name in ("hold_spectrum.js", "animation.js", "motion.js", "hold_profiles.js", "hold_vectors.js", "app.js", "route_evaluator.js", "route_generator.js", "ik.js", "pose_physics.js", "planner.js", "styles.css"):
    shutil.copy2(ROOT / name, DIST / name)
shutil.copy2(ROOT / "data/tb2-mirror-40.js", DIST / "data/tb2-mirror-40.js")
shutil.copy2(setting_data_path, DIST / "data" / setting_data_path.name)
shutil.copy2(motion_library_path, DIST / "data" / motion_library_path.name)
shutil.copy2(move_prior_path, DIST / "data" / move_prior_path.name)
shutil.copy2(route_evaluator_data_path, DIST / "data/tb2-route-evaluator.js")
shutil.copy2(transformer_pool_path, DIST / "data" / transformer_pool_path.name)
for image in (ROOT / "assets").glob("tb2-12x12-mirror-*.png"):
    shutil.copy2(image, DIST / "assets" / image.name)
(DIST / "index.html").write_text(html)
print("Built Pages app with separate JavaScript, TB2 data, and image assets")

shutil.copy2(profiles_path, DIST / "data/tb2-hold-profiles.js")
shutil.copy2(vectors_data_path, DIST / "data/tb2-hold-vectors.js")
shutil.copy2(ROOT / "assets/tb2-hold-crops-atlas.webp", DIST / "assets/tb2-hold-crops-atlas.webp")

shutil.copytree(ROOT / "docs/hold-references", DIST / "docs/hold-references")
shutil.copytree(ROOT / "report", DIST / "report")

shutil.copy2(spectrum_path, DIST / "data/tb2-hold-spectrum.js")
shutil.copy2(hold_geometry_path, DIST / "data" / hold_geometry_path.name)
shutil.copy2(board_3d_path, DIST / board_3d_path.name)
shutil.copytree(ROOT / "analysis", DIST / "analysis", ignore=shutil.ignore_patterns("*.md"))
