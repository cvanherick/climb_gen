# Calibrated TB2 Mirror hold scans

The bundled hold forms are reconstructed from front outlines and grip profiles. The [TB2 Mirror installation guide](https://artrock.at/wp-content/uploads/2026/03/MIRROR_2024_TensionBoard2_InstallGuide_1_22_26.pdf#page=5) provides light-pipe diameters and screw counts. Those values apply to hardware. The [12 × 12 Mirror artwork](https://tensionclimbing.com/products/tension-board-2) supplies front surface detail. Exact depths and incuts require measured 3D surfaces.

To build with measured surfaces, run `python3 scripts/build_hold_geometry.py --scans /path/to/manifest.json`. The manifest contains the following fields.

| Field | Value |
| --- | --- |
| `board` | `TB2 Mirror 12x12` |
| `layoutId` | `10` |
| `units` | `mm` |
| `frame` | `light-pipe-origin-marker-north-z-out` |
| `shapes` | Object keyed by the exact Mirror manufacturer hold IDs, including handed suffixes |

Each shape has a `source` describing the scan or CAD provenance, `vertices` as `[x, y, z]` triples in millimeters, and `triangles` as zero-based, outward-wound index triples. Place the light-pipe axis at `x=0, y=0` with the mounting face at `z=0`, the installation marker facing `+y`, and `+z` extending out of the board. Use a closed mesh with the mounting face filled. The builder rotates each verified shape using the corresponding Mirror installation marker, preserves its 3D surface for contact checks, and rebuilds the file used by the app. Rebuild the Pages or standalone app to pick up the geometry.
