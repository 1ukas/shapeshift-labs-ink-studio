/* Renderer-independent cue resolution and spatial mixing over world queries. */
(function(K){
  const W=K.world,Q=W.query,{V,M}=K,{check,copy,id,own,record,vector}=W.data;
  const {freeze}=K.procedural.data, eps=1e-6, front=[0,0,-1], vertical=[0,1,0];
  const bands=['low','mid','high'], buses=['dialogue','foley','effects','ambience','music'];
  const finite=(n,min,max)=>Number.isFinite(n)&&n>=min&&n<=max;
  const cueName=n=>typeof n==='string'&&n.length<=512&&!!n.trim();
  const key=n=>typeof n==='string'&&/^[A-Za-z0-9_][A-Za-z0-9._/-]{0,127}$/.test(n);
  const point=p=>vector(p)&&p.every(n=>Math.abs(n)<=1e6);
  const keys=(obj,allowed)=>record(obj)&&Object.keys(obj).every(key=>allowed.includes(key));
  const selector=at=>point(at)||keys(at,['entity','socket'])&&id(at.entity)&&(at.socket===undefined||id(at.socket));
  const field=n=>typeof n==='string'&&n.length>0&&n.length<=193;
  const amplitude=db=>10**(-db/20);
  const ordered=rows=>Object.keys(rows).sort().map(key=>[key,rows[key]]);
  const eventKinds=['material-sound','audio-cue','animation-sound'];
  const impactLayers=['strike','surface','rattle','tail'];
  const cueFields=['cue','interaction','at','gain','select','speedForFullStrength','loadForFullStrength'];

  function distanceSettings(raw={},base={reference:1,max:50,rolloff:1,fade:5}){
    check(keys(raw,['reference','max','rolloff','fade']),'Invalid audio distance settings');
    const {reference=base.reference,max=base.max,rolloff=base.rolloff}=raw;
    const fade=raw.fade??Math.min(base.fade,max-reference);
    check(finite(reference,.001,1e5)&&finite(max,reference,1e5)&&finite(rolloff,0,16)&&
      finite(fade,0,max-reference),'Invalid audio distance settings');
    return {reference,max,rolloff,fade};
  }
  function distanceGain(distance,{reference,max,rolloff,fade}){
    if(distance>max)return 0;
    const spread=reference/(reference+rolloff*Math.max(0,distance-reference));
    return fade?spread*Math.min(1,(max-distance)/fade):spread;
  }
  function occlusionStyle(raw={},base={lossDb:12,cutoff:1200}){
    check(keys(raw,['lossDb','cutoff']),'Invalid acoustic obstacle settings');
    const {lossDb=base.lossDb,cutoff=base.cutoff}=raw;
    check(finite(lossDb,0,120)&&finite(cutoff,20,22000),'Invalid acoustic obstacle settings');
    return {lossDb,cutoff};
  }
  function table(input,max,label,valid=key){
    check(record(input)&&Object.keys(input).length<=max&&Object.keys(input).every(valid),'Invalid audio '+label);
    return ordered(input);
  }
  const resolve=(query,at,motion=false)=>point(at)?{point:at}:at&&(motion?query?.frame(at,{motion:true}):query?.frame(at));
  function listenerFrame(query,raw,motion,readMotion=false){
    const spec=selector(raw)?{at:raw}:raw;
    check(keys(spec,['at','forward','up'])&&selector(spec.at)&&
      [spec.forward,spec.up].every(p=>p===undefined||point(p)&&V.len(p)>eps),'Invalid audio listener');
    const pose=resolve(query,spec.at,Boolean(motion)||readMotion);
    if(!point(pose?.point))return null;
    const orient=value=>pose.rotation?M.app(pose.rotation,value):value;
    const forward=V.norm(spec.forward??orient(front)), up=V.norm(spec.up??orient(vertical));
    const right=V.cross(forward,up);
    check(V.len(right)>eps,'Audio listener forward and up must be distinct axes');
    return {position:pose.point,forward,up:V.cross(V.norm(right),forward),
      exclude:spec.at.entity?[spec.at.entity]:[],
      ...(motion||readMotion?{velocity:motion?motion.velocity('listener',pose.point,pose.velocity):pose.velocity}:{})};
  }

  function create(definition={}){
    check(record(definition),'Invalid spatial audio settings');
    const {binauralProfile:profile,...rest}=definition;
    const config=copy(rest);
    const binauralProfile=profile===undefined?undefined:InkBinaural.compile(profile);
    check(keys(config,['cues','emitters','bindings','materials','surface','distance','occlusion','propagationDelay','soundFamilies','soundSeed','contactLoops','processing','soundReferenceDb','voiceBudget','jointPriority','earlyReflections','roomResponse','radiationProfiles','propagation']),
      'Invalid spatial audio settings');
    const distance=distanceSettings(config.distance), cueList=table(config.cues??{},512,'cues',cueName);
    const {propagationDelay=false,surface,soundReferenceDb=70}=config;
    const travel=W.audioPropagation, speed=travel.medium(config.propagation), transport=new WeakMap();
    check(W.soundEvents.levelOK(soundReferenceDb),'Invalid world sound playback reference level');
    const processor=config.processing===undefined?null:W.spatialSoundProcessing.compile(config.processing);
    const voiceBudget=config.voiceBudget===undefined?undefined:WorldVoiceBudget.compile(config.voiceBudget);
    const jointPriority=K.jointPriority.prepare(config.jointPriority);
    check(!jointPriority||voiceBudget,'Joint priorities need a spatial voice budget');
    const reflections=config.earlyReflections===undefined||config.earlyReflections===false?null:
      W.earlyReflections.compile(config.earlyReflections);
    const radiationProfiles=new Map(table(config.radiationProfiles??{},128,'radiation profiles',id)
      .map(([name,profile])=>[name,W.directionalAudio.compile(profile)]));
    const validRadiation=name=>name===false||name===undefined||radiationProfiles.has(name);
    const roomResponse=config.roomResponse===undefined||config.roomResponse===false?undefined:
      W.roomResponse.compile(config.roomResponse);
    check(typeof propagationDelay==='boolean'&&(surface===undefined||field(surface)),'Invalid audio surface or delay setting');
    const {acoustic,rays=[],segments=[],lossDb,cutoff,materials:occluders={}}=config.occlusion??{};
    check(keys(config.occlusion??{},['acoustic','rays','segments','lossDb','cutoff','materials'])&&
      (acoustic===undefined||field(acoustic))&&[rays,segments].every(list=>Array.isArray(list)&&list.length<=8&&
        list.every(field)&&new Set(list).size===list.length),'Invalid acoustic fields or traces');
    const obstacle=occlusionStyle({lossDb,cutoff});
    const obstacles=new Map(table(occluders,128,'occluding materials').map(([name,raw])=>[name,occlusionStyle(raw,obstacle)]));
    const cues=new Map(cueList.map(([name,raw])=>{
      const spec=typeof raw==='string'?{asset:raw}:raw;
      check(keys(spec,['asset','at','gain','pitch','distance','occlusion','follow','bus','audioProfile','priority','protected','group','earlyReflections','radiation','propagation'])&&
        typeof spec.asset==='string'&&spec.asset.length<=512&&!!spec.asset.trim()&&
        (spec.at===undefined||selector(spec.at))&&finite(spec.gain??1,0,16)&&finite(spec.pitch??1,.0625,8)&&
        typeof (spec.occlusion??true)==='boolean' && typeof (spec.follow??false)==='boolean' &&
        typeof (spec.earlyReflections??true)==='boolean' && validRadiation(spec.radiation)&&
        (spec.bus===undefined||buses.includes(spec.bus))&&WorldVoiceBudget.validVoice(spec)&&
        (spec.audioProfile===undefined||processor?.has(spec.audioProfile)),'Invalid audio cue '+name);
      return [name,{...spec,gain:spec.gain??1,pitch:spec.pitch??1,propagation:travel.settings(spec.propagation),
        distance:distanceSettings(spec.distance,distance),occlusion:spec.occlusion??true}];
    }));
    if(jointPriority)for(const {sound} of jointPriority.windows)for(const id of sound.cues)
      check(cues.has(id),'Unknown spatial cue in joint priorities: '+id);
    const emitters=table(config.emitters??{},2048,'emitters').map(([name,row])=>{
      check(keys(row,['cue','at','gain','offset','radiation','propagation'])&&validRadiation(row.radiation)&&cues.has(row.cue)&&(row.at===undefined||selector(row.at))&&
        finite(row.gain??1,0,16)&&finite(row.offset??0,0,1e9),'Invalid audio emitter '+name);
      return { ...row,name,propagation:travel.settings(row.propagation) };
    });
    const materials=new Map(table(config.materials??{},256,'materials').map(([name,row])=>{
      check(keys(row,['roll','step','impact'])&&Object.values(row).every(cue=>cues.has(cue)),
        'Invalid material audio cues '+name);
      return [name,row];
    }));
    const S=W.spatialSoundSelection, selection=S.compile(config.soundFamilies??{},config.soundSeed??0,cues);
    const contactPlayback=config.contactLoops===undefined?null:W.spatialContactAudio.compile(config.contactLoops,cues,(query,row,slip)=>{
      const at=eventAt(row);
      const sampled=slip||row.material==null&&row.surface?.id==null?surfaceAt(query,at):undefined;
      return {at,material:row.material??row.surface?.id??sampled?.id,friction:sampled?.friction};
    },config.soundSeed??0);
    const pulseCue={gain:1,pitch:1,distance,occlusion:true,bus:'foley'};
    const createPlayback=()=>Object.assign(S.createPlayback(),{contactFrame:contactPlayback?.()});
    const livePlayback=createPlayback();
    const moving=emitters.some(row=>row.propagation)||[...cues.values()].some(row=>row.propagation);
    function motionAt(playback,time){
      if(!moving)return;
      if(!transport.has(playback))transport.set(playback,travel.session(speed));
      const state=transport.get(playback);
      state.observe(time);
      return state;
    }
    function compileCue(name,row,impact){
      const {cue,interaction,at,gain,select,threshold,delay,bus,speedForFullStrength,loadForFullStrength}=row;
      check((cue!==undefined?cues.has(cue):interaction!==undefined?['roll','step','impact'].includes(interaction):select!==undefined)&&
        [speedForFullStrength,loadForFullStrength].every(value=>value===undefined||
          (select!==undefined||threshold?.measure==='strength')&&finite(value,.000001,1e12))&&
        (at===undefined||selector(at))&&finite(gain??1,0,16),'Invalid cue binding '+name);
      if(impact){
        check((threshold===undefined||keys(threshold,['measure','min'])&&['strength','speed','load'].includes(threshold.measure)&&
          finite(threshold.min,0,threshold.measure==='strength'?1:1e12))&&finite(delay??0,0,10)&&
          (bus===undefined||buses.includes(bus)),'Invalid compound impact layer '+name);
      }
      return {name,...row,impact,select:select===undefined?undefined:selection.rules(select,name)};
    }
    const bindings=new Map();
    for(const [name,row] of table(config.bindings??{},128,'bindings')){
      const compound=record(row)&&row.impactLayers!==undefined;
      const allowed=compound?['on','at','gain','impactLayers']:['on',...cueFields];
      check(keys(row,allowed)&&keys(row.on,['kind','system','where'])&&id(row.on.kind)&&
        (row.on.system===undefined||id(row.on.system)),'Invalid cue binding '+name);
      Q.condition(row.on.where,{});
      if(!bindings.has(row.on.kind))bindings.set(row.on.kind,[]);
      const definitions=bindings.get(row.on.kind);
      if(!compound){
        definitions.push(compileCue(name,row));
        continue;
      }
      check(keys(row.impactLayers,impactLayers)&&Object.keys(row.impactLayers).length>0&&
        (row.at===undefined||selector(row.at))&&finite(row.gain??1,0,16),'Invalid compound impact binding '+name);
      for(const layer of impactLayers){
        if(!own(row.impactLayers,layer))continue;
        const spec=row.impactLayers[layer], address='impact:'+name+'/'+layer;
        check(keys(spec,[...cueFields,'threshold','delay','bus']),'Invalid compound impact layer '+address);
        definitions.push({...compileCue(address,spec,{binding:name,layer}),on:row.on,
          at:spec.at??row.at,gain:(row.gain??1)*(spec.gain??1)});
      }
    }

    function mix(query,listener,input,motion,time){
      const sample=input.stickSlip?pulseCue:cues.get(input.cue), cue=input.routingCue===undefined?sample:cues.get(input.routingCue);
      if(!sample||!cue)return null;
      const propagation=input.mode!=='clip'&&!input.contact&&(input.propagation??cue.propagation);
      const at=input.at??cue.at, positioned=at!==undefined, source=resolve(query,at,Boolean(propagation));
      const variation=input.selection?.variation, detune=variation?2**(variation.pitchCents/1200):1;
      const pitch=variation?.rate??Math.max(.001,Math.min(64,(input.pitch??1)*(input.stickSlip?1:sample.pitch)*detune));
      const entity=at?.entity??input.entity;
      const radiationName=input.radiation??cue.radiation, radiation=radiationProfiles.get(radiationName);
      let processing=processor?.resolve(processor.has(input.audioProfile)?input.audioProfile:cue.audioProfile,
        {cue:input.routingCue??input.cue,entity,object:input.object??entity},query,source?.point,listener?.position);
      const edit=input.audition;
      if(edit&&(edit.highpass!==undefined||edit.lowpass!==undefined)){
        processing={profiles:[],peaks:[],gainDb:0,...processing,
          highpass:edit.highpass??processing?.highpass??0,lowpass:edit.lowpass??processing?.lowpass??22000};
        check(processing.highpass<processing.lowpass,'The audition high-pass must be below its low-pass');
      }
      const colorGain=processing?amplitude(-processing.gainDb):1;
      const sound=input.sound, sourceGain=sound?amplitude(soundReferenceDb-sound.sourceLevelDb):1;
      const scale=Math.min(16384,(input.gain??1)*(input.stickSlip?1:sample.gain)*colorGain*sourceGain*amplitude(-(edit?.gainDb??0)));
      const bus=input.bus??cue.bus??(input.stickSlip?'foley':input.impact?'effects':undefined);
      const allocation=voiceBudget||cue.priority!==undefined||cue.protected!==undefined||cue.group!==undefined?{
        priority:cue.priority??0,protected:cue.protected??Boolean(voiceBudget&&bus==='dialogue'),
        ...(cue.group!==undefined&&{group:cue.group})
      }:undefined;
      const result={id:input.id,cue:input.cue,asset:input.stickSlip?'procedural/stick-slip':sample.asset,mode:input.mode,offset:input.offset??0,
        ...(input.stickSlip&&{stickSlip:input.stickSlip}),
        rate:pitch,...(input.duration!==undefined&&{duration:input.duration}),...(bus!==undefined&&{bus}),
        ...(processing&&{processing}),...(sound&&{sound}),
        ...allocation,...(edit&&{audition:{binding:edit.binding}}),
        ...(input.impact&&{impact:input.impact,startDelay:input.startDelay}),
        ...(input.sourceEvent!==undefined&&{sourceEvent:input.sourceEvent}),
        ...((input.sourceEvent!==undefined||input.captureSource)&&positioned&&{sourceAt:at}),
        ...(input.selection!==undefined&&{selection:variation?{...input.selection,variation:{...variation,rate:pitch}}:input.selection}),
        ...(!input.stickSlip&&cue.follow&&input.mode==='cue'&&at?.entity&&{attachment:{cue:input.cue,at,
          ...(input.gain!==undefined&&{gain:input.gain}),...(input.pitch!==undefined&&{pitch:input.pitch}),
          ...(input.exclude!==undefined&&{exclude:input.exclude}),
          ...(input.object!==undefined&&{object:input.object}),
          ...(input.audioProfile!==undefined&&{audioProfile:input.audioProfile}),
          ...(input.routingCue!==undefined&&{routingCue:input.routingCue}),
          ...(input.radiation!==undefined&&{radiation:input.radiation}),
          ...(edit&&{audition:edit})}})};
      const contact=factor=>input.contact&&{contact:{...input.contact,targetGain:Math.min(16384,input.contact.targetGain*cue.gain*colorGain)*factor}};
      if(!positioned)return {...result,...contact(1),status:'unpositioned',position:null,distance:null,gain:scale,
        bands:{low:scale,mid:scale,high:scale},cutoff:22000,delay:0};
      const position=source?.point;
      if(!point(position)||!listener)return {...result,...contact(0),status:'unavailable',position:point(position)?position:null,
        distance:null,gain:0,bands:{low:0,mid:0,high:0},cutoff:22000,delay:0};
      const range=V.dist(position,listener.position), spread=distanceGain(range,cue.distance);
      let apparent=position, departure=listener.position, route, routedTravel, delay=0, cutoff=22000,
        blocker, opening, attenuation=[1,1,1], portal=false;
      const exclude=[...listener.exclude,...(at.entity?[at.entity]:[]),...(input.exclude?[input.exclude]:[])];
      if(cue.occlusion&&spread>0&&query){
        if(acoustic){
          const reading=query.probe(acoustic,listener.position,{from:position,
            ...((radiation||propagation)&&{details:true}),
            ...(sound&&{band:sound.band,sourceLevelDb:sound.sourceLevelDb})});
          if(reading.status==='ok'){
            route=reading.value.status;
            portal=reading.value.fromRoom!==undefined&&reading.value.fromRoom!==reading.value.toRoom;
            if(route==='blocked')attenuation=[0,0,0];
            else if(reading.value.bands&&Number.isFinite(reading.value.distanceLossDb)){
              // The cue owns distance falloff. Keep just the path and medium transmission.
              attenuation=bands.map(band=>amplitude(Math.max(0,reading.value.bands[band].lossDb-reading.value.distanceLossDb)));
              if(point(reading.value.apparentSource))apparent=reading.value.apparentSource;
              if(id(reading.value.opening))opening=reading.value.opening;
              const first=reading.value.path?.segments?.[0]?.to;
              if(point(first))departure=first;
              delay=reading.value.delaySeconds??0;
              if(propagation&&finite(reading.value.delaySeconds,0,1e9))routedTravel={seconds:delay,
                first:departure,last:reading.value.path?.segments?.at(-1)?.from??position};
            }
          }
        }
        const delta=V.sub(apparent,listener.position), length=V.len(delta);
        if(route!=='blocked'&&length>eps){
          const direction=V.mul(delta,1/length);
          for(const trace of rays){
            const hit=query.trace(trace,listener.position,{direction,distance:Math.min(1e5,length-eps),exclude});
            if(hit.status==='ok'&&hit.value.distance<length-eps&&(!blocker||hit.value.distance<blocker.distance)){
              const {id,material,distance}=hit.value;
              blocker={trace,id:id??null,material:material??null,distance};
            }
          }
          for(const trace of segments){
            const to=V.mad(listener.position,direction,length-eps);
            const hit=query.trace(trace,listener.position,{to});
            if(hit.status==='ok'&&hit.value.status==='blocked'&&point(hit.value.point)){
              const distance=V.dist(hit.value.point,listener.position);
              if(!blocker||distance<blocker.distance)blocker={trace,id:null,material:hit.value.material??null,distance};
            }
          }
          if(blocker){
            const style=obstacles.get(blocker.material)??obstacle;
            attenuation=attenuation.map(gain=>gain*amplitude(style.lossDb));
            cutoff=style.cutoff;
          }
        }
      }
      const visible=reflections&&cue.occlusion&&query&&(rays.length||segments.length)?(a,b)=>{
        // Pull both endpoints in so a solid reflector can be included in scene traces.
        const delta=V.sub(b,a), length=V.len(delta), direction=V.mul(delta,1/length);
        const pad=Math.min(.002,length*.1), origin=V.mad(a,direction,pad), stop=length-2*pad;
        for(const trace of rays){
          const hit=query.trace(trace,origin,{direction,distance:Math.min(1e5,stop),exclude});
          if(hit.status==='ok'&&hit.value.distance<stop-eps)return false;
        }
        const to=V.mad(origin,direction,stop);
        for(const trace of segments){
          const hit=query.trace(trace,origin,{to});
          if(hit.status==='ok'&&hit.value.status==='blocked')return false;
        }
        return true;
      }:undefined;
      const forward=radiation?.orient(source.rotation);
      const emission=target=>{
        const shape=radiation.sample(forward,V.sub(target,position));
        return {profile:radiationName,forward,...shape};
      };
      const pressures=(base,loss,shape)=>Object.fromEntries(bands.map((band,i)=>
        [band,base*(loss?.[i]??1)*(shape?amplitude(-shape.db[band]):1)]));
      const direct=radiation&&emission(departure);
      const taps=reflections&&cue.earlyReflections!==false&&input.mode==='cue'&&spread>0&&scale>0&&route!=='blocked'&&!portal?
        reflections.trace(position,listener.position,{visible,distanceGain:length=>distanceGain(length,cue.distance)})
          .map(tap=>{
            const gain=scale*tap.gain;
            if(!radiation)return {...tap,gain};
            const reflected=emission(tap.points[0]), levels=pressures(gain,undefined,reflected);
            return {...tap,gain:Math.max(...Object.values(levels)),bands:levels,radiation:reflected};
          }):undefined;
      let timing;
      if(propagation){
        const continuous=Boolean(input.mode==='loop'&&motion);
        const key=at.entity&&JSON.stringify([at.entity,at.socket]);
        const sourceVelocity=key&&motion?motion.velocity(key,position,source.velocity):source.velocity;
        const emissionLag=input.onset===undefined?0:Math.max(-.25,Math.min(.25,time-input.onset));
        const reading=travel.compile(speed,propagation,position,listener.position,{sourceVelocity,
          listenerVelocity:listener.velocity,route:routedTravel,receiving:continuous,emissionLag});
        const rate=Math.max(.001,Math.min(64,pitch*reading.rateScale));
        const clock=continuous?motion.clock(input.id,result.offset-time*pitch,pitch,rate,reading,propagation):null;
        if(reading.apparent)apparent=reading.apparent;
        const {travelSeconds,delaySeconds,rateScale,cents}=reading;
        timing={rate,offset:clock?.offset??result.offset,delay:clock?.remaining??delaySeconds,
          propagation:{travelSeconds,delaySeconds,rateScale,cents,...(clock&&{arrival:clock.first})}};
      }
      const levels=pressures(scale*spread,attenuation,direct);
      const contactLevels=radiation?pressures(spread,attenuation,direct):undefined;
      return {...result,...contact(contactLevels?Math.max(...Object.values(contactLevels)):spread*attenuation[1]),
        status:spread===0?'out-of-range':route==='blocked'?'blocked':blocker?'occluded':'spatial',
        position,apparentSource:apparent,distance:range,gain:radiation?Math.max(...Object.values(levels)):levels[sound?.band??'mid'],
        bands:levels,cutoff,...(direct&&{radiation:direct}),
        ...(blocker&&{blocker}),...(route&&{acoustic:route}),...(opening&&{acousticOpening:opening}),...(taps?.length&&{reflections:taps}),
        delay:propagationDelay?delay:0,...timing};
    }

    function eventAt(row) {
      for (const at of [row.at,row.point,row.emitter,row.contact?.at,row.contact?.point,row.fact?.at]) {
        if (selector(at)) return at;
        if (point(at?.point)) return at.point;
        if (id(at?.entity) && (at.socket===undefined || id(at.socket)))
          return {entity:at.entity,...(at.socket!==undefined&&{socket:at.socket})};
      }
      const entity=row.entity??row.contact?.entity;
      return id(entity)?{entity}:undefined;
    }
    function surfaceAt(query,at){
      const position=resolve(query,at)?.point;
      return position&&W.materials.probe(query,surface,position);
    }
    function materialCue(query,row,at,interaction){
      const profile=surfaceAt(query,at);
      const material=row.material??row.contact?.material??row.surface?.id??row.contact?.surface?.id??profile?.id;
      return materials.get(material)?.[interaction]??profile?.sounds?.[interaction];
    }
    function frame({query,time=0,from=time,listener,events=[],animation=[],timeline,captureSources=false,
      playback=livePlayback,receipts,contacts,audition}={}){
      check(finite(time,0,1e9)&&finite(from,-1e9,time)&&Array.isArray(events)&&events.length<=10000&&
        Array.isArray(animation)&&animation.length<=128&&
        (contacts===undefined||Array.isArray(contacts)&&contacts.length<=4096)&&
        (!timeline||typeof timeline.sample==='function'&&typeof timeline.between==='function'),'Invalid spatial audio frame');
      const motion=motionAt(playback,time), ear=listenerFrame(query,listener,motion), active=[], shots=[], known=new Set();
      playback.observe(time);
      function add(input,target){
        if(known.has(input.id))return;
        known.add(input.id);
        const voice=mix(query,ear,input,motion,time);
        if(voice)target.push(input.onset===undefined?voice:{...voice,onset:input.onset});
        check(active.length+shots.length<=4096,'Spatial audio mix exceeds its voice budget');
      }
      function route(row,serial,contact){
        const edit=audition?.event===row.id?audition:undefined;
        function emit(raw, members, voiceId, binding, reading){
          if(!members.length)return;
          const tweak=edit&&(edit.binding===undefined||edit.binding===binding)?{...edit,binding}:undefined;
          let routingCue;
          if(tweak?.family){
            routingCue=members[0].cue;
            members=selection.choose(selection.rules([{id:'audition',family:tweak.family}],binding),
              reading??S.readContact(row,contact,surfaceAt(query,raw.at),{}),serial,binding,S.createPlayback())??[];
            check(members.length>0,'No eligible take in sound family '+tweak.family+' for this interaction');
          }
          for(const member of members){
            const layer=member.selection?.layer;
            add({...raw,...member,id:layer?'layer:'+JSON.stringify([voiceId,layer.at]):voiceId,
              gain:(raw.gain??1)*(layer?.weight??1),...(tweak&&{audition:tweak}),routingCue},shots);
          }
        }
        if(row.kind===W.soundEvents.kind){
          W.soundEvents.validate(row);
          const sound=W.soundEvents.describe(row), sourceEvent=W.committedEvents.eventId(row.id)?row.id:undefined;
          emit({at:sound.at,mode:'cue',sound,duration:sound.duration,sourceEvent,
            onset:W.timedEvents.timeOf(row),audioProfile:row.audioProfile,object:row.object,entity:row.entity},
            [{cue:sound.cue}],serial,'direct');
          return;
        }
        const at=eventAt(row), gain=row.gain??1, pitch=row.pitch??1;
        if(!finite(gain,0,64)||!finite(pitch,.0625,8))return;
        const entity=row.entity??row.contact?.entity;
        const raw={mode:'cue',at,gain,pitch,onset:W.timedEvents.timeOf(row),exclude:id(row.entity)?row.entity:undefined,
          ...(processor&&{entity,object:row.object??row.contact?.object??row.fact?.data?.object??row.data?.object,
            audioProfile:processor.has(row.audioProfile)?row.audioProfile:undefined}),
          ...(captureSources&&typeof row.id==='string'&&W.committedEvents.eventId(row.id)&&{sourceEvent:row.id})};
        const recorded=receipts?.get(row.id);
        let matched=false, profile, replayed=0;
        for(const binding of bindings.get(row.kind)??[]){
          if(binding.on.system!==undefined&&binding.on.system!==row.system||!Q.condition(binding.on.where,row))continue;
          const {impact,threshold}=binding;
          if(impact)matched=true;
          const needsContext=binding.select||edit?.family;
          if(needsContext&&profile===undefined)profile=surfaceAt(query,at)??null;
          const reading=(needsContext||threshold)&&S.readContact(row,contact,profile,binding);
          if(threshold&&(reading.thresholdValue===undefined||reading.thresholdValue<threshold.min))continue;
          let chosen;
          if(binding.select){
            const replay=recorded?.get(binding.name);
            chosen=selection.choose(binding.select,reading,serial,binding.name,playback,replay);
            if(replay)replayed++;
            if(!chosen&&binding.cue===undefined&&binding.interaction===undefined)continue;
          }
          matched=true;
          const site=binding.at??at, voiceId=serial+'/'+binding.name, level=gain*(binding.gain??1);
          const layerInput=impact?{...raw,bus:binding.bus,startDelay:binding.delay??0,
            impact:{...impact,...(threshold&&{threshold:{...threshold,value:reading.thresholdValue}})}}:raw;
          const fallback=chosen?undefined:binding.cue??materialCue(query,row,site,binding.interaction)??row.cue;
          emit({...layerInput,at:site,gain:level},chosen??(fallback?[{cue:fallback}]:[]),
            voiceId,binding.name,reading);
        }
        check(!recorded||replayed===recorded.size,'Saved sound choice no longer matches its binding');
        if(!matched&&eventKinds.includes(row.kind)&&cueName(row.cue))emit(raw,[{cue:row.cue}],serial,'direct');
      }
      for(const row of emitters)add({...row,id:'emitter:'+row.name,mode:'loop',offset:(row.offset??0)+time*cues.get(row.cue).pitch},active);
      const sustained=playback.contactFrame?.(time,query,events,contacts);
      if(sustained){
        for(const voice of sustained.active)add(voice,active);
        for(const voice of sustained.pulses??[])add(voice,shots);
      }
      events.forEach((row,i)=>{
        if(record(row)&&id(row.kind))route(row,'world:'+JSON.stringify(row.id??[time,i]));
      });
      const streams=new Set();
      for(const stream of animation){
        check(keys(stream,['id','at','frame','contacts'])&&id(stream.id)&&!streams.has(stream.id)&&
          (stream.at===undefined||selector(stream.at))&&Array.isArray(stream.frame?.events)&&
          stream.frame.events.length<=10000&&record(stream.contacts??{}),'Invalid animation audio stream');
        streams.add(stream.id);
        const anchors=new Map((stream.frame.constraints??[]).map(row=>[row.id,row.target??row.position]));
        stream.frame.events.forEach((event,i)=>{
          const types={sound:'animation-sound',contact:'animation-contact',animation:'animation-marker'};
          const kind=own(types,event.type)&&types[event.type];
          if(!kind)return;
          const contact=own(stream.contacts??{},event.contact)&&stream.contacts[event.contact];
          const row={...event,kind,system:stream.id,material:contact?.material??event.data?.material,
            at:contact?.at??anchors.get(event.contact)??event.data?.at??stream.at};
          route(row,'animation:'+JSON.stringify([stream.id,event.layer??null,event.time??time,event.eventId??event.id??null,i]),contact);
        });
      }
      if(timeline){
        const trackId=clip=>'timeline:'+JSON.stringify([clip.path,clip.id,clip.time]);
        for(const clip of timeline.sample(time).audio){
          const cue=cues.get(clip.cue);
          if(!cue)continue;
          add({id:trackId(clip),cue:clip.cue,mode:'clip',gain:clip.gain,pitch:clip.rate,
            offset:clip.offset+(clip.position-clip.offset)*cue.pitch,duration:clip.end-time},active);
        }
        for(const item of timeline.between(from,time))if(item.type==='audio'&&!item.duration)
          add({id:trackId(item),cue:item.cue,mode:'cue',gain:item.gain,offset:item.offset,
            ...(cues.get(item.cue)?.propagation&&{onset:item.time})},shots);
      }
      const contactChanges=sustained?.changes.map(change=>({...change,voice:mix(query,ear,change.voice)}));
      const jointWindow=jointPriority&&K.jointPriority.at(jointPriority.windows,time);
      const state=freeze(copy({time,listener:ear&&{position:ear.position,forward:ear.forward,up:ear.up},active,cues:shots,
        ...(voiceBudget&&{voiceBudget}),...(jointWindow&&{jointPriority:{id:jointWindow.id,sound:jointWindow.sound}}),
        ...(contactChanges?.length&&{contactChanges}),
        ...(roomResponse&&{roomResponse:{...roomResponse.definition,...roomResponse.sample(ear?.position)}})}));
      return binauralProfile?Object.freeze({...state,binauralProfile}):state;
    }
    function cue({ query, listener, cue, at, gain, pitch, exclude, object, audioProfile, routingCue, audition, captureSource,
      radiation, time, playback=livePlayback, propagation, onset, mode='cue' } = {}) {
      check(validRadiation(radiation),'Unknown audio radiation profile');
      check((time===undefined||finite(time,0,1e9))&&['cue','clip'].includes(mode),'Invalid cue transport time or mode');
      const motion=time===undefined?undefined:motionAt(playback,time);
      return mix(query, listenerFrame(query, listener,motion,moving||Boolean(propagation)),
        { cue, at, gain, pitch, exclude, object, audioProfile, routingCue, audition, captureSource, radiation,
          propagation:travel.settings(propagation),onset,mode },motion,time??0);
    }
    return Object.freeze({frame,cue,createPlayback,voiceBudget,...(jointPriority&&{jointPriority}),...(binauralProfile&&{binauralProfile}),...(roomResponse&&{roomResponse:roomResponse.definition})});
  }
  W.spatialAudio=Object.freeze({create});
  W.binauralProfile=Object.freeze({compile:InkBinaural.compile,describe:InkBinaural.describe});
})(KIT);
