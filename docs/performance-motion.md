# Procedural character motion

Use the development bundle’s `KIT.performanceMotion` on top of a sampled clip. Keep one spring per moving part and one unwrapped stride phase per actor. Phase measures distance travelled in full left–right cycles.

```js
const motion = KIT.performanceMotion;
const nod = motion.curve([[0,0],[.14,-.08],[.42,.16],[.65,.12],[1,0]], {loop:true});
const tail = motion.spring();
function pose(phase, dt) {
  const head = nod(phase);
  return {
    head,
    tail: tail(-head, dt, 3.6, .59, .21),
    feet: [0, .5].map(offset => motion.stride(phase + offset, 1.8, .54, .19, .06))
  };
}
```

- `curve(keys, {loop})` samples Studio animation keys in ascending time order. Loop endpoints must agree. `accent(phase, amount, beats)` holds the pose near each beat and moves faster between beats.
- `spring(initial)` returns a stateful adapter for `KIT.anim.spring`. Pass the target, delta in seconds, frequency in Hz, damping ratio and optional absolute limit. Pass zero delta during hit stop. Call `.reset(value)` on a teleport.
- `stride(phase, length, duty, lift, curl)` returns forward offset, height, foot roll in radians and swing progress. Duty must be strictly between zero and one. A null swing means stance. Sample terrain at each goal and pin that position on contact.
- For each leg, compute `drop(hip, goal, reach(upper, lower, minFlex), maxDrop)` in a shared coordinate system. Lower the pelvis by the largest required adjustment before calling `KIT.ik2` for both legs. Apply secondary rotations and mesh deformation after the contact solve.
- `style(exaggeration, weight, elasticity, anticipation, followThrough, limits)` collects tuning values. The actor decides which channels they drive.
