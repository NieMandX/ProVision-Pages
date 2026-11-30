(() => {
  "use strict";

  const GROUPS = ["tall", "short", "podium", "site"];
  const ROLES = { glass: 0, stone: 1, metal: 2, ground: 3, foliage: 4, wood: 5, paving: 6 };
  const TAU = Math.PI * 2;
  const DEG = 180 / Math.PI;
  const BACK = [233 / 255, 234 / 255, 229 / 255];
  const originalSun = [-.49,.84,.27];
  const defaultSky = {enabled:true,azimuth:(Math.atan2(originalSun[0],originalSun[2])*DEG+360)%360,
    elevation:Math.atan2(originalSun[1],Math.hypot(originalSun[0],originalSun[2]))*DEG,turbidity:3,albedo:.25,skyBrightness:1,sunBrightness:1};
  let skySettings={...defaultSky}, daylight=null, skyDirty=true, skyTexture, skyTriangle, skyVersion, skyWidth=0, skyHeight=0;
  const tint = [0.77, 0.35, 0.22];
  const state = { ready: false, mode: "model", tool: "orbit", preset: "overview", selected: null, grid: false, projection: "orthographic", fov: 45, shift: 0 };
  const qualityOptions=["auto","low","medium","high"],backendOptions=["auto","webgpu","webgl"];
  const qualityCaps={low:{dpr:1,pixels:1000000,shadow:1,texture:512},medium:{dpr:1.5,pixels:2400000,shadow:1024,texture:1024},high:{dpr:2,pixels:6000000,shadow:2048,texture:2048}};
  function pref(name,options){try{const value=localStorage.getItem("provision.render."+name);return options.includes(value)?value:"auto";}catch{return "auto";}}
  state.backendPreference=pref("backend",backendOptions);state.quality=pref("quality",qualityOptions);state.backend=null;state.backendReason="";
  function autoQuality(){
    const memory=navigator.deviceMemory||8,cores=navigator.hardwareConcurrency||6,mobile=matchMedia("(pointer:coarse)").matches;
    return memory<=2||cores<=4||mobile&&(!navigator.deviceMemory||memory<=4)?"low":mobile||memory<=4||cores<=8?"medium":"high";
  }
  state.qualityEffective=state.quality==="auto"?autoQuality():state.quality;
  let modern=null,modernDevice=null;
  const materials = [], meshes = [], gpu = [];
  const bounds = new Map();
  const pointerPositions = new Map();
  let canvas, gl, hasUint, webgl2, lost = false, generation = 0;
  let surface, floorMesh, baseBounds, overviewBounds, towersBounds, siteBounds, shadow, programs;
  let cam, frame, animation, orbitOverview = 0, referenceSpan = 1, maxSpan = 1;
  let gesture, dragDistance = 0, queued = 0, layoutWidth = 1, layoutHeight = 1, pixelRatio = 1;
  let towerBoxes=[], towerAxis=[1,0];
  let lightMatrix, sunDir = originalSun.slice(), sceneScale = 1, floorY = 0, shadowDirty = true;
  let strokeData = [], strokeBuffers = [], renderError = null;
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const add = (a,b) => a.map((v,i) => v+b[i]);
  const sub = (a,b) => a.map((v,i) => v-b[i]);
  const mul = (a,s) => a.map(v => v*s);
  const dot = (a,b) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  const cross = (a,b) => [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
  const unit = a => mul(a,1/(Math.hypot(...a)||1));
  const center = b => mul(add(b.min,b.max),.5);
  const dimensions = b => sub(b.max,b.min);
  function blankBounds() { return {min:[Infinity,Infinity,Infinity],max:[-Infinity,-Infinity,-Infinity]}; }
  function expand(b,p) { for(let i=0;i<3;i++){b.min[i]=Math.min(b.min[i],p[i]);b.max[i]=Math.max(b.max[i],p[i]);} }
  function union(a,b) { expand(a,b.min);expand(a,b.max);return a; }
  function valid(b) { return !!b && Number.isFinite(b.min[0]); }
  function corners(b) { const c=[];for(const x of [b.min[0],b.max[0]])for(const y of [b.min[1],b.max[1]])for(const z of [b.min[2],b.max[2]])c.push([x,y,z]);return c; }
  function basis(theta,phi) {
    const view=[Math.sin(theta)*Math.cos(phi),Math.sin(phi),Math.cos(theta)*Math.cos(phi)];
    const right=[Math.cos(theta),0,-Math.sin(theta)];
    return {view,right,up:unit(cross(view,right))};
  }
  function orthoFrame(target,theta,phi,span,aspect,depth) {
    const ax=basis(theta,phi), {right:r,up:u,view:v}=ax, sx=1/(span*aspect), sy=1/span, sz=-1/depth;
    const m=new Float32Array([r[0]*sx,u[0]*sy,v[0]*sz,0,r[1]*sx,u[1]*sy,v[1]*sz,0,r[2]*sx,u[2]*sy,v[2]*sz,0,-dot(target,r)*sx,-dot(target,u)*sy,-dot(target,v)*sz,1]);
    return {...ax,m,target,span,aspect,depth};
  }
  const projections=["orthographic","perspective","two-point"];
  const fovTan=()=>Math.tan(state.fov*Math.PI/360);
  function perspectiveFrame(target,theta,phi,span,aspect){
    const two=state.projection==="two-point",tan=fovTan(),distance=span/tan;
    const axes=basis(theta,two?0:phi),{right:r,up:u,view:v}=axes;
    const rise=two?Math.tan(clamp(phi,-1.10,1.10)):0;
    const eye=add(add(target,mul(v,distance)),[0,rise*distance,0]);
    const lens=state.shift+(two?rise/tan:0),near=Math.max(sceneScale*.00010,distance*.00012,.000001);
    const far=distance*(2+Math.abs(rise))+Math.hypot(...sub(target,center(baseBounds)))+sceneScale*5+span;
    const sx=1/(tan*aspect),sy=1/tan,az=(far+near)/(near-far),bz=2*far*near/(near-far);
    const m=new Float32Array(16);
    for(let i=0;i<3;i++){
      m[4*i]=r[i]*sx;m[4*i+1]=u[i]*sy-lens*v[i];m[4*i+2]=az*v[i];m[4*i+3]=-v[i];
    }
    const dv=dot(v,eye);
    m[12]=-dot(r,eye)*sx;m[13]=-dot(u,eye)*sy+lens*dv;m[14]=-az*dv+bz;m[15]=dv;
    return {...axes,m,target,span,aspect,eye,near,far,tan,lens,distance,perspective:true};
  }
  function setProjection(mode) {
    if(!projections.includes(mode)||!cameraControl)return false;
    if(state.preset==="glazing"&&mode!==state.projection)state.preset="custom";
    animation=null;state.projection=mode;
    if(baseBounds)referenceSpan=chooseView("overview").span;
    if(cam&&state.preset!=="custom"){
      cam=chooseView(state.preset,state.preset==="focus"?state.selected:null);
    }
    refreshFrame();requestRender();return true;
  }
  function setFov(value){
    if(!Number.isFinite(Number(value))||!cameraControl)return false;
    const oldTan=fovTan();state.fov=clamp(Number(value),20,90);animation=null;
    if(cam&&state.projection!=="orthographic"){cam.span=clamp(cam.span*fovTan()/oldTan,sceneScale*.012,maxSpan);state.preset="custom";}
    if(baseBounds)referenceSpan=chooseView("overview").span;
    refreshFrame();requestRender();return true;
  }
  function setShift(value) {
    if(!Number.isFinite(Number(value))||!cameraControl)return false;
    if(state.preset==="glazing"&&clamp(Number(value),-1,1)!==state.shift)state.preset="custom";
    state.shift=clamp(Number(value),-1,1);refreshFrame();requestRender();return true;
  }
  function rayAt(x,y) {
    if(!frame||!Number.isFinite(x)||!Number.isFinite(y))return null;
    const nx=2*x/layoutWidth-1,ny=1-2*y/layoutHeight;
    if(frame.perspective) {
      const d=add(add(mul(frame.view,-1),mul(frame.right,nx*frame.tan*frame.aspect)),mul(frame.up,(ny-frame.lens)*frame.tan));
      return {origin:frame.eye,direction:unit(d)};
    }
    const ox=nx*frame.span*frame.aspect,oy=(ny-state.shift)*frame.span;
    const origin=add(add(add(frame.target,mul(frame.right,ox)),mul(frame.up,oy)),mul(frame.view,frame.depth*.999));
    return {origin,direction:mul(frame.view,-1)};
  }
  function unproject(x,y,depth=.5){
    const ray=rayAt(x,y);if(!ray||!Number.isFinite(depth))return null;
    const ndc=depth*2-1;
    if(!frame.perspective){
      const nx=2*x/layoutWidth-1,ny=(1-2*y/layoutHeight)-state.shift;
      return add(add(add(frame.target,mul(frame.right,nx*frame.span*frame.aspect)),mul(frame.up,ny*frame.span)),mul(frame.view,-ndc*frame.depth));
    }
    const z=2*frame.near*frame.far/(frame.far+frame.near-ndc*(frame.far-frame.near));
    return add(ray.origin,mul(ray.direction,z/Math.max(.000001,-dot(ray.direction,frame.view))));
  }
  function worldSizeForPixels(point,pixels){
    if(!frame)return 0;
    const base=2*cam.span/layoutHeight;
    if(!frame.perspective||!point)return Number(pixels)*base;
    const z=dot(sub(frame.eye,point),frame.view);
    return Number(pixels)*base*Math.max(frame.near,z)/frame.distance;
  }


  function multiplyPoint(m,p) {
    return [m[0]*p[0]+m[4]*p[1]+m[8]*p[2]+m[12],m[1]*p[0]+m[5]*p[1]+m[9]*p[2]+m[13],m[2]*p[0]+m[6]*p[1]+m[10]*p[2]+m[14]];
  }
  function decode(s,Type) {
    if(!s)return null;
    if(ArrayBuffer.isView(s))return s instanceof Type?s:new Type(s);
    if(Array.isArray(s))return new Type(s);
    if(typeof Uint8Array.fromBase64==="function")return new Type(Uint8Array.fromBase64(s).buffer);
    const text=atob(s), out=new Uint8Array(text.length);
    for(let i=0;i<text.length;i++)out[i]=text.charCodeAt(i);
    return new Type(out.buffer);
  }
  function parseHex(c) {
    if(Array.isArray(c))return c.slice(0,3);
    const s=String(c||"#9e7156").replace("#","");
    if(!/^[0-9a-f]{6}$/i.test(s))return tint;
    return [0,2,4].map(i=>parseInt(s.slice(i,i+2),16)/255);
  }
  function textureAlphaMode(mat,image){
    const explicit=String(mat.alphaMode||"").toLowerCase();
    if(["mask","blend","opaque"].includes(explicit))return explicit;
    if(mat.roleName==="foliage")return "mask";
    if(!mat.texture||mat.texture.startsWith("data:image/jpeg"))return "opaque";
    const canvas=document.createElement("canvas");canvas.width=64;canvas.height=64;
    const ctx=canvas.getContext("2d",{willReadFrequently:true});ctx.imageSmoothingEnabled=false;ctx.drawImage(image,0,0,64,64);
    const rgba=ctx.getImageData(0,0,64,64).data;let clear=0,partial=0;
    for(let i=3;i<rgba.length;i+=4){if(rgba[i]<10)clear++;else if(rgba[i]<246)partial++;}
    return partial>Math.max(2,clear*.14)?"blend":clear?"mask":"opaque";
  }
  function identify(material) {
    if(material.role==="terrain")return "ground";
    const s=(String(material.role||"")+" "+String(material.name||"")).toLowerCase();
    if(/glass|window|glaz|стек/.test(s))return "glass";
    if(/veget|folia|leaf|grass|tree|plant|зел|лист|трав/.test(s))return "foliage";
    if(/wood|timber|decking|дерев/.test(s))return "wood";
    if(/metal|alum|steel|м[еи]тал|bronze|brass/.test(s))return "metal";
    if(/site|asphalt|terrain|ground|земл|асфальт/.test(s))return "ground";
    if(/pav|paver|road|бетон|мощен/.test(s))return "paving";
    return "stone";
  }
  function fitSpan(b,theta,phi) {
    const proj=state.projection,two=proj==="two-point",ax=basis(theta,two?0:phi),mid=center(b),asp=layoutWidth/layoutHeight;
    const rise=two?Math.tan(clamp(phi,-1.10,1.10)):0,tan=proj==="orthographic"?0:fovTan();
    let requested=sceneScale*.003;
    for(const pt of corners(b)){
      const v=sub(pt,mid),z=dot(v,ax.view),x=dot(v,ax.right),y=dot(v,ax.up)-rise*z;
      requested=Math.max(requested,Math.abs(x)/asp+z*tan,Math.abs(y)+z*tan);
    }
    return requested;
  }
  function glazingPose(){
    const t=clamp((layoutWidth/layoutHeight-.65)/.60,0,1);
    return {yaw:38,pitch:7,zoom:1.5+1.6*t,target:[8+13*t,141+13*t,32-3*t],projection:"perspective",fov:45,shift:0};
  }
  function matchesGlazing(pose){
    if(!reflections||state.projection!=="perspective"||Math.abs(state.fov-45)>.001||Math.abs(state.shift)>.0001)return false;
    const p=glazingPose();
    return Math.abs(((pose.yaw-p.yaw+540)%360)-180)<.01&&Math.abs(pose.pitch-p.pitch)<.01&&Math.abs(pose.zoom-p.zoom)<.001&&p.target.every((v,i)=>Math.abs(v-pose.target[i])<.01);
  }
  function chooseView(name,group=null) {
    if(name==="glazing"){const p=glazingPose();return {theta:p.yaw/DEG,phi:p.pitch/DEG,target:p.target,span:referenceSpan/p.zoom};}
    const selected=group && bounds.get(group);
    const b=valid(selected)?selected:(name==="overview"?overviewBounds:baseBounds);
    let theta=orbitOverview,phi=.285;
    if(name==="reverse"){theta+=Math.PI;phi=.29;}
    if(name==="front"){theta=orbitOverview-.31;phi=.035;}
    if(name==="top"){theta=orbitOverview;phi=Math.PI*.5-.0005;}
    if(name==="fit"){theta=cam?.theta??theta;phi=cam?.phi??phi;}
    if(group){theta=cam.theta;phi=group==="site"?.57:cam.phi;}
    const target=center(b), margin=name==="top"?1.13:1.065;
    return {theta,phi,target,span:fitSpan(b,theta,phi)*margin};
  }
  function refreshFrame() {
    if(!cam)return;
    if(state.projection==="orthographic"){
      frame=orthoFrame(cam.target,cam.theta,cam.phi,cam.span,layoutWidth/layoutHeight,sceneScale*5.0+cam.span*2);
      frame.m[13]+=state.shift;frame.perspective=false;frame.tan=Math.tan(Math.PI/8);frame.lens=state.shift;
    }else frame=perspectiveFrame(cam.target,cam.theta,cam.phi,cam.span,layoutWidth/layoutHeight);
  }
  function project(point) {
    if(!frame||!point)return null;
    if(frame.perspective){const d=sub(point,frame.eye),z=-dot(d,frame.view),w=Math.abs(z)>1e-12?z:1e-12;const nx=dot(d,frame.right)/(w*frame.tan*frame.aspect),ny=dot(d,frame.up)/(w*frame.tan)+frame.lens,depth=frame.far/(frame.far-frame.near)*(1-frame.near/w);return {x:(nx+1)*layoutWidth*.5,y:(1-ny)*layoutHeight*.5,depth,visible:z>0&&Math.abs(nx)<=1&&Math.abs(ny)<=1&&depth>=0&&depth<=1};}
    const m=frame.m,raw=multiplyPoint(m,point);
    const w=m[3]*point[0]+m[7]*point[1]+m[11]*point[2]+m[15],p=raw.map(v=>v/(Math.abs(w)>1e-8?w:1e-8));
    return {x:(p[0]+1)*layoutWidth*.5,y:(1-p[1])*layoutHeight*.5,depth:(p[2]+1)*.5,
      visible:w>0&&Math.abs(p[0])<=1&&Math.abs(p[1])<=1&&Math.abs(p[2])<=1};
  }
  function getState() {
    const anchors={};
    if(frame)for(const [name,b] of bounds)if(valid(b)){const c=center(b);c[1]=b.max[1]+sceneScale*.012;anchors[name]=project(c);}
    return {...state,cameraControl,cameraSilent:silentCamera,metersPerPixel:cam?2*cam.span/layoutHeight:0,zoom:cam?referenceSpan/cam.span:1,azimuth:cam?((cam.theta*DEG)%360+360)%360:0,elevation:cam?cam.phi*DEG:0,
      anchors, sky:{...skySettings},skyAvailable:!!window.ProVisionSky, bounds:Object.fromEntries([...bounds].filter(([,b])=>valid(b))),error:renderError};
  }
  const skyStorageKey=()=> "provision.sky:"+(window.ProVisionRuntime?.storageScope||location.pathname);
  function normalizedSky(current,patch) {
    const next={...current};
    if(typeof patch.enabled==="boolean")next.enabled=patch.enabled;
    const ranges={elevation:[0,90],turbidity:[1,10],albedo:[0,1],skyBrightness:[0,3],sunBrightness:[0,3]};
    for(const [key,limits] of Object.entries(ranges))if(Number.isFinite(patch[key]))next[key]=clamp(patch[key],...limits);
    if(Number.isFinite(patch.azimuth))next.azimuth=((patch.azimuth%360)+360)%360;
    return next;
  }
  function setSky(patch){
    if(!patch||typeof patch!=="object")return false;
    const next=normalizedSky(skySettings,patch);
    if(Object.keys(next).every(key=>next[key]===skySettings[key]))return true;
    skySettings=next;skyDirty=true;
    try{localStorage.setItem(skyStorageKey(),JSON.stringify(next));}catch{}
    requestRender();return true;
  }
  function refreshDaylight(){
    if(!skyDirty)return;
    skyDirty=false;
    const az=skySettings.azimuth/DEG,el=skySettings.elevation/DEG;
    const size=state.qualityEffective==="low"?128:256;
    daylight=skySettings.enabled&&window.ProVisionSky?window.ProVisionSky.texture({
      sun:[Math.sin(az)*Math.cos(el),Math.sin(el),Math.cos(az)*Math.cos(el)],
      turbidity:skySettings.turbidity,albedo:skySettings.albedo,width:size,height:size/2,
      skyBrightness:skySettings.skyBrightness,sunBrightness:skySettings.sunBrightness
    }):null;
    const nextSun=daylight?daylight.sun:unit(originalSun);
    if(!lightMatrix||nextSun.some((v,i)=>Math.abs(v-sunDir[i])>1e-7)){
      sunDir=nextSun.slice();makeLightMatrix();shadowDirty=true;
    }
  }
  function emit(event){window.dispatchEvent(new CustomEvent("ramenki:"+event,{detail:getState()}));}
  function fail(message) {renderError=message;state.ready=false;window.dispatchEvent(new CustomEvent("ramenki:error",{detail:{message}}));}
  function requestRender(){if(!queued&&!lost&&(gl||modern))queued=requestAnimationFrame(draw);}
  function animateCamera(next,preset) {
    if(!cam)return;const a=JSON.parse(JSON.stringify(cam));let delta=(next.theta-a.theta)%TAU;
    if(delta>Math.PI)delta-=TAU;if(delta< -Math.PI)delta+=TAU;
    next.theta=a.theta+delta;animation={from:a,to:next,start:performance.now(),time:matchMedia("(prefers-reduced-motion: reduce)").matches?0:430};state.preset=preset;requestRender();
  }
  function setPreset(name) {
    if(name==="glazing"){
      if(!cam||!cameraControl||!reflections)return false;
      state.selected=null;return setCamera(glazingPose());
    }
    if(!["overview","reverse","front","top","fit"].includes(name)||!cam||!cameraControl)return;
    state.selected=null;animateCamera(chooseView(name),name);
  }
  function setSelection(name) {
    state.selected=valid(bounds.get(name))?name:null;requestRender();
  }
  function focus(name) {
    setSelection(name);if(!cameraControl)return;if(!state.selected){setPreset("overview");return;}
    animateCamera(chooseView("focus",state.selected),"focus");
  }
  function setMode(name){if(["model","clay","wire"].includes(name)){state.mode=name;requestRender();}}
  function setTool(name){if(["orbit","pan","draw","erase","measure","area","comment","material-picker"].includes(name)){state.tool=name;if(canvas)canvas.dataset.tool=name;requestRender();}}
  function setGrid(on){state.grid=!!on;requestRender();}
  function zoomBy(scale) {
    if(!cam||!cameraControl||!Number.isFinite(scale)||scale<=0)return;
    animation=null;cam.span=clamp(cam.span/scale,sceneScale*.012,maxSpan);state.preset="custom";refreshFrame();requestRender();
  }
  function hitTest(x,y) {
    if(!surface)return null;const ray=rayAt(x,y);
    const hit=ray&&surface.intersect(ray.origin,ray.direction,(mesh,index)=>state.mode!=="model"||materials[meshes[index].mat].opacity>.025);
    if(!hit)return null;
    const materialIndex=meshes[hit.meshIndex].mat;
    return {...hit,materialId:Number(materials[materialIndex].id??materialIndex)};
  }
  function drawingPlane(hit){return surface?.drawingPlane(hit)??null;}
  function setStrokes(value) {
    strokeData=Array.isArray(value)?value:[];if((gl||modern)&&!lost)syncStrokes();requestRender();
  }

  const previewVert = `
    precision highp float;
    attribute vec3 pos; attribute vec3 norm; attribute vec2 uv; attribute float visibility;
    uniform mat4 vp; uniform mat4 lightVP;
    varying vec3 world; varying vec3 normal; varying vec3 lightCoord; varying vec2 texUV; varying float ambientVisibility;
    void main(){world=pos;normal=norm;texUV=uv;ambientVisibility=visibility;lightCoord=(lightVP*vec4(pos,1.0)).xyz*.5+.5;gl_Position=vp*vec4(pos,1.0);}
  `;
  const skyShader = `
    uniform sampler2D skyMap;
    uniform vec3 skyForward,skyRight,skyUp,sun,sunColor;
    uniform vec2 inverseViewport;
    uniform float hasSky,sunIntensity,solarAA,skyGain,sunGain;
    vec2 skyUV(vec3 ray){
      return vec2(fract(.5+atan(ray.x,ray.z)*.159154943),acos(clamp(ray.y,-1.,1.))*.318309886);
    }
    vec3 screenRay(){
      vec2 ndc=gl_FragCoord.xy*inverseViewport*2.-1.;
      return normalize(skyForward+skyRight*ndc.x+skyUp*ndc.y);
    }
    vec3 skyRadiance(vec3 ray){
      vec3 pano=texture2D(skyMap,skyUV(ray)).rgb;
      float disk=(1.-smoothstep(.00445059-solarAA,.00445059+solarAA,length(ray-sun)))*sunIntensity*step(0.,ray.y);
      vec3 discColor=vec3(1.,.985,.94)*pow(max(sunColor,vec3(0.)),vec3(.454545));
      return mix(pano,discColor*max(1.,sunGain),disk*min(1.,sunGain));
    }
  `;
  const skyVert=`precision highp float;attribute vec2 pos;void main(){gl_Position=vec4(pos,0.,1.);}`;
  const skyFrag=`precision highp float;${skyShader}void main(){gl_FragColor=vec4(skyRadiance(screenRay()),1.);}`;
  const previewFrag = `
    precision highp float;
    ${skyShader}
    varying vec3 world; varying vec3 normal; varying vec3 lightCoord; varying vec2 texUV; varying float ambientVisibility;
    uniform vec3 eyeAxis;uniform vec3 eyePosition;uniform float perspectiveCamera;uniform float eyeDistance; uniform vec3 base; uniform vec3 back; uniform vec3 ink;
    uniform float material; uniform float roughness; uniform float metalness; uniform float opacity; uniform float scaleY; uniform float baseY; uniform float mode; uniform float chosen; uniform float isFloor; uniform float grid;
    uniform float textured; uniform float cutoff; uniform float shadowReady; uniform float texel; uniform float worldPerPx;
    uniform vec3 footA; uniform vec3 footB; uniform vec3 boxCenterA;uniform vec3 boxCenterB;uniform vec3 halfA;uniform vec3 halfB;uniform vec2 boxAxis;uniform float owner; uniform sampler2D shadowMap; uniform sampler2D colorMap;
    uniform sampler2D sceneProbe;uniform vec3 probeCenter;uniform float useProbe,groundY,lowQuality,coatedGlass;
    uniform sampler2D detailMap;uniform float useDetail,sourceRough,fresnel0,specularLevel,probeLodScale;uniform vec2 irradianceGain;
    vec3 toLinear(vec3 c){return mix(c/12.92,pow((max(c,vec3(0.))+.055)/1.055,vec3(2.4)),step(vec3(.04045),c));}
    vec3 toDisplay(vec3 c){c=max(c,vec3(0.));return mix(12.92*c,1.055*pow(c,vec3(1./2.4))-.055,step(vec3(.0031308),c));}
    vec3 mappedNormal(vec3 n,vec2 xy) {
#ifdef SURFACE_DERIVATIVES
      vec3 dx=dFdx(world),dy=dFdy(world);vec2 ux=dFdx(texUV),uy=dFdy(texUV);
      float determinant=ux.x*uy.y-ux.y*uy.x;
      vec3 tangent=(dx*uy.y-dy*ux.y)*sign(determinant);
      tangent-=n*dot(n,tangent);
      if(abs(determinant)>1e-12&&dot(tangent,tangent)>1e-12){
        tangent=normalize(tangent);vec3 bitangent=cross(n,tangent);
        bitangent*=sign(dot(bitangent,(dy*ux.x-dx*uy.x)*sign(determinant)));
        return normalize(tangent*xy.x+bitangent*xy.y+n*sqrt(max(0.,1.-dot(xy,xy))));
      }
#endif
      return n;
    }
    float unpackZ(vec2 p){return p.x+p.y/255.0;}
    float shadowAt(vec3 n){
      if(shadowReady<.5 || min(lightCoord.x,lightCoord.y)<.001 || max(lightCoord.x,lightCoord.y)>.999 || lightCoord.z>1.0)return 1.;
      float bias=.00035+.0007*(1.-max(dot(n,sun),0.));float sum=0.;
      float spread=isFloor>.5?13.:1.65;
      for(int j=0;j<4;j++)for(int i=0;i<4;i++){
        vec2 p=(vec2(float(i),float(j))-1.5)/1.5;
        vec2 offset=vec2(p.x*.94+p.y*.32,p.y*.94-p.x*.32)*texel*spread;
        sum+=step(lightCoord.z-bias,unpackZ(texture2D(shadowMap,lightCoord.xy+offset).rg));
      }
      return sum/16.;
    }
    float contact(vec3 foot){vec2 d=(world.xz-foot.xy)/max(foot.z,1.);return exp(-dot(d,d)*1.6);}
    vec3 ggx(vec3 n,vec3 v,vec3 l,float rough,vec3 f0){
      float nl=max(dot(n,l),0.),nv=max(dot(n,v),.001);vec3 h=normalize(v+l);
      float nh=max(dot(n,h),0.),a2=pow(max(.09,rough),4.),d=a2/(3.14159*pow(nh*nh*(a2-1.)+1.,2.)+.00001);
      float k=(rough+1.)*(rough+1.)*.125,vis=nl/(nl*(1.-k)+k)*nv/(nv*(1.-k)+k);
      vec3 f=f0+(vec3(1.)-f0)*pow(1.-max(dot(v,h),0.),5.);
      return min(vec3(.8),f*(d*vis/(4.*nv*max(nl,.001))))*nl;
    }
    float otherTowerDistance(vec3 ray,vec3 center,vec3 extent) {
      if(min(extent.x,extent.z)<=0.)return -1.;
      vec3 d=vec3(dot(ray.xz,boxAxis),ray.y,dot(ray.xz,vec2(-boxAxis.y,boxAxis.x)));
      vec3 offset=world-center;vec3 org=vec3(dot(offset.xz,boxAxis),offset.y,dot(offset.xz,vec2(-boxAxis.y,boxAxis.x)));
      vec3 inv=1./(sign(d+vec3(.0000001))*max(abs(d),vec3(.00001)));
      vec3 l=(-extent-org)*inv,h=(extent-org)*inv,lo=min(l,h),hi=max(l,h);
      float entry=max(lo.x,max(lo.y,lo.z)),exitAt=min(hi.x,min(hi.y,hi.z));
      return exitAt>max(entry,.015)&&entry>.015?entry:-1.;
    }
    vec3 glassEnvironment(vec3 ray,float lod){
      // The analytic sun is evaluated separately by GGX. Probe RGB is premultiplied linear light.
      vec3 env=toLinear(hasSky>.5?texture2D(skyMap,skyUV(ray)).rgb:mix(vec3(.40,.43,.40),vec3(.64,.76,.83),smoothstep(-.43,.37,ray.y)));
      if(useProbe<.5)return env;
      float towerHit=-1.;
      if(owner<1.5)towerHit=owner<.5?otherTowerDistance(ray,boxCenterB,halfB):otherTowerDistance(ray,boxCenterA,halfA);
      float t=towerHit;
      if(ray.y<-.0001){float planeHit=(groundY-world.y)/ray.y;if(planeHit>.015&&(t<0.||planeHit<t))t=planeHit;}
      if(t<=0.)return env;
      vec4 hit=PROBE_SAMPLE(sceneProbe,skyUV(normalize(world+ray*t-probeCenter)),lod);
      return env*(1.-hit.a)+hit.rgb*dot(vec2(.8,.2),irradianceGain);
    }
    // A small roughness cone filters the two scene captures in reflection space.
    vec3 filteredEnvironment(vec3 r,float rough){
      float lod=log2(1.+rough*rough*probeLodScale);vec3 central=glassEnvironment(r,lod);
      if(rough<=(lowQuality>.5?.28:.085))return central;
      vec3 t=normalize(cross(r,abs(r.y)<.95?vec3(0.,1.,0.):vec3(1.,0.,0.)))*rough*rough*.72;
      vec3 b=cross(r,t);
      vec3 side=glassEnvironment(normalize(r+t),lod)+glassEnvironment(normalize(r-t),lod);
      if(lowQuality>.5)return central*.5+side*.25;
      return central*.4+.15*(side+glassEnvironment(normalize(r+b),lod)+glassEnvironment(normalize(r-b),lod));
    }
    void main(){
      vec4 imageColor=vec4(1.0);if(textured>.5){imageColor=texture2D(colorMap,texUV);if(imageColor.a<cutoff)discard;}
      vec3 eye=perspectiveCamera>.5?normalize(eyePosition-world):eyeAxis;
      vec3 n=normalize(normal);if(!gl_FrontFacing)n=-n;
      vec4 detail=vec4(.5,.5,roughness,1.);
      if(useDetail>.5&&mode<.5){detail=texture2D(detailMap,texUV);n=mappedNormal(n,(detail.rg*255.-128.)/127.);}
      float lit=clamp(dot(n,sun),0.,1.);float sh=shadowAt(n);
      if(isFloor>.5){
        float shade=(1.-sh)*.092*sunGain+max(contact(footA),contact(footB))*.085*skyGain;
        vec3 c=(hasSky>.5?skyRadiance(screenRay()):back)-vec3(shade)*vec3(1.03,.99,.91);
        if(grid>.5){float localPx=worldPerPx*(perspectiveCamera>.5?max(.006,dot(eyePosition-world,eyeAxis)/eyeDistance):1.);vec2 cells=abs(fract(world.xz/10.+.5)-.5)*10.;float line=1.-smoothstep(localPx*.20,localPx*1.10,min(cells.x,cells.y));
          vec2 big=abs(fract(world.xz/50.+.5)-.5)*50.;float major=1.-smoothstep(localPx*.28,localPx*1.20,min(big.x,big.y));float fade=1.-smoothstep(.7,2.5,localPx);c-=vec3((.058*line+.037*major)*fade);}
        gl_FragColor=vec4(c,1.);return;
      }
      if(mode>1.5){gl_FragColor=vec4(mix(vec3(.925,.929,.908),vec3(.79,.81,.79),(.35-.25*n.y)*(1.-.18*lit)),1.);return;}
      float hemi=clamp(.5+.5*n.y,0.,1.);float sunlight=hasSky>.5?sunIntensity:1.;
      float soft=max(0.,(.73+.095*hemi)*skyGain+(.225*lit*sunlight*(.48+.52*sh)-.045*(1.-sh))*sunGain);
      float rough=clamp(roughness+(useDetail>.5?detail.b-sourceRough:0.),.045,.99);
      vec3 reflected=reflect(-eye,n);
      vec3 c;
      float alpha=mode<.5?opacity*imageColor.a:1.;
      if(mode>.5){
        vec3 clay=mix(vec3(.82,.81,.775),vec3(.91,.90,.853),hemi*.6+.2);
        c=clay*soft+vec3(.018,.015,.009)*lit*sunGain;
      }else if(material<.5){
        vec3 env=filteredEnvironment(reflected,rough);
        float f0=fresnel0>=0.?fresnel0:mix(.04,.07317073,coatedGlass);
        float fres=f0+(1.-f0)*pow(1.-clamp(abs(dot(n,eye)),0.,1.),5.);
        // Imported optical IOR describes the effective material; legacy glass approximates four interfaces.
        float doublePane=fresnel0>=0.?fres:4.*fres/(1.+3.*fres);
        float reflectedShare=clamp((doublePane+.10*metalness*(1.-doublePane))*(1.-.18*rough),0.,.985)*smoothstep(0.,.06,opacity);
        float bodyShare=(1.-reflectedShare)*opacity,cover=reflectedShare+bodyShare;
        vec3 body=base*vec3(.36,.46,.52)*(.84+.16*hemi)*(.8*skyGain+.2*sunGain);
        if(textured>.5)body*=mix(vec3(1.),imageColor.rgb,.18);
        vec3 energy=(env*reflectedShare+toLinear(body)*bodyShare)/max(cover,.00001);
        c=toDisplay(energy+ggx(n,eye,sun,rough,vec3(f0))*.36*sh*sunlight*irradianceGain.y*sunColor);
        alpha=cover*imageColor.a;
      }else{
        vec3 pigment=toLinear(base)*toLinear(imageColor.rgb);
        float facing=clamp(abs(dot(n,eye)),0.,1.);
        float spec=specularLevel*detail.a;vec3 spec0=mix(vec3((fresnel0<0.?.04:fresnel0)*spec),pigment,metalness);
        // Rough surfaces retain broad sky illumination, smooth metal resolves local geometry.
        vec3 up=normalize(vec3(n.x,.55+max(n.y,0.),n.z));
        vec3 ambient=vec3(.36+.20*hemi)*irradianceGain.x;
        if(hasSky>.5)ambient=(vec3(.15+.06*hemi)*irradianceGain.x+.60*toLinear(texture2D(skyMap,skyUV(up)).rgb))*(.83+.17*hemi);
        vec3 direct=sunColor*(.83*lit*sh*sunlight*irradianceGain.y);
        // The bake measures first-hit visibility; allow residual indirect light from surrounding surfaces.
        float indirectVisibility=mix(.45,1.,ambientVisibility);
        vec3 energy=pigment*(1.-metalness)*(vec3(1.)-spec0)*(ambient*indirectVisibility+direct);
        vec3 reflectance=spec0+(max(vec3((1.-rough)*mix(spec,1.,metalness)),spec0)-spec0)*pow(1.-facing,5.);
        vec3 env=metalness>.1?filteredEnvironment(reflected,rough):glassEnvironment(normalize(mix(reflected,up,rough*rough*.58)),0.);
        energy+=env*reflectance+ggx(n,eye,sun,rough,spec0)*sh*sunlight*irradianceGain.y*sunColor;
        c=toDisplay(energy);
      }
      float rim=pow(1.-abs(dot(eye,n)),2.7);
      if(chosen>.5)c=mix(c,ink,.12+.18*rim);
      if(hasSky>.5&&mode>.5)c*=mix(vec3(1.),sunColor,.22*lit*sunlight*sunGain);
      gl_FragColor=vec4(clamp(c,0.,1.),alpha);
    }
  `;
  const solidVert = `precision highp float;attribute vec3 pos;attribute vec2 uv;uniform mat4 vp;varying vec2 texUV;void main(){texUV=uv;gl_Position=vp*vec4(pos,1.);}`;
  const depthFrag = `precision highp float;varying vec2 texUV;uniform sampler2D colorMap;uniform float cutoff;
    void main(){if(cutoff>0.&&texture2D(colorMap,texUV).a<cutoff)discard;vec2 enc=fract(vec2(1.,255.)*min(gl_FragCoord.z,.99999));enc.x-=enc.y/255.;gl_FragColor=vec4(enc,0.,1.);}`;
  const lineFrag = `precision mediump float;uniform vec4 lineColor;void main(){gl_FragColor=lineColor;}`;

  function stage(type,source) {
    const sh=gl.createShader(type);gl.shaderSource(sh,source);gl.compileShader(sh);
    if(!gl.getShaderParameter(sh,gl.COMPILE_STATUS)){const reason=gl.getShaderInfoLog(sh);gl.deleteShader(sh);throw new Error(reason);}
    return sh;
  }
  function program(vs,fs) {
    if(!webgl2&&!gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER,gl.HIGH_FLOAT)?.precision){
      fs=fs.replace("precision highp float;","precision mediump float;");vs=vs.replace("precision highp float;","precision mediump float;");
    }
    if(webgl2) {
      vs="#version 300 es\n"+vs.replace(/\battribute\b/g,"in").replace(/\bvarying\b/g,"out");
      fs="#version 300 es\n"+fs.replace(/\bvarying\b/g,"in").replace(/\btexture2D\b/g,"texture").replace("void main()", "out vec4 fragment; void main()").replace(/gl_FragColor/g,"fragment");
    }
    const v=stage(gl.VERTEX_SHADER,vs), f=stage(gl.FRAGMENT_SHADER,fs), pr=gl.createProgram();
    gl.attachShader(pr,v);gl.attachShader(pr,f);gl.linkProgram(pr);gl.deleteShader(v);gl.deleteShader(f);
    if(!gl.getProgramParameter(pr,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(pr));
    const a={},u={};
    for(let i=0;i<gl.getProgramParameter(pr,gl.ACTIVE_ATTRIBUTES);i++){const name=gl.getActiveAttrib(pr,i).name;a[name]=gl.getAttribLocation(pr,name);}
    for(let i=0;i<gl.getProgramParameter(pr,gl.ACTIVE_UNIFORMS);i++){const name=gl.getActiveUniform(pr,i).name;u[name]=gl.getUniformLocation(pr,name);}
    return {pr,a,u};
  }
  function buffer(data,type=gl.ARRAY_BUFFER){
    const b=gl.createBuffer();gl.bindBuffer(type,b);gl.bufferData(type,data,gl.STATIC_DRAW);return b;
  }
  function attribute(index,source,size,constant=[0,0,0],type=gl.FLOAT){
    if(index==null||index<0)return;
    if(source){gl.bindBuffer(gl.ARRAY_BUFFER,source);gl.enableVertexAttribArray(index);gl.vertexAttribPointer(index,size,type,type===gl.UNSIGNED_BYTE,0,0);}
    else{gl.disableVertexAttribArray(index);if(size===1)gl.vertexAttrib1f(index,constant[0]);else if(size===2)gl.vertexAttrib2f(index,constant[0],constant[1]);else gl.vertexAttrib3f(index,...constant);}
  }
  function typedIndices(indices,positions){
    if(!indices?.length)return null;
    if(hasUint)return {buf:buffer(indices,gl.ELEMENT_ARRAY_BUFFER),type:gl.UNSIGNED_INT,count:indices.length};
    let max=0;for(const id of indices)if(id>max)max=id;
    if(max<=65535)return {buf:buffer(new Uint16Array(indices),gl.ELEMENT_ARRAY_BUFFER),type:gl.UNSIGNED_SHORT,count:indices.length};
    return {indices,count:indices.length};
  }
  function expanded(values,indices,step) {
    if(!values)return null;const out=new values.constructor(indices.length*step);
    for(let i=0;i<indices.length;i++)for(let j=0;j<step;j++)out[i*step+j]=values[indices[i]*step+j];
    return buffer(out);
  }
  function upload(mesh) {
    const draw=typedIndices(mesh.indices,mesh.positions),line=typedIndices(mesh.edges,mesh.positions);
    const v={pos:buffer(mesh.positions),norm:mesh.normals?buffer(mesh.normals):null,uv:mesh.uvs?buffer(mesh.uvs):null,ao:mesh.ao?buffer(mesh.ao):null};
    for(const [item,onlyPos] of [[draw,false],[line,true]])if(item?.indices){
      item.pos=expanded(mesh.positions,item.indices,3);if(!onlyPos){item.norm=expanded(mesh.normals,item.indices,3);item.uv=expanded(mesh.uvs,item.indices,2);item.ao=expanded(mesh.ao,item.indices,1);}
      delete item.indices;
    }
    return {v,draw,line,src:mesh};
  }
  function issue(mesh,pg,lines=false){
    const op=lines?gl.LINES:gl.TRIANGLES,it=lines?mesh.line:mesh.draw;if(!it)return;
    const src=it.pos?it:mesh.v;
    attribute(pg.a.pos,src.pos,3);attribute(pg.a.norm,src.norm,3,[0,1,0]);attribute(pg.a.uv,src.uv,2);attribute(pg.a.visibility,src.ao,1,[1],gl.UNSIGNED_BYTE);
    if(it.buf){gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,it.buf);gl.drawElements(op,it.count,it.type,0);}
    else gl.drawArrays(op,0,it.count);
  }
  // Surface maps hold linear data. Pack them once into RG normal, B roughness,
  // A specular level. Raw, bottom-up bytes avoid browser alpha premultiplication.
  async function loadSurfaceMap(mat,limit) {
    const keys=["normalMap","roughnessMap","reflectionMap"];
    if(!keys.some(key=>mat[key]))return null;
    const images=await Promise.all(keys.map(async key=>{
      if(!mat[key])return null;
      const image=new Image();image.src=mat[key];await image.decode();return image;
    }));
    const extent=images.find(Boolean),scale=Math.min(1,limit/Math.max(extent.width,extent.height));
    const size=n=>Math.min(limit,2**Math.round(Math.log2(Math.max(1,n*scale))));
    const width=size(extent.width),height=size(extent.height);
    const staging=document.createElement("canvas");staging.width=width;staging.height=height;
    const ctx=staging.getContext("2d",{willReadFrequently:true});
    const channels=images.map(image=>{
      if(!image)return null;
      ctx.drawImage(image,0,0,width,height);return ctx.getImageData(0,0,width,height).data;
    });
    const [normal,rough,spec]=channels,data=new Uint8Array(4*width*height);
    const defaultRough=Math.round(mat.sourceRoughness*255);
    for(let y=0;y<height;y++)for(let x=0;x<width;x++){
      const src=(y*width+x)*4,dst=((height-1-y)*width+x)*4;
      data[dst]=normal?normal[src]:128;data[dst+1]=normal?normal[src+1]:128;
      data[dst+2]=rough?rough[src]:defaultRough;data[dst+3]=spec?spec[src]:255;
    }
    return {width,height,data};
  }
  async function uploadSurfaceGL(mat,texture,revision) {
    const packed=await loadSurfaceMap(mat,Math.min(qualityCaps[state.qualityEffective].texture,gl.getParameter(gl.MAX_TEXTURE_SIZE)));
    if(!packed||lost||revision!==generation||mat.tex!==texture)return;
    const detail=gl.createTexture();gl.activeTexture(gl.TEXTURE4);gl.bindTexture(gl.TEXTURE_2D,detail);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,packed.width,packed.height,0,gl.RGBA,gl.UNSIGNED_BYTE,packed.data);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.generateMipmap(gl.TEXTURE_2D);mat.surfaceTexture=detail;requestRender();
  }
  function makeTexture(material) {
    const tex=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,tex);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([255,255,255,255]));
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);material.tex=tex;material.loaded=false;
    material.surfaceTexture=null;
    if(material.normalMap||material.roughnessMap||material.reflectionMap){
      uploadSurfaceGL(material,tex,generation).catch(error=>console.warn("ProVision surface map",material.name,error.message));
    }
    if(!material.texture)return;
    const img=new Image(),revision=generation;img.onload=()=>{
      if(lost||revision!==generation||material.tex!==tex)return;
      material.textureAlpha=textureAlphaMode(material,img);
      const max=Math.min(qualityCaps[state.qualityEffective].texture,gl.getParameter(gl.MAX_TEXTURE_SIZE));let imgSource=img;
      const power=n=>Math.min(max,2**Math.round(Math.log2(Math.max(1,n))));
      const w=power(img.naturalWidth),h=power(img.naturalHeight);
      if(w!==img.naturalWidth||h!==img.naturalHeight){imgSource=document.createElement("canvas");imgSource.width=w;imgSource.height=h;imgSource.getContext("2d").drawImage(img,0,0,w,h);}
      gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,tex);gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,true);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,imgSource);gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.REPEAT);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
      gl.generateMipmap(gl.TEXTURE_2D);material.loaded=true;shadowDirty=true;requestRender();
    };img.src=material.texture;
  }
  function makeShadow() {
    const max=gl.getParameter(gl.MAX_TEXTURE_SIZE),size=Math.min(max,qualityCaps[state.qualityEffective].shadow);
    const fb=gl.createFramebuffer(),tex=gl.createTexture(),dep=gl.createRenderbuffer();
    gl.bindTexture(gl.TEXTURE_2D,tex);gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,size,size,0,gl.RGBA,gl.UNSIGNED_BYTE,null);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER,fb);gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,tex,0);
    gl.bindRenderbuffer(gl.RENDERBUFFER,dep);gl.renderbufferStorage(gl.RENDERBUFFER,gl.DEPTH_COMPONENT16,size,size);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.RENDERBUFFER,dep);
    const ok=gl.checkFramebufferStatus(gl.FRAMEBUFFER)===gl.FRAMEBUFFER_COMPLETE;gl.bindFramebuffer(gl.FRAMEBUFFER,null);
    makeLightMatrix();
    return {fb,tex,dep,size,ok:ok&&size>1};
  }
  function makeLightMatrix(){
    const sun=unit(sunDir);sunDir=sun;const theta=Math.atan2(sun[0],sun[2]),phi=Math.asin(sun[1]);
    // Extend the receiving ground to include the whole projected tower shadow.
    const shadowVolume=blankBounds();for(const a of corners(baseBounds)){
      expand(shadowVolume,a);const travel=Math.min(sceneScale*5,(a[1]-floorY)/Math.max(sun[1],.001));expand(shadowVolume,sub(a,mul(sun,travel)));
    }
    const st=center(shadowVolume),ax=basis(theta,phi);let sp=1,depth=sceneScale*2.5;
    for(const a of corners(shadowVolume)){const d=sub(a,st);sp=Math.max(sp,Math.abs(dot(d,ax.up)),Math.abs(dot(d,ax.right)));depth=Math.max(depth,Math.abs(dot(d,ax.view))*1.04);}
    lightMatrix=orthoFrame(st,theta,phi,sp*1.04,1,depth).m;
  }
  let reflections=null,probeTextures={};
  const probeLinear=Float32Array.from({length:256},(_,byte)=>{
    const c=byte/255;return c<=.04045?c/12.92:((c+.055)/1.055)**2.4;
  });
  function linearProbePixels(source){
    const data=source.slice();
    for(let i=0;i<data.length;i+=4){
      const alpha=data[i+3];
      for(let k=0;k<3;k++)data[i+k]=Math.round(alpha*probeLinear[data[i+k]]);
    }
    return data;
  }
  function panoramaTexture(image,premultiply=false){
    const texture=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,texture);
    const source=image?.pixels||new Uint8Array(4);
    const pixels=premultiply?linearProbePixels(source):source;
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,image?.width||1,image?.height||1,0,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
    const pot=image&&!(image.width&(image.width-1))&&!(image.height&(image.height-1));
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,pot?gl.REPEAT:gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    const mipmapped=premultiply&&(webgl2||pot);
    if(mipmapped)gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,mipmapped?gl.LINEAR_MIPMAP_LINEAR:gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    return texture;
  }
  function updateSkyTexture(){
    const version=daylight?.version??null;
    if(skyVersion===version&&skyTexture)return;
    gl.activeTexture(gl.TEXTURE2);
    if(daylight&&skyTexture&&skyWidth===daylight.width&&skyHeight===daylight.height){
      gl.bindTexture(gl.TEXTURE_2D,skyTexture);
      gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,skyWidth,skyHeight,gl.RGBA,gl.UNSIGNED_BYTE,daylight.pixels);
    }else{
      if(skyTexture)gl.deleteTexture(skyTexture);
      skyTexture=panoramaTexture(daylight);skyWidth=daylight?.width??1;skyHeight=daylight?.height??1;
    }
    skyVersion=version;
  }
  function skyUniforms(pg){
    const u=pg.u,tan=frame.tan;
    gl.activeTexture(gl.TEXTURE2);gl.bindTexture(gl.TEXTURE_2D,skyTexture);gl.uniform1i(u.skyMap,2);
    if(u.hasSky)gl.uniform1f(u.hasSky,daylight?1:0);
    gl.uniform3fv(u.skyForward,sub(mul(frame.view,-1),mul(frame.up,frame.lens*tan)));
    gl.uniform3fv(u.skyRight,mul(frame.right,tan*frame.aspect));gl.uniform3fv(u.skyUp,mul(frame.up,tan));
    gl.uniform2f(u.inverseViewport,1/canvas.width,1/canvas.height);
    gl.uniform3fv(u.sun,sunDir);gl.uniform3fv(u.sunColor,daylight?.sunColor||[1,1,1]);
    gl.uniform1f(u.sunIntensity,daylight?.intensity??1);
    if(u.skyGain)gl.uniform1f(u.skyGain,daylight?skySettings.skyBrightness**(1/2.2):1);
    gl.uniform1f(u.sunGain,daylight?skySettings.sunBrightness**(1/2.2):1);
    gl.uniform1f(u.solarAA,clamp(1.6*tan/canvas.height,.00002,.016));
  }
  function drawSky(){
    const pg=programs.sky;gl.useProgram(pg.pr);skyUniforms(pg);
    gl.disable(gl.DEPTH_TEST);gl.depthMask(false);attribute(pg.a.pos,skyTriangle,2);
    gl.drawArrays(gl.TRIANGLES,0,3);gl.depthMask(true);gl.enable(gl.DEPTH_TEST);
  }
  function bindMaterial(pg,mat){
    gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,mat.tex);gl.uniform1i(pg.u.colorMap,1);
    gl.uniform1f(pg.u.cutoff,mat.loaded?(mat.textureAlpha==="mask"?.31:mat.textureAlpha==="blend"?.01:0):0);
  }
  function depthPass() {
    if(!shadow.ok)return;const pg=programs.depth;
    gl.bindFramebuffer(gl.FRAMEBUFFER,shadow.fb);gl.viewport(0,0,shadow.size,shadow.size);gl.clearColor(1,1,1,1);
    gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);gl.useProgram(pg.pr);gl.uniformMatrix4fv(pg.u.vp,false,lightMatrix);
    gl.disable(gl.BLEND);gl.enable(gl.DEPTH_TEST);gl.depthMask(true);gl.disable(gl.CULL_FACE);
    for(const part of gpu){const mat=materials[part.src.mat];if(mat.opacity<=.025)continue;bindMaterial(pg,mat);issue(part,pg);}
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);
  }
  function floorGroup(id) {
    const b=bounds.get(id);if(!valid(b))return [1e8,1e8,1];const c=center(b),d=dimensions(b);return [c[0],c[2],Math.max(d[0],d[2])*.85];
  }
  function setupGPU(){
    generation++;
    const derivatives=webgl2?"#define SURFACE_DERIVATIVES 1\n":gl.getExtension("OES_standard_derivatives")?"#extension GL_OES_standard_derivatives : enable\n#define SURFACE_DERIVATIVES 1\n":"";
    const lod=webgl2?"#define PROBE_SAMPLE(s,uv,level) textureLod(s,uv,level)\n":gl.getExtension("EXT_shader_texture_lod")?"#extension GL_EXT_shader_texture_lod : enable\n#define PROBE_SAMPLE(s,uv,level) texture2DLodEXT(s,uv,level)\n":"#define PROBE_SAMPLE(s,uv,level) texture2D(s,uv)\n";
    programs={main:program(previewVert,lod+derivatives+previewFrag),depth:program(solidVert,depthFrag),line:program(solidVert,lineFrag),sky:program(skyVert,skyFrag)};
    skyTriangle=buffer(new Float32Array([-1,-1,3,-1,-1,3]));skyTexture=null;skyVersion=null;
    gl.activeTexture(gl.TEXTURE3);probeTextures={none:panoramaTexture(null)};
    if(reflections)for(const key of ["tall","short"])probeTextures[key]=panoramaTexture(reflections[key],true);
    gl.activeTexture(gl.TEXTURE0);
    hasUint=webgl2||!!gl.getExtension("OES_element_index_uint");
    for(const mat of materials)makeTexture(mat);
    gpu.length=0;for(const mesh of meshes)gpu.push(upload(mesh));
    floorMesh=upload(floorGeometry());
    shadow=makeShadow();shadowDirty=true;strokeBuffers=[];areaBuffers=[];syncStrokes();syncAreas();gl.depthFunc(gl.LEQUAL);
  }
  function floorGeometry(){
    const big=sceneScale*24,y=floorY,[gx,,gz]=center(baseBounds);
    return {positions:new Float32Array([gx-big,y,gz-big,gx-big,y,gz+big,gx+big,y,gz+big,gx+big,y,gz-big]),normals:new Float32Array([0,1,0,0,1,0,0,1,0,0,1,0]),indices:new Uint32Array([0,1,2,0,2,3])};
  }
  function draw(now){
    queued=0;if(lost||(!gl&&!modern)||!state.ready)return;
    if(animation){
      const a=animation,t=a.time?clamp((now-a.start)/a.time,0,1):1,k=t*t*(3-2*t);
      cam={theta:a.from.theta+(a.to.theta-a.from.theta)*k,phi:a.from.phi+(a.to.phi-a.from.phi)*k,
        span:Math.exp((1-k)*Math.log(a.from.span)+k*Math.log(a.to.span)),target:a.from.target.map((v,i)=>v+(a.to.target[i]-v)*k)};
      if(t>=1)animation=null;
    }
    refreshFrame();refreshDaylight();
    if(modern){
      try{modern.draw({frame,canvas,state,light:lightMatrix,footA:floorGroup("tall"),footB:floorGroup("short"),boxes:towerBoxes,axis:towerAxis,sun:sunDir,sky:daylight,reflections,floorY,
        skyBrightness:daylight?skySettings.skyBrightness:1,sunBrightness:daylight?skySettings.sunBrightness:1,
        height:dimensions(baseBounds)[1],minY:baseBounds.min[1],background:BACK,worldPx:2*cam.span/layoutHeight,updateShadow:shadowDirty,
        distance:m=>dot(center(m.bounds||bounds.get(m.group)),frame.view),marks:[...areaBuffers,...strokeBuffers]});}
      catch(error){recoverWebGPU(error.message);return;}
      shadowDirty=false;emit("change");announceCamera();if(animation)requestRender();return;
    }
    if(shadowDirty){depthPass();shadowDirty=false;}
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);gl.viewport(0,0,canvas.width,canvas.height);gl.clearColor(...BACK,1);
    gl.depthMask(true);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);gl.enable(gl.DEPTH_TEST);gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);updateSkyTexture();if(daylight)drawSky();
    const pg=programs.main;gl.useProgram(pg.pr);skyUniforms(pg);
    gl.uniform2f(pg.u.irradianceGain,daylight?skySettings.skyBrightness:1,daylight?skySettings.sunBrightness:1);
    gl.uniform1f(pg.u.lowQuality,state.qualityEffective==="low"?1:0);
    gl.uniform1f(pg.u.groundY,reflections?.groundY??floorY);gl.activeTexture(gl.TEXTURE3);gl.bindTexture(gl.TEXTURE_2D,probeTextures.none);gl.uniform1i(pg.u.sceneProbe,3);
    gl.uniform1f(pg.u.scaleY,dimensions(baseBounds)[1]);gl.uniform1f(pg.u.baseY,baseBounds.min[1]);
    gl.uniformMatrix4fv(pg.u.vp,false,frame.m);gl.uniformMatrix4fv(pg.u.lightVP,false,lightMatrix);
    gl.uniform3fv(pg.u.eyeAxis,frame.view);gl.uniform3fv(pg.u.eyePosition,frame.eye||cam.target);gl.uniform1f(pg.u.perspectiveCamera,frame.perspective?1:0);gl.uniform1f(pg.u.eyeDistance,frame.distance||1);gl.uniform3fv(pg.u.sun,sunDir);gl.uniform3fv(pg.u.back,BACK);gl.uniform3fv(pg.u.ink,tint);
    gl.uniform3fv(pg.u.footA,floorGroup("tall"));gl.uniform3fv(pg.u.footB,floorGroup("short"));
    gl.uniform2fv(pg.u.boxAxis,towerAxis);
    gl.uniform3fv(pg.u.boxCenterA,towerBoxes[0].center);gl.uniform3fv(pg.u.halfA,towerBoxes[0].half);
    gl.uniform3fv(pg.u.boxCenterB,towerBoxes[1].center);gl.uniform3fv(pg.u.halfB,towerBoxes[1].half);
    gl.uniform1f(pg.u.worldPerPx,2*cam.span/layoutHeight);gl.uniform1f(pg.u.grid,state.grid?1:0);
    gl.uniform1f(pg.u.texel,1/shadow.size);gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,shadow.tex);
    gl.uniform1i(pg.u.shadowMap,0);gl.uniform1f(pg.u.shadowReady,shadow.ok?1:0);
    gl.uniform1f(pg.u.mode,state.mode==="model"?0:state.mode==="clay"?1:2);
    gl.activeTexture(gl.TEXTURE4);gl.bindTexture(gl.TEXTURE_2D,probeTextures.none);gl.uniform1i(pg.u.detailMap,4);
    gl.uniform1f(pg.u.useDetail,0);gl.uniform1f(pg.u.isFloor,1);gl.uniform1f(pg.u.textured,0);gl.uniform1f(pg.u.cutoff,0);gl.uniform1f(pg.u.chosen,0);
    if(cam.phi>-.03)issue(floorMesh,pg);
    gl.uniform1f(pg.u.isFloor,0);
    const translucent=state.mode==="model"?gpu.filter(part=>{const mat=materials[part.src.mat];return mat.opacity<.995||mat.textureAlpha==="blend";}):[];
    const translucentSet=new Set(translucent);
    const visibleParts=translucent.length?[...gpu.filter(part=>!translucentSet.has(part)),...translucent.sort((a,b)=>dot(sub(center(a.src.bounds),center(b.src.bounds)),frame.view))]:gpu;
    for(const part of visibleParts){
      const mat=materials[part.src.mat];if(translucentSet.has(part)){gl.enable(gl.BLEND);gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);gl.depthMask(false);}
      bindMaterial(pg,mat);
      gl.uniform1f(pg.u.roughness,mat.roughness);gl.uniform1f(pg.u.metalness,mat.metalness);gl.uniform1f(pg.u.opacity,mat.opacity);
      const detail=part.src.uvs&&mat.surfaceTexture;
      gl.activeTexture(gl.TEXTURE4);gl.bindTexture(gl.TEXTURE_2D,detail||probeTextures.none);
      gl.uniform1f(pg.u.useDetail,detail?1:0);gl.uniform1f(pg.u.sourceRough,mat.sourceRoughness);gl.uniform1f(pg.u.fresnel0,mat.fresnel0);gl.uniform1f(pg.u.specularLevel,mat.specularLevel);
      gl.uniform1f(pg.u.owner,part.src.group==="tall"?0:part.src.group==="short"?1:2);
      const probe=(mat.roleName==="glass"||mat.metalness>.1)&&reflections?.[part.src.group];
      gl.activeTexture(gl.TEXTURE3);gl.bindTexture(gl.TEXTURE_2D,probe?probeTextures[part.src.group]:probeTextures.none);
      gl.uniform1f(pg.u.probeLodScale,probe?probe.width*.125:0);gl.uniform1f(pg.u.useProbe,probe?1:0);gl.uniform3fv(pg.u.probeCenter,probe?probe.center:[0,0,0]);
      gl.uniform1f(pg.u.material,ROLES[mat.roleName]);gl.uniform3fv(pg.u.base,mat.color);
      gl.uniform1f(pg.u.coatedGlass,mat.architecturalCoating?1:0);
      gl.uniform1f(pg.u.textured,mat.loaded&&part.src.uvs?1:0);gl.uniform1f(pg.u.chosen,part.src.group===state.selected?1:0);
      if(translucentSet.has(part)&&mat.roleName==="glass"&&state.qualityEffective!=="low"){
        // An FBX part can contain both sides of a tower. Composite the far panes first.
        gl.enable(gl.CULL_FACE);gl.cullFace(gl.FRONT);issue(part,pg);
        gl.cullFace(gl.BACK);issue(part,pg);gl.disable(gl.CULL_FACE);
      }else issue(part,pg);
    }
    const lp=programs.line;gl.useProgram(lp.pr);gl.uniformMatrix4fv(lp.u.vp,false,frame.m);
    gl.enable(gl.BLEND);gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);gl.depthMask(false);
    if(state.mode==="wire"||state.selected){
      for(const part of gpu){
        const selected=part.src.group===state.selected;if(state.mode!=="wire"&&!selected)continue;
        const foliage=materials[part.src.mat].roleName==="foliage";
        if(foliage&&state.mode==="wire"&&!selected)continue;
        gl.uniform4fv(lp.u.lineColor,selected?[.67,.295,.19,.70]:[.19,.235,.235,.63]);issue(part,lp,true);
      }
    }
    renderMarkup(lp);gl.depthMask(true);gl.disable(gl.BLEND);
    emit("change");announceCamera();if(animation)requestRender();
  }

  let areaData=[],areaBuffers=[];
  function measurementGeometry(item) {
    const out=[],radius=Math.max(.008,Number(item.width)*.5||.15);
    for(const path of item.paths||[]){
      let previous=null;
      for(const sample of path){
        const pt=sample?.point;if(!pt||pt.length!==3)continue;
        const n=sample.normal&&Math.hypot(...sample.normal)>.05?unit(sample.normal):[0,1,0];
        const point=add(pt,mul(n,.055));
        if(previous){
          const dir=unit(sub(point,previous)),v=unit(cross(dir,Math.abs(dir[1])<.85?[0,1,0]:[1,0,0])),w=cross(dir,v);
          for(let j=0;j<8;j++){
            const ring=i=>add(mul(v,radius*Math.cos(TAU*i/8)),mul(w,radius*Math.sin(TAU*i/8)));
            const d0=ring(j),d1=ring(j+1),a=add(previous,d0),b=add(previous,d1),c=add(point,d1),d=add(point,d0);
            out.push(...a,...b,...c,...a,...c,...d);
          }
        }
        // An octahedral end marker is visible in profile and at a free-space endpoint.
        const rr=radius*1.42,A=[rr,0,0],B=[0,rr,0],C=[0,0,rr];
        for(const i of [-1,1])for(const j of [-1,1])for(const k of [-1,1])out.push(...add(point,mul(A,i)),...add(point,mul(B,j)),...add(point,mul(C,k)));
        previous=point;
      }
    }
    return new Float32Array(out);
  }
  function strokeSignature(item){
    const paths=item.paths||[],last=paths[paths.length-1]||[],v=last[last.length-1]?.point;
    return [item.width,item.color,item.measurement,paths.length,paths.reduce((n,p)=>n+p.length,0),...(v||[])].join("/");
  }
  function syncStrokes(){
    const previous=new Map(strokeBuffers.map(row=>[row.key,row])),next=[];
    for(let i=0;i<strokeData.length;i++){
      const item=strokeData[i],key=item.id??i,signature=strokeSignature(item),cached=previous.get(key);
      if(cached&&cached.signature===signature&&cached.source===item){next.push(cached);previous.delete(key);continue;}
      const data=item.measurement||item.type==="distance"||item.type==="area"?measurementGeometry(item):window.RamenkiSurface?.strokeGeometry(item);
      if(!data?.length)continue;
      const color=parseHex(item.color);
      next.push({key,signature,source:item,buf:modern?modern.createMarkup(data,color,1):buffer(data),count:data.length/3,color,opacity:1});
    }
    for(const old of previous.values())deleteMarkup(old.buf);strokeBuffers=next;
  }
  function deleteMarkup(buf){if(modern)modern.deleteMarkup(buf);else gl.deleteBuffer(buf);}
  function areaTriangles(area){
    const pts=(area.points||[]).map(p=>p?.point||p).filter(p=>p?.length===3&&p.every(Number.isFinite));
    if(pts.length>2&&Math.hypot(...sub(pts[0],pts[pts.length-1]))<1e-5)pts.pop();
    if(pts.length<3)return null;
    let normal=[0,0,0];for(let i=0;i<pts.length;i++)normal=add(normal,cross(pts[i],pts[(i+1)%pts.length]));
    if(Math.hypot(...normal)<1e-7)return null;normal=unit(normal);
    const drop=normal.map(Math.abs).indexOf(Math.max(...normal.map(Math.abs))),axes=[0,1,2].filter(x=>x!==drop);
    const q=pts.map(p=>[p[axes[0]],p[axes[1]]]),cross2=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
    let orientation=0;for(let i=0;i<q.length;i++){const a=q[i],b=q[(i+1)%q.length];orientation+=a[0]*b[1]-a[1]*b[0];}
    const sign=Math.sign(orientation),ids=q.map((_,i)=>i),out=[];
    if(!sign)return null;
    while(ids.length>2){
      let found=false;
      for(let i=0;i<ids.length;i++){
        const a=ids[(i+ids.length-1)%ids.length],b=ids[i],c=ids[(i+1)%ids.length];
        if(cross2(q[a],q[b],q[c])*sign<1e-9)continue;
        if(ids.some(j=>j!==a&&j!==b&&j!==c&&cross2(q[a],q[b],q[j])*sign>=-1e-8&&cross2(q[b],q[c],q[j])*sign>=-1e-8&&cross2(q[c],q[a],q[j])*sign>=-1e-8))continue;
        out.push(...pts[a],...pts[b],...pts[c]);ids.splice(i,1);found=true;break;
      }
      if(!found)return null;
    }
    return new Float32Array(out);
  }
  function setAreas(items){areaData=Array.isArray(items)?items:[];if((gl||modern)&&!lost)syncAreas();requestRender();}
  function syncAreas(){
    for(const row of areaBuffers)deleteMarkup(row.buf);areaBuffers=[];
    for(const item of areaData){const arr=areaTriangles(item);if(!arr?.length)continue;const color=parseHex(item.color),opacity=clamp(item.opacity??.21,.02,.85);
      areaBuffers.push({buf:modern?modern.createMarkup(arr,color,opacity):buffer(arr),count:arr.length/3,color,opacity});}
  }
  function renderMarkup(pg){
    gl.enable(gl.POLYGON_OFFSET_FILL);gl.polygonOffset(-1.0,-2.0);
    for(const row of [...areaBuffers,...strokeBuffers]){
      attribute(pg.a.pos,row.buf,3);attribute(pg.a.uv,null,2);gl.uniform4fv(pg.u.lineColor,[...row.color,row.opacity]);gl.drawArrays(gl.TRIANGLES,0,row.count);
    }
    gl.disable(gl.POLYGON_OFFSET_FILL);
  }
  function local(ev){const r=canvas.getBoundingClientRect();return [ev.clientX-r.left,ev.clientY-r.top];}
  function markedTool(){return ["draw","erase","measure","area","comment"].includes(state.tool);}
  function pan(dx,dy){
    const speed=2*cam.span/layoutHeight;
    cam.target=add(cam.target,add(mul(frame.right,-dx*speed),mul(frame.up,dy*speed)));
  }
  function pick(x,y){
    if(surface){const hit=hitTest(x,y);return hit?.group||null;}
    return null;
  }
  function input() {
    canvas.style.touchAction="none";
    canvas.addEventListener("contextmenu",ev=>ev.preventDefault());
    canvas.addEventListener("wheel",ev=>{
      if(state.tool==="draw")return;
      if(!cam||!cameraControl)return;ev.preventDefault();animation=null;
      const [x,y]=local(ev),multip=ev.deltaMode===1?16:ev.deltaMode===2?layoutHeight:1,dy=clamp(ev.deltaY*multip,-300,300);
      let anchored=null;
      if(frame.perspective){
        anchored=hitTest(x,y)?.point;
        if(!anchored){const ray=rayAt(x,y);anchored=add(ray.origin,mul(ray.direction,frame.distance/Math.max(.00001,-dot(ray.direction,frame.view))));}
      }
      const old=cam.span;zoomBy(Math.exp(-dy*.00165));
      if(anchored){
        const screen=project(anchored),step=worldSizeForPixels(anchored,1);
        cam.target=add(cam.target,add(mul(frame.right,(screen.x-x)*step),mul(frame.up,(y-screen.y)*step)));
      }else{
        const delta=old-cam.span;cam.target=add(cam.target,add(mul(frame.right,(2*x/layoutWidth-1)*frame.aspect*delta),mul(frame.up,(1-2*y/layoutHeight-state.shift)*delta)));
      }
      refreshFrame();requestRender();
    },{passive:false});
    canvas.addEventListener("pointerdown",ev=>{
      if(!cam||!cameraControl||(![0,1,2].includes(ev.button)&&ev.pointerType!=="touch"))return;
      const xy=local(ev),reserved=markedTool()&&ev.button===0&&ev.pointerType!=="touch";
      if(reserved)return;
      pointerPositions.set(ev.pointerId,{x:xy[0],y:xy[1],type:ev.pointerType});
      if(markedTool()&&ev.pointerType==="touch"&&pointerPositions.size===1){gesture={kind:"reserved"};return;}
      animation=null;dragDistance=0;
      if(pointerPositions.size>=2){
        const [a,b]=[...pointerPositions.values()];gesture={kind:"pinch",cx:(a.x+b.x)/2,cy:(a.y+b.y)/2,dist:Math.hypot(a.x-b.x,a.y-b.y)};
      }else gesture={kind:(ev.button!==0||ev.shiftKey||state.tool==="pan")?"pan":"orbit",xy,start:xy,canPick:ev.button===0&&!ev.shiftKey};
      try{canvas.setPointerCapture(ev.pointerId);}catch{}
      canvas.classList.add("is-dragging");if(ev.pointerType!=="touch")ev.preventDefault();
    });
    canvas.addEventListener("pointermove",ev=>{
      if(!gesture||!pointerPositions.has(ev.pointerId))return;const [x,y]=local(ev);pointerPositions.set(ev.pointerId,{x,y,type:ev.pointerType});
      if(gesture.kind==="reserved")return;
      if(gesture.kind==="pinch"&&pointerPositions.size>=2){
        const [a,b]=[...pointerPositions.values()],cx=(a.x+b.x)/2,cy=(a.y+b.y)/2,dist=Math.max(3,Math.hypot(a.x-b.x,a.y-b.y));
        pan(cx-gesture.cx,cy-gesture.cy);zoomBy(dist/Math.max(3,gesture.dist));gesture={kind:"pinch",cx,cy,dist};dragDistance=10;
      }else if(gesture.xy){
        const dx=x-gesture.xy[0],dy=y-gesture.xy[1];dragDistance+=Math.hypot(dx,dy);gesture.xy=[x,y];
        if(gesture.kind==="pan")pan(dx,dy);
        else{cam.theta-=dx*.006;cam.phi=clamp(cam.phi+dy*.0055,.014,Math.PI/2-.0005);}
        if(dragDistance>3)state.preset="custom";
      }
      refreshFrame();requestRender();
    });
    function end(ev,cancel){
      if(!pointerPositions.has(ev.pointerId))return;
      pointerPositions.delete(ev.pointerId);
      if(!cancel&&gesture?.canPick&&state.tool!=="material-picker"&&!markedTool()&&dragDistance<5){
        const [x,y]=local(ev);setSelection(pick(x,y));
      }
      if(pointerPositions.size&&gesture?.kind==="pinch"){
        const a=[...pointerPositions.values()][0];gesture=markedTool()?{kind:"reserved"}:{kind:"orbit",xy:[a.x,a.y],canPick:false};dragDistance=8;
      }else if(!pointerPositions.size){gesture=null;canvas.classList.remove("is-dragging");}
    }
    canvas.addEventListener("pointerup",ev=>end(ev,false));canvas.addEventListener("pointercancel",ev=>end(ev,true));
    canvas.addEventListener("lostpointercapture",ev=>end(ev,true));canvas.addEventListener("pointerleave",ev=>{if(gesture?.kind==="reserved")end(ev,true);});
    canvas.addEventListener("dblclick",ev=>{if(markedTool()||state.tool==="material-picker"||!cameraControl)return;const [x,y]=local(ev),g=pick(x,y);if(g)focus(g);else setPreset("overview");});
  }
  function resize() {
    const r=canvas.getBoundingClientRect();if(r.width<1||r.height<1)return;
    const w=Math.max(1,r.width),h=Math.max(1,r.height),cap=qualityCaps[state.qualityEffective],dpr=Math.min(cap.dpr,window.devicePixelRatio||1,Math.sqrt(cap.pixels/(w*h)));
    if(w===layoutWidth&&h===layoutHeight&&dpr===pixelRatio)return;
    layoutWidth=w;layoutHeight=h;pixelRatio=dpr;canvas.width=Math.max(1,Math.round(w*dpr));canvas.height=Math.max(1,Math.round(h*dpr));
    if(baseBounds){
      referenceSpan=chooseView("overview").span;
      if(cam&&state.preset!=="custom"){animation=null;cam=chooseView(state.preset,state.preset==="focus"?state.selected:null);}
      refreshFrame();
    }
    requestRender();
  }
  function reflectionBoxes(){
    let ca=0,sa=0;
    for(const mesh of meshes)if(["tall","short"].includes(mesh.group)&&materials[mesh.mat].roleName==="glass"&&mesh.normals){
      for(let i=0;i<mesh.normals.length;i+=12)if(Math.abs(mesh.normals[i+1])<.12){
        const a=4*Math.atan2(mesh.normals[i+2],mesh.normals[i]);ca+=Math.cos(a);sa+=Math.sin(a);
      }
    }
    const ang=Math.atan2(sa,ca)/4,c=Math.cos(ang),u=Math.sin(ang);towerAxis=[c,u];
    towerBoxes=["tall","short"].map(group=>{
      const b=blankBounds();for(const mesh of meshes)if(mesh.group===group){
        const p=mesh.positions;for(let i=0;i<p.length;i+=3)expand(b,[p[i]*c+p[i+2]*u,p[i+1],-p[i]*u+p[i+2]*c]);
      }
      if(!valid(b))return {center:[0,0,0],half:[0,0,0]};
      const v=center(b);return {center:[v[0]*c-v[2]*u,v[1],v[0]*u+v[2]*c],half:mul(dimensions(b),.5)};
    });
  }

  function readScene(data) {
    if(!Array.isArray(data?.meshes)||!data.meshes.length)throw new Error("Файл геометрии сцены не прочитан.");
    const sourceMaterials=new Map(),probes=window.ProVisionReflections;
    if(probes?.tall&&probes.short&&probes.sourceHash&&probes.sourceHash===(data.metadata?.sourceSHA256||data.metadata?.sourceHash))reflections=probes;
    for(const mat of data.materials||[]){const roleName=mat.role==="terrain"?"ground":identify(mat);sourceMaterials.set(mat.id,materials.length);materials.push({...mat,roleName,color:parseHex(mat.color)});}
    if(!materials.length)materials.push({id:0,roleName:"stone",color:[.85,.85,.83]});
    for(const [i,mat] of materials.entries()){
      materialLookup.set(String(mat.id??i),i);
      mat.architecturalCoating=!!reflections&&mat.roleName==="glass"&&["Glass_Base","Стекло - Прозрачное"].includes(mat.name);
      mat.roughness=clamp(Number(mat.roughness??({glass:.18,metal:.27,wood:.59,stone:.64,foliage:.77,ground:.83,paving:.75}[mat.roleName])),0,1);
      mat.sourceRoughness=mat.roughness;
      const spec=mat.sourceReflection;
      mat.specularLevel=Array.isArray(spec)&&spec.length===3?clamp(.2126*spec[0]+.7152*spec[1]+.0722*spec[2],0,1):1;
      const ior=Number(mat.ior);
      mat.fresnel0=Number.isFinite(ior)&&ior>=1&&ior<=5?((ior-1)/(ior+1))**2:-1;
      mat.metalness=clamp(Number(mat.metalness??(mat.roleName==="metal"?.80:mat.roleName==="glass"?.16:.02)),0,1);
      mat.opacity=clamp(Number(mat.opacity??1),0,1);
      materialDefaults.push({color:[...mat.color],roughness:mat.roughness,metalness:mat.metalness,opacity:mat.opacity});
    }
    baseBounds=blankBounds();for(const group of GROUPS)bounds.set(group,blankBounds());
    const bakedAO=window.ProVisionAO;
    const aoMeshes=bakedAO?.sourceHash&&bakedAO.sourceHash===data.metadata?.sourceSHA256&&bakedAO.meshes?.length===data.meshes.length?bakedAO.meshes:null;
    for(const [sourceIndex,mesh] of data.meshes.entries()){
      const positions=decode(mesh.positions,Float32Array),indices=decode(mesh.indices,Uint32Array);
      if(!positions||!indices)continue;
      const group=typeof mesh.group==="string"&&mesh.group.trim()?mesh.group:"site";
      if(!bounds.has(group))bounds.set(group,blankBounds());
      const supplied=mesh.bounds,partBounds=blankBounds();
      if(supplied?.min?.length===3&&supplied.max?.length===3&&supplied.min.every((a,i)=>Number.isFinite(a)&&Number.isFinite(supplied.max[i])&&a<=supplied.max[i]))union(partBounds,supplied);
      else for(let i=0;i<positions.length;i+=3)for(let k=0;k<3;k++){partBounds.min[k]=Math.min(partBounds.min[k],positions[i+k]);partBounds.max[k]=Math.max(partBounds.max[k],positions[i+k]);}
      union(bounds.get(group),partBounds);
      const visibility=aoMeshes?.[sourceIndex],ao=visibility instanceof Uint8Array&&visibility.length===positions.length/3?visibility:null;
      meshes.push({name:mesh.name,group,ao,bounds:partBounds,mat:sourceMaterials.get(mesh.material)??0,positions,normals:decode(mesh.normals,Float32Array),
        indices,edges:decode(mesh.edges,Uint32Array),uvs:decode(mesh.uvs,Float32Array)});
    }
    for(const part of meshes)meshDefaults.push(part.mat);
    for(const b of bounds.values())if(valid(b))union(baseBounds,b);
    if(!valid(baseBounds))throw new Error("В сцене нет читаемых полигонов.");
    overviewBounds={min:[...baseBounds.min],max:[...baseBounds.max]};
    const groundFocus=data.metadata?.sectionOverviewMinY;
    if(Number.isFinite(groundFocus)&&groundFocus<baseBounds.max[1]){
      overviewBounds.min[1]=Math.max(baseBounds.min[1],groundFocus);
    }
    const t=bounds.get("tall"),s=bounds.get("short");
    towersBounds=blankBounds();for(const b of [t,s])if(valid(b))union(towersBounds,b);
    siteBounds=bounds.get("site");sceneScale=Math.max(...dimensions(baseBounds),.0001);floorY=baseBounds.min[1]-sceneScale*.00065;maxSpan=sceneScale*2.8;
    if(valid(t)&&valid(s)){const d=sub(center(s),center(t));orbitOverview=Math.atan2(-d[2],d[0])-.23;}else orbitOverview=.65;
    reflectionBoxes();surface=window.RamenkiSurface?.create(meshes)||null;
  }
  let cameraControl=true,silentCamera=false,lastCameraKey="";
  const materialLookup=new Map(), materialDefaults=[], meshDefaults=[];
  function getCamera() {
    if(!cam)return null;
    return {yaw:cam.theta*DEG,pitch:cam.phi*DEG,target:[...cam.target],zoom:referenceSpan/cam.span,projection:state.projection,fov:state.fov,shift:state.shift};
  }
  function setCamera(pose,options={}) {
    if(!cam||!pose)return false;
    const coords=Array.from(pose.target||[]),yaw=Number(pose.yaw),pitch=Number(pose.pitch),zoom=Number(pose.zoom);
    if(coords.length!==3||!coords.every(Number.isFinite)||![yaw,pitch,zoom].every(Number.isFinite)||zoom<=0)return false;
    if(projections.includes(pose.projection))state.projection=pose.projection;
    if(pose.fov!=null&&Number.isFinite(Number(pose.fov)))state.fov=clamp(Number(pose.fov),20,90);
    if(pose.shift!=null&&Number.isFinite(Number(pose.shift)))state.shift=clamp(Number(pose.shift),-1,1);
    referenceSpan=chooseView("overview").span;
    animation=null;cam={theta:yaw/DEG,phi:clamp(pitch/DEG,.004,Math.PI/2-.0005),target:coords,span:clamp(referenceSpan/zoom,sceneScale*.012,maxSpan)};
    state.preset=matchesGlazing({yaw,pitch,zoom,target:coords})?"glazing":"custom";
    silentCamera=!!options.silent;refreshFrame();requestRender();return true;
  }
  function setCameraControl(enabled) {
    cameraControl=!!enabled;if(!cameraControl){animation=null;gesture=null;pointerPositions.clear();canvas?.classList.remove("is-dragging");}
    requestRender();
  }
  function announceCamera(){
    const pose=getCamera(),key=pose&&pose.projection+":"+[pose.yaw,pose.pitch,pose.zoom,pose.fov,pose.shift,...pose.target].map(n=>n.toFixed(6)).join(",");
    if(key!==lastCameraKey&&!silentCamera&&cameraControl&&pose)window.dispatchEvent(new CustomEvent("ramenki:camera",{detail:pose}));
    lastCameraKey=key;silentCamera=false;
  }
  function getMaterials() {
    return materials.map((m,i)=>({id:m.id??i,name:m.name??String(i),role:m.role??"paint",color:[...m.color],roughness:m.roughness,metalness:m.metalness,opacity:m.opacity,textureName:m.textureName||null}));
  }
  function materialIndex(id){return materialLookup.get(String(id));}
  function setMaterial(id,patch={}) {
    const index=materialIndex(id);if(index==null)return false;const mat=materials[index],color=patch.color??patch.baseColor;
    if(color!==undefined){const c=parseHex(color);if(c.every(Number.isFinite))mat.color=c.map(v=>clamp(v,0,1));}
    for(const key of ["roughness","metalness","opacity"])if(Number.isFinite(Number(patch[key]))&&patch[key]!=null)mat[key]=clamp(Number(patch[key]),0,1);
    shadowDirty=true;requestRender();return true;
  }
  function assignMaterial(meshIndex,id) {
    const mat=materialIndex(id),part=meshes[Number(meshIndex)];if(!part||mat==null)return false;
    part.mat=mat;shadowDirty=true;requestRender();return true;
  }
  function restoreMaterials(value={}) {
    for(let i=0;i<materials.length;i++)Object.assign(materials[i],materialDefaults[i],{color:[...materialDefaults[i].color]});
    for(let i=0;i<meshes.length;i++)meshes[i].mat=meshDefaults[i];
    const overrides=value?.overrides||{},assignments=value?.assignments||{};
    if(Array.isArray(overrides)){for(const entry of overrides)if(entry)setMaterial(entry.id,entry);}
    else{for(const [id,entry] of Object.entries(overrides))setMaterial(id,entry);}
    if(Array.isArray(assignments)){for(const [i,entry] of assignments.entries())if(entry!=null)assignMaterial(typeof entry==="object"?entry.meshIndex:i,typeof entry==="object"?entry.materialId:entry);}
    else{for(const [i,id] of Object.entries(assignments))assignMaterial(i,id?.materialId??id);}
    shadowDirty=true;requestRender();return true;
  }


  const renderSessionKey=()=> "provision.render.session:"+location.pathname+":"+(window.provisionProjectId||"local");
  function rememberCamera(reason=""){
    try{sessionStorage.setItem(renderSessionKey(),JSON.stringify({pose:getCamera(),reason}));return true;}catch{return false;}
  }
  function recoverWebGPU(reason){
    if(lost)return;
    lost=true;state.ready=false;state.backendReason="WebGPU отключился. Переход на WebGL.";
    console.warn("ProVision WebGPU",reason);emit("change");
    if(rememberCamera(state.backendReason)){location.reload();return;}
    const url=new URL(location.href);url.searchParams.set("rendererRecovery","webgl");location.replace(url.href);
  }
  function setBackend(value){
    if(!backendOptions.includes(value))return false;
    if(value===state.backendPreference && !(state.backendReason&&value!=="webgl"))return true;
    const url=new URL(location.href);
    url.searchParams.delete("rendererRecovery");url.searchParams.delete("renderBackend");
    try{localStorage.setItem("provision.render.backend",value);}catch{url.searchParams.set("renderBackend",value);}
    rememberCamera();
    if(url.href===location.href)location.reload();else location.replace(url.href);
    return true;
  }
  function setQuality(value){
    if(!qualityOptions.includes(value))return false;
    const previous=state.qualityEffective;state.quality=value;state.qualityEffective=value==="auto"?autoQuality():value;
    try{localStorage.setItem("provision.render.quality",value);}catch{}
    if(previous!==state.qualityEffective){
      skyDirty=true;
      if(modern)modern.setQuality(state.qualityEffective);
      if(gl&&shadow&&!lost){
        gl.deleteFramebuffer(shadow.fb);gl.deleteTexture(shadow.tex);gl.deleteRenderbuffer(shadow.dep);
        shadow=makeShadow();shadowDirty=true;for(const mat of materials){gl.deleteTexture(mat.tex);if(mat.surfaceTexture)gl.deleteTexture(mat.surfaceTexture);makeTexture(mat);}
      }
      if(canvas)resize();
    }
    requestRender();return true;
  }
  function startGL(){
      const opt={alpha:false,antialias:state.qualityEffective!=="low",depth:true,stencil:false,preserveDrawingBuffer:false,powerPreference:state.qualityEffective==="low"?"low-power":"high-performance"};
      gl=canvas.getContext("webgl2",opt);webgl2=!!gl;
      if(!gl)gl=canvas.getContext("webgl",opt)||canvas.getContext("experimental-webgl",opt);
      if(!gl)throw new Error("Браузер не предоставил WebGL. Проверьте аппаратное ускорение.");
      state.backend=webgl2?"webgl2":"webgl1";setupGPU();
      canvas.addEventListener("webglcontextlost",ev=>{ev.preventDefault();lost=true;state.ready=false;if(queued)cancelAnimationFrame(queued);queued=0;emit("change");});
      canvas.addEventListener("webglcontextrestored",()=>{try{lost=false;setupGPU();state.ready=true;requestRender();emit("ready");}catch(err){fail(err.message);}});
  }
  async function start() {
    canvas=document.getElementById("model-canvas");if(!canvas)return;
    try{
      let resume=null;const query=new URL(location.href).searchParams;
      try{resume=JSON.parse(sessionStorage.getItem(renderSessionKey())||"null");sessionStorage.removeItem(renderSessionKey());}catch{}
      if(backendOptions.includes(query.get("renderBackend")))state.backendPreference=query.get("renderBackend");
      try{const saved=JSON.parse(localStorage.getItem(skyStorageKey())||"null");if(saved)skySettings=normalizedSky(skySettings,saved);}catch{}
      readScene(window.RAMENKI_MODEL);resize();referenceSpan=chooseView("overview").span;cam=chooseView("overview");refreshFrame();
      if(resume?.pose)setCamera(resume.pose,{silent:true});
      state.backendReason=resume?.reason||(query.get("rendererRecovery")==="webgl"?"Восстановление рендера через WebGL.":"");
      if(state.backendPreference!=="webgl"&&!state.backendReason){
        let captured=false;
        try{
          if(!window.ProVisionWebGPU)throw new Error("Модуль WebGPU недоступен.");
          modernDevice=await window.ProVisionWebGPU.prepare(state.qualityEffective);makeLightMatrix();
          modernDevice.pushErrorScope("validation");
          modern=await window.ProVisionWebGPU.create(modernDevice,{meshes,materials,floor:floorGeometry(),textureAlphaMode,loadSurfaceMap,linearProbePixels},state.qualityEffective,requestRender,
            message=>{if(state.backend==="webgpu")recoverWebGPU(message);});
          const error=await modernDevice.popErrorScope();if(error)throw Error(error.message);
          captured=true;modern.attach(canvas);state.backend="webgpu";
          modernDevice.addEventListener("uncapturederror",ev=>{ev.preventDefault();if(state.backend==="webgpu")recoverWebGPU(ev.error.message);});
          syncStrokes();syncAreas();
        }catch(err){
          if(captured){recoverWebGPU(err.message);return;}
          if(modern)modern.destroy();else modernDevice?.destroy();modern=null;modernDevice=null;
          if(!/WebGPU (недоступен|требует)|не предоставил адаптер/i.test(err.message))console.warn("ProVision WebGPU",err.message);
          const available=/WebGPU (недоступен|требует)|не предоставил адаптер/i.test(err.message);
          state.backendReason=(available?err.message:"Не удалось запустить WebGPU.")+" Используется WebGL.";
        }
      }
      if(!modern)startGL();
      input();if("ResizeObserver" in window)new ResizeObserver(resize).observe(canvas);
      window.addEventListener("resize",resize);state.ready=true;
      draw(performance.now());emit("ready");
    }catch(err){console.error("Ramenki 3D",err);fail(err.message||String(err));}
  }
  window.RamenkiViewer={getState,project,unproject,hitTest,rayAt,drawingPlane,setPreset,setMode,setTool,setGrid,setSelection,focus,zoomBy,setStrokes,setAreas,getMaterials,setMaterial,assignMaterial,restoreMaterials,getCamera,setCamera,setCameraControl,setProjection,setFov,setShift,setBackend,setQuality,setSky,worldSizeForPixels};
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start,{once:true});else start();
})();
