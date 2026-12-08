# Limbs that push and pull the right way: feet, flags, high steps, underclings

## Context

The physics beta solver (branch `physics-beta-poses`) still builds several body positions as if the wall were a flat 2D plane. It ignores which way each limb can actually carry load.

1. **Feet can pull.**
   - Every foot gets the same fixed rays in `IK.contactEffort` (`ik.js:961-967`).
   - One of them, `[0,.86,-.51]`, draws the foot in toward the wall ("toe tension"). A real foot could only do that by pulling.
   - The rays also ignore the hold's force vector.
   - Legs push off a hold: the hold pushes the climber opposite its vector.
2. **One foot on is never considered.**
   - The planner always keeps both feet on holds (`planner.js:50-65`, moves go hold → hold).
   - A free leg in physics mode just hangs along gravity (`ik.js:1326-1338`).
   - Flagging is normal and fine, but no plan can contain it.
3. **Knees bend "backwards" on high feet** (screenshot 1).
   - For a foot above the hip, the knee's rest bend direction deliberately "opens sideways and down" (`ik.js:229-231`).
   - The physics solver then searches the knee rotation (`kneeLeft/Right`, ±1.4 rad) with nothing limiting it. `articulation()` measures hip elevation, extension and side, plus the knee's included angle (`ik.js:659-666`), but never the hip's twist.
   - The result is a knee below the foot, folded the wrong way.
   - A high foot should look like stepping up a steep step: the hip flexes forward, and the knee comes up and out from the wall.
4. **Underclings are held overhead** (screenshot 2).
   - Hand rays only have to lie inside the hold's pull cone. Nothing stops the arm from *pushing*.
   - `handFrame` treats a hold reached from below as a palm-over press (`ik.js:432-436`), so pushing up on an undercling held above the head counts as valid.
   - Real underclings are used with the centre of mass above the hold and the arms curling: hand below the shoulder, elbow bent, palm up.

**Decisions (from your answers):**
- If a hold's vector points up, a foot on it stands on its top instead.
- A flagged leg is a counterweight only. It carries no force.

## Approach

### 1. One rule for which way a limb can carry load (`ik.js` `contactEffort`)
- Add a new helper, `clipToHalfSpace(rays, normal, slack)`. It keeps the rays on the allowed side of a plane, and adds the boundary rays where a cone straddles it, so the remaining set stays a convex cone.
- **Legs cannot pull.** The force on the climber at the foot must not point away from the hip: `dot(ray, unit(hip − foot)) ≥ −0.17`, about 10° of slack.
- **Arms do not push**, except in a mantle press. The force on the climber at the hand must not push the hand toward the shoulder: `dot(ray, unit(shoulder − hand)) ≤ 0.17`.
  - Arm compression is allowed only when the hold's pull points down (`pull.y < −0.3`) and the hand is below the shoulder: palming or mantling.
  - With compression gone, an undercling can only be held with the arm in tension. The only balanced poses then have the shoulder above the hand, so the centre of mass ends up above the hold.
  - The elbow torque term makes a bent-arm curl the natural shape when the hold is close to the body.
- Leave `supportForces` and `forceRanges` untouched (`analysis/` uses them).

### 2. Foot contact model: push only, along the hold vector (`ik.js`)
- Add a new function `IK.footCone(profile)`, which gives the direction the foot pushes on the hold:
  - If the hold has a vector with `pull.y ≤ 0.3`, use the hold's cone (`pull` / `pull2`, `toleranceDeg`).
  - If the vector points up, or there is none, use a generic "stand on top" cone: push down, half-angle 55°.
- Leg rays are:
  - the in-plane direction **−push** (each cone edge), with a required press out from the wall (+z) set by a new `FOOT_PRESS` table by grip (jug .15, edge .25, pinch/pocket .3, foot chip .3, sloper .8);
  - plus a pure smear ray `[0,0,1]`;
  - no −z ray;
  - then the leg half-space clip from step 1.

### 3. Knee direction and hip rotation (`ik.js` `twoBone`, `articulation`)
- **New rest bend direction for the knee.** Blend two directions by foot height relative to the hip, `s = clamp((foot height − hip height + 8) / 20, 0, 1)`:
  - Low foot (s = 0): out to the side, as now.
  - High foot (s = 1): up and out from the wall, along world-up projected perpendicular to the hip→foot line. The thigh comes forward and up and the knee sits above the foot, like stepping onto a steep step.
  - The knee's search offset stays relative to this direction. The planner's own local knee loss (`twoBone` lines 236-258) uses the same rest direction.
- **New measured joint, hip rotation.** It is the twist of the knee's bend direction about the thigh, relative to the pelvis-forward direction carried along the thigh by the hip swing (swing–twist decomposition).
  - Add `JOINT_LIMITS.hipRotation`: comfort [−25, 40]°, hard [−45, 65]° (external rotation is +, so frogging with turned-out knees stays allowed).
  - A knee folded down and back breaks the hard limit, so the solver treats that pose as infeasible.
- Add a comfort term for a high foot whose knee sits below the foot, so "knee above foot" also wins when both shapes are feasible.

