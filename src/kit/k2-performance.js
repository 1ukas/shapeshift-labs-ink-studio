// Ink Studio kit extension. One driver per actor, one scalar per spring.
// Angles are radians, time is seconds, gait phase is a complete L/R stride.
(function(K){
  if(K.performanceMotion)return;
  const clamp=(x,a=0,b=1)=>Math.max(a,Math.min(b,x));
  const smooth=x=>(x=clamp(x),x*x*(3-2*x));
  const pulse=(t,start,peak,end)=>smooth((t-start)/(peak-start))*smooth((end-t)/(end-peak));
  const wrap=p=>p-Math.floor(p);

  // Shape the intervals between keys, keeping the authored contacts at
  // exactly the same time. C1 at the joins even across a loop boundary.
  function accent(t,amount=.35,keys=1){
    return t-clamp(amount,-.92,.92)*Math.sin(t*keys*2*Math.PI)/(keys*2*Math.PI);
  }
  // Stateful Hz adapter to Studio's angular-frequency spring. A hit stop
  // or repeated pose evaluation must never advance the state twice.
  function spring(initial=0){
    let value=initial,v=0;
    function step(target,dt,hz,damping=.75,limit=Infinity){
      if(dt<=0)return value;
      [value,v]=K.anim.spring(value,v,target,dt,2*Math.PI*hz,damping);
      if(Math.abs(value)>limit){value=clamp(value,-limit,limit);if(value*v>0)v=0;}
      return value;
    }
    step.reset=x=>{value=x;v=0;};
    return step;
  }
  // Sample a keyframed pose accent in local phase. Use a small window
  // around a contact to settle a pose without slowing the gameplay clock.
  function curve(keys,{loop=false}={}){
    if(!Array.isArray(keys)||keys.length<2||keys.some((k,i)=>
      !Array.isArray(k)||!Number.isFinite(k[0])||!Number.isFinite(k[1])||
      (i>0&&k[0]<=keys[i-1][0])))throw new TypeError('Expected increasing [phase, value, easing?] keys');
    const start=keys[0][0],end=keys[keys.length-1][0];
    if(loop&&keys[0][1]!==keys[keys.length-1][1])throw new RangeError('Loop endpoints must match');
    return t=>K.anim.keys(keys,loop?start+wrap((t-start)/(end-start))*(end-start):t);
  }
  // Downstroke moves exactly opposite root travel while planted. Match the
  // heel speed at both ends of flight. Curl the heel before the knee passes.
  function stride(phase,length,duty,lift,curl=0){
    const t=wrap(phase);
    if(t<duty)return {z:length*(duty*.5-t),height:0,swing:null,roll:0};
    const u=(t-duty)/(1-duty),arch=Math.sin(Math.PI*u)**2;
    return {z:length*(smooth(u)-.5*duty-u*(1-duty))-curl*pulse(u,0,.3,.71),
      height:lift*arch*(1+.38*Math.cos(Math.PI*u)),
      swing:u,roll:arch*(.21+.56*Math.cos(Math.PI*u))};
  }
  // Minimum knee flexion prevents the bend plane from flipping through a
  // straight leg. Position the hips before IK rather than stretching a limb.
  function reach(a,b,minFlex){
    // KIT.ik2 reserves 0.001 even on very short chains such as Sporecap.
    return Math.min(a+b-1e-3,Math.sqrt(a*a+b*b+2*a*b*Math.cos(minFlex)));
  }
  function drop(hip,ankle,span,maxDrop){
    const x=hip[0]-ankle[0],z=hip[2]-ankle[2];
    return clamp(hip[1]-ankle[1]-Math.sqrt(Math.max(0,span*span-x*x-z*z)),0,maxDrop);
  }
  function style(exaggeration,weight,elasticity,anticipation,followThrough,limits){
    return {exaggeration,weight,elasticity,anticipation,followThrough,limits};
  }
  K.performanceMotion={clamp,smooth,pulse,wrap,accent,spring,curve,stride,reach,drop,style};
})(KIT);
