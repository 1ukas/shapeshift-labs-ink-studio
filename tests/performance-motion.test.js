const test = require('node:test');
const assert = require('node:assert/strict');
const { KIT } = require('..').load();
const { accent, curve, drop, reach, spring, stride } = KIT.performanceMotion;

test('a looping gesture crosses zero and negative time without moving key contacts', () => {
  const toss = curve([[0,0],[.4,-.5,'out-cubic'],[.6,1],[1,0]], { loop:true });
  assert.equal(toss(-.4),1);
  assert.ok(Math.abs(toss(2.4)+.5)<1e-8);
  assert.ok(toss(.5)>.75);
  for (const t of [0,.5,1]) assert.ok(Math.abs(accent(t,.4,2)-t)<1e-9);
  assert.throws(()=>curve([[0,0],[0,1]]), /increasing/);
  assert.throws(()=>curve([[0,0],[1,1]], {loop:true}), /endpoints/);
});

test('bounded follow-through uses Studio damping and is independent of sample rate', () => {
  for(const ratio of [.5,1,1.5]){
    const track=spring();
    const expected=KIT.anim.spring(0,0,1,.2,Math.PI*6,ratio)[0];
    for(let i=0;i<24;i++)track(1,1/120,3,ratio);
    assert.ok(Math.abs(track(0,0,3,ratio)-expected)<1e-10);
    track.reset(0);
    assert.equal(track(21,.2,3,ratio,.14),.14);
    assert.ok(track(0,.01,3,ratio,.14)<.14);
  }
});

test('distance-locked feet track the floor, then clear it on the recovery stroke', () => {
  for(const duty of [.25,.49,.65]){
    const sample=t=>stride(t,2,duty,.2,.07);
    for(let i=0;i<48;i++){
      const phase=i*duty/48, s=sample(phase);
      assert.ok(Math.abs(s.z+2*phase-duty)<1e-8);
      assert.equal(s.swing,null);
      assert.equal(s.height,0);
    }
    assert.ok(sample((1+duty)/2).height>.19);
    for(const phase of [0,duty,1]){
      const slope=(sample(phase+1e-6).z-sample(phase-1e-6).z)/2e-6;
      assert.ok(Math.abs(slope+2)<.001);
    }
  }
});

test('hip adjustment respects the two-bone solver margin on small puppets', () => {
  const hip=[0,.17,0],foot=[0,.023,.027];
  const correction=drop(hip,foot,reach(.072,.061,.15),.04);
  hip[1]-=correction;
  const pose=KIT.ik2(hip,foot,.072,.061,[0,0,1]);
  assert.ok(KIT.V.dist(pose.tip,foot)<1e-7);
  assert.equal(drop(hip,[1,-1,0],.1,.04),.04);
});