### 4. Undercling grip and posture
- `handFrame`: the press tilt (palm turned over) applies only when the pull points down (a mantle). An undercling approached from below keeps fingers up and the palm up (supinated).
- Planner (`scoreTorso`, cheap): for holds with `pull.y > 0.3`, add a cost when the torso centre of mass is not above the hold: `((hold.y + 4 − com.y) / 12)²` where positive, times the cone weight. This makes the planner choose sequences that stand up into the undercling.
- Physics seeds: for a keyframe with an undercling contact, add a "stand over" seed, with the pelvis about 6 in above the hold and leaning out (more depth). The search can then reach the curl pose from the planner's torso.

### 5. Flagging (`planner.js`, `ik.js` `poseAt`, `pose_physics.js`)
- **Planner.** New move: a foot leaves its hold (`contacts[foot] = null`, `movementType: 'flag'`).
  - Only allowed while the other foot stays on. Stepping back from `null` onto a hold reuses the existing loop.
  - Guard the places that look up both feet: `feetY` (83), `feetSpan` / `stancePenalty` (184), `oldPosition`, `opposite` / `crossesContact` (187-189), `supportHull` (142).
  - Normal move cost, no extra penalty; `supportCost` already allows three contacts at no cost.
  - Initial stance: two-foot stances first, one-foot stances as a fallback.
  - Option `allowFlags` (default true); `?beta=legacy` plans with `false`.
  - New foot direction cost: hip→hold should lie inside `footCone`, the mirror of the hand's `directionPenalty`. Weighted like hands: ×2 in the cost, ×0.5 in `g`. A foot the climber can't push from then loses to a flag.
- **Physics.**
  - 2 new state variables, `flagX` and `flagY`: the free foot's offset from the pelvis in the wall plane, with the foot about 2 in off the board. The leg is placed through the leg IK with the knee rule from step 3.
  - The flagged foot goes in `freeLimbs`: no force, but its mass still counts.
  - `VARIABLES` grows to 16, with an active-variable mask, so the flag variables are searched only when a foot is free. Extend `repairState` to match.
  - `stanceSeed` handles one null foot. Add two flag seeds: the leg out to the opposite side of the standing foot, and the leg crossed behind it.
  - In `solvePlan`, a flag move's catch pose equals its settled pose, so solve it once. A step from a flag reuses the previous settled pose as its release.
- **Playback and UI.**
  - `createPhysics`: a null hold's anchor is `PosePhysics.flagPoint(v, limb)`.
  - `app.js`: the sequence shows "L foot · flag", `holdMap.get(step.id)` is guarded (~line 130), and the load arrows skip a flagged foot.

## Tests (synthetic holds only)
- **Feet:**
  - z ≥ 0 on every foot force.
  - A down-pull foothold pushes the climber up, inside the cone.
  - A sidepull foothold pushes sideways.
  - An up-vector foothold behaves as stand-on-top.
  - A foothold above the hip carries no pulling force.
- **High step:** with the foot at hip height and 12 in to the side:
  - the knee is above the foot (world height);
  - hip rotation is within the hard limits;
  - the hip is flexed more than it is abducted.
- **Undercling:** two footholds plus an undercling and an edge. In the settled pose:
  - the right shoulder is above the hand;
  - the elbow is between 60 and 130°;
  - the forearm is supinated (roll > 30°);
  - no arm force compresses the arm.
- **Mantle:** a down-pull hold below the shoulder still allows a press, so the arm can push.
- **Flag:**
  - two hands plus one foot is balanced;
  - the flagged leg carries no force;
  - the flagged foot ends up on the counterbalancing side.
- **Planner:**
  - a route whose second foothold is only usable by pulling produces a `flag` step;
  - `allowFlags: false` never flags;
  - an undercling step puts the torso centre of mass above the hold.
- **Animation:** a plan with a flag step has no snaps or limb jumps.
- The existing 53 tests still pass. Update the forearm-roll undercling test to match the new posture.

## Verification
1. `node --test tests/*.test.js`.
2. `node scripts/evaluate_planner.js --motion --rank --vectors=local`. New metrics, with targets:
   - foot forces with −z or pulling away from the hip: 0%;
   - arm compression on non-press holds: 0% at keyframes;
   - frames with hip rotation outside hard limits: ≤ 1%;
   - high-foot keyframes with the knee below the foot: ≤ 5%;
   - undercling keyframes with the shoulder above the hand: ≥ 90%;
   - flag usage, reported only (no target).

   Must hold:
   - 12/12 found;
   - balanced keyframes ≥ 95%;
   - hard-limit frames ≤ 7.9%;
   - Reveal p90 ≤ 3.5 s.
3. `node scripts/render_beta_poses.js --keyframes --png` on the routes from both screenshots plus one more. Look at high steps (knee up and out) and underclings (standing over the hold, curled arms).
4. Local app (http://127.0.0.1:8765/index.html): Reveal beta on those climbs, and check the flag labels and foot load arrows.

## Out of scope
- Heel and toe hooks (legs pulling).
- Both feet off (campusing).
- Smearing on the board.
- Dynamic moves.
