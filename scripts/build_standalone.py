import base64
import json
from pathlib import Path
from analysis_assets import ANALYSIS_SCRIPTS

ROOT = Path(__file__).resolve().parents[1]
template = (ROOT / "index.shell.html").read_text()
styles = (ROOT / "styles.css").read_text()
dataset = (ROOT / "data/tb2-mirror-40.js").read_text()
transformer_pool = (ROOT / "data/tb2-transformer-pool.js").read_text()
setting_data = (ROOT / "data/tb2-setting-data.js").read_text()
motion_library = (ROOT / "data/tb2-motion-library.js").read_text()
move_prior = (ROOT / "data/tb2-move-prior.js").read_text()
route_evaluator_data = (ROOT / "data/tb2-route-evaluator.js").read_text()
spectrum = (ROOT / "data/tb2-hold-spectrum.js").read_text()
spectrum_api = (ROOT / "hold_spectrum.js").read_text()
profiles = (ROOT / "data/tb2-hold-profiles.js").read_text()
hold_vectors_data = (ROOT / "data/tb2-hold-vectors.js").read_text()
hold_geometry = (ROOT / "data/tb2-hold-geometry.js").read_text()
hold_profiles = (ROOT / "hold_profiles.js").read_text()
hold_vectors = (ROOT / "hold_vectors.js").read_text()
app = (ROOT / "app.js").read_text()
models = "\n".join((ROOT / name).read_text() for name in ("ik.js", "pose_physics.js", "motion.js", "animation.js", "board_3d.js", "planner.js"))
route_generator = (ROOT / "route_generator.js").read_text()
route_evaluator = (ROOT / "route_evaluator.js").read_text()
image_data = {
    "wood": "data:image/png;base64," + base64.b64encode((ROOT / "assets/tb2-12x12-mirror-wood.png").read_bytes()).decode("ascii"),
    "plastic": "data:image/png;base64," + base64.b64encode((ROOT / "assets/tb2-12x12-mirror-plastic.png").read_bytes()).decode("ascii"),
}

image_data["holdAtlas"] = "data:image/webp;base64," + base64.b64encode((ROOT / "assets/tb2-hold-crops-atlas.webp").read_bytes()).decode("ascii")
replacements = {
    "<!-- INLINE_STYLES -->": f"<style>\n{styles}\n</style>",
    "<!-- INLINE_DATA -->": f"<script>\n{dataset}\n{transformer_pool}\n{setting_data}\n{motion_library}\n{move_prior}\n{spectrum}\n{profiles}\n{hold_vectors_data}\n{hold_geometry}\n{route_evaluator_data}\nwindow.CLIMBGEN_ASSETS = {json.dumps(image_data, separators=(',', ':'))};\n</script>",
    "<!-- INLINE_MODELS -->": f"<script>\n{spectrum_api}\n{hold_profiles}\n{hold_vectors}\n{route_evaluator}\n{route_generator}\n{models}\n</script>",
    "<!-- INLINE_APP -->": f"<script>\n{app}\n</script>",
    "<!-- INLINE_ANALYSIS -->": "<script>\n/* RTMLib license\n" + (ROOT / "analysis" / "RTMLIB-LICENSE.txt").read_text() + "*/\n" + "\n".join(
        (ROOT / "analysis" / name).read_text() for name in ANALYSIS_SCRIPTS
    ) + "\n</script>",
}
for marker, content in replacements.items():
    if template.count(marker) != 1:
        raise SystemExit(f"Expected exactly one {marker} marker in index.shell.html")
    template = template.replace(marker, content)

for output_name in ("index.html", "index.template.html", "index.source.html"):
    (ROOT / output_name).write_text(template)
print("Built self-contained index.html, index.template.html, and index.source.html")
