/* Native WebGPU backend. Camera matrices and all annotation coordinates are supplied in model space. */
(() => {
  "use strict";
  const shader = `
struct Globals {
  vp: mat4x4f, light: mat4x4f, eyeAxis: vec4f, eye: vec4f, sun: vec4f,
  back: vec4f, view: vec4f, footA: vec4f, footB: vec4f, towerA: vec4f,
  halfA: vec4f, towerB: vec4f, halfB: vec4f, axis: vec4f,
  cameraRight: vec4f, cameraUp: vec4f, skyView: vec4f, solar: vec4f,
  probeA: vec4f, probeB: vec4f, gains: vec4f, irradianceGain: vec4f,
  hdr: vec4f, ambientCube: array<vec4f,6>, hdrGains:vec4f
};
struct Item { color: vec4f, props: vec4f, flags: vec4f, line: vec4f, optics: vec4f, surface:vec4f, coat:vec4f, volume:vec4f };
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var skyMap: texture_2d<f32>;
@group(0) @binding(10) var skyOnlyMap:texture_2d<f32>;
@group(0) @binding(2) var skySampler: sampler;
@group(0) @binding(3) var probeMapA: texture_2d<f32>;
@group(0) @binding(4) var probeMapB: texture_2d<f32>;
@group(0) @binding(5) var spotAtlas:texture_depth_2d;
@group(0) @binding(6) var spotComparison:sampler_comparison;
struct SpotShadows { matrices:array<mat4x4f,4>, enabled:vec4f, quality:vec4f };
@group(0) @binding(9) var<uniform> spots:SpotShadows;
@group(0) @binding(8) var<uniform> casterFaces:array<mat4x4f,24>;
struct Atmosphere { fog:vec4f, pointPositions:array<vec4f,4>, pointColors:array<vec4f,4>, pointDirections:array<vec4f,4>, volumes:vec4f, controls:vec4f, fogLayer:vec4f, fogScene:vec4f, sourceRadii:vec4f };
@group(0) @binding(7) var<uniform> air:Atmosphere;
@group(1) @binding(0) var<uniform> item: Item;
@group(1) @binding(1) var albedo: texture_2d<f32>;
@group(1) @binding(2) var sampleColor: sampler;
@group(1) @binding(3) var detailMap: texture_2d<f32>;
@group(1) @binding(4) var metallicMap: texture_2d<f32>;
fn asphaltHash(q:vec2f)->f32{var p=fract(q.xyx*.1031);p+=vec3f(dot(p,p.yzx+33.33));return fract((p.x+p.y)*p.z);}
fn asphaltNoise(p:vec2f)->f32{let i=floor(p);var u=fract(p);u=u*u*(3.-2.*u);
  return mix(mix(asphaltHash(i),asphaltHash(i+vec2f(1,0)),u.x),mix(asphaltHash(i+vec2f(0,1)),asphaltHash(i+vec2f(1,1)),u.x),u.y);}
fn toLinear(c:vec3f)->vec3f{return select(c/12.92,pow((max(c,vec3f(0))+.055)/1.055,vec3f(2.4)),c>=vec3f(.04045));}
fn toDisplay(value:vec3f)->vec3f{var c=max(value,vec3f(0));if(g.hdr.x>0.){c=c/(1.+c);}
  return select(12.92*c,1.055*pow(c,vec3f(1./2.4))-.055,c>=vec3f(.0031308));}
fn mappedNormal(n:vec3f,xy:vec2f,dx:vec3f,dy:vec3f,ux:vec2f,uy:vec2f)->vec3f{
  let det=ux.x*uy.y-ux.y*uy.x;var t=(dx*uy.y-dy*ux.y)*sign(det);t-=n*dot(n,t);
  if(abs(det)>1e-12&&dot(t,t)>1e-12){
    t=normalize(t);var b=cross(n,t);b*=sign(dot(b,(dy*ux.x-dx*uy.x)*sign(det)));
    return normalize(t*xy.x+b*xy.y+n*sqrt(max(0.,1.-dot(xy,xy))));
  }return n;
}
@group(2) @binding(0) var shadowMap: texture_depth_2d;
@group(2) @binding(1) var shadowSampler: sampler_comparison;
fn skyDirection(pixel:vec2f)->vec3f {
  let ndc=vec2f(2.*pixel.x*g.skyView.z-1.,1.-2.*pixel.y*g.skyView.w);
  return normalize(-g.eyeAxis.xyz+g.cameraRight.xyz*(ndc.x*g.cameraRight.w)+g.cameraUp.xyz*((ndc.y-g.skyView.x)*g.cameraUp.w));
}
fn sphereUV(dir:vec3f)->vec2f {
  let azimuth=atan2(dir.x,dir.z);let zenith=acos(clamp(dir.y,-1.,1.));
  return vec2f(.5+azimuth*.1591549431,zenith*.3183098862);
}
fn skyRadianceColor(dir:vec3f)->vec3f {
  return textureSampleLevel(skyMap,skySampler,sphereUV(dir),0.).rgb;
}
fn hdrLight(dir:vec3f,lod:f32)->vec3f{
  let uv=sphereUV(dir)-vec2f(g.hdr.y,0.);
  let rgb=textureSampleLevel(skyMap,skySampler,uv,lod).rgb;
  let full=max(vec3f(0),exp2(rgb*21.-5.)-.03125)*g.hdr.x;
  if(g.hdrGains.x==g.hdrGains.y){return full*g.hdrGains.x;}
  let skyRGB=textureSampleLevel(skyOnlyMap,skySampler,uv,lod).rgb;
  let sky=max(vec3f(0),exp2(skyRGB*21.-5.)-.03125)*g.hdr.x;
  return sky*g.hdrGains.x+max(full-sky,vec3f(0))*g.hdrGains.y;
}
fn skyDiffuse(n:vec3f)->vec3f{
  let k=vec3f(n.x*g.hdr.w-n.z*g.hdr.z,n.y,n.x*g.hdr.z+n.z*g.hdr.w);
  return select(1.,g.hdr.x*g.hdrGains.x,g.hdr.x>0.)*(k.x*k.x*select(g.ambientCube[1].rgb,g.ambientCube[0].rgb,k.x>=0.)+
    k.y*k.y*select(g.ambientCube[3].rgb,g.ambientCube[2].rgb,k.y>=0.)+
    k.z*k.z*select(g.ambientCube[5].rgb,g.ambientCube[4].rgb,k.z>=0.));
}
fn skyWithSun(dir:vec3f)->vec3f {
  if(g.hdr.x>0.){return toDisplay(hdrLight(dir,0.));}
  let base=skyRadianceColor(dir);
  let radius=.00445059;let aa=clamp(1.6*g.cameraUp.w*g.skyView.w,.00002,.016);
  let disk=(1.-smoothstep(radius-aa,radius+aa,length(dir-g.sun.xyz)))*g.solar.w*step(0.,dir.y);
  let discColor=min(vec3f(1),pow(max(g.solar.rgb,vec3f(0)),vec3f(1./2.2))*vec3f(1,.985,.94));
  return mix(base,discColor*max(1.,g.gains.y),disk*min(1.,g.gains.y));
}
fn backdrop(pixel:vec2f)->vec3f{return skyWithSun(skyDirection(pixel));}

fn beamInterval(delta:vec3f,ray:vec3f,radius:f32,axis:vec4f,limit:f32)->vec2f{
  let center=-dot(delta,ray);
  let lateral=delta+ray*center;let halfChord=sqrt(max(0.,radius*radius-dot(lateral,lateral)));
  var lo=max(0.,center-halfChord);var hi=min(limit,center+halfChord);
  if(hi<=lo||axis.w<0.){return vec2f(lo,hi);}
  let v=dot(delta,axis.xyz);let s=dot(ray,axis.xyz);let cs=axis.w*axis.w;
  if(abs(s)<1e-6){if(v<0.){return vec2f(0);}}
  else if(s>0.){lo=max(lo,-v/s);}else{hi=min(hi,-v/s);}
  if(hi<=lo){return vec2f(0);}
  let a=s*s-cs;let b=v*s-cs*dot(delta,ray);let c=v*v-cs*dot(delta,delta);
  if(abs(a)<1e-6){
    if(abs(b)<1e-7){if(c<0.){return vec2f(0);}}
    else if(b>0.){lo=max(lo,-c/(2.*b));}else{hi=min(hi,-c/(2.*b));}
  }else{
    let disc=b*b-a*c;
    if(disc<=0.){if(a<0.){return vec2f(0);}}
    else{
      let q=sqrt(disc);let r1=(-b-q)/a;let r2=(-b+q)/a;let lower=min(r1,r2);let upper=max(r1,r2);
      if(a<0.){lo=max(lo,lower);hi=min(hi,upper);}
      else if(lo<lower){hi=min(hi,lower);}else{lo=max(lo,upper);}
    }
  }
  return vec2f(lo,hi);
}
fn coneFactor(fromLamp:vec3f,axis:vec4f)->f32{
  if(axis.w<0.){return 1.;}
  return smoothstep(axis.w,mix(axis.w,1.,.28),dot(fromLamp,axis.xyz));
}
// Search for blockers in the lamp's projection. Offsets and the physical
// source radius are expressed in texels of this face, including point lights.
fn localPlanePCF(tap:vec2f,uv:vec2f,lo:vec2f,hi:vec2f,depth:f32,gradient:vec2f,side:f32)->f32{
  let pixel=tap*side-.5;let base=floor(pixel);let f=fract(pixel);
  var light=0.;
  for(var k=0;k<4;k++){
    let corner=vec2f(f32(k%2),f32(k/2));
    let cell=vec2i(clamp(base+corner+.5,lo*side,hi*side));
    let reference=depth+dot(gradient,vec2f(cell)+.5-uv*side);
    let weight=mix(vec2f(1)-f,f,corner);
    light+=weight.x*weight.y*step(reference,textureLoad(spotAtlas,cell,0));
  }
  return light;
}
fn areaVisibility(uv:vec2f,lo:vec2f,hi:vec2f,depth:f32,gradient:vec2f,receiver:f32,range:f32,radiusPx:f32,side:f32)->f32{
  let near=clamp(range*.004,.012,.5);
  let search=clamp(radiusPx*(receiver-near)/near,1.5,12.);
  let turn=mat2x2f(vec2f(-.7373689,.6754903),vec2f(-.6754903,-.7373689));
  var probe=vec2f(.8,.35);
  var distanceSum=0.;var count=0.;
  for(var i=0;i<9;i++){
    var tap=uv;
    if(i>0){tap+=probe*sqrt((f32(i)-.5)/8.)*(search/side);probe=turn*probe;}
    tap=clamp(tap,lo,hi);
    let texel=vec2i(tap*side);let z=textureLoad(spotAtlas,texel,0);
    let reference=depth+dot(gradient,vec2f(texel)+.5-uv*side);
    if(z<reference){distanceSum+=range*near/(range-z*(range-near));count+=1.;}
  }
  if(count==0.){return -1.;}
  let blocker=distanceSum/count;
  let penumbra=min(8.,radiusPx*max(0.,receiver-blocker)/max(near,blocker));
  if(penumbra<.75){return -1.;}
  if(count==9.&&penumbra<.5*search){return 0.;}
  var direction=vec2f(.342,.940);
  var light=localPlanePCF(uv,uv,lo,hi,depth,gradient,side);
  for(var i=0;i<8;i++){
    let tap=clamp(uv+direction*(sqrt((f32(i)+.5)/8.)*penumbra/side),lo,hi);
    light+=localPlanePCF(tap,uv,lo,hi,depth,gradient,side);
    direction=turn*direction;
  }
  return light/9.;
}
fn localVisibility(index:i32,p:vec3f,surface:bool,n:vec3f)->f32{
  let kind=spots.enabled[index];if(kind<.5){return 1.;}
  let lamp=air.pointPositions[index];let delta=p-lamp.xyz;
  let distance=max(length(delta),.001);let atlasSide=f32(textureDimensions(spotAtlas).x);
  let slotWidth=.5*atlasSide;let faceWidth=select(slotWidth,floor(slotWidth/3.),kind>1.5);
  let offset=min(distance*.05,.0002+.00005*distance);
  let biased=delta*(1.-offset/distance);
  var origin=vec2f(f32(index%2),f32(index/2))*slotWidth;
  var coord=vec2f(0);var depth=0.;var receiver=0.;var cot=1.;var face=0;
  if(kind>1.5){
    let m=abs(biased);let major=max(m.x,max(m.y,m.z));let near=clamp(lamp.w*.004,.012,.5);
    if(major<=near||major>=lamp.w){return 1.;}
    if(m.x>=m.y&&m.x>=m.z){face=select(1,0,biased.x>=0.);coord=vec2f(sign(biased.x)*biased.z,biased.y);}
    else if(m.y>=m.z){face=select(3,2,biased.y>=0.);coord=vec2f(sign(biased.y)*biased.x,biased.z);}
    else{face=select(5,4,biased.z>=0.);coord=vec2f(-sign(biased.z)*biased.x,biased.y);}
    receiver=major;coord/=major;depth=lamp.w/(lamp.w-near)*(1.-near/major);
    origin+=vec2f(f32(face%3),f32(face/3))*faceWidth;
  }else{
    let clipPos=spots.matrices[index]*vec4f(lamp.xyz+biased,1.);
    if(clipPos.w<=0.){return 1.;}
    let ndc=clipPos.xyz/clipPos.w;if(any(abs(ndc)>vec3f(1.))){return 1.;}
    receiver=clipPos.w;coord=ndc.xy;depth=.5+.5*ndc.z;
    let cosine=air.pointDirections[index].w;cot=cosine*inverseSqrt(max(.00001,1.-cosine*cosine));
  }
  depth-=.0000005;
  let pixel=1./atlasSide;
  let uv=(origin+(coord*vec2f(.5,-.5)+.5)*faceWidth)*pixel;
  let lo=(origin+.5)*pixel;let hi=(origin+faceWidth-.5)*pixel;
  // A beam sample lies in the medium. Hardware PCF filters its four nearest
  // texels while the equiangular integral covers the depth of the beam.
  if(!surface){return textureSampleCompareLevel(spotAtlas,spotComparison,clamp(uv,lo,hi),depth);}
  // Extrapolate surface depth to each filter tap on the receiver plane.
  var right=vec3f(0);var up=vec3f(0);
  if(kind>1.5){
    let orientation=select(1.,-1.,face%2!=0);
    if(face<2){right.z=orientation;up.y=1.;}
    else if(face<4){right.x=orientation;up.z=1.;}
    else{right.x=-orientation;up.y=1.;}
  }else{
    let mat=spots.matrices[index];right=vec3f(mat[0].x,mat[1].x,mat[2].x)/cot;
    up=vec3f(mat[0].y,mat[1].y,mat[2].y)/cot;
  }
  let near=clamp(lamp.w*.004,.012,.5);let plane=dot(n,biased);
  let denominator=select(-1.,1.,plane>=0.)*max(1e-16,max(abs(plane),.035*distance*length(n)));
  let gradient=vec2f(-dot(n,right),dot(n,up))*(2.*lamp.w*near/((lamp.w-near)*faceWidth*cot*denominator));
  let radiusPx=air.sourceRadii[index]*(.5*faceWidth*cot)/receiver;
  if(spots.quality.y>.5 && radiusPx>=.5){
    let light=areaVisibility(uv,lo,hi,depth,gradient,receiver,lamp.w,radiusPx,atlasSide);
    if(light>=0.){return light;}
  }
  return localPlanePCF(uv,uv,lo,hi,depth,gradient,atlasSide);
}
// Mean of an exponential height profile along a clipped ray in world metres.
// The primitive is continuous where the layer reaches its maximum ground density.
fn meanLayer(y0:f32,y1:f32,h:f32)->f32{
  if(max(y0,y1)<=0.){return 1.;}
  if(abs(y1-y0)<.01*h){return exp(-max(0.,.5*(y0+y1))/h);}
  let a=min(y0,0.)+h*(1.-exp(-max(0.,y0)/h));
  let b=min(y1,0.)+h*(1.-exp(-max(0.,y1)/h));
  return (b-a)/(y1-y0);
}
fn bandIntegral(z:f32)->f32{
  let edge=clamp(1.-abs(z),0.,1.);
  return select(1.-.5*edge*edge,.5*edge*edge,z<0.);
}
fn meanBand(a:f32,b:f32,center:f32,width:f32)->f32{
  let lo=(min(a,b)-center)/width;let hi=(max(a,b)-center)/width;
  if(hi-lo<.005){return max(0.,1.-abs(.5*(lo+hi)));}
  return (bandIntegral(hi)-bandIntegral(lo))/(hi-lo);
}
fn windCoordinates(p:vec2f)->vec2f{
  return vec2f(dot(p,vec2f(.8660254,.5))*.34,dot(p,vec2f(-.5,.8660254))*2.2);
}
fn fogOctave(uv:vec2f,shape:f32)->f32{
  var p=uv;
  if(shape==2.){
    // Two staggered grids form hexagonal cells. Warp their coordinates to soften the lattice.
    p+=.26*sin(vec2f(dot(p,vec2f(1.13,.53)),dot(p,vec2f(.46,-1.47)))+vec2f(.3,2.1));
    let period=vec2f(1.,1.7320508);
    let a=(fract(p/period+.5)-.5)*period;let b=(fract(p/period)-.5)*period;
    return smoothstep(.055,.245,min(dot(a,a),dot(b,b)));
  }
  if(shape==3.){p.y+=.32*sin(p.x*1.7+.35*p.y);}
  let n=asphaltNoise(p);
  if(shape==1.){return smoothstep(.045,.65,abs(2.*n-1.));}
  if(shape==3.){return smoothstep(.18,.82,n);}
  return n;
}
fn fogDensityMean(a:vec3f,b:vec3f)->f32{
  let h=air.fogLayer.y;let variation=air.fogLayer.z;let mode=air.fogScene.w;
  var field=.5;
  if(variation>0.){
    let p=.5*(a+b);let scale=1./air.fogScene.x;var uv=p.xz*scale;let tilt=vec2f(.29,-.47);
    let delta=(b-a)*scale;
    let shape=air.fogScene.z;
    var coarse=uv+tilt*(p.y-air.fogLayer.x)*scale;
    var coarseSpan=delta.xz+tilt*delta.y;var fineSpan=delta.xz;
    if(shape==3.){
      coarse=windCoordinates(coarse);uv=windCoordinates(uv);
      coarseSpan=windCoordinates(coarseSpan);fineSpan=windCoordinates(fineSpan);
    }
    let bandwidth=select(1.,1.6,shape==1.||shape==2.);
    let coarseKeep=1.-smoothstep(1.5,4.,bandwidth*length(coarseSpan));
    let fineKeep=1.-smoothstep(1.5,4.,bandwidth*2.37*length(fineSpan));
    if(coarseKeep>0.){field+=.7*coarseKeep*(fogOctave(coarse,shape)-.5);}
    let fine=select(uv.yx,uv,shape==3.);
    if(fineKeep>0.){field+=.3*fineKeep*(fogOctave(fine*2.37+vec2f(13.7,41.2),shape)-.5);}
  }
  let pattern=1.+variation*(2.*field-1.);
  if(mode==1.){return pattern;}
  let y0=a.y-air.fogLayer.x;let y1=b.y-air.fogLayer.x;
  if(mode==2.){
    let banks=mix(.04,2.4,smoothstep(.35,.68,field));
    let profile=mix(meanLayer(y0,y1,.73*h),meanLayer(y0,y1,2.6*h),.12);
    return profile*mix(1.,banks,variation);
  }
  if(mode==3.){
    let rise=variation*h*(field-.5);
    let low=meanBand(y0,y1,.62*h+rise,.56*h);
    let high=meanBand(y0,y1,2.15*h+rise,.70*h);
    return (.18*meanLayer(y0,y1,2.4*h)+1.4*low+.88*high)*pattern;
  }
  return mix(meanLayer(y0,y1,h),meanLayer(y0,y1,3.5*h),air.fogScene.y)*pattern;
}
fn fogOpticalDepth(a:vec3f,b:vec3f,d:f32)->f32{
  return air.fog.a*d*fogDensityMean(a,b);
}
fn phaseHG(mu:f32)->f32{
  let k=air.fogLayer.w;
  return (1.-k*k)/pow(max(.0225,1.+k*k-2.*k*mu),1.5);
}
// Only samples inside the orthographic sun map can have a blocker.
fn sunMapInterval(start:vec3f,slope:vec3f,limit:f32)->vec2f{
  var lo=0.;var hi=limit;
  for(var k=0;k<3;k++){
    if(abs(slope[k])<1e-8){
      if(abs(start[k])>1.){return vec2f(0);}
    }else{
      let a=(-1.-start[k])/slope[k];let b=(1.-start[k])/slope[k];
      lo=max(lo,min(a,b));hi=min(hi,max(a,b));
    }
  }
  return vec2f(lo,hi);
}
fn fogSunVisibility(ndc:vec3f)->f32{
  return textureSampleCompareLevel(shadowMap,shadowSampler,ndc.xy*vec2f(.5,-.5)+.5,.5*ndc.z+.5-.00012);
}
// Integrate transmittance front-to-back. Shorter near intervals resolve shaft
// silhouettes and underground/ground transitions without screen-space jitter.
fn aerialPerspective(color:vec3f,origin:vec3f,ray:vec3f,limit:f32)->vec3f{
  let fogColor=toLinear(air.fog.rgb);let ambient=fogColor*(.8+.2*g.gains.x);
  var sunStrength=0.;
  if(g.skyView.y>.5&&g.sun.y>0.){sunStrength=g.solar.w*g.irradianceGain.y;}
  let sun=fogColor*g.solar.rgb*(.25*sunStrength*min(6.,phaseHG(dot(ray,g.sun.xyz))));
  let shafts=sunStrength>.001&&g.view.z>.5;
  let steps=select(1,clamp(i32(air.controls.y*.5),2,6),shafts||air.fogLayer.z>0.);
  var sunStart=vec3f(0);var sunSlope=vec3f(0);var castRange=vec2f(0);
  if(shafts){
    sunStart=(g.light*vec4f(origin,1.)).xyz;sunSlope=(g.light*vec4f(ray,0.)).xyz;
    castRange=sunMapInterval(sunStart,sunSlope,limit);
  }
  let taps=clamp(1+i32(air.controls.y*.25),2,4);
  var previous=0.;var transmission=1.;var litWeight=0.;
  for(var j=1;j<=6;j++){
    let fraction=f32(j)/f32(steps);let next=limit*fraction*fraction;
    let a=origin+ray*previous;let b=origin+ray*next;
    let segmentLength=max(.00001,next-previous);
    let tau=fogOpticalDepth(a,b,segmentLength);let attenuation=exp(-tau);
    var segmentLit=1.-attenuation;
    let enter=max(previous,castRange.x);let exit=min(next,castRange.y);
    if(exit>enter){
      let stride=(exit-enter)/f32(taps);let stepTransmittance=exp(-tau*stride/segmentLength);
      var weight=exp(-tau*(enter-previous)/segmentLength)*(1.-stepTransmittance);
      for(var sample=0;sample<4;sample++){
        let t=enter+(f32(sample)+.5)*stride;
        segmentLit-=weight*(1.-fogSunVisibility(sunStart+t*sunSlope));
        weight*=stepTransmittance;if(sample+1>=taps){break;}
      }
    }
    litWeight+=transmission*max(0.,segmentLit);
    transmission*=attenuation;previous=next;
    if(j>=steps||transmission<.0005){break;}
  }
  let c=max(vec3f(0),toLinear(color)*transmission+ambient*(1.-transmission)+sun*litWeight);
  return select(12.92*c,1.055*pow(c,vec3f(1./2.4))-.055,c>=vec3f(.0031308));
}
// Equiangular samples concentrate local-light integration near the source.
fn addBeams(color:vec3f,origin:vec3f,ray:vec3f,limit:f32)->vec3f{
  var sum=vec3f(0);
  var intervals:array<vec2f,4>;var count=0.;
  for(var k=0;k<4;k++){
    if(air.volumes[k]<=0.){continue;}
    let source=air.pointPositions[k];
    intervals[k]=beamInterval(origin-source.xyz,ray,source.w,air.pointDirections[k],limit);
    if(intervals[k].y>intervals[k].x){count+=1.;}
  }
  if(count==0.){return color;}
  var steps=air.controls.y;
  if(count>1.){steps=max(select(4.,3.,steps<=4.),floor((steps+4.)/count));}
  let homogeneous=air.fogScene.w==1.&&air.fogLayer.z==0.;
  for(var k=0;k<4;k++){
    let interval=intervals[k];if(interval.y<=interval.x){continue;}
    let lamp=air.pointColors[k];let source=air.pointPositions[k];let axis=air.pointDirections[k];let delta=origin-source.xyz;
    let closest=-dot(delta,ray);let perp=max(.25,length(delta+closest*ray));
    let a0=atan((interval.x-closest)/perp);let a1=atan((interval.y-closest)/perp);
    var integrated=0.;
    for(var j=0;j<12;j++){
      if(f32(j)>=steps){break;}
      let t=closest+perp*tan(mix(a0,a1,(f32(j)+.5)/steps));let travel=delta+ray*t;
      let path=max(.001,length(travel));let ratio=path/source.w;let edge=max(0.,1.-ratio*ratio*ratio*ratio);
      let incident=travel/path;let cone=coneFactor(incident,axis);if(edge*cone<=0.){continue;}
      let samplePoint=source.xyz+travel;let visibility=localVisibility(k,samplePoint,false,vec3f(0));
      if(visibility<=0.){continue;}
      let phase=.07957747*phaseHG(-dot(incident,ray));
      var extinction=air.fog.a*(t+path);var density=1.;
      if(!homogeneous){
        extinction=fogOpticalDepth(origin,samplePoint,t)+fogOpticalDepth(source.xyz,samplePoint,path);
        density=fogDensityMean(samplePoint,samplePoint);
      }
      integrated+=edge*edge*cone*phase*exp(-extinction)*density*visibility;
    }
    sum+=lamp.rgb*(lamp.a*air.volumes[k]*air.fog.a*integrated*(a1-a0)/(perp*steps));
  }
  if(max(sum.r,max(sum.g,sum.b))<=0.){return color;}
  var c=toLinear(color);if(g.hdr.x>0.){c/=max(vec3f(.001),1.-c);}
  return toDisplay(c+sum);
}
fn atmosphereColor(color:vec3f,pixel:vec2f,p:vec3f,background:bool)->vec3f{
  if(air.fog.a<=0.){return color;}
  var origin=g.eye.xyz;var ray=skyDirection(pixel);
  if(g.eyeAxis.w<.5){
    let ndc=vec2f(2.*pixel.x*g.skyView.z-1.,1.-2.*pixel.y*g.skyView.w);
    origin+=(g.eyeAxis.xyz+g.cameraRight.xyz*(ndc.x*g.cameraRight.w)+g.cameraUp.xyz*((ndc.y-g.skyView.x)*g.cameraUp.w))*g.view.w;
    ray=-g.eyeAxis.xyz;
  }
  let limit=select(min(1600.,max(0.,dot(p-origin,ray))),1600.,background);
  let fogged=aerialPerspective(color,origin,ray,limit);
  if(air.controls.x<.5){return fogged;}
  return addBeams(fogged,origin,ray,limit);
}
@vertex fn skyVert(@builtin(vertex_index) index:u32)->@builtin(position) vec4f {
  let x=f32((index<<1u)&2u);let y=f32(index&2u);
  return vec4f(x*2.-1.,y*2.-1.,1,1);
}
@fragment fn skyFrag(@builtin(position) pixel:vec4f)->@location(0) vec4f{
  var color=g.back.rgb;if(g.skyView.y>.5){color=backdrop(pixel.xy);}
  return vec4f(atmosphereColor(color,pixel.xy,vec3f(0),true),1);
}
struct Out { @builtin(position) position: vec4f, @location(0) world: vec3f, @location(1) normal: vec3f,
  @location(2) tex: vec2f, @location(3) shadow: vec3f, @location(4) visibility:f32 };
fn clip(p: vec4f) -> vec4f {return vec4f(p.xy,(p.z+p.w)*.5,p.w);}
fn materialUV(p:vec3f,n:vec3f,uv:vec2f)->vec2f{
  var coords=uv;
  if(item.surface.z>.5){
    let a=abs(n);
    if(a.y>=a.x&&a.y>=a.z){coords=vec2f(p.x,-p.z*sign(n.y));}
    else if(a.x>=a.z){coords=vec2f(-p.z*sign(n.x),p.y);}
    else{coords=vec2f(p.x*sign(n.z),p.y);}
  }
  return coords*item.surface.x;
}
fn surfaceVertex(p:vec3f,normalVisibility:vec4f,uv:vec2f)->Out {
  var o:Out; o.position=clip(g.vp*vec4f(p,1));o.world=p;o.normal=normalVisibility.xyz;o.visibility=normalVisibility.w;o.tex=materialUV(p,o.normal,uv);
  let light=g.light*vec4f(p,1);o.shadow=vec3f(light.x*.5+.5,.5-light.y*.5,light.z*.5+.5);return o;
}
@vertex fn solid(@location(0) p:vec3f,@location(1) normalVisibility:vec4f,@location(2) uv:vec2f)->Out {
  return surfaceVertex(p,normalVisibility,uv);
}
struct CardOut { @builtin(position) position:vec4f, @location(0) world:vec3f, @location(1) normal:vec3f,
  @location(2) tex:vec2f, @location(3) shadow:vec3f, @location(4) visibility:f32, @location(5) aperture:vec4f };
@vertex fn cardVertex(@location(0) p:vec3f,@location(1) normalVisibility:vec4f,@location(2) uv:vec2f,@location(3) aperture:vec4f)->CardOut {
  let o=surfaceVertex(p,normalVisibility,uv);
  return CardOut(o.position,p,o.normal,o.tex,o.shadow,o.visibility,aperture);
}
struct ShadowVertex { @builtin(position) position: vec4f,@location(0) uv:vec2f,@location(1) world:vec3f };
@vertex fn shadowVert(@location(0) p:vec3f,@location(1) normalVisibility:vec4f,@location(2) uv:vec2f)->ShadowVertex {
  var o:ShadowVertex;o.position=clip(g.light*vec4f(p,1));o.uv=materialUV(p,normalVisibility.xyz,uv);o.world=p;return o;
}
@vertex fn spotVert(@location(0) p:vec3f,@location(1) normalVisibility:vec4f,@location(2) uv:vec2f,@builtin(instance_index) index:u32)->ShadowVertex{
  var o:ShadowVertex;o.position=clip(casterFaces[index]*vec4f(p,1.));o.uv=materialUV(p,normalVisibility.xyz,uv);o.world=p;return o;
}
fn bayer2(xy:vec2i)->f32{let b=xy & vec2i(1);return f32(2*b.x+3*b.y-4*b.x*b.y);}
@fragment fn shadowFrag(i:ShadowVertex) {
  let tex=textureSample(albedo,sampleColor,i.uv);
  if(tex.a<item.flags.y){discard;}
  var coverage=item.color.a;
  if(item.props.x<.5 && item.volume.w>0.){
    coverage=1.-(1.-coverage)*dot(exp(-item.volume.xyz),vec3f(.2126,.7152,.0722));
  }
  if(item.flags.y>0.&&item.flags.y<.1){coverage*=tex.a;}
  if(coverage<.99999){
    let cell=vec3i(floor(i.world*.25));let xy=vec2i(i.position.xy)+vec2i(cell.x+3*cell.z,cell.y+5*cell.z);
    let rank=(16.*bayer2(xy)+4.*bayer2(xy>>vec2u(1))+bayer2(xy>>vec2u(2))+.5)/64.;
    if(coverage<rank){discard;}
  }
}
fn contact(pos:vec3f, foot:vec4f)->f32 {let q=(pos.xz-foot.xy)/max(foot.z,.001);return exp(-dot(q,q)*1.6);}
fn sunGap(pixel:vec2i,uvz:vec3f,slope:vec2f,dims:vec2f)->f32{
  let cell=clamp(pixel,vec2i(0),vec2i(dims)-vec2i(1));
  let delta=(vec2f(cell)+.5)/dims-uvz.xy;
  return uvz.z+dot(delta,slope)-textureLoad(shadowMap,cell,0)-.0000015;
}
fn shadows(uvz:vec3f,slope:vec2f)->f32 {
  if(g.view.z<.5 || any(uvz.xy<vec2f(0)) || any(uvz.xy>vec2f(1)) || uvz.z>1. || uvz.z<0.){return 1.;}
  let dims=vec2f(textureDimensions(shadowMap));
  let pixel=uvz.xy*dims-.5;let base=vec2i(floor(pixel));let f=fract(pixel);
  let gaps=vec4f(sunGap(base,uvz,slope,dims),sunGap(base+vec2i(1,0),uvz,slope,dims),
    sunGap(base+vec2i(0,1),uvz,slope,dims),sunGap(base+vec2i(1),uvz,slope,dims));
  let shade=step(vec4f(0),gaps);let sharp=1.-mix(mix(shade.x,shade.y,f.x),mix(shade.z,shade.w,f.x),f.y);
  let search=clamp(uvz.z*g.irradianceGain.zw*dims,vec2f(1),vec2f(16));
  let turn=mat2x2f(vec2f(-.737369,.675490),vec2f(-.675490,-.737369));
  var disk=vec2f(.866025,.5);var blocks=dot(shade,vec4f(1));var separation=dot(max(gaps,vec4f(0)),vec4f(1));
  let taps=select(8,4,air.controls.y<5.);
  for(var k=0;k<taps;k++){
    let tap=vec2i(floor(pixel+.5+disk*sqrt((f32(k)+.5)/f32(taps))*search));disk=turn*disk;
    let gap=sunGap(tap,uvz,slope,dims);
    if(gap>0.){blocks+=1.;separation+=gap;}
  }
  if(blocks==0.){return 1.;}
  let radius=min((separation/blocks)*g.irradianceGain.zw*dims,vec2f(24));
  if(max(radius.x,radius.y)<.8){return sharp;}
  if(blocks==4.+f32(taps)&&all(radius<.5*search)){return 0.;}
  let filterTaps=2*taps;
  var visibility=0.;disk=vec2f(.258819,.965926);
  for(var k=0;k<filterTaps;k++){
    let tap=vec2i(floor(pixel+.5+disk*sqrt((f32(k)+.5)/f32(filterTaps))*radius));disk=turn*disk;
    visibility+=step(sunGap(tap,uvz,slope,dims),0.);
  }
  return mix(sharp,visibility/f32(filterTaps),smoothstep(.8,2.,max(radius.x,radius.y)));
}
fn towerInterval(p:vec3f,ray:vec3f,c:vec3f,h:vec3f)->vec2f {
  if(min(h.x,h.z)<=0.){return vec2f(-1.);}let axis=g.axis.xy;let zAxis=vec2f(-axis.y,axis.x);let offset=p-c;
  let o=vec3f(dot(offset.xz,axis),offset.y,dot(offset.xz,zAxis));let d=vec3f(dot(ray.xz,axis),ray.y,dot(ray.xz,zAxis));
  let inv=select(vec3f(-1),vec3f(1),d>=vec3f(0))/max(abs(d),vec3f(.00001));let l=(-h-o)*inv;let hi=(h-o)*inv;
  let t0=min(l,hi);let t1=max(l,hi);let enter=max(max(t0.x,t0.y),t0.z);let exit=min(min(t1.x,t1.y),t1.z);
  if(exit<=max(enter,.015)||enter<=.015){return vec2f(-1.);}return vec2f(enter,exit);
}
fn reflectionEnvironment(p:vec3f,ray:vec3f,owner:f32,lod:f32)->vec3f {
  var env=mix(vec3f(.40,.43,.40),vec3f(.64,.76,.83),smoothstep(-.43,.37,ray.y));
  if(g.skyView.y>.5){env=skyRadianceColor(ray);}
  env=toLinear(env);
  if(g.hdr.x>0.){env=hdrLight(ray,lod);}
  if(owner>1.5){return env;}
  let tall=owner<.5;let otherC=select(g.towerA.xyz,g.towerB.xyz,tall);let otherH=select(g.halfA.xyz,g.halfB.xyz,tall);
  if(select(g.axis.w,g.axis.z,tall)<.5){return env;}
  let hit=towerInterval(p,ray,otherC,otherH);
  let probe=select(g.probeB,g.probeA,tall);var distance=hit.x;
  if(ray.y<-.0001){let ground=(probe.w-p.y)/ray.y;if(ground>.015&&(distance<0.||ground<distance)){distance=ground;}}
  if(distance<=0.){return env;}
  let uv=sphereUV(normalize(p+ray*distance-probe.xyz));var subject:vec4f;
  if(tall){subject=textureSampleLevel(probeMapA,skySampler,uv,lod);}else{subject=textureSampleLevel(probeMapB,skySampler,uv,lod);}
  return env*(1.-subject.a)+subject.rgb*dot(vec2f(.8,.2),g.irradianceGain.xy);
}
fn roughEnvironment(p:vec3f,r:vec3f,owner:f32,rough:f32)->vec3f {
  let scale=max(.125*f32(textureDimensions(probeMapA,0).x),select(0.,128.,g.hdr.x>0.));
  let lod=log2(1.+rough*rough*scale);let central=reflectionEnvironment(p,r,owner,lod);
  if(rough<=select(.28,.085,g.view.z>.5)){return central;}
  let axis=select(vec3f(0,1,0),vec3f(1,0,0),abs(r.y)>=.95);
  let t=normalize(cross(r,axis));let b=cross(r,t);let spread=rough*rough*.72;
  let lateral=reflectionEnvironment(p,normalize(r+t*spread),owner,lod)+reflectionEnvironment(p,normalize(r-t*spread),owner,lod);
  if(g.view.z<.5){return central*.5+lateral*.25;}
  return central*.4+.15*(lateral+reflectionEnvironment(p,normalize(r+b*spread),owner,lod)+reflectionEnvironment(p,normalize(r-b*spread),owner,lod));
}
// Trowbridge–Reitz microfacet reflectance with Schlick Fresnel and Smith masking.
fn emitterSpecular(n:vec3f,v:vec3f,l:vec3f,rough:f32,f0:vec3f,angularRadius:f32)->vec3f {
  let nl=max(dot(n,l),0.);let nv=max(dot(n,v),.001);if(nl<=0.){return vec3f(0);}
  let halfVector=v+l;let h=halfVector*inverseSqrt(max(dot(halfVector,halfVector),.000001));let vh=clamp(dot(v,h),0.,1.);
  let alpha=max(.0025,rough*rough);let a2=alpha*alpha;let nh=cross(n,h);
  let den=dot(nh,nh)+a2*pow(max(dot(n,h),0.),2.);let alphaLight=min(1.,alpha+.5*angularRadius);
  let lobe=min(250.,(alpha/alphaLight)*alpha/max(den,.000001));let distribution=lobe*lobe*.318309886;
  let lambdaV=nl*sqrt(a2+(1.-a2)*nv*nv);let lambdaL=nv*sqrt(a2+(1.-a2)*nl*nl);
  let fresnel=f0+(vec3f(1)-f0)*pow(1.-vh,5.);
  return fresnel*(nl*distribution*.5/max(lambdaV+lambdaL,.00001));
}
fn sphereSpecular(n:vec3f,v:vec3f,toCenter:vec3f,radius:f32,rough:f32,f0:vec3f)->vec3f {
  let distanceToCenter=max(length(toCenter),.001);let reflection=reflect(-v,n);
  let toRay=reflection*max(dot(toCenter,reflection),0.)-toCenter;
  let representative=toCenter+toRay*min(.999,radius/max(length(toRay),.0001));
  return emitterSpecular(n,v,representative/max(.0001,length(representative)),rough,f0,min(1.,radius/distanceToCenter));
}
fn ggx(n:vec3f,v:vec3f,sunDirection:vec3f,rough:f32,f0:vec3f)->vec3f {
  return sphereSpecular(n,v,sunDirection,.00465,rough,f0);
}
fn environmentBRDF(f0:vec3f,nv:f32,rough:f32)->vec3f {
  let r=vec4f(-1.,-.0275,-.572,.022)*rough+vec4f(1.,.0425,1.04,-.04);
  let lobe=min(r.x*r.x,exp2(-9.28*nv))*r.x+r.y;let ab=vec2f(-1.04,1.04)*lobe+r.zw;
  let grazing=clamp(50.*max(max(f0.r,f0.g),f0.b),0.,1.);let whiteFurnace=clamp(ab.x+ab.y,.12,1.);
  return clamp((f0*ab.x+grazing*ab.y)*(1.+f0*(1./whiteFurnace-1.)),vec3f(0),vec3f(1));
}
fn pointLighting(p:vec3f,n:vec3f,v:vec3f,rough:f32,f0:vec3f,diffuse:vec3f,receiverNormal:vec3f,coatNormal:vec3f,coat:vec2f)->vec3f{
  var contribution=vec3f(0);
  for(var k=0;k<4;k++){
    let lamp=air.pointColors[k];let source=air.pointPositions[k];if(lamp.a<=0.){continue;}
    let delta=source.xyz-p;let d2=dot(delta,delta);
    let r2=d2/(source.w*source.w);if(r2>=1.){continue;}
    let edge=1.-r2*r2;let l=delta*inverseSqrt(max(d2,1e-8));
    let cosine=dot(n,l);if(cosine<=0.&&(coat.x<=0.||dot(coatNormal,l)<=0.)){continue;}
    let cone=coneFactor(-l,air.pointDirections[k]);if(cone<=0.){continue;}
    let radius=air.sourceRadii[k];
    var brdf=diffuse*max(cosine,0.)*.318309886+sphereSpecular(n,v,delta,radius,rough,f0);
    if(coat.x>0.){brdf=mix(brdf,sphereSpecular(coatNormal,v,delta,radius,coat.y,vec3f(1)),coat.x);}
    contribution+=brdf*lamp.rgb*(lamp.a*cone*edge*edge*localVisibility(k,p,true,receiverNormal)/max(radius*radius,d2));
  }
  return contribution;
}
fn surfaceColor(i:Out,front:bool)->vec4f {
  let tex=textureSample(albedo,sampleColor,i.tex);var detail=vec4f(.5,.5,item.props.y,1.);
  let dxWorld=dpdx(i.world);let dyWorld=dpdy(i.world);let receiverNormal=cross(dxWorld,dyWorld);
  let plane=cross(dpdx(i.shadow),dpdy(i.shadow));
  let sunSlope=select(vec2f(0),clamp(-plane.xy/plane.z,vec2f(-32),vec2f(32)),abs(plane.z)>1e-20);
  var n=normalize(select(-i.normal,i.normal,front));
  let coatNormal=n;
  var coatRough=max(item.coat.y,.055);
  if(item.coat.x>0.){
    let dx=dpdx(coatNormal);let dy=dpdy(coatNormal);
    coatRough=sqrt(sqrt(min(1.,pow(coatRough,4.)+min(.025,.25*(dot(dx,dx)+dot(dy,dy))))));
  }
  if(item.optics.y>.5&&g.back.w<.5){detail=textureSample(detailMap,sampleColor,i.tex);
    n=mappedNormal(n,(detail.rg*255.-128.)/127.*item.surface.y,dxWorld,dyWorld,dpdx(i.tex),dpdy(i.tex));}
  let water=item.props.x>8.5;
  if(water&&g.back.w<.5){
    let p=i.world.xz*item.surface.x;
    let s=.052*cos(dot(p,vec2f(2.4,.9)))+.022*cos(dot(p,vec2f(-3.1,4.7)));
    let t=.024*cos(dot(p,vec2f(.7,3.8)))+.016*cos(dot(p,vec2f(2.9,-1.7)));
    n=normalize(n+vec3f(s,0.,t)*item.surface.y*abs(n.y));
  }
  var metal=item.props.z;
  if(item.surface.w>.5){metal=textureSample(metallicMap,sampleColor,i.tex).r;}
  let nx=dpdx(n);let ny=dpdy(n);let normalVariance=min(.025,.25*(dot(nx,nx)+dot(ny,ny)));
  if(tex.a<item.flags.y){discard;}
  let v=select(g.eyeAxis.xyz,normalize(g.eye.xyz-i.world),g.eyeAxis.w>.5);
  let skyOn=g.skyView.y>.5;
  let sunPower=select(1.,g.solar.w,skyOn);
  let skyGain=g.gains.x;let sunGain=g.gains.y;
  let sunlight=select(vec3f(1.),g.solar.rgb,skyOn);
  let lit=max(dot(n,g.sun.xyz),0.);let sh=shadows(i.shadow,sunSlope);var rough=clamp(item.props.y+select(0.,detail.b-item.optics.z,item.optics.y>.5),.045,.99);
  var film=0.;
  if(item.props.x>7.5&&!water&&g.back.w<.5){
    let q=vec2f(i.world.x+.16*i.world.z,i.world.z);
    film=smoothstep(.22,.80,.62*asphaltNoise(q*vec2f(.52,.095))+.38*asphaltNoise(q*vec2f(1.7,.31)));
    rough=mix(min(.90,rough+.38),.085,film);
    n=normalize(n+vec3f((asphaltNoise(q*vec2f(3.2,.9))-.5)*.045,0.,(asphaltNoise(q*vec2f(1.3,1.8))-.5)*.022));
  }
  let width2=pow(rough,4.);let slopeVariance=width2/(1.-width2)+normalVariance;
  rough=sqrt(sqrt(slopeVariance/(1.+slopeVariance)));
  if(item.flags.x>.5){
    let shade=(1.-sh)*.092*sunGain+max(contact(i.world,g.footA),contact(i.world,g.footB))*.085*skyGain;
    var col=g.back.rgb;if(skyOn){col=backdrop(i.position.xy);}col-=shade*vec3f(1.03,.99,.91);
    if(g.view.y>.5){let px=max(.001,g.view.x*select(1.,max(.008,dot(g.eye.xyz-i.world,g.eyeAxis.xyz)/g.view.w),g.eyeAxis.w>.5));
      let lines=abs(fract(i.world.xz/10.+.5)-.5)*10.;let big=abs(fract(i.world.xz/50.+.5)-.5)*50.;
      col-=(.058*(1.-smoothstep(px*.2,px*1.1,min(lines.x,lines.y)))+.037*(1.-smoothstep(px*.28,px*1.2,min(big.x,big.y))))*(1.-smoothstep(.7,2.5,px));}
    return vec4f(atmosphereColor(col,i.position.xy,i.world,false),1);
  }
  let mode=g.back.w;let hemi=clamp(.5+.5*n.y,0.,1.);
  let illumination=max(0.,(.73+.095*hemi)*skyGain+(.225*lit*sunPower*(.48+.52*sh)-.045*(1.-sh))*sunGain);
  if(mode>1.5){return vec4f(mix(vec3f(.925,.929,.908),vec3f(.79,.81,.79),(.35-.25*n.y)*(1.-.18*lit)),1);}
  var color=item.color.rgb;var coverage=item.color.a;let reflected=reflect(-v,n);let facing=abs(dot(n,v));
  if(mode>.5){color=mix(vec3f(.82,.81,.775),vec3f(.91,.90,.853),hemi*.6+.2)*illumination+vec3f(.018,.015,.009)*lit*sunGain;}
  else if(item.props.x>6.5&&item.props.x<7.5){
    color*=tex.rgb;
    if(item.optics.x!=1.){
      let radiance=toLinear(color)*item.optics.x;
      color=select(12.92*radiance,1.055*pow(radiance,vec3f(1./2.4))-.055,radiance>=vec3f(.0031308));
    }
  }
  else if(item.props.x<.5||water){
    var body=color*vec3f(.36,.46,.52)*(.84+.16*hemi)*g.gains.z;
    if(water){body=color*mix(.55,.93,hemi)*g.gains.z;}
    if(item.props.w>.5){body*=tex.rgb;}
    let optical=roughEnvironment(i.world,reflected,item.flags.z,rough);
    let f0=select(select(.04,.07317073,item.optics.x>.5),item.optics.w,item.optics.w>=0.);
    let single=f0+(1.-f0)*pow(1.-min(1.,facing),5.);let panes=select(4.*single/(1.+3.*single),single,item.optics.w>=0.);
    let reflectedWeight=clamp((panes+.10*metal*(1.-panes))*(1.-.18*rough),0.,.985)*smoothstep(0.,.06,item.color.a);
    let transmittedWeight=(1.-reflectedWeight)*item.color.a;
    coverage=reflectedWeight+transmittedWeight;
    let energy=(reflectedWeight*optical+transmittedWeight*toLinear(body)+pointLighting(i.world,n,v,rough,vec3f(f0),vec3f(0),receiverNormal,n,vec2f(0)))/max(.00001,coverage);
    var radiance=energy;
    if(g.hdr.x<=0.){radiance+=ggx(n,v,g.sun.xyz,rough,vec3f(f0))*.36*sh*sunPower*sunlight*g.irradianceGain.y;}
    color=toDisplay(radiance);
  }else{
    let pigment=toLinear(color)*toLinear(tex.rgb)*(1.-.36*film);
    let spec=item.optics.x*detail.a;let spec0=mix(vec3f(select(.04,item.optics.w,item.optics.w>=0.)*spec),pigment,metal);
    let up=normalize(vec3f(n.x,.55+max(n.y,0.),n.z));
    var ambient=vec3f(.36+.20*hemi)*g.irradianceGain.x;
    if(g.gains.w>.5){ambient=skyDiffuse(n);}
    else if(skyOn){ambient=(vec3f(.15+.06*hemi)*g.irradianceGain.x+.60*toLinear(skyRadianceColor(up)))*(.83+.17*hemi);}
    let direct=sunlight*(select(.83,1.,g.hdr.x>0.)*lit*sh*sunPower*g.irradianceGain.y);
    let indirectVisibility=mix(.45,1.,i.visibility);
    var energy=pigment*(1.-metal)*(vec3f(1.)-spec0)*(ambient*indirectVisibility+direct);
    let reflectance=environmentBRDF(spec0,min(facing,1.),rough);
    let specVisibility=clamp(pow(facing+i.visibility,exp2(-16.*rough-1.))-1.+i.visibility,0.,1.);
    var env:vec3f;
    if(metal>.1){env=roughEnvironment(i.world,reflected,item.flags.z,rough);}
    else{env=reflectionEnvironment(i.world,normalize(mix(reflected,up,rough*rough*.58)),2.,0.);}
    energy+=env*reflectance*specVisibility;
    if(g.hdr.x<=0.){energy+=ggx(n,v,g.sun.xyz,rough,spec0)*sh*sunPower*g.irradianceGain.y*sunlight;}
    var coatWeight=0.;
    if(item.coat.x>0.){
      let nv=clamp(abs(dot(coatNormal,v)),0.,1.);
      // The top GGX lobe has unit Fresnel; the dielectric interface weights both layers.
      coatWeight=item.coat.x*(.04+.96*pow(1.-nv,5.));
      let visibility=clamp(pow(nv+i.visibility,exp2(-16.*coatRough-1.))-1.+i.visibility,0.,1.);
      var coatLight=roughEnvironment(i.world,reflect(-v,coatNormal),item.flags.z,coatRough)*visibility;
      if(g.hdr.x<=0.){coatLight+=ggx(coatNormal,v,g.sun.xyz,coatRough,vec3f(1))*sh*sunPower*g.irradianceGain.y*sunlight;}
      energy=mix(energy,coatLight,coatWeight);
    }
    energy+=pointLighting(i.world,n,v,rough,spec0,pigment*(1.-metal)*(vec3f(1.)-spec0),receiverNormal,coatNormal,vec2f(coatWeight,coatRough));
    color=toDisplay(energy);
  }
  if(skyOn&&mode>.5){color*=mix(vec3f(1),sunlight,.22*lit*sunPower*sunGain);}
  if(item.flags.w>.5){color=mix(color,vec3f(.77,.35,.22),.12+.18*pow(1.-facing,2.7));}
  return vec4f(clamp(atmosphereColor(color,i.position.xy,i.world,false),vec3f(0),vec3f(1)),select(coverage*tex.a,1.,mode>.5));
}
@fragment fn photograph(i:Out,@builtin(front_facing) front:bool)->@location(0) vec4f {
  return surfaceColor(i,front);
}
@fragment fn absorbGlass(i:Out)->@location(0) vec4f {
  let alpha=textureSample(albedo,sampleColor,i.tex).a;
  if(alpha<item.flags.y){discard;}
  let view=select(g.eyeAxis.xyz,normalize(g.eye.xyz-i.world),g.eyeAxis.w>.5);
  let cosI=clamp(abs(dot(normalize(i.normal),view)),0.,1.);
  let cosT=sqrt(max(.000001,1.-item.volume.w*(1.-cosI*cosI)));
  let transmission=exp(-item.volume.xyz/cosT);
  // The target holds display-encoded RGB. Keep absorption independent of diffuse opacity.
  let filterColor=select(12.92*transmission,1.055*pow(transmission,vec3f(1./2.4))-.055,transmission>=vec3f(.0031308));
  return vec4f(mix(vec3f(1),filterColor,alpha),1.);
}
@fragment fn cardPhotograph(i:CardOut,@builtin(front_facing) front:bool)->@location(0) vec4f {
  let color=surfaceColor(Out(i.position,i.world,i.normal,i.tex,i.shadow,i.visibility),front);
  let perspective=g.eyeAxis.w>.5;
  let ray=select(g.eyeAxis.xyz,g.eye.xyz-i.world,perspective);
  let normal=normalize(i.normal);
  let incidence=dot(normal,ray);
  if(incidence<=0.||(perspective&&incidence<.20)){discard;}
  // Compare signed distances at the glazing plane without dividing by the grazing angle.
  let tangent=vec3f(normal.z,0.,-normal.x);
  let shift=.20*vec2f(dot(ray,tangent),ray.y);
  if(any(i.aperture*incidence+vec4f(shift.x,-shift.x,shift.y,-shift.y)<vec4f(0.))){discard;}
  return color;
}
@vertex fn lineVert(@location(0) p:vec3f)->@builtin(position) vec4f {var q=clip(g.vp*vec4f(p,1));q.z-=q.w*.000015;return q;}
@fragment fn lineFrag()->@location(0) vec4f{return item.line;}
`;

  const shadeRoles={glass:0,stone:1,metal:2,ground:3,foliage:4,wood:5,paving:6,water:9};
  const qualities={low:{shadow:1,samples:1,texture:512,anisotropy:1},medium:{shadow:1024,samples:1,texture:1024,anisotropy:2},high:{shadow:2048,samples:4,texture:2048,anisotropy:4}};
  const alphaBlend={color:{srcFactor:"src-alpha",dstFactor:"one-minus-src-alpha",operation:"add"},alpha:{srcFactor:"one",dstFactor:"one-minus-src-alpha",operation:"add"}};
  const absorptionBlend={color:{srcFactor:"zero",dstFactor:"src",operation:"add"},alpha:{srcFactor:"zero",dstFactor:"one",operation:"add"}};
  const meshLayout=[{arrayStride:12,attributes:[{shaderLocation:0,offset:0,format:"float32x3"}]},
    {arrayStride:16,attributes:[{shaderLocation:1,offset:0,format:"float32x4"}]},{arrayStride:8,attributes:[{shaderLocation:2,offset:0,format:"float32x2"}]}];
  const lineLayout=[meshLayout[0]];
  const cardLayout=[...meshLayout,{arrayStride:16,attributes:[{shaderLocation:3,offset:0,format:"float32x4"}]}];
  async function prepare(quality) {
    if(!window.isSecureContext || !navigator.gpu) throw new Error(!window.isSecureContext?"WebGPU требует HTTPS или localhost.":"WebGPU недоступен в этом браузере.");
    const powerPreference=quality==="low"?"low-power":"high-performance";
    let adapter=await navigator.gpu.requestAdapter({powerPreference});
    if(!adapter)adapter=await navigator.gpu.requestAdapter({powerPreference,featureLevel:"compatibility"});
    if(!adapter)throw new Error("Браузер не предоставил адаптер WebGPU.");
    return adapter.requestDevice({label:"ProVision"});
  }
  async function create(device,scene,quality,onChange,onLost) {
    const U=GPUBufferUsage,T=GPUTextureUsage,S=GPUShaderStage;
    const format=navigator.gpu.getPreferredCanvasFormat(),module=device.createShaderModule({label:"ProVision • PBR",code:shader});
    const compilation=await module.getCompilationInfo();
    const invalid=compilation.messages.filter(m=>m.type==="error");if(invalid.length)throw new Error(invalid.map(m=>m.lineNum+":"+m.message).join("; "));
    const globals=device.createBindGroupLayout({entries:[{binding:0,visibility:S.VERTEX|S.FRAGMENT,buffer:{type:"uniform"}},
      {binding:1,visibility:S.FRAGMENT,texture:{sampleType:"float"}},{binding:2,visibility:S.FRAGMENT,sampler:{type:"filtering"}},
      {binding:3,visibility:S.FRAGMENT,texture:{sampleType:"float"}},{binding:4,visibility:S.FRAGMENT,texture:{sampleType:"float"}},
      {binding:5,visibility:S.FRAGMENT,texture:{sampleType:"depth"}},{binding:6,visibility:S.FRAGMENT,sampler:{type:"comparison"}},
      {binding:7,visibility:S.FRAGMENT,buffer:{type:"uniform"}},{binding:9,visibility:S.FRAGMENT,buffer:{type:"uniform"}},
      {binding:10,visibility:S.FRAGMENT,texture:{sampleType:"float"}}]});
    const objectLayout=device.createBindGroupLayout({entries:[{binding:0,visibility:S.VERTEX|S.FRAGMENT,buffer:{type:"uniform"}},
      {binding:1,visibility:S.FRAGMENT,texture:{sampleType:"float"}},{binding:2,visibility:S.FRAGMENT,sampler:{type:"filtering"}},
      {binding:3,visibility:S.FRAGMENT,texture:{sampleType:"float"}},{binding:4,visibility:S.FRAGMENT,texture:{sampleType:"float"}}]});
    const shadowLayoutGroup=device.createBindGroupLayout({entries:[{binding:0,visibility:S.FRAGMENT,texture:{sampleType:"depth"}},{binding:1,visibility:S.FRAGMENT,sampler:{type:"comparison"}}]});
    const scenePipelineLayout=device.createPipelineLayout({bindGroupLayouts:[globals,objectLayout,shadowLayoutGroup]});
    const simplePipelineLayout=device.createPipelineLayout({bindGroupLayouts:[globals,objectLayout]});
    // The depth writer has its own layout so the atlas is never bound for sampling while it is a render target.
    const spotCasterLayout=device.createBindGroupLayout({entries:[{binding:8,visibility:S.VERTEX,buffer:{type:"uniform"}}]});
    const spotPipelineLayout=device.createPipelineLayout({bindGroupLayouts:[spotCasterLayout,objectLayout]});
    const uniforms=new Float32Array(144);
    const globalsBuffer=device.createBuffer({size:uniforms.byteLength,usage:U.UNIFORM|U.COPY_DST});
    const atmosphereBuffer=device.createBuffer({size:72*4,usage:U.UNIFORM|U.COPY_DST});
    const spotUniforms=new Float32Array(72);
    const spotBuffer=device.createBuffer({size:spotUniforms.byteLength,usage:U.UNIFORM|U.COPY_DST});
    const faceMatrices=new Float32Array(24*16);
    const faceBuffer=device.createBuffer({size:faceMatrices.byteLength,usage:U.UNIFORM|U.COPY_DST});
    const casterGroup=device.createBindGroup({layout:spotCasterLayout,entries:[{binding:8,resource:{buffer:faceBuffer}}]});
    function createSpotAtlas(tileSize){
      const side=tileSize===1?1:tileSize*2;
      return device.createTexture({label:"ProVision local light shadow atlas",size:[side,side],format:"depth24plus",usage:T.RENDER_ATTACHMENT|T.TEXTURE_BINDING});
    }
    let spotSize=1,spotVersion=-1,spotAtlas=createSpotAtlas(1),spotView=spotAtlas.createView(),spotQuality;
    const slotVersions=Array(4).fill(null);
    const surfaceSamplers=new Map();
    function surfaceSampler(level){
      if(!surfaceSamplers.has(level))surfaceSamplers.set(level,device.createSampler({label:"Surface maps "+level+"x",
        addressModeU:"repeat",addressModeV:"repeat",magFilter:"linear",minFilter:"linear",mipmapFilter:"linear",maxAnisotropy:level}));
      return surfaceSamplers.get(level);
    }
    const neutralSampler=surfaceSampler(1);
    let activeSurfaceSampler=surfaceSampler(qualities[quality].anisotropy);
    const comparison=device.createSampler({compare:"less-equal",minFilter:"linear",magFilter:"linear"});
    const white=device.createTexture({size:[1,1],format:"rgba8unorm",usage:T.TEXTURE_BINDING|T.COPY_DST});
    device.queue.writeTexture({texture:white},new Uint8Array([255,255,255,255]),{bytesPerRow:4},[1,1,1]);const whiteView=white.createView();
    const skySampler=device.createSampler({addressModeU:"repeat",addressModeV:"clamp-to-edge",minFilter:"linear",magFilter:"linear",mipmapFilter:"linear"});
    const envTextures=Array.from({length:4},()=>({tex:null,view:whiteView,source:null,version:null}));
    let globalGroup;
    function bindEnvironment(){globalGroup=device.createBindGroup({layout:globals,entries:[
      {binding:0,resource:{buffer:globalsBuffer}},{binding:1,resource:envTextures[0].view},{binding:2,resource:skySampler},
      {binding:3,resource:envTextures[1].view},{binding:4,resource:envTextures[2].view},{binding:5,resource:spotView},{binding:6,resource:comparison},
      {binding:7,resource:{buffer:atmosphereBuffer}},{binding:9,resource:{buffer:spotBuffer}},
      {binding:10,resource:envTextures[3].view}]});}
    bindEnvironment();
    function uploadEnvironment(index,source){
      if(!source?.pixels||!source.width||!source.height||source.pixels.byteLength!==source.width*source.height*4)return false;
      const record=envTextures[index];if(record.source===source&&record.version===source.version)return true;
      const {width,height}=source,levels=source.mips?.length||(index?1+Math.floor(Math.log2(Math.max(width,height))):1);
      if(!record.tex||record.tex.width!==width||record.tex.height!==height||record.tex.mipLevelCount!==levels){
        record.tex?.destroy();record.tex=device.createTexture({label:index===3?"ProVision sky without solar disc":index?"ProVision reflection probe":"ProVision sky",size:[width,height],mipLevelCount:levels,format:"rgba8unorm",usage:T.TEXTURE_BINDING|T.COPY_DST});
        record.view=record.tex.createView();bindEnvironment();
      }
      if(source.mips){
        for(const [level,mip] of source.mips.entries())device.queue.writeTexture({texture:record.tex,mipLevel:level},mip.pixels,{bytesPerRow:mip.width*4},[mip.width,mip.height]);
      }else uploadMipChain(record.tex,index?scene.linearProbePixels(source.pixels):source.pixels,width,height,levels);
      record.source=source;record.version=source.version;return true;
    }
    const gpuTextures=[];
    let sampleCount=0,shadowSize=0,shadowTexture,shadowView,shadowGroup,depth,msaa,screenW=0,screenH=0,context=null;
    let currentQuality=quality,valid=true,needsShadow=true,screenPipelines=null;
    device.lost.then(info=>{if(valid){valid=false;onLost(info.message||"Устройство WebGPU отключилось.");}});
    function makeBuffer(data,usage){
      const size=Math.max(4,Math.ceil(data.byteLength/4)*4),buf=device.createBuffer({size,usage,mappedAtCreation:true});
      new Uint8Array(buf.getMappedRange()).set(new Uint8Array(data.buffer,data.byteOffset,data.byteLength));buf.unmap();return buf;
    }
    function objectBinding() {
      const uniform=device.createBuffer({size:128,usage:U.UNIFORM|U.COPY_DST});
      return {uniform,view:null,group:null,cache:new Float32Array(32).fill(NaN)};
    }
    function materialGroup(binding,view,data,detailView=whiteView,metallicView=whiteView){
      const sampler=view!==whiteView||detailView!==whiteView||metallicView!==whiteView?activeSurfaceSampler:neutralSampler;
      if(binding.view!==view||binding.detailView!==detailView||binding.metallicView!==metallicView||binding.sampler!==sampler){
        binding.group=device.createBindGroup({layout:objectLayout,entries:[{binding:0,resource:{buffer:binding.uniform}},
          {binding:1,resource:view},{binding:2,resource:sampler},{binding:3,resource:detailView},{binding:4,resource:metallicView}]});
        binding.view=view;binding.detailView=detailView;binding.metallicView=metallicView;binding.sampler=sampler;
      }
      if(data.some((v,i)=>v!==binding.cache[i])){binding.cache.set(data);device.queue.writeBuffer(binding.uniform,0,binding.cache);}
      return binding.group;
    }
    function part(m){
      const count=m.positions.length/3,norm=new Float32Array(count*4),uv=m.uvs||new Float32Array(count*2);
      for(let i=0;i<count;i++){
        const src=i*3,dst=i*4;
        norm[dst]=m.normals?.[src]??0;norm[dst+1]=m.normals?.[src+1]??1;norm[dst+2]=m.normals?.[src+2]??0;
        norm[dst+3]=m.ao?m.ao[i]/255:1;
      }
      return {src:m,pos:makeBuffer(m.positions,U.VERTEX),norm:makeBuffer(norm,U.VERTEX),uv:makeBuffer(uv,U.VERTEX),
        triangles:makeBuffer(m.renderIndices||m.indices,U.INDEX),edges:m.edges?.length?makeBuffer(m.edges,U.INDEX):null,
        aperture:m.apertures?makeBuffer(m.apertures,U.VERTEX):null,object:objectBinding()};
    }
    const parts=scene.meshes.map(part),floor=part(scene.floor);
    const projectParts=parts.filter(part=>!part.src.road5Context);
    const surface=window.RamenkiSurface,clipPlanes=new Float64Array(24);
    function writeObject(part,selected,interiorGlow) {
      const m=part.src,mat=scene.materials[m.mat],floorFlag=part===floor;
      const maps=gpuTextures[m.mat],detail=maps?.detailView,metallic=maps?.metallicView;
      const texture=maps?.view??whiteView;
      const isSelected=m.group===selected&&selected!=null;
      const line=isSelected?[.67,.295,.19,.70]:[.19,.235,.235,.63];
      const cutoff=texture===whiteView?0:mat.textureAlpha==="mask"?.31:mat.textureAlpha==="blend"?.01:0;
      // The unlit shader uses the optics channel for its emission multiplier.
      const response=mat?.unlit?(mat.interiorCard?interiorGlow:1):
        mat?.roleName==="glass"?Number(!!mat.architecturalCoating):mat?.specularLevel??1;
      const values=new Float32Array([
        ...(!floorFlag?mat.color:[1,1,1]),floorFlag?1:mat.opacity,
        floorFlag?1:mat.wetAsphalt?8:mat.unlit?7:shadeRoles[mat.roleName]??1,floorFlag?.64:mat.roughness,floorFlag?0:mat.metalness,texture===whiteView?0:1,
        floorFlag?1:0,cutoff,m.group==="tall"?0:m.group==="short"?1:2,isSelected?1:0,...line,
        response,detail?1:0,scene.roughnessBaseline(mat),scene.materialFresnel(mat),
        mat?.uvScale??1,mat?.normalScale??1,m.uvs?0:1,metallic?1:0,
        mat?.clearcoat??0,mat?.clearcoatRoughness??.1,0,0,...(mat?.volume??[0,0,0,0])
      ]);
      materialGroup(part.object,texture,values,detail||whiteView,metallic||whiteView);
    }
    function pipeline(count,kind) {
      if(kind==="sky")return device.createRenderPipeline({label:"ProVision sky",layout:scenePipelineLayout,
        vertex:{module,entryPoint:"skyVert"},fragment:{module,entryPoint:"skyFrag",targets:[{format}]},
        primitive:{topology:"triangle-list"},depthStencil:{format:"depth24plus",depthCompare:"equal",depthWriteEnabled:false},multisample:{count}});
      const isEdge=kind==="line"||kind==="mark",isSpot=kind==="spot",isShadow=isSpot||kind==="shadow";
      const card=kind==="cardOpaque"||kind==="cardBlend";
      const absorption=kind==="absorbFront"||kind==="absorbBack";
      const blend=kind==="transparent"||kind==="glassBack"||kind==="glassFront"||kind==="cardBlend"||isEdge;
      return device.createRenderPipeline({label:"ProVision "+kind,layout:isSpot?spotPipelineLayout:isShadow||isEdge?simplePipelineLayout:scenePipelineLayout,
        vertex:{module,entryPoint:isSpot?"spotVert":isShadow?"shadowVert":isEdge?"lineVert":card?"cardVertex":"solid",buffers:isEdge?lineLayout:card?cardLayout:meshLayout},
        fragment:{module,entryPoint:isShadow?"shadowFrag":isEdge?"lineFrag":card?"cardPhotograph":absorption?"absorbGlass":"photograph",
          targets:isShadow?[]:[{format,blend:absorption?absorptionBlend:blend?alphaBlend:undefined}]},
        primitive:{topology:kind==="line"?"line-list":"triangle-list",cullMode:kind==="glassBack"||kind==="absorbBack"?"front":kind==="glassFront"||kind==="opaqueFront"||kind==="absorbFront"?"back":"none"},
        depthStencil:{format:"depth24plus",depthWriteEnabled:kind==="opaque"||kind==="opaqueFront"||kind==="cardOpaque"||isShadow,depthCompare:"less-equal",depthBias:kind==="mark"?-1:0},
        multisample:{count}});
    }
    const shadowPipeline=pipeline(1,"shadow");
    const spotPipeline=pipeline(1,"spot");
    const clearSlotPipeline=device.createRenderPipeline({label:"Clear a local light shadow slot",
      layout:device.createPipelineLayout({bindGroupLayouts:[]}),vertex:{module,entryPoint:"skyVert"},
      depthStencil:{format:"depth24plus",depthWriteEnabled:true,depthCompare:"always"}});
    function setQuality(next) {
      if(!qualities[next])return;currentQuality=next;
      const q=qualities[next];
      activeSurfaceSampler=surfaceSampler(q.anisotropy);
      if(sampleCount!==q.samples){sampleCount=q.samples;screenW=0;screenPipelines=Object.fromEntries(["sky","opaque","transparent","line","mark"].map(key=>[key,pipeline(sampleCount,key)]));}
      const requested=Math.min(device.limits.maxTextureDimension2D,scene.targetShadowSize?.()??q.shadow);
      if(shadowSize!==requested){shadowSize=requested;shadowTexture?.destroy();shadowTexture=device.createTexture({size:[shadowSize,shadowSize],format:"depth24plus",usage:T.RENDER_ATTACHMENT|T.TEXTURE_BINDING});
        shadowView=shadowTexture.createView();shadowGroup=device.createBindGroup({layout:shadowLayoutGroup,entries:[{binding:0,resource:shadowView},{binding:1,resource:comparison}]});needsShadow=true;}
    }
    async function loadImage(mat,index,limit){
      const record=gpuTextures[index],image=new Image();image.crossOrigin="anonymous";image.src=mat.texture;await image.decode();
      if(!valid||gpuTextures[index]!==record||scene.materials[index]!==mat)return;
      mat.textureAlpha=scene.textureAlphaMode(mat,image);
      const max=Math.min(limit,device.limits.maxTextureDimension2D),ratio=Math.min(1,max/Math.max(image.naturalWidth,image.naturalHeight));
      let w=Math.max(1,Math.round(image.naturalWidth*ratio)),h=Math.max(1,Math.round(image.naturalHeight*ratio));const levels=1+Math.floor(Math.log2(Math.max(w,h)));
      const texture=device.createTexture({size:[w,h],mipLevelCount:levels,format:"rgba8unorm",usage:T.TEXTURE_BINDING|T.COPY_DST|T.RENDER_ATTACHMENT});
      const staging=document.createElement("canvas");
      for(let mip=0;mip<levels;mip++){
        staging.width=w;staging.height=h;staging.getContext("2d").drawImage(image,0,0,w,h);
        device.queue.copyExternalImageToTexture({source:staging,flipY:true},{texture,mipLevel:mip},[w,h]);w=Math.max(1,w>>1);h=Math.max(1,h>>1);
      }
      record.tex?.destroy();record.tex=texture;record.view=texture.createView();needsShadow=true;onChange();
    }
    function uploadMipChain(texture,data,width,height,levels){
      for(let level=0;level<levels;level++){
        device.queue.writeTexture({texture,mipLevel:level},data,{bytesPerRow:width*4},[width,height]);
        if(level+1===levels)break;
        const w=Math.max(1,width>>1),h=Math.max(1,height>>1),smaller=new Uint8Array(4*w*h);
        for(let y=0;y<h;y++)for(let x=0;x<w;x++){
          const i=(Math.min(height-1,2*y)*width+Math.min(width-1,2*x))*4,j=i+(width>1?4:0),jump=height>1?4*width:0;
          for(let c=0;c<4;c++)smaller[(y*w+x)*4+c]=Math.round((data[i+c]+data[j+c]+data[i+jump+c]+data[j+jump+c])*.25);
        }
        width=w;height=h;data=smaller;
      }
    }
    async function loadDetails(mat,index,limit){
      const record=gpuTextures[index];
      const pack=await scene.loadSurfaceMap(mat,Math.min(limit,device.limits.maxTextureDimension2D));
      if(!pack||!valid||gpuTextures[index]!==record||scene.materials[index]!==mat)return;
      const {width,height}=pack,levels=1+Math.floor(Math.log2(Math.max(width,height)));
      for(const [key,bytes] of [["detail",pack.data],["metallic",pack.metallic]]){
        if(!bytes)continue;
        const texture=device.createTexture({label:"ProVision "+key,size:[width,height],mipLevelCount:levels,format:"rgba8unorm",usage:T.TEXTURE_BINDING|T.COPY_DST});
        uploadMipChain(texture,bytes,width,height,levels);record[key]=texture;record[key+"View"]=texture.createView();
      }
      onChange();
    }
    function refreshMaterialTextures(index){
      const old=gpuTextures[index],mat=scene.materials[index];
      old?.tex?.destroy();old?.detail?.destroy();old?.metallic?.destroy();
      gpuTextures[index]=mat?{view:whiteView}:undefined;needsShadow=true;
      if(mat){
        mat.textureAlpha=undefined;
        const limit=qualities[currentQuality].texture;
        if(mat.texture)loadImage(mat,index,limit).catch(error=>console.warn("ProVision texture",mat.name,error.message));
        if(mat.normalMap||mat.roughnessMap||mat.reflectionMap||mat.metallicMap)loadDetails(mat,index,limit).catch(error=>console.warn("ProVision surface map",mat.name,error.message));
      }
      onChange();
    }
    function textures(){scene.materials.forEach((mat,i)=>refreshMaterialTextures(i));}
    function screenTargets(w,h){
      if(w===screenW&&h===screenH)return;screenW=w;screenH=h;depth?.destroy();msaa?.destroy();
      depth=device.createTexture({size:[w,h],sampleCount,format:"depth24plus",usage:T.RENDER_ATTACHMENT});
      msaa=sampleCount===1?null:device.createTexture({size:[w,h],sampleCount,format,usage:T.RENDER_ATTACHMENT});
    }
    function indices(pass,part,instance=0,first=0,count=part.src.indices.length,indexBuffer=part.triangles){
      if(!count)return;
      pass.setBindGroup(1,part.object.group);pass.setVertexBuffer(0,part.pos);
      pass.setVertexBuffer(1,part.norm);pass.setVertexBuffer(2,part.uv);
      if(part.aperture)pass.setVertexBuffer(3,part.aperture);
      pass.setIndexBuffer(indexBuffer,"uint32");pass.drawIndexed(count,1,first,0,instance);
    }
    function absorbVolume(pass,part){
      // Reuse the full index buffer for ordinary sheets. A mixed mesh only needs
      // an extra index buffer for its open, non-coincident back faces.
      if(part.volumeBack===undefined){
        const back=surface.volumeBackFaces(part.src);
        part.volumeBack=back?{buffer:back===part.src.indices?part.triangles:makeBuffer(back,U.INDEX),count:back.length}:null;
      }
      if(part.volumeBack){
        screenPipelines.absorbBack??=pipeline(sampleCount,"absorbBack");
        pass.setPipeline(screenPipelines.absorbBack);
        indices(pass,part,0,0,part.volumeBack.count,part.volumeBack.buffer);
      }
      screenPipelines.absorbFront??=pipeline(sampleCount,"absorbFront");
      pass.setPipeline(screenPipelines.absorbFront);indices(pass,part);
    }
    function createMarkup(data,color,opacity){
      const object=objectBinding();materialGroup(object,whiteView,new Float32Array([1,1,1,1,1,1,0,0,0,0,0,0,...color,opacity,1,0,.5,-1,1,1,0,0,0,0,0,0,0,0,0,0]));
      return {vertex:makeBuffer(data,U.VERTEX),object,count:data.length/3};
    }
    function deleteMarkup(mark){mark.vertex.destroy();mark.object.uniform.destroy();}
    function displayGain(multiplier) {
      const value=Number.isFinite(multiplier)?Math.max(0,Math.min(3,multiplier)):1;
      return Math.pow(value,1/2.2);
    }
    function updateSpotAtlas(encoder,config,activeParts,dirty){
      const version=config?.version??0;
      const size=Math.max(1,Math.min(config?.size??1,Math.floor(device.limits.maxTextureDimension2D/2)));
      const resized=size!==spotSize;const changed=resized||version!==spotVersion||spotQuality!==currentQuality;
      if(!changed&&!dirty)return;
      const slots=config?.slots??config?.matrices?.map(matrix=>matrix?{type:"spot",matrices:[matrix],version}:null)??[];
      if(resized){
        spotAtlas.destroy();spotAtlas=createSpotAtlas(size);spotView=spotAtlas.createView();spotSize=size;bindEnvironment();
      }
      if(changed){
        spotUniforms.fill(0);
        for(let k=0;k<4;k++)if(size>1&&slots[k]){
          const slot=slots[k];
          spotUniforms[64+k]=slot.type==="point"?2:1;
          if(slot.type==="spot")spotUniforms.set(slot.matrices[0],k*16);
          for(let f=0;f<slot.matrices.length;f++)faceMatrices.set(slot.matrices[f],(k*6+f)*16);
        }
        spotUniforms[68]=currentQuality==="low"?0:1;
        spotUniforms[69]=currentQuality==="high"?1:0;
        device.queue.writeBuffer(spotBuffer,0,spotUniforms);
        if(size>1)device.queue.writeBuffer(faceBuffer,0,faceMatrices);
      }
      spotVersion=version;spotQuality=currentQuality;
      if(size<=1){slotVersions.fill(null);return;}
      const redrawAll=resized||dirty;
      const pass=encoder.beginRenderPass({label:"Local light shadow atlas",colorAttachments:[],
        depthStencilAttachment:{view:spotView,depthClearValue:1,depthLoadOp:redrawAll?"clear":"load",depthStoreOp:"store"}});
      for(let k=0;k<4;k++){
        const slot=slots[k],slotVersion=slot?.version??(slot?version:null);
        const update=redrawAll||slotVersion!==slotVersions[k];
        slotVersions[k]=slotVersion;if(!slot||!update)continue;
        const left=(k%2)*size,top=Math.floor(k/2)*size;
        if(!redrawAll){
          pass.setPipeline(clearSlotPipeline);pass.setViewport(left,top,size,size,0,1);pass.setScissorRect(left,top,size,size);pass.draw(3);
        }
        pass.setPipeline(spotPipeline);pass.setBindGroup(0,casterGroup);
        const width=slot.type==="point"?Math.floor(size/3):size;
        for(let f=0;f<slot.matrices.length;f++){
          const planes=surface?.clipPlanes?.(slot.matrices[f],clipPlanes);
          const x=left+(f%3)*width,y=top+Math.floor(f/3)*width;
          pass.setViewport(x,y,width,width,0,1);pass.setScissorRect(x,y,width,width);
          for(const part of activeParts){
            const mat=scene.materials[part.src.mat];
            if(part.aperture||(mat.opacity<=.025&&!mat.volume)||(planes&&!surface.intersectsFrustum(part.src.bounds,planes)))continue;
            indices(pass,part,k*6+f);
          }
        }
      }
      pass.end();
    }
    function draw(params) {
      if(!valid||!context)return;
      const {frame,state,light,footA,footB,boxes,axis,canvas}=params;
      screenTargets(canvas.width,canvas.height);uniforms.set(frame.m);uniforms.set(light,16);
      uniforms.set([...frame.view,frame.perspective?1:0],32);uniforms.set([...(frame.eye||frame.target),params.height],36);
      uniforms.set([...params.sun,params.minY],40);uniforms.set([...params.background,state.mode==="model"?0:state.mode==="clay"?1:2],44);
      uniforms.set([params.worldPx,state.grid?1:0,shadowSize>1?1:0,frame.distance||1],48);uniforms.set(footA,52);uniforms.set(footB,56);
      uniforms.set(boxes[0].center,60);uniforms.set(boxes[0].half,64);uniforms.set(boxes[1].center,68);uniforms.set(boxes[1].half,72);uniforms.set(axis,76);
      const skyOn=uploadEnvironment(0,params.sky),tangent=frame.perspective?frame.tan:Math.tan(Math.PI/8);
      const separateSun=uploadEnvironment(3,params.sky?.skyOnly);
      if(!separateSun&&envTextures[3].tex){
        envTextures[3].tex.destroy();envTextures[3]={tex:null,view:whiteView,source:null,version:null};bindEnvironment();
      }
      uniforms.set([params.skyBrightness,separateSun?(params.hdriSunBrightness??1):params.skyBrightness],140);
      const isHDR=!!params.sky?.hdri,turn=isHDR?params.hdri.rotation/360:0,angle=turn*2*Math.PI;
      uniforms.set([isHDR?2**params.hdri.exposure:0,turn,Math.sin(angle),Math.cos(angle)],112);
      if(params.sky?.ambient)for(let k=0;k<6;k++)uniforms.set(params.sky.ambient.subarray(k*3,k*3+3),116+k*4);
      uniforms.set([...frame.right,tangent*frame.aspect],80);uniforms.set([...frame.up,tangent],84);
      uniforms.set([frame.perspective?frame.lens:state.shift,skyOn?1:0,1/canvas.width,1/canvas.height],88);
      uniforms.set([...(skyOn?params.sky.sunColor:[1,1,1]),skyOn?Math.max(0,Math.min(1,params.sky.intensity)):1],92);
      const skyGain=skyOn?displayGain(params.skyBrightness):1,sunGain=skyOn?displayGain(params.sunBrightness):1;
      // The LUT already contains the scaled diffuse sky and ground. Only its independent
      // solar disc and the scene lighting need gains; static probes approximate the incident light.
      uniforms.set([skyGain,sunGain,.8*skyGain+.2*sunGain,params.sky?.ambient?1:0],104);
      uniforms.set([skyOn?params.skyBrightness:1,skyOn?params.sunBrightness:1,...params.solarPenumbraScale],108);
      const refs=params.reflections;
      for(const [index,probe] of [refs?.tall,refs?.short].entries()){
        const active=probe?.center?.length===3&&uploadEnvironment(index+1,probe);uniforms[78+index]=active?1:0;
        if(active)uniforms.set([...probe.center,probe.groundY??refs.groundY??0],96+4*index);
      }
      device.queue.writeBuffer(atmosphereBuffer,0,params.atmosphere);
      const activeParts=state.road5?parts:projectParts;
      const planes=surface?.clipPlanes?.(frame.m,clipPlanes);
      const cameraParts=planes?activeParts.filter(part=>surface.intersectsFrustum(part.src.bounds,planes)):activeParts;
      const dirty=needsShadow||params.updateShadow,spots=params.spotShadows;
      // Refresh off-screen object bindings too when either depth pass needs its casters.
      const castSun=shadowSize>1&&dirty;
      const castSpot=spots?.size>1&&(dirty||spotVersion!==spots.version||spotQuality!==currentQuality||spotSize!==spots.size);
      device.queue.writeBuffer(globalsBuffer,0,uniforms);
      for(const part of (castSun||castSpot?activeParts:cameraParts))writeObject(part,state.selected,state.interiorGlow);
      writeObject(floor,null,state.interiorGlow);
      const encoder=device.createCommandEncoder();
      updateSpotAtlas(encoder,spots,activeParts,dirty);
      if(castSun){
        const pass=encoder.beginRenderPass({colorAttachments:[],depthStencilAttachment:{view:shadowView,depthClearValue:1,depthLoadOp:"clear",depthStoreOp:"store"}});
        pass.setPipeline(shadowPipeline);pass.setBindGroup(0,globalGroup);
        for(const part of activeParts){
          const mat=scene.materials[part.src.mat];
          if(!part.aperture&&(mat.opacity>.025||mat.volume))indices(pass,part);
        }
        pass.end();
      }
      needsShadow=false;
      const target=context.getCurrentTexture().createView(),bg=params.background;
      const render=encoder.beginRenderPass({colorAttachments:[{view:msaa?msaa.createView():target,resolveTarget:msaa?target:undefined,clearValue:{r:bg[0],g:bg[1],b:bg[2],a:1},loadOp:"clear",storeOp:msaa?"discard":"store"}],
        depthStencilAttachment:{view:depth.createView(),depthClearValue:1,depthLoadOp:"clear",depthStoreOp:"store"}});
      render.setPipeline(screenPipelines.opaque);render.setBindGroup(0,globalGroup);render.setBindGroup(2,shadowGroup);
      const transparent=[],paired=[],cards=[];
      for(const part of cameraParts){
        const mat=scene.materials[part.src.mat];
        if(state.mode==="model"&&(mat.opacity<.995||mat.textureAlpha==="blend"||mat.volume)){
          if(mat.opacity>.001||mat.volume)transparent.push(part);
        }else if(part.aperture){
          cards.push(part);
        }else{
          indices(render,part,0,0,part.src.pairedIndexStart);
          if(part.src.pairedIndexStart!==undefined)paired.push(part);
        }
      }
      if(cards.length){
        screenPipelines.cardOpaque??=pipeline(sampleCount,"cardOpaque");
        render.setPipeline(screenPipelines.cardOpaque);
        for(const part of cards)indices(render,part);
      }
      if(paired.length){
        screenPipelines.opaqueFront??=pipeline(sampleCount,"opaqueFront");
        render.setPipeline(screenPipelines.opaqueFront);
        for(const part of paired){
          const first=part.src.pairedIndexStart;
          indices(render,part,0,first,part.src.indices.length-first);
        }
      }
      // Fill the distant environment only where no opaque geometry was drawn.
      render.setPipeline(screenPipelines.opaque);indices(render,floor);
      if(skyOn||params.atmosphere[3]>0){
        render.setPipeline(screenPipelines.sky);render.setBindGroup(1,floor.object.group);render.draw(3);
      }
      if(transparent.length){
        transparent.sort((a,b)=>params.distance(a.src)-params.distance(b.src));
        for(const part of transparent){
          const mat=scene.materials[part.src.mat];
          if(mat.volume){
            absorbVolume(render,part);
            if(mat.opacity<=.001)continue;
          }
          if(part.aperture){
            screenPipelines.cardBlend??=pipeline(sampleCount,"cardBlend");
            render.setPipeline(screenPipelines.cardBlend);indices(render,part);
          }else if(currentQuality!=="low"&&mat.roleName==="glass"){
            screenPipelines.glassBack??=pipeline(sampleCount,"glassBack");screenPipelines.glassFront??=pipeline(sampleCount,"glassFront");
            render.setPipeline(screenPipelines.glassBack);indices(render,part,0,0,part.src.pairedIndexStart);
            render.setPipeline(screenPipelines.glassFront);indices(render,part);
          }else{
            const first=part.src.pairedIndexStart;
            render.setPipeline(screenPipelines.transparent);indices(render,part,0,0,first);
            if(first!==undefined){
              screenPipelines.glassFront??=pipeline(sampleCount,"glassFront");
              render.setPipeline(screenPipelines.glassFront);indices(render,part,0,first,part.src.indices.length-first);
            }
          }
        }
      }
      if(state.mode==="wire"||state.selected){render.setPipeline(screenPipelines.line);render.setBindGroup(0,globalGroup);for(const part of cameraParts){
        const selected=part.src.group===state.selected;if(!part.edges||(!selected&&(state.mode!=="wire"||scene.materials[part.src.mat].roleName==="foliage")))continue;
        render.setBindGroup(1,part.object.group);render.setVertexBuffer(0,part.pos);render.setIndexBuffer(part.edges,"uint32");render.drawIndexed(part.src.edges.length);
      }}
      if(params.marks.length){render.setPipeline(screenPipelines.mark);render.setBindGroup(0,globalGroup);for(const mark of params.marks){
        render.setBindGroup(1,mark.buf.object.group);render.setVertexBuffer(0,mark.buf.vertex);render.draw(mark.buf.count);
      }}
      render.end();device.queue.submit([encoder.finish()]);
    }
    setQuality(quality);textures();
    return {attach(canvas){context=canvas.getContext("webgpu");if(!context)throw Error("Canvas WebGPU недоступен.");context.configure({device,format,alphaMode:"opaque"});},
      draw,createMarkup,deleteMarkup,refreshMaterialTextures,updateShadowSize(){setQuality(currentQuality);onChange();},setQuality(value){if(value!==currentQuality){setQuality(value);textures();onChange();}},destroy(){valid=false;device.destroy();}};
  }
  window.ProVisionWebGPU={prepare,create};
})();
