(() => {
  "use strict";

  const GROUPS = ["tall", "short", "podium", "site"];
  const ROLES = { glass: 0, stone: 1, paint: 1, metal: 2, ground: 3, foliage: 4, wood: 5, paving: 6, water: 9 };
  const TAU = Math.PI * 2;
  const DEG = 180 / Math.PI;
  const BACK = [233 / 255, 234 / 255, 229 / 255];
  const originalSun = [-.49,.84,.27];
  const defaultSky = {enabled:true,azimuth:(Math.atan2(originalSun[0],originalSun[2])*DEG+360)%360,
    elevation:Math.atan2(originalSun[1],Math.hypot(originalSun[0],originalSun[2]))*DEG,turbidity:3,albedo:.25,skyBrightness:1,sunBrightness:1,cloudCover:0};
  let skySettings={...defaultSky}, daylight=null, skyDirty=true, skyTexture, skyOnlyTexture, skyTriangle, skyVersion, skyWidth=0, skyHeight=0;
  let hdrEnvironment=null;
  const hdrSettings={name:"",enabled:false,rotation:0,exposure:0};
  // Four local lights. WebGPU reads this compact block directly and WebGL
  // uses typed-array views of the same memory for its fragment uniforms.
  const atmosphere=new Float32Array(72);
  const fogUniform=atmosphere.subarray(0,4),pointPositions=atmosphere.subarray(4,20),pointColors=atmosphere.subarray(20,36);
  const pointDirections=atmosphere.subarray(36,52),pointVolumes=atmosphere.subarray(52,56),volumeControls=atmosphere.subarray(56,60);
  const fogLayer=atmosphere.subarray(60,64),fogScene=atmosphere.subarray(64,68);
  const sourceRadii=atmosphere.subarray(68,72);
  let projectFog=null,activeVolumeLights=0;
  function updateFogLayer(){
    const config=window.ProVisionAtmosphere.parameters(projectFog,reflections?.groundY??floorY);
    fogLayer.set(config.layer);fogScene.set(config.scene);
  }
  function setProjectAtmosphere(fog,lights,interactive=false){
    atmosphere.fill(0);
    activeVolumeLights=0;
    projectFog=fog;
    updateFogLayer();
    if(fog&&fog.enabled!==false&&Number.isFinite(fog.density)){
      fogUniform.set(parseHex(fog.color||"#c6cbd4"));
      fogUniform[3]=clamp(fog.density,0,1)*.01; // extinction per metre
    }
    let count=0;
    for(const light of Object.values(lights||{})){
      if(!light||!Array.isArray(light.position)||light.position.length!==3||!light.position.every(Number.isFinite))continue;
      if(!(light.range>0&&light.intensity>0)||light.enabled===false)continue;
      const index=count*4;
      sourceRadii[count]=clamp(Number.isFinite(light.radius)?light.radius:.12,.01,5);
      pointPositions.set(light.position,index);
      pointPositions[index+3]=clamp(light.range,.1,2000);
      pointColors.set(parseHex(light.color||"#ffffff").map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4),index);
      pointColors[index+3]=clamp(light.intensity,0,2000);
      const direction=light.direction;
      const spot=light.type==="spot";
      const axis=spot&&Array.isArray(direction)&&direction.length===3&&direction.every(Number.isFinite)&&Math.hypot(...direction)>1e-6?unit(direction):[0,-1,0];
      pointDirections.set(axis,index);
      pointDirections[index+3]=spot?Math.cos(clamp(Number(light.angle)||30,5,85)/DEG):-1;
      // Redistribute the lamp's flux over its cone. The smooth penumbra
      // spans 28% of the solid angle with mean transmission one half.
      if(spot)pointColors[index+3]*=2/((1-pointDirections[index+3])*.86);
      pointVolumes[count]=clamp(Number(light.volume)||0,0,1);
      if(fogUniform[3]>0&&pointVolumes[count]>0)activeVolumeLights++;
      if(++count===4)break;
    }
    volumeControls[0]=activeVolumeLights>0?1:0;
    if(activeVolumeLights<3)endVolumePreview();
    else if(interactive)previewVolumeMotion();
    requestRender();
    return count;
  }
  function setHDRISettings(settings={}){
    if(typeof settings.enabled==="boolean")hdrSettings.enabled=!!hdrEnvironment&&settings.enabled;
    if(Number.isFinite(settings.rotation))hdrSettings.rotation=((settings.rotation%360)+360)%360;
    if(Number.isFinite(settings.exposure))hdrSettings.exposure=clamp(settings.exposure,-8,8);
    skyDirty=true;requestRender();return true;
  }
  function prepareHDRI(input){
    const limit=state.qualityEffective==="low"?512:state.qualityEffective==="high"?2048:1024;
    return window.ProVisionHDRI.decode(input,limit);
  }
  function applyHDRI(next,settings={}){
    hdrEnvironment=next;
    hdrSettings.name=next?String(settings.name||"HDRI"):"";
    return setHDRISettings({enabled:!!next,rotation:0,exposure:0,...settings});
  }
  function setHDRI(input,settings={}){
    return applyHDRI(input==null?null:prepareHDRI(input),settings);
  }
  const tint = [0.77, 0.35, 0.22];
  const state = { ready: false, mode: "model", tool: "orbit", preset: "overview", selected: null, grid: false, projection: "orthographic", fov: 45, shift: 0,
    interiorGlow:1,hasInteriorCards:false };
  function setInteriorGlow(value){
    if(!Number.isFinite(value))return false;
    const glow=Math.min(4,Math.max(0,value));
    if(state.interiorGlow!==glow){state.interiorGlow=glow;requestRender();}
    return true;
  }
  const qualityOptions=["auto","low","medium","high"],backendOptions=["auto","webgpu","webgl"];
  const qualityCaps={
    low:{dpr:1,pixels:1000000,motionPixels:440000,shadow:1,texture:512,anisotropy:1},
    medium:{dpr:1.5,pixels:2400000,motionPixels:900000,shadow:1024,texture:1024,anisotropy:2},
    high:{dpr:2,pixels:6000000,motionPixels:1500000,shadow:2048,texture:2048,anisotropy:4}
  };
  function pref(name,options){try{const value=localStorage.getItem("provision.render."+name);return options.includes(value)?value:"auto";}catch{return "auto";}}
  state.backendPreference=pref("backend",backendOptions);state.quality=pref("quality",qualityOptions);state.backend=null;state.backendReason="";
  function autoQuality(){
    const memory=navigator.deviceMemory||8,cores=navigator.hardwareConcurrency||6,mobile=matchMedia("(pointer:coarse)").matches;
    return memory<=2||cores<=4||mobile&&(!navigator.deviceMemory||memory<=4)?"low":mobile||memory<=4||cores<=8?"medium":"high";
  }
  state.qualityEffective=state.quality==="auto"?autoQuality():state.quality;
  const shadowOptions=["auto","off","1024","2048","4096"];
  state.shadowQuality=pref("shadows",shadowOptions);
  function targetShadowSize(){
    return state.shadowQuality==="auto"?qualityCaps[state.qualityEffective].shadow:
      state.shadowQuality==="off"?1:Number(state.shadowQuality);
  }
  // Spotlight depth uses the same OpenGL clip space on both backends.
  // WebGPU converts clip Z during rasterisation and lookup.
  function spotMatrix(origin,axis,cosine,range){
    const guide=Math.abs(axis[1])>.98?[0,0,1]:[0,1,0];
    const right=unit(cross(axis,guide)),up=cross(right,axis);
    const cot=cosine/Math.sqrt(1-cosine*cosine);
    const near=Math.max(.012,Math.min(.5,range*.004));
    const az=(range+near)/(range-near),bz=-2*range*near/(range-near);
    const m=new Float32Array(16);
    for(let i=0;i<3;i++){m[i*4]=cot*right[i];m[i*4+1]=cot*up[i];m[i*4+2]=az*axis[i];m[i*4+3]=axis[i];}
    m[12]=-cot*dot(right,origin);m[13]=-cot*dot(up,origin);
    m[15]=-dot(axis,origin);m[14]=az*m[15]+bz;
    return m;
  }
  const lastSpotPositions=new Float32Array(16),lastSpotDirections=new Float32Array(16);
  const cubeAxes=[[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];
  let spotShadowState={size:1,version:0,matrices:[null,null,null,null],slots:[null,null,null,null]};
  function getSpotShadows(){
    const enabled=state.shadowQuality!=="off"&&(pointPositions[3]>0||pointPositions[7]>0||pointPositions[11]>0||pointPositions[15]>0);
    const size=enabled?Math.max(256,Math.min(1024,targetShadowSize()/4)):1;
    if(size===spotShadowState.size&&(!enabled||pointPositions.every((v,i)=>v===lastSpotPositions[i])&&pointDirections.every((v,i)=>v===lastSpotDirections[i])))return spotShadowState;
    const matrices=[null,null,null,null],slots=[null,null,null,null],version=spotShadowState.version+1;
    if(enabled)for(let k=0;k<matrices.length;k++){
      const start=k*4,range=pointPositions[start+3],cosine=pointDirections[start+3];
      if(range<=0)continue;
      const position=pointPositions.subarray(start,start+3),direction=pointDirections.subarray(start,start+3);
      const same=size===spotShadowState.size&&range===lastSpotPositions[start+3]&&cosine===lastSpotDirections[start+3]&&
        position.every((v,i)=>v===lastSpotPositions[start+i])&&(cosine<0||direction.every((v,i)=>v===lastSpotDirections[start+i]));
      if(same&&spotShadowState.slots[k])slots[k]=spotShadowState.slots[k];
      else if(cosine>0)slots[k]={type:"spot",version,matrices:[spotMatrix(position,direction,cosine,range)]};
      else slots[k]={type:"point",version,matrices:cubeAxes.map(axis=>spotMatrix(position,axis,Math.SQRT1_2,range))};
      if(slots[k].type==="spot")matrices[k]=slots[k].matrices[0];
    }
    lastSpotPositions.set(pointPositions);lastSpotDirections.set(pointDirections);
    return spotShadowState={size,version,matrices,slots};
  }
  let modern=null,modernDevice=null;
  const materials = [], meshes = [], gpu = [];
  let projectMaterialCount=0, projectMeshCount=0, previousRoadView=null;
  const projectMaterials=new Map();
  const roadMaterials={
    "Glass_Base":{color:"#66748b",roughness:.16,metalness:.18,opacity:.32,thickness:.012,attenuationColor:"#9bcbbb",attenuationDistance:.35},
    "Material #68":{color:"#626e80",roleName:"glass",roughness:.18,metalness:.14,opacity:.28},
    "V02R_End_Light_Aluminium":{color:"#b6b9c3",roughness:.34,metalness:.66,clearcoat:.22,clearcoatRoughness:.24},
    "Трава":{color:"#53623e",roughness:.89,metalness:0},
    "Дорожное Покрытие - Асфальт":{color:"#44444d",roughness:.23,metalness:0,wetAsphalt:true},
    "Дорожное Покрытие - Асфальт Светлый":{color:"#56565f",roughness:.30,metalness:0,wetAsphalt:true}
  };
  const bounds = new Map();
  const pointerPositions = new Map();
  let canvas, gl, hasUint, webgl2, lost = false, generation = 0;
  let surface, floorMesh, baseBounds, overviewBounds, towersBounds, siteBounds, shadow, programs;
  let cam, frame, animation, orbitOverview = 0, referenceSpan = 1, maxSpan = 1;
  let gesture, dragDistance = 0, queued = 0, layoutWidth = 1, layoutHeight = 1;
  let volumePreview=false,volumePreviewTimer;
  let towerBoxes=[], towerAxis=[1,0];
  let lightMatrix, sunDir = originalSun.slice(), sceneScale = 1, floorY = 0, shadowDirty = true;
  const solarPenumbraScale = new Float32Array(2);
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
  function orthoFrame(target,ax,span,aspect,depth) {
    const {right:r,up:u,view:v}=ax, sx=1/(span*aspect), sy=1/span, sz=-1/depth;
    const m=new Float32Array([r[0]*sx,u[0]*sy,v[0]*sz,0,r[1]*sx,u[1]*sy,v[1]*sz,0,r[2]*sx,u[2]*sy,v[2]*sz,0,-dot(target,r)*sx,-dot(target,u)*sy,-dot(target,v)*sz,1]);
    return {...ax,m,target,span,aspect,depth};
  }
  const projections=["orthographic","perspective","two-point"];
  const fovTan=()=>Math.tan(state.fov*Math.PI/360);
  // Signed interval of the entire project along the view axis. Evaluate the box
  // support directly, without projecting or allocating its eight corners per frame.
  function modelDepth(origin,view){
    let front=0,back=0;
    for(let i=0;i<3;i++){
      const a=(origin[i]-baseBounds.max[i])*view[i],b=(origin[i]-baseBounds.min[i])*view[i];
      front+=Math.min(a,b);back+=Math.max(a,b);
    }
    return [front,back];
  }
  function orthoDepth(target,axes,span){
    const [front,back]=modelDepth(target,axes.view),oldLimit=sceneScale*5+span*2;
    let limit=Math.max(Math.abs(front),Math.abs(back))+sceneScale*.005;
    // Keep the visible portion of the virtual ground/grid within its historic
    // extent as well. Ground outside the two screen borders costs no depth bits.
    if(axes.view[1]>1e-6){
      const offset=target[1]-floorY-axes.up[1]*span*state.shift;
      const halfHeight=Math.abs(axes.up[1])*span;
      const lo=(offset-halfHeight)/axes.view[1],hi=(offset+halfHeight)/axes.view[1];
      if(lo<=oldLimit&&hi>=-oldLimit)
        limit=Math.max(limit,Math.min(oldLimit,Math.max(Math.abs(lo),Math.abs(hi))+sceneScale*.005));
    }
    return Math.max(limit,sceneScale*.01);
  }
  function perspectiveFrame(target,theta,phi,span,aspect){
    const two=state.projection==="two-point",tan=fovTan(),distance=span/tan;
    const axes=basis(theta,two?0:phi),{right:r,up:u,view:v}=axes;
    const rise=two?Math.tan(clamp(phi,-1.10,1.10)):0;
    const eye=add(add(target,mul(v,distance)),[0,rise*distance,0]);
    const lens=state.shift+(two?rise/tan:0),[front]=modelDepth(eye,v);
    // Forward depth loses precision quadratically with distance. Move the near
    // plane out as the camera leaves the model, with room for guides in front.
    const down=v[1]+u[1]*(1+lens)*tan,up=-v[1]+u[1]*(1-lens)*tan;
    const aboveFloor=eye[1]-floorY;
    const floorFront=aboveFloor>=0?(down>0?aboveFloor/down:Infinity):(up>0?-aboveFloor/up:Infinity);
    const near=Math.max(sceneScale*.00010,distance*.00012,.000001,.5*Math.min(front,floorFront));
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
    if(["road5","glazing"].includes(state.preset)&&mode!==state.projection)state.preset="custom";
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
    if(["road5","glazing"].includes(state.preset)&&clamp(Number(value),-1,1)!==state.shift)state.preset="custom";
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
    const origin=add(add(add(frame.target,mul(frame.right,ox)),mul(frame.up,oy)),mul(frame.view,frame.depth));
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
    if(/(?:^|[^a-zа-яё])(?:water|вода|водная поверхность)(?:$|[^a-zа-яё])/.test(s))return "water";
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
    if(name==="road5"){
      // Pan about the same eye on narrow screens so both roofs fit in portrait.
      const narrow=clamp((.88-layoutWidth/layoutHeight)/.48,0,1);
      const theta=(174.28455+5.4*narrow)/DEG,span=162.82596,distance=span/fovTan();
      const target=[7.12115-Math.sin(theta)*distance,4.37110,-340.79075-Math.cos(theta)*distance];
      return {theta,phi:.004,target,span};
    }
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
      const axes=basis(cam.theta,cam.phi);
      frame=orthoFrame(cam.target,axes,cam.span,layoutWidth/layoutHeight,orthoDepth(cam.target,axes,cam.span));
      frame.m[13]+=state.shift;frame.perspective=false;frame.tan=Math.tan(Math.PI/8);frame.lens=state.shift;
      frame.distance=cam.span/frame.tan;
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
      anchors, sky:{...skySettings},hdri:{...hdrSettings,loaded:!!hdrEnvironment,hasSun:(hdrEnvironment?.sunDiffuse??0)>0,width:hdrEnvironment?.originalWidth||0,height:hdrEnvironment?.originalHeight||0},
      skyAvailable:!!window.ProVisionSky, bounds:Object.fromEntries([...bounds].filter(([,b])=>valid(b))),error:renderError};
  }
  const skyStorageKey=(road5=false)=> (road5?"provision.road5.sky:":"provision.sky:")+(window.ProVisionRuntime?.storageScope||location.pathname);
  let road5Sky=null;
  function readStoredSky(road5=false){
    try{return JSON.parse(localStorage.getItem(skyStorageKey(road5))||"null");}catch{return null;}
  }
  function normalizedSky(current,patch) {
    const next={...current};
    if(typeof patch.enabled==="boolean")next.enabled=patch.enabled;
    const ranges={elevation:[0,90],turbidity:[1,10],albedo:[0,1],skyBrightness:[0,3],sunBrightness:[0,3],cloudCover:[0,1]};
    for(const [key,limits] of Object.entries(ranges))if(Number.isFinite(patch[key]))next[key]=clamp(patch[key],...limits);
    if(Number.isFinite(patch.azimuth))next.azimuth=((patch.azimuth%360)+360)%360;
    return next;
  }
  function setSky(patch,persist=true){
    if(!patch||typeof patch!=="object")return false;
    const next=normalizedSky(skySettings,patch);
    if(Object.keys(next).every(key=>next[key]===skySettings[key]))return true;
    skySettings=next;skyDirty=true;
    if(persist){
      if(state.road5)road5Sky=next;
      try{localStorage.setItem(skyStorageKey(!!state.road5),JSON.stringify(next));}catch{}
    }
    requestRender();return true;
  }
  function refreshDaylight(){
    if(!skyDirty)return;
    skyDirty=false;
    const az=skySettings.azimuth/DEG,el=skySettings.elevation/DEG;
    const size=(state.qualityEffective==="low"?128:256)*(skySettings.cloudCover>0?2:1);
    daylight=hdrSettings.enabled&&hdrEnvironment?hdrEnvironment:skySettings.enabled&&window.ProVisionSky?window.ProVisionSky.texture({
      sun:[Math.sin(az)*Math.cos(el),Math.sin(el),Math.cos(az)*Math.cos(el)],
      turbidity:skySettings.turbidity,albedo:skySettings.albedo,width:size,height:size/2,
      skyBrightness:skySettings.skyBrightness,sunBrightness:skySettings.sunBrightness,cloudCover:skySettings.cloudCover
    }):null;
    const nextSun=daylight?.hdri?window.ProVisionHDRI.sunDirection(daylight.sun,hdrSettings.rotation):
      daylight?daylight.sun:unit(originalSun);
    if(!lightMatrix||nextSun.some((v,i)=>Math.abs(v-sunDir[i])>1e-7)){
      sunDir=nextSun.slice();makeLightMatrix();shadowDirty=true;
    }
  }
  function directSunGain(){
    if(!daylight)return 1;
    const source=daylight.hdri?(daylight.sunDiffuse??0)*2**hdrSettings.exposure:1;
    return skySettings.sunBrightness*source;
  }
  window.addEventListener("ramenki:cloudsready",()=>{
    if(skySettings.cloudCover>0){skyDirty=true;requestRender();}
  });
  function emit(event){window.dispatchEvent(new CustomEvent("ramenki:"+event,{detail:getState()}));}
  function fail(message) {renderError=message;state.ready=false;window.dispatchEvent(new CustomEvent("ramenki:error",{detail:{message}}));}
  function requestRender(){if(!queued&&!lost&&(gl||modern))queued=requestAnimationFrame(draw);}
  function animateCamera(next,preset) {
    if(!cam)return;const a=JSON.parse(JSON.stringify(cam));let delta=(next.theta-a.theta)%TAU;
    if(delta>Math.PI)delta-=TAU;if(delta< -Math.PI)delta+=TAU;
    next.theta=a.theta+delta;animation={from:a,to:next,start:performance.now(),time:matchMedia("(prefers-reduced-motion: reduce)").matches?0:430};state.preset=preset;requestRender();
  }
  function setPreset(name) {
    if(!cam||!cameraControl)return false;
    if(name==="road5"&&window.ProVisionRoad5Interiors){
      const entering=!state.road5;
      if(entering)previousRoadView={sky:{...skySettings},projection:state.projection,fov:state.fov,shift:state.shift};
      state.road5=true;state.preset="road5";state.selected=null;state.mode="model";animation=null;
      state.projection="two-point";state.fov=49.897301;state.shift=-.77544565;
      referenceSpan=chooseView("overview").span;cam=chooseView("road5");
      if(entering){
        const preset={...skySettings,enabled:true,cloudCover:.95,skyBrightness:.96,sunBrightness:.25,elevation:13,azimuth:282};
        setSky(normalizedSky(preset,road5Sky||readStoredSky(true)||{}),false);
      }
      applyRoadMaterials();refreshFrame();requestRender();return true;
    }
    if(!["overview","reverse","front","top","fit","glazing"].includes(name))return false;
    if(name==="glazing"&&!reflections)return false;
    if(state.road5){
      state.road5=false;setSky(previousRoadView.sky,false);
      Object.assign(state,{projection:previousRoadView.projection,fov:previousRoadView.fov,shift:previousRoadView.shift});
      referenceSpan=chooseView("overview").span;applyRoadMaterials();
    }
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

  // Use the FBX unwrap where present. Otherwise project in model metres onto
  // the face's dominant plane, so vertically oriented façades can take a map.
  const materialUV = `
    uniform vec4 surfaceParams;
    vec2 materialUV(vec3 p,vec3 n,vec2 uv){
      if(surfaceParams.z>.5){
        vec3 a=abs(n);
        if(a.y>=a.x&&a.y>=a.z)uv=vec2(p.x,-p.z*sign(n.y));
        else if(a.x>=a.z)uv=vec2(-p.z*sign(n.x),p.y);
        else uv=vec2(p.x*sign(n.z),p.y);
      }
      return uv*surfaceParams.x;
    }`;
  const previewVert = `
    precision highp float;
    attribute vec3 pos; attribute vec3 norm; attribute vec2 uv; attribute float visibility;
    attribute vec4 aperture; varying vec4 opening;
    uniform mat4 vp; uniform mat4 lightVP;
    varying vec3 world; varying vec3 normal; varying vec3 lightCoord; varying vec2 texUV; varying float ambientVisibility;
    ${materialUV}
    void main(){world=pos;normal=norm;opening=aperture;texUV=materialUV(pos,norm,uv);ambientVisibility=visibility;lightCoord=(lightVP*vec4(pos,1.0)).xyz*.5+.5;gl_Position=vp*vec4(pos,1.0);}
  `;
  const skyShader = `
    uniform sampler2D skyMap,skyOnlyMap;uniform vec2 hdrGains;
    uniform vec4 hdrView; // exposure multiplier (zero means procedural), longitude offset, sin/cos rotation
    uniform vec3 skyForward,skyRight,skyUp,sun,sunColor;
    uniform vec2 inverseViewport;
    uniform float hasSky,sunIntensity,solarAA,skyGain,sunGain;
    uniform vec3 eyeAxis,eyePosition,back;
    uniform float perspectiveCamera,eyeDistance;
    uniform vec4 fogParameters,fogLayer,fogScene,sourceRadii,pointPositions[4],pointColors[4],pointDirections[4],pointVolumes,volumeControls;
    uniform mat4 lightVP;
    uniform sampler2D shadowMap;
    uniform float shadowReady;
    uniform sampler2D spotAtlas;
    uniform mat4 spotShadowVP[4];
    uniform vec4 shadowSpots;
    uniform float spotAtlasTexel;
#ifdef GL_FRAGMENT_PRECISION_HIGH
    const float shadowDepthBias=.0000015;
#else
    const float shadowDepthBias=.001;
#endif
    float unpackShadow(vec3 rgb){return rgb.r+rgb.g/255.+(rgb.b/255.)/255.;}
    float storedLocalDepth(vec2 uv){return unpackShadow(texture2D(spotAtlas,uv).rgb);}
    float spotDepthTap(vec2 uv,float depth){return step(depth,storedLocalDepth(uv));}
    float planeTap(vec2 uv,vec2 center,float depth,vec2 slope,vec2 lo,vec2 hi){
      uv=clamp(uv,lo,hi);
      return spotDepthTap(uv,depth+dot(slope,uv-center));
    }
    float planePCF(vec2 uv,vec2 center,float depth,vec2 slope,vec2 lo,vec2 hi){
      vec2 base=(floor(uv/spotAtlasTexel-.5)+.5)*spotAtlasTexel;
      vec2 f=clamp((uv-base)/spotAtlasTexel,0.,1.);
      return mix(mix(planeTap(base,center,depth,slope,lo,hi),planeTap(base+vec2(spotAtlasTexel,0.),center,depth,slope,lo,hi),f.x),
        mix(planeTap(base+vec2(0.,spotAtlasTexel),center,depth,slope,lo,hi),planeTap(base+vec2(spotAtlasTexel),center,depth,slope,lo,hi),f.x),f.y);
    }
    struct LocalShadow {vec2 uv,lo,hi,planeXY; vec3 fromLamp; float depth,cotangent,axial,nearClip,tileSpan,distanceToLamp;};
    bool projectShadow(int index,float enabled,mat4 shadowVP,vec3 p,vec3 towardLamp,vec4 lamp,float cone,vec3 planeNormal,out LocalShadow info){
      if(enabled<.5)return false;
      vec2 tile=vec2(mod(float(index),2.),floor(float(index)*.5))*.5;
      float tileSpan=.5,cotangent=1.,axial,depth;
      float nearClip=max(.012,min(.5,lamp.w*.004));
      vec2 projected,planeXY;vec3 fromLamp;
      float distanceToLamp=length(p-lamp.xyz);
      float nudge=min(distanceToLamp*.05,.0002+.00005*distanceToLamp);
      fromLamp=p+towardLamp*nudge-lamp.xyz;
      if(enabled>1.5){
        // Match the six 90-degree cameras in cubeAxes.
        float faceWidth=floor(.5/(3.*spotAtlasTexel));
        vec3 delta=fromLamp;
        vec3 size=abs(delta);
        float face;axial=max(size.x,max(size.y,size.z));
        if(axial<=nearClip||axial>=lamp.w)return false;
        if(size.x>=size.y&&size.x>=size.z){face=delta.x>0.?0.:1.;projected=vec2(sign(delta.x)*delta.z,delta.y);planeXY=vec2(sign(delta.x)*planeNormal.z,planeNormal.y);}
        else if(size.y>=size.z){face=delta.y>0.?2.:3.;projected=vec2(sign(delta.y)*delta.x,delta.z);planeXY=vec2(sign(delta.y)*planeNormal.x,planeNormal.z);}
        else{face=delta.z>0.?4.:5.;projected=vec2(-sign(delta.z)*delta.x,delta.y);planeXY=vec2(-sign(delta.z)*planeNormal.x,planeNormal.y);}
        projected/=axial;depth=lamp.w/(lamp.w-nearClip)*(1.-nearClip/axial);
        tileSpan=faceWidth*spotAtlasTexel;
        tile+=vec2(mod(face,3.),floor(face/3.))*tileSpan;
      }else{
        vec4 clip=shadowVP*vec4(p+towardLamp*nudge,1.);
        if(clip.w<=0.)return false;
        vec3 ndc=clip.xyz/clip.w;
        if(any(greaterThan(abs(ndc),vec3(1.))))return false;
        projected=ndc.xy;depth=ndc.z*.5+.5;axial=clip.w;
        cotangent=cone*inversesqrt(max(.001,1.-cone*cone));
        planeXY=(shadowVP*vec4(planeNormal,0.)).xy/cotangent;
      }
      depth-=shadowDepthBias;
      info.lo=tile+vec2(.5*spotAtlasTexel);info.hi=tile+vec2(tileSpan-.5*spotAtlasTexel);
      info.uv=tile+(projected*.5+.5)*tileSpan;info.depth=depth;
      info.planeXY=planeXY;info.fromLamp=fromLamp;info.distanceToLamp=distanceToLamp;
      info.cotangent=cotangent;info.axial=axial;info.nearClip=nearClip;info.tileSpan=tileSpan;
      return true;
    }
    // Fog samples have no receiver plane or source radius. Their shader needs only the basic depth filter.
    float beamVisibility(int index,float enabled,mat4 vp,vec3 p,vec3 dir,vec4 lamp,float cone){
      LocalShadow h;
      if(!projectShadow(index,enabled,vp,p,dir,lamp,cone,vec3(0.),h))return 1.;
      if(volumeControls.y<11.)return spotDepthTap(clamp(h.uv,h.lo,h.hi),h.depth);
      return planePCF(h.uv,h.uv,h.depth,vec2(0.),h.lo,h.hi);
    }
    float lightVisibility(int index,float enabled,mat4 shadowVP,vec3 p,vec3 towardLamp,vec4 lamp,float cone,float radius,vec3 planeNormal){
      LocalShadow h;
      if(!projectShadow(index,enabled,shadowVP,p,towardLamp,lamp,cone,planeNormal,h))return 1.;
      float emitterPixels=.5*radius*h.cotangent*h.tileSpan/(spotAtlasTexel*h.axial);
      // Reconstruct receiver depth at each neighbouring texel. A sloping surface
      // otherwise mistakes its own nearer samples for a distant blocker.
      float planeDistance=dot(planeNormal,h.fromLamp);
      float denom=(planeDistance<0.?-1.:1.)*max(.00001,max(abs(planeDistance),.035*h.distanceToLamp*length(planeNormal)));
      vec2 slope=h.planeXY*(-2.*lamp.w*h.nearClip/((lamp.w-h.nearClip)*h.cotangent*h.tileSpan*denom));
      if(volumeControls.y<11.||emitterPixels<.5)return planePCF(h.uv,h.uv,h.depth,slope,h.lo,h.hi);
      float search=clamp(emitterPixels*(h.axial-h.nearClip)/h.nearClip,1.5,12.),blockers=0.,blockerMetres=0.;
      vec2 dir=vec2(.8,.35);
      for(int j=0;j<9;j++){
        vec2 tap=j==0?h.uv:h.uv+dir*sqrt((float(j)-.5)/8.)*(search*spotAtlasTexel);
        tap=clamp((floor(tap/spotAtlasTexel)+.5)*spotAtlasTexel,h.lo,h.hi);
        float z=storedLocalDepth(tap);
        if(z<h.depth+dot(slope,tap-h.uv)){
          blockerMetres+=h.nearClip*lamp.w/(lamp.w-z*(lamp.w-h.nearClip));
          blockers+=1.;
        }
        if(j>0)dir=vec2(-.737369*dir.x-.675490*dir.y,.675490*dir.x-.737369*dir.y);
      }
      if(blockers<.5)return planePCF(h.uv,h.uv,h.depth,slope,h.lo,h.hi);
      float blocker=blockerMetres/blockers;
      float spread=clamp(emitterPixels*(h.axial-blocker)/max(h.nearClip,blocker),0.,8.);
      if(blockers>8.5&&spread<.5*search)return 0.;
      float visibility=planePCF(h.uv,h.uv,h.depth,slope,h.lo,h.hi);
      if(spread<.75)return visibility;
      vec2 disk=vec2(.3420201,.9396926)*(spotAtlasTexel*spread);
      for(int j=0;j<8;j++){
        vec2 tap=h.uv+disk*sqrt((float(j)+.5)/8.);
        visibility+=planePCF(tap,h.uv,h.depth,slope,h.lo,h.hi);
        disk=vec2(-.7373689*disk.x-.6754903*disk.y,.6754903*disk.x-.7373689*disk.y);
      }
      return visibility/9.;
    }
    vec2 skyUV(vec3 ray){
      return vec2(fract(.5+atan(ray.x,ray.z)*.159154943),acos(clamp(ray.y,-1.,1.))*.318309886);
    }
    vec2 envUV(vec3 ray){vec2 uv=skyUV(ray);uv.x=fract(uv.x-hdrView.y);return uv;}
    vec3 hdrLinear(vec3 rgb){return max(vec3(0.),exp2(rgb*21.-5.)-.03125)*hdrView.x;}
    vec3 hdrLight(vec2 uv,float lod){
#ifdef PROBE_SAMPLE
      vec3 full=hdrLinear(PROBE_SAMPLE(skyMap,uv,lod).rgb);
      if(hdrGains.x==hdrGains.y)return full*hdrGains.x;
      vec3 sky=hdrLinear(PROBE_SAMPLE(skyOnlyMap,uv,lod).rgb);
#else
      vec3 full=hdrLinear(texture2D(skyMap,uv).rgb);
      if(hdrGains.x==hdrGains.y)return full*hdrGains.x;
      vec3 sky=hdrLinear(texture2D(skyOnlyMap,uv).rgb);
#endif
      return sky*hdrGains.x+max(full-sky,vec3(0.))*hdrGains.y;
    }
    vec3 envOutput(vec3 c){
      c=max(c,vec3(0.));if(hdrView.x>0.)c=c/(1.+c);
      return mix(12.92*c,1.055*pow(c,vec3(1./2.4))-.055,step(vec3(.0031308),c));
    }
    vec3 screenRay(){
      vec2 ndc=gl_FragCoord.xy*inverseViewport*2.-1.;
      return normalize(skyForward+skyRight*ndc.x+skyUp*ndc.y);
    }
    float fogHash(vec2 q){
      vec3 p=fract(q.xyx*.1031);p+=dot(p,p.yzx+33.33);return fract((p.x+p.y)*p.z);
    }
    float fogNoise(vec2 p){
      vec2 i=floor(p),u=fract(p);u=u*u*(3.-2.*u);
      return mix(mix(fogHash(i),fogHash(i+vec2(1,0)),u.x),mix(fogHash(i+vec2(0,1)),fogHash(i+vec2(1)),u.x),u.y);
    }
    vec2 windCoordinates(vec2 p){
      return vec2(dot(p,vec2(.8660254,.5))*.34,dot(p,vec2(-.5,.8660254))*2.2);
    }
    float fogOctave(vec2 p,float shape){
      if(shape==2.){
        // Distances to two staggered grids give a continuous hexagonal cell field.
        // The slow domain warp breaks up the crystal lattice without a neighbour search.
        p+=.26*sin(vec2(dot(p,vec2(1.13,.53)),dot(p,vec2(.46,-1.47)))+vec2(.3,2.1));
        vec2 period=vec2(1.,1.7320508);
        vec2 a=(fract(p/period+.5)-.5)*period,b=(fract(p/period)-.5)*period;
        return smoothstep(.055,.245,min(dot(a,a),dot(b,b)));
      }
      if(shape==3.)p.y+=.32*sin(p.x*1.7+.35*p.y);
      float n=fogNoise(p);
      if(shape==1.)return smoothstep(.045,.65,abs(2.*n-1.));
      if(shape==3.)return smoothstep(.18,.82,n);
      return n;
    }
    // Exact mean of exp(-max(y,0)/H); the horizontal limit avoids cancellation.
    float meanLayer(float a,float b,float height){
      float lo=min(a,b),hi=max(a,b),dy=hi-lo;
      if(hi<=0.)return 1.;
      if(dy<.01*height)return exp(-max(0.,.5*(lo+hi))/height);
      float start=max(lo,0.);
      return (max(-lo,0.)+height*exp(-start/height)*(1.-exp(-(hi-start)/height)))/dy;
    }
    // Integral of a triangular inversion layer with unit peak and half-width.
    float bandIntegral(float z){
      float edge=clamp(1.-abs(z),0.,1.);
      return z<0.?.5*edge*edge:1.-.5*edge*edge;
    }
    float meanBand(float a,float b,float center,float width){
      float lo=(min(a,b)-center)/width,hi=(max(a,b)-center)/width;
      if(hi-lo<.005)return max(0.,1.-abs(.5*(lo+hi)));
      return (bandIntegral(hi)-bandIntegral(lo))/(hi-lo);
    }
    float fogDensityMean(vec3 a,vec3 b){
      float h=fogLayer.y,variation=fogLayer.z,type=fogScene.w,field=.5;
      if(variation>0.){
        vec3 p=.5*(a+b);
        vec2 uv=p.xz/fogScene.x,tilt=vec2(.29,-.47);
        vec3 delta=(b-a)/fogScene.x;
        float shape=fogScene.z;
        vec2 coarse=uv+tilt*(p.y-fogLayer.x)/fogScene.x;
        vec2 coarseSpan=delta.xz+tilt*delta.y,fineSpan=delta.xz;
        if(shape==3.){
          coarse=windCoordinates(coarse);uv=windCoordinates(uv);
          coarseSpan=windCoordinates(coarseSpan);fineSpan=windCoordinates(fineSpan);
        }
        // A ray segment crossing several cells sees their mean density.
        // Filtering each octave separately keeps fine banks stable from a distance.
        float bandwidth=shape==1.||shape==2.?1.6:1.;
        float coarseKeep=1.-smoothstep(1.5,4.,bandwidth*length(coarseSpan));
        float fineKeep=1.-smoothstep(1.5,4.,bandwidth*2.37*length(fineSpan));
        if(coarseKeep>0.)field+=.7*coarseKeep*(fogOctave(coarse,shape)-.5);
        vec2 fine=shape==3.?uv:uv.yx;
        if(fineKeep>0.)field+=.3*fineKeep*(fogOctave(fine*2.37+vec2(13.7,41.2),shape)-.5);
      }
      float pattern=1.+variation*(2.*field-1.);
      if(type==1.)return pattern;
      float y0=a.y-fogLayer.x,y1=b.y-fogLayer.x;
      if(type==2.){
        float banks=mix(.04,2.4,smoothstep(.35,.68,field));
        float profile=mix(meanLayer(y0,y1,.73*h),meanLayer(y0,y1,2.6*h),.12);
        return profile*mix(1.,banks,variation);
      }
      if(type==3.){
        float rise=variation*h*(field-.5);
        float low=meanBand(y0,y1,.62*h+rise,.56*h);
        float high=meanBand(y0,y1,2.15*h+rise,.70*h);
        return (.18*meanLayer(y0,y1,2.4*h)+1.4*low+.88*high)*pattern;
      }
      return mix(meanLayer(y0,y1,h),meanLayer(y0,y1,3.5*h),fogScene.y)*pattern;
    }
    float columnMetres(vec3 a,vec3 b,float distance){
      return distance*fogDensityMean(a,b);
    }
    float fogPhase(float cosine){
      float g=fogLayer.w;
      return (1.-g*g)/pow(max(.0225,1.+g*g-2.*g*cosine),1.5);
    }
    vec2 clipAirAxis(vec2 span,float origin,float direction){
      if(abs(direction)<1e-7)return origin<0.||origin>1.?vec2(0.):span;
      float a=-origin/direction,b=(1.-origin)/direction;
      return vec2(max(span.x,min(a,b)),min(span.y,max(a,b)));
    }
    float aerialSunVisibility(vec3 uvz){
      float z=unpackShadow(texture2D(shadowMap,uvz.xy).rgb);
      return smoothstep(-.00008,.00008,z-uvz.z+.00012);
    }
    vec3 aerialLight(vec3 color,vec3 origin,vec3 ray,float limit){
      float reach=min(1600.,limit),count=.5*volumeControls.y;
      vec3 fogColor=mix(fogParameters.rgb/12.92,pow((fogParameters.rgb+.055)/1.055,vec3(2.4)),step(vec3(.04045),fogParameters.rgb));
      vec3 ambient=fogColor*(.8+.2*skyGain);
      float solar=hasSky>.5&&sun.y>0.?sunIntensity*pow(sunGain,2.2):0.;
      vec3 forward=fogColor*sunColor*(.25*solar*min(6.,fogPhase(dot(ray,sun))));
      float transmission=1.,illuminated=0.,start=0.;
      vec3 lightOrigin=(lightVP*vec4(origin,1.)).xyz*.5+.5;
      vec3 lightDir=(lightVP*vec4(ray,0.)).xyz*.5;
      vec2 shadowSpan=vec2(0.);
      if(solar>.001&&shadowReady>.5){
        shadowSpan=clipAirAxis(vec2(0.,reach),lightOrigin.x,lightDir.x);
        shadowSpan=clipAirAxis(shadowSpan,lightOrigin.y,lightDir.y);
        shadowSpan=clipAirAxis(shadowSpan,lightOrigin.z,lightDir.z);
      }
      for(int i=0;i<6;i++){
        if(float(i)>=count)break;
        float u=(float(i)+1.)/count,end=reach*u*u;
        vec3 a=origin+ray*start,b=origin+ray*end;
        float tau=fogParameters.a*columnMetres(a,b,end-start),pass=exp(-tau);
        float litWeight=1.-pass;
        // Focus the shadow taps on the part of this segment inside the shadow map.
        // Outside it direct sunlight remains available, even on long horizon rays.
        float lo=max(start,shadowSpan.x),hi=min(end,shadowSpan.y);
        if(hi>lo){
          float taps=.5*count+1.,stepLength=(hi-lo)/taps;
          float perMetre=tau/max(.0001,end-start);
          float tr=exp(-perMetre*(lo-start)),stepTr=exp(-perMetre*stepLength);
          for(int j=0;j<4;j++){
            if(float(j)>=taps)break;
            float t=lo+(float(j)+.5)*stepLength;
            litWeight-=tr*(1.-stepTr)*(1.-aerialSunVisibility(lightOrigin+lightDir*t));
            tr*=stepTr;
          }
        }
        if(solar>.001)illuminated+=transmission*max(0.,litWeight);
        transmission*=pass;start=end;
      }
      return color*transmission+ambient*(1.-transmission)+forward*illuminated;
    }

    // Intersect a world-space view ray with the light sphere and the forward cone.
    // The returned range is clipped to the first visible surface.
    vec2 beamInterval(vec3 delta,vec3 ray,float range,vec4 axis,float limit){
      float center=-dot(delta,ray);
      float b2=dot(delta+ray*center,delta+ray*center);
      float halfChord=sqrt(max(0.,range*range-b2));
      float lo=max(0.,center-halfChord),hi=min(limit,center+halfChord);
      if(hi<=lo||axis.w<0.)return vec2(lo,hi);
      float v=dot(delta,axis.xyz),s=dot(ray,axis.xyz),cs=axis.w*axis.w;
      if(abs(s)<1e-6){if(v<0.)return vec2(0.);}
      else if(s>0.)lo=max(lo,-v/s);else hi=min(hi,-v/s);
      if(hi<=lo)return vec2(0.);
      float a=s*s-cs,b=v*s-cs*dot(delta,ray),c=v*v-cs*dot(delta,delta);
      if(abs(a)<1e-6){
        if(abs(b)<1e-7){if(c<0.)return vec2(0.);}
        else if(b>0.)lo=max(lo,-c/(2.*b));else hi=min(hi,-c/(2.*b));
      }else{
        float disc=b*b-a*c;
        if(disc<=0.){if(a<0.)return vec2(0.);}
        else{
          float q=sqrt(disc),r1=(-b-q)/a,r2=(-b+q)/a;
          float lower=min(r1,r2),upper=max(r1,r2);
          if(a<0.){lo=max(lo,lower);hi=min(hi,upper);}
          else if(lo<lower)hi=min(hi,lower);else lo=max(lo,upper);
        }
      }
      return vec2(lo,hi);
    }
    float coneFactor(vec3 fromLamp,vec4 axis){
      if(axis.w<0.)return 1.;
      return smoothstep(axis.w,mix(axis.w,1.,.28),dot(fromLamp,axis.xyz));
    }
    vec3 beamScattering(vec3 origin,vec3 ray,float limit){
      vec3 sum=vec3(0.);
      if(volumeControls.x<.5)return sum;
      vec4 starts=vec4(0.),ends=vec4(0.);
      float crossings=0.;
      for(int k=0;k<4;k++){
        vec2 interval=vec2(0.);
        if(pointVolumes[k]>0.){
          vec4 source=pointPositions[k];
          interval=beamInterval(origin-source.xyz,ray,source.w,pointDirections[k],limit);
          if(interval.y>interval.x)crossings+=1.;
        }
        // A four-slot queue avoids dynamic writes to a vector in WebGL 1 / D3D11.
        starts=vec4(starts.yzw,interval.x);ends=vec4(ends.yzw,interval.y);
      }
      if(crossings==0.)return sum;
      float steps=volumeControls.y;
      if(crossings>1.){
        float budget=steps<5.?8.:steps<11.?12.:16.;
        steps=min(steps,max(steps<5.?3.:4.,floor(budget/crossings)));
      }
      bool uniformAir=fogScene.w==1.&&fogLayer.z==0.;
      for(int k=0;k<4;k++){
        vec2 interval=vec2(starts.x,ends.x);
        starts=vec4(starts.yzw,0.);ends=vec4(ends.yzw,0.);
        if(interval.y<=interval.x)continue;
        vec4 lamp=pointColors[k],source=pointPositions[k],axis=pointDirections[k];
        vec3 delta=origin-source.xyz;
        // Equiangular quadrature concentrates samples near the source and integrates
        // inverse-square attenuation analytically. Midpoints are stable as the camera moves.
        float closest=-dot(delta,ray),perp=max(.25,length(delta+closest*ray));
        float a0=atan((interval.x-closest)/perp),a1=atan((interval.y-closest)/perp);
        float integrated=0.;
        for(int j=0;j<12;j++){
          if(float(j)>=steps)break;
          float t=closest+perp*tan(mix(a0,a1,(float(j)+.5)/steps));
          vec3 travel=delta+ray*t;
          float path=max(.001,length(travel)),ratio=path/source.w;
          float edge=max(0.,1.-ratio*ratio*ratio*ratio);
          vec3 incident=travel/path;
          float cone=coneFactor(incident,axis);if(edge*cone<=0.)continue;
          vec3 at=source.xyz+travel;
          float visibility=beamVisibility(k,shadowSpots[k],spotShadowVP[k],at,-incident,source,axis.w);
          if(visibility<=0.)continue;
          float phase=.07957747*fogPhase(-dot(incident,ray));
          float density=1.,depth=t+path;
          if(!uniformAir){
            density=fogDensityMean(at,at);
            depth=columnMetres(origin,at,t)+columnMetres(source.xyz,at,path);
          }
          integrated+=visibility*edge*edge*cone*phase*density*exp(-fogParameters.a*depth);
        }
        sum+=lamp.rgb*(lamp.a*pointVolumes[k]*fogParameters.a*integrated*(a1-a0)/(perp*steps));
      }
      return sum;
    }
    vec3 applyAtmosphere(vec3 color,vec3 surfacePoint,bool background){
      if(fogParameters.a<=0.)return color;
      vec2 ndc=gl_FragCoord.xy*inverseViewport*2.-1.;
      vec3 ray=perspectiveCamera>.5?screenRay():-eyeAxis;
      vec3 origin=eyePosition;
      if(perspectiveCamera<.5)origin+=(2.*eyeAxis+skyForward+skyRight*ndc.x+skyUp*ndc.y)*eyeDistance;
      float limit=background?1600.:clamp(dot(surfacePoint-origin,ray),0.,1600.);
      vec3 c=mix(color/12.92,pow(max((color+.055)/1.055,vec3(0.)),vec3(2.4)),step(vec3(.04045),color));
      c=aerialLight(c,origin,ray,limit);
      if(volumeControls.x>.5){
        vec3 light=beamScattering(origin,ray,limit);
        if(max(light.r,max(light.g,light.b))>0.){
          if(hdrView.x>0.)c/=max(vec3(.001),1.-c);
          return envOutput(c+light);
        }
      }
      return mix(12.92*c,1.055*pow(max(c,vec3(0.)),vec3(1./2.4))-.055,step(vec3(.0031308),c));
    }
    vec3 skyRadiance(vec3 ray){
      if(hdrView.x>0.)return envOutput(hdrLight(envUV(ray),0.));
      vec3 pano=texture2D(skyMap,envUV(ray)).rgb;
      float disk=(1.-smoothstep(.00445059-solarAA,.00445059+solarAA,length(ray-sun)))*sunIntensity*step(0.,ray.y);
      vec3 discColor=vec3(1.,.985,.94)*pow(max(sunColor,vec3(0.)),vec3(.454545));
      return mix(pano,discColor*max(1.,sunGain),disk*min(1.,sunGain));
    }
  `;
  const skyVert=`precision highp float;attribute vec2 pos;void main(){gl_Position=vec4(pos,1.,1.);}`;
  const skyFrag=`precision highp float;${skyShader}void main(){vec3 c=hasSky>.5?skyRadiance(screenRay()):back;gl_FragColor=vec4(applyAtmosphere(c,vec3(0.),true),1.);}`;
  const previewFrag = `
    precision highp float;
    ${skyShader}
    varying vec4 opening;
    varying vec3 world; varying vec3 normal; varying vec3 lightCoord; varying vec2 texUV; varying float ambientVisibility;
    uniform vec3 base,ink;
    uniform float material; uniform float roughness; uniform float metalness; uniform float opacity; uniform float scaleY; uniform float baseY; uniform float mode; uniform float chosen; uniform float isFloor; uniform float grid;
    uniform float textured; uniform float cutoff; uniform float texel; uniform float worldPerPx;
    uniform vec3 footA; uniform vec3 footB; uniform vec3 boxCenterA;uniform vec3 boxCenterB;uniform vec3 halfA;uniform vec3 halfB;uniform vec2 boxAxis;uniform float owner; uniform sampler2D colorMap;
    uniform sampler2D sceneProbe;uniform vec3 probeCenter;uniform float useProbe,groundY,lowQuality,coatedGlass;
    uniform sampler2D detailMap;uniform float useDetail,sourceRough,fresnel0,specularLevel,probeLodScale,unlitGain;uniform vec2 irradianceGain;
    uniform vec4 surfaceParams;uniform vec2 clearcoat;uniform sampler2D metallicMap;
    // Broad runoff patches and finer longitudinal roughness on a wet road, in metres.
    float asphaltHash(vec2 q){vec3 p=fract(q.xyx*.1031);p+=dot(p,p.yzx+33.33);return fract((p.x+p.y)*p.z);}
    float asphaltNoise(vec2 p){vec2 i=floor(p),u=fract(p);u=u*u*(3.-2.*u);
      return mix(mix(asphaltHash(i),asphaltHash(i+vec2(1,0)),u.x),mix(asphaltHash(i+vec2(0,1)),asphaltHash(i+vec2(1,1)),u.x),u.y);}
    vec3 toLinear(vec3 c){return mix(c/12.92,pow((max(c,vec3(0.))+.055)/1.055,vec3(2.4)),step(vec3(.04045),c));}
    vec3 toDisplay(vec3 c){return envOutput(c);}
    uniform vec3 ambientCube[6];uniform float hasAmbientCube;
    vec3 skyDiffuse(vec3 n){
      vec3 k=vec3(n.x*hdrView.w-n.z*hdrView.z,n.y,n.x*hdrView.z+n.z*hdrView.w);
      return (hdrView.x>0.?hdrView.x*hdrGains.x:1.)*(k.x*k.x*(k.x>=0.?ambientCube[0]:ambientCube[1])+
        k.y*k.y*(k.y>=0.?ambientCube[2]:ambientCube[3])+k.z*k.z*(k.z>=0.?ambientCube[4]:ambientCube[5]));
    }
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
      // Older WebGL1 drivers lack screen derivatives. Build an orthogonal
      // frame aligned with the same world axes as the UV fallback.
      vec3 a=abs(n);
      vec3 t=a.y>=a.x&&a.y>=a.z?vec3(1.,0.,0.):
        a.x>=a.z?vec3(0.,0.,-sign(n.x)):vec3(sign(n.z),0.,0.);
      t=normalize(t-n*dot(n,t));
      return normalize(t*xy.x+cross(n,t)*xy.y+n*sqrt(max(0.,1.-dot(xy,xy))));
    }
    uniform vec2 solarPenumbraScale;
    float sunGap(vec2 pixel,vec2 slope){
      vec2 uv=clamp((pixel+.5)*texel,vec2(.5*texel),vec2(1.-.5*texel));
      float z=unpackShadow(texture2D(shadowMap,uv).rgb);
      return lightCoord.z+dot(uv-lightCoord.xy,slope)-z-shadowDepthBias;
    }
    float shadowAt(vec2 slope){
      if(shadowReady<.5 || min(lightCoord.x,lightCoord.y)<0. || max(lightCoord.x,lightCoord.y)>1. || lightCoord.z>1. || lightCoord.z<0.)return 1.;
      vec2 pixel=lightCoord.xy/texel-.5,base=floor(pixel),f=fract(pixel);
      vec4 gaps=vec4(sunGap(base,slope),sunGap(base+vec2(1,0),slope),
                     sunGap(base+vec2(0,1),slope),sunGap(base+vec2(1),slope));
      vec4 shade=step(vec4(0.),gaps);
      float sharp=1.-mix(mix(shade.x,shade.y,f.x),mix(shade.z,shade.w,f.x),f.y);
      vec2 search=clamp(lightCoord.z*solarPenumbraScale/texel,vec2(1.),vec2(16.));
      const mat2 turn=mat2(-.737369,.675490,-.675490,-.737369);
      vec2 disk=vec2(.866025,.5);float blocks=dot(shade,vec4(1.)),separation=dot(max(gaps,vec4(0.)),vec4(1.));
      float taps=volumeControls.y<5.?4.:8.;
      for(int i=0;i<8;i++){
        if(float(i)>=taps)break;
        float gap=sunGap(floor(pixel+.5+disk*sqrt((float(i)+.5)/taps)*search),slope);
        if(gap>0.){blocks+=1.;separation+=gap;}disk=turn*disk;
      }
      if(blocks==0.)return 1.;
      vec2 radius=min((separation/blocks)*solarPenumbraScale/texel,vec2(24.));
      if(max(radius.x,radius.y)<.8)return sharp;
      if(blocks==4.+taps && all(lessThan(radius,.5*search)))return 0.;
      taps=volumeControls.y<5.?8.:16.;
      float sum=0.;disk=vec2(.258819,.965926);
      for(int i=0;i<16;i++){
        if(float(i)>=taps)break;
        vec2 tap=floor(pixel+.5+disk*sqrt((float(i)+.5)/taps)*radius);disk=turn*disk;
        sum+=step(sunGap(tap,slope),0.);
      }
      return mix(sharp,sum/taps,smoothstep(.8,2.,max(radius.x,radius.y)));
    }
    float contact(vec3 foot){vec2 d=(world.xz-foot.xy)/max(foot.z,1.);return exp(-dot(d,d)*1.6);}
    // Height-correlated Smith visibility. The emitter covers a finite solid angle.
    vec3 emitterSpecular(vec3 n,vec3 v,vec3 l,float rough,vec3 f0,float angularRadius){
      float nl=max(dot(n,l),0.),nv=max(dot(n,v),.001);
      if(nl<=0.)return vec3(0.);
      vec3 halfVector=v+l;vec3 h=halfVector*inversesqrt(max(dot(halfVector,halfVector),.000001));
      float vh=clamp(dot(v,h),0.,1.);
      float alpha=max(.0025,rough*rough);
#ifndef GL_FRAGMENT_PRECISION_HIGH
      alpha=max(.025,alpha);
#endif
      float a2=alpha*alpha;
      vec3 nh=cross(n,h);
      float den=dot(nh,nh)+a2*pow(max(dot(n,h),0.),2.);
      float alphaLight=min(1.,alpha+.5*angularRadius);
      float lobe=min(250.,(alpha/alphaLight)*alpha/max(den,.000001));
      float distribution=lobe*lobe*.318309886;
      float lambdaV=nl*sqrt(a2+(1.-a2)*nv*nv);
      float lambdaL=nv*sqrt(a2+(1.-a2)*nl*nl);
      vec3 fresnel=f0+(vec3(1.)-f0)*pow(1.-vh,5.);
      return fresnel*(nl*distribution*.5/max(lambdaV+lambdaL,.00001));
    }
    vec3 sphereSpecular(vec3 n,vec3 v,vec3 toCenter,float radius,float rough,vec3 f0){
      float distanceToCenter=max(length(toCenter),.001);
      vec3 reflection=reflect(-v,n);
      vec3 toRay=reflection*max(dot(toCenter,reflection),0.)-toCenter;
      vec3 representative=toCenter+toRay*min(.999,radius/max(length(toRay),.0001));
      return emitterSpecular(n,v,representative/max(.0001,length(representative)),rough,f0,min(1.,radius/distanceToCenter));
    }
    vec3 ggx(vec3 n,vec3 v,vec3 sunDirection,float rough,vec3 f0){
      return sphereSpecular(n,v,sunDirection,.00465,rough,f0);
    }
    // Analytic approximation of the split-sum GGX environment response (Epic).
    vec3 environmentBRDF(vec3 f0,float nv,float rough){
      vec4 r=vec4(-1.,-.0275,-.572,.022)*rough+vec4(1.,.0425,1.04,-.04);
      float lobe=min(r.x*r.x,exp2(-9.28*nv))*r.x+r.y;
      vec2 ab=vec2(-1.04,1.04)*lobe+r.zw;
      float grazing=clamp(50.*max(max(f0.r,f0.g),f0.b),0.,1.);
      float whiteFurnace=clamp(ab.x+ab.y,.12,1.);
      return clamp((f0*ab.x+grazing*ab.y)*(1.+f0*(1./whiteFurnace-1.)),0.,1.);
    }
    vec3 pointLighting(vec3 n,vec3 v,float rough,vec3 f0,vec3 diffuse,vec3 coatNormal,vec2 coat){
      vec3 contribution=vec3(0.);
      vec3 receiverNormal=normal;
#ifdef SURFACE_DERIVATIVES
      // The plane that generated depth can differ from smoothed vertex normals or a normal map.
      vec3 faceNormal=cross(dFdx(world),dFdy(world));
      if(dot(faceNormal,faceNormal)>1e-16)receiverNormal=normalize(faceNormal);
#endif
      for(int i=0;i<4;i++){
        vec4 lamp=pointColors[i],source=pointPositions[i];if(lamp.a<=0.)continue;
        vec3 delta=source.xyz-world;float d2=dot(delta,delta);
        float r2=d2/(source.w*source.w);if(r2>=1.)continue;
        float edge=1.-r2*r2;
        vec3 l=delta*inversesqrt(max(d2,1e-8));
        float cone=coneFactor(-l,pointDirections[i]);if(cone<=0.)continue;
        float cosine=dot(n,l);
        if(cosine<=0.&&(coat.x<=0.||dot(coatNormal,l)<=0.))continue;
        float radius=sourceRadii[i];
        vec3 brdf=diffuse*max(cosine,0.)*.318309886+sphereSpecular(n,v,delta,radius,rough,f0);
        if(coat.x>0.)brdf=mix(brdf,sphereSpecular(coatNormal,v,delta,radius,coat.y,vec3(1.)),coat.x);
        float visibility=lightVisibility(i,shadowSpots[i],spotShadowVP[i],world,l,source,pointDirections[i].w,radius,receiverNormal);
        contribution+=visibility*brdf*lamp.rgb*(lamp.a*cone*edge*edge/max(radius*radius,d2));
      }
      return contribution;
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
      vec3 env=hdrView.x>0.?hdrLight(envUV(ray),lod):
        toLinear(hasSky>.5?texture2D(skyMap,skyUV(ray)).rgb:mix(vec3(.40,.43,.40),vec3(.64,.76,.83),smoothstep(-.43,.37,ray.y)));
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
      float lod=log2(1.+rough*rough*max(probeLodScale,hdrView.x>0.?128.:0.));vec3 central=glassEnvironment(r,lod);
      if(rough<=(lowQuality>.5?.28:.085))return central;
      vec3 t=normalize(cross(r,abs(r.y)<.95?vec3(0.,1.,0.):vec3(1.,0.,0.)))*rough*rough*.72;
      vec3 b=cross(r,t);
      vec3 side=glassEnvironment(normalize(r+t),lod)+glassEnvironment(normalize(r-t),lod);
      if(lowQuality>.5)return central*.5+side*.25;
      return central*.4+.15*(side+glassEnvironment(normalize(r+b),lod)+glassEnvironment(normalize(r-b),lod));
    }
    vec4 shadeSurface(){
      vec4 imageColor=vec4(1.0);if(textured>.5)imageColor=texture2D(colorMap,texUV);
      vec3 towardEye=perspectiveCamera>.5?eyePosition-world:eyeAxis;
      vec3 eye=normalize(towardEye);
      vec3 n=normalize(normal);
      // The room is visible only to a ray crossing its own pane, 20 cm in front.
      // Other surfaces have a constant zero aperture.
      if(opening.x+opening.y>0.){
        float facing=dot(eye,n);
        if(facing<=0.||(perspectiveCamera>.5&&dot(towardEye,n)<.20))discard;
        vec3 tangent=vec3(n.z,0.,-n.x);
        vec2 shift=.20*vec2(dot(eye,tangent),eye.y);
        if(any(lessThan(opening*facing+vec4(shift.x,-shift.x,shift.y,-shift.y),vec4(0.))))discard;
      }
      if(!gl_FrontFacing)n=-n;
      // The clear layer follows the mesh normal, independently of base normal mapping.
      vec3 coatNormal=n;
      float coatRough=max(clearcoat.y,.055);
#ifdef SURFACE_DERIVATIVES
      if(clearcoat.x>0.){
        vec3 dx=dFdx(coatNormal),dy=dFdy(coatNormal);
        coatRough=sqrt(sqrt(min(1.,pow(coatRough,4.)+min(.025,.25*(dot(dx,dx)+dot(dy,dy))))));
      }
#endif
      vec4 detail=vec4(.5,.5,roughness,1.);
      if(useDetail>.5&&mode<.5){detail=texture2D(detailMap,texUV);n=mappedNormal(n,(detail.rg*255.-128.)/127.*surfaceParams.y);}
      bool water=material>8.5;
      if(water&&mode<.5){
        vec2 p=world.xz*surfaceParams.x;
        // Two crossing capillary wave trains in metres. Only their slope contributes.
        float s=.052*cos(dot(p,vec2(2.4,.9)))+.022*cos(dot(p,vec2(-3.1,4.7)));
        float t=.024*cos(dot(p,vec2(.7,3.8)))+.016*cos(dot(p,vec2(2.9,-1.7)));
        n=normalize(n+vec3(s,0.,t)*surfaceParams.y*abs(n.y));
      }
      float metal=surfaceParams.w>.5?texture2D(metallicMap,texUV).r:metalness;
      float normalVariance=0.;
#ifdef SURFACE_DERIVATIVES
      vec3 nx=dFdx(n),ny=dFdy(n);
      normalVariance=min(.025,.25*(dot(nx,nx)+dot(ny,ny)));
#endif
      // The receiver plane uses geometric derivatives, independent of normal maps.
      vec3 plane;
#ifdef SURFACE_DERIVATIVES
      plane=cross(dFdx(lightCoord),dFdy(lightCoord));
#elif defined(GL_FRAGMENT_PRECISION_HIGH)
      vec3 rx=vec3(lightVP[0].x,lightVP[1].x,lightVP[2].x),ry=vec3(lightVP[0].y,lightVP[1].y,lightVP[2].y);
      vec3 rz=vec3(lightVP[0].z,lightVP[1].z,lightVP[2].z);
      plane=vec3(dot(normal,rx)/dot(rx,rx),dot(normal,ry)/dot(ry,ry),dot(normal,rz)/dot(rz,rz));
#else
      plane=vec3(0.,0.,1.);
#endif
      vec2 sunSlope=abs(plane.z)>1e-20?clamp(-plane.xy/plane.z,vec2(-32.),vec2(32.)):vec2(0.);
      if(imageColor.a<cutoff)discard;
      float lit=clamp(dot(n,sun),0.,1.);float sh=shadowAt(sunSlope);
      if(isFloor>.5){
        float shade=(1.-sh)*.092*sunGain+max(contact(footA),contact(footB))*.085*skyGain;
        vec3 c=(hasSky>.5?skyRadiance(screenRay()):back)-vec3(shade)*vec3(1.03,.99,.91);
        if(grid>.5){float localPx=worldPerPx*(perspectiveCamera>.5?max(.006,dot(eyePosition-world,eyeAxis)/eyeDistance):1.);vec2 cells=abs(fract(world.xz/10.+.5)-.5)*10.;float line=1.-smoothstep(localPx*.20,localPx*1.10,min(cells.x,cells.y));
          vec2 big=abs(fract(world.xz/50.+.5)-.5)*50.;float major=1.-smoothstep(localPx*.28,localPx*1.20,min(big.x,big.y));float fade=1.-smoothstep(.7,2.5,localPx);c-=vec3((.058*line+.037*major)*fade);}
        return vec4(c,1.);
      }
      if(mode>1.5){return vec4(mix(vec3(.925,.929,.908),vec3(.79,.81,.79),(.35-.25*n.y)*(1.-.18*lit)),1.);}
      float hemi=clamp(.5+.5*n.y,0.,1.);float sunlight=hasSky>.5?sunIntensity:1.;
      float soft=max(0.,(.73+.095*hemi)*skyGain+(.225*lit*sunlight*(.48+.52*sh)-.045*(1.-sh))*sunGain);
      float rough=clamp(roughness+(useDetail>.5?detail.b-sourceRough:0.),.045,.99);
      float film=0.;
      if(material>7.5&&!water&&mode<.5){
        vec2 q=vec2(world.x+.16*world.z,world.z);
        film=smoothstep(.22,.80,.62*asphaltNoise(q*vec2(.52,.095))+.38*asphaltNoise(q*vec2(1.7,.31)));
        rough=mix(min(.90,rough+.38),.085,film);
        n=normalize(n+vec3((asphaltNoise(q*vec2(3.2,.9))-.5)*.045,0.,(asphaltNoise(q*vec2(1.3,1.8))-.5)*.022));
      }
      // Broaden a subpixel highlight in projected microfacet slope space.
      float width2=pow(rough,4.);
      float slopeVariance=width2/(1.-width2)+normalVariance;
      rough=sqrt(sqrt(slopeVariance/(1.+slopeVariance)));
      vec3 reflected=reflect(-eye,n);
      vec3 c;
      float alpha=mode<.5?opacity*imageColor.a:1.;
      if(mode>.5){
        vec3 clay=mix(vec3(.82,.81,.775),vec3(.91,.90,.853),hemi*.6+.2);
        c=clay*soft+vec3(.018,.015,.009)*lit*sunGain;
      }else if(material>6.5&&material<7.5){
        c=base*imageColor.rgb;
        if(unlitGain!=1.){
          vec3 radiance=toLinear(c)*unlitGain;
          c=mix(12.92*radiance,1.055*pow(radiance,vec3(1./2.4))-.055,step(vec3(.0031308),radiance));
        }
      }else if(material<.5||water){
        vec3 env=filteredEnvironment(reflected,rough);
        float f0=fresnel0>=0.?fresnel0:mix(.04,.07317073,coatedGlass);
        float fres=f0+(1.-f0)*pow(1.-clamp(abs(dot(n,eye)),0.,1.),5.);
        // Imported optical IOR describes the effective material; legacy glass approximates four interfaces.
        float doublePane=fresnel0>=0.?fres:4.*fres/(1.+3.*fres);
        float reflectedShare=clamp((doublePane+.10*metal*(1.-doublePane))*(1.-.18*rough),0.,.985)*smoothstep(0.,.06,opacity);
        float bodyShare=(1.-reflectedShare)*opacity,cover=reflectedShare+bodyShare;
        vec3 body=base*vec3(.36,.46,.52)*(.84+.16*hemi)*(.8*skyGain+.2*sunGain);
        if(water)body=base*mix(.55,.93,hemi)*(.8*skyGain+.2*sunGain);
        if(textured>.5)body*=imageColor.rgb;
        vec3 energy=(env*reflectedShare+toLinear(body)*bodyShare)/max(cover,.00001);
        energy+=pointLighting(n,eye,rough,vec3(f0),vec3(0.),n,vec2(0.))/max(.0001,cover);
        // The original HDR panorama already includes its sun in the specular probe.
        if(hdrView.x<=0.)energy+=ggx(n,eye,sun,rough,vec3(f0))*.36*sh*sunlight*irradianceGain.y*sunColor;
        c=toDisplay(energy);
        alpha=cover*imageColor.a;
      }else{
        vec3 pigment=toLinear(base)*toLinear(imageColor.rgb)*(1.-.36*film);
        float facing=clamp(abs(dot(n,eye)),0.,1.);
        float spec=specularLevel*detail.a;vec3 spec0=mix(vec3((fresnel0<0.?.04:fresnel0)*spec),pigment,metal);
        // Rough surfaces retain broad sky illumination, smooth metal resolves local geometry.
        vec3 up=normalize(vec3(n.x,.55+max(n.y,0.),n.z));
        vec3 ambient=vec3(.36+.20*hemi)*irradianceGain.x;
        if(hasAmbientCube>.5)ambient=skyDiffuse(n);
        else if(hasSky>.5)ambient=(vec3(.15+.06*hemi)*irradianceGain.x+.60*toLinear(texture2D(skyMap,skyUV(up)).rgb))*(.83+.17*hemi);
        vec3 direct=sunColor*((hdrView.x>0.?1.:.83)*lit*sh*sunlight*irradianceGain.y);
        // The bake measures first-hit visibility; allow residual indirect light from surrounding surfaces.
        float indirectVisibility=mix(.45,1.,ambientVisibility);
        vec3 energy=pigment*(1.-metal)*(vec3(1.)-spec0)*(ambient*indirectVisibility+direct);
        vec3 reflectance=environmentBRDF(spec0,facing,rough);
        float specVisibility=clamp(pow(facing+ambientVisibility,exp2(-16.*rough-1.))-1.+ambientVisibility,0.,1.);
        vec3 env=metal>.1?filteredEnvironment(reflected,rough):glassEnvironment(normalize(mix(reflected,up,rough*rough*.58)),0.);
        energy+=env*reflectance*specVisibility;
        if(hdrView.x<=0.)energy+=ggx(n,eye,sun,rough,spec0)*sh*sunlight*irradianceGain.y*sunColor;
        float coatWeight=0.;
        if(clearcoat.x>0.){
          float nv=clamp(abs(dot(coatNormal,eye)),0.,1.);
          // KHR_materials_clearcoat: IOR 1.5 gives F0=.04. Apply Fresnel once.
          coatWeight=clearcoat.x*(.04+.96*pow(1.-nv,5.));
          float visibility=clamp(pow(nv+ambientVisibility,exp2(-16.*coatRough-1.))-1.+ambientVisibility,0.,1.);
          vec3 coatLight=filteredEnvironment(reflect(-eye,coatNormal),coatRough)*visibility;
          if(hdrView.x<=0.)coatLight+=ggx(coatNormal,eye,sun,coatRough,vec3(1.))*sh*sunlight*irradianceGain.y*sunColor;
          energy=mix(energy,coatLight,coatWeight);
        }
        energy+=pointLighting(n,eye,rough,spec0,pigment*(1.-metal)*(vec3(1.)-spec0),coatNormal,vec2(coatWeight,coatRough));
        c=toDisplay(energy);
      }
      float rim=pow(1.-abs(dot(eye,n)),2.7);
      if(chosen>.5)c=mix(c,ink,.12+.18*rim);
      if(hasSky>.5&&mode>.5)c*=mix(vec3(1.),sunColor,.22*lit*sunlight*sunGain);
      return vec4(c,alpha);
    }
    void main(){
      vec4 surface=shadeSurface();
      if(isFloor>.5||mode<=1.5)surface.rgb=clamp(applyAtmosphere(surface.rgb,world,false),0.,1.);
      gl_FragColor=surface;
    }
  `;
  const solidVert = `precision highp float;attribute vec3 pos;attribute vec3 norm;attribute vec2 uv;uniform mat4 vp;varying vec2 texUV;varying vec3 casterWorld;${materialUV}void main(){texUV=materialUV(pos,norm,uv);casterWorld=pos;gl_Position=vp*vec4(pos,1.);}`;
  const depthFrag = `precision highp float;varying vec2 texUV;varying vec3 casterWorld;uniform sampler2D colorMap;uniform float cutoff,shadowCoverage;
    float bayer2(vec2 xy){vec2 b=mod(xy,2.);return 2.*b.x+3.*b.y-4.*b.x*b.y;}
    void main(){
      float opacity=shadowCoverage;
      if(cutoff>0.){float a=texture2D(colorMap,texUV).a;if(a<cutoff)discard;if(cutoff<.1)opacity*=a;}
      if(opacity<.99999){
        // Stratified coverage in light texels keeps both faces of a thin pane
        // correlated. Separate spatial cells decorrelate distant layers.
        vec3 cell=floor(casterWorld*.25);vec2 xy=floor(gl_FragCoord.xy)+vec2(cell.x+3.*cell.z,cell.y+5.*cell.z);
        float rank=(16.*bayer2(xy)+4.*bayer2(floor(xy*.5))+bayer2(floor(xy*.25))+.5)/64.;
        if(opacity<rank)discard;
      }
      float z=gl_FragCoord.z,mid=fract(z*255.);
#ifdef GL_FRAGMENT_PRECISION_HIGH
      float low=fract(mid*255.);gl_FragColor=vec4(z-mid/255.,mid-low/255.,low,1.);
#else
      gl_FragColor=vec4(z-mid/255.,mid,0.,1.);
#endif
    }`;
  // Filter the already-composited background before adding the surface reflection.
  const glassFilterFrag = `precision highp float;
    varying vec3 world,normal;varying vec2 texUV;
    uniform vec3 eyePosition,eyeAxis;uniform float perspectiveCamera,cutoff,textured;
    uniform vec4 volumeOptics;uniform sampler2D colorMap;
    void main(){
      float coverage=textured>.5?texture2D(colorMap,texUV).a:1.;
      if(coverage<cutoff)discard;
      vec3 eye=normalize(perspectiveCamera>.5?eyePosition-world:eyeAxis);
      float facing=clamp(abs(dot(normalize(normal),eye)),0.,1.);
      float insideCos=sqrt(max(.0001,1.-volumeOptics.w*(1.-facing*facing)));
      vec3 transmission=exp(-volumeOptics.rgb/insideCos);
      vec3 display=mix(12.92*transmission,1.055*pow(transmission,vec3(1./2.4))-.055,step(vec3(.0031308),transmission));
      gl_FragColor=vec4(mix(vec3(1.),display,coverage),1.);
    }`;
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
    else{gl.disableVertexAttribArray(index);if(size===1)gl.vertexAttrib1f(index,constant[0]);else if(size===2)gl.vertexAttrib2f(index,constant[0],constant[1]);else if(size===4)gl.vertexAttrib4fv(index,constant);else gl.vertexAttrib3f(index,...constant);}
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
    const draw=typedIndices(mesh.renderIndices||mesh.indices,mesh.positions),line=typedIndices(mesh.edges,mesh.positions);
    const v={pos:buffer(mesh.positions),norm:mesh.normals?buffer(mesh.normals):null,uv:mesh.uvs?buffer(mesh.uvs):null,ao:mesh.ao?buffer(mesh.ao):null,
      aperture:mesh.apertures?buffer(mesh.apertures):null};
    for(const [item,onlyPos] of [[draw,false],[line,true]])if(item?.indices){
      item.pos=expanded(mesh.positions,item.indices,3);if(!onlyPos){item.norm=expanded(mesh.normals,item.indices,3);item.uv=expanded(mesh.uvs,item.indices,2);item.ao=expanded(mesh.ao,item.indices,1);item.aperture=expanded(mesh.apertures,item.indices,4);}
      delete item.indices;
    }
    return {v,draw,line,src:mesh};
  }
  function issue(mesh,pg,lines=false,first=0,count,override){
    const op=lines?gl.LINES:gl.TRIANGLES,it=override||(lines?mesh.line:mesh.draw);if(!it)return;
    const length=count??it.count;if(!length)return;
    const src=it.pos?it:mesh.v;
    attribute(pg.a.pos,src.pos,3);attribute(pg.a.norm,src.norm,3,[0,1,0]);attribute(pg.a.uv,src.uv,2);attribute(pg.a.visibility,src.ao,1,[1],gl.UNSIGNED_BYTE);
    attribute(pg.a.aperture,src.aperture,4,[0,0,0,0]);
    if(it.buf){gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,it.buf);gl.drawElements(op,length,it.type,first*(it.type===gl.UNSIGNED_SHORT?2:4));}
    else gl.drawArrays(op,first,length);
  }
  function filterGlassBackground(part,mat){
    const pg=programs.glassFilter,mesh=part.src;
    gl.useProgram(pg.pr);bindMaterial(pg,mat,mesh);
    gl.uniformMatrix4fv(pg.u.vp,false,frame.m);
    gl.uniform3fv(pg.u.eyeAxis,frame.view);gl.uniform3fv(pg.u.eyePosition,frame.eye||cam.target);
    gl.uniform1f(pg.u.perspectiveCamera,frame.perspective?1:0);
    gl.uniform1f(pg.u.textured,mat.loaded?1:0);gl.uniform4fv(pg.u.volumeOptics,mat.volume);
    gl.blendFuncSeparate(gl.ZERO,gl.SRC_COLOR,gl.ZERO,gl.ONE);
    gl.enable(gl.CULL_FACE);gl.cullFace(gl.BACK);issue(part,pg);
    if(part.glassBack===undefined){
      const indices=window.RamenkiSurface.volumeBackFaces(mesh);
      part.glassBack=indices===mesh.indices?part.draw:indices?typedIndices(indices,mesh.positions):null;
      if(part.glassBack?.indices){
        const back=part.glassBack;
        back.pos=expanded(mesh.positions,indices,3);back.norm=expanded(mesh.normals,indices,3);back.uv=expanded(mesh.uvs,indices,2);
        delete back.indices;
      }
    }
    if(part.glassBack){gl.cullFace(gl.FRONT);issue(part,pg,false,0,undefined,part.glassBack);}
    gl.disable(gl.CULL_FACE);gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(programs.main.pr);
  }
  // Surface maps hold linear data. Pack them once into RG normal, B roughness,
  // A specular level. Raw, bottom-up bytes avoid browser alpha premultiplication.
  async function loadSurfaceMap(mat,limit) {
    const keys=["normalMap","roughnessMap","reflectionMap","metallicMap"];
    if(!keys.some(key=>mat[key]))return null;
    const images=await Promise.all(keys.map(async key=>{
      if(!mat[key])return null;
      const image=new Image();image.crossOrigin="anonymous";image.src=mat[key];await image.decode();return image;
    }));
    const extent=images.filter(Boolean).reduce((a,b)=>a.width*a.height>=b.width*b.height?a:b);
    const scale=Math.min(1,limit/Math.max(extent.width,extent.height));
    const size=n=>Math.min(limit,2**Math.round(Math.log2(Math.max(1,n*scale))));
    const width=size(extent.width),height=size(extent.height);
    const staging=document.createElement("canvas");staging.width=width;staging.height=height;
    const ctx=staging.getContext("2d",{willReadFrequently:true});
    const channels=images.map(image=>{
      if(!image)return null;
      ctx.clearRect(0,0,width,height);ctx.drawImage(image,0,0,width,height);return ctx.getImageData(0,0,width,height).data;
    });
    const [normal,rough,spec,metal]=channels;
    const data=(normal||rough||spec)?new Uint8Array(4*width*height):null;
    const metallic=metal?new Uint8Array(4*width*height):null;
    const defaultRough=128;
    for(let y=0;y<height;y++)for(let x=0;x<width;x++){
      const src=(y*width+x)*4,dst=((height-1-y)*width+x)*4;
      if(data){
        data[dst]=normal?normal[src]:128;data[dst+1]=normal?normal[src+1]:128;
        data[dst+2]=rough?rough[src]:defaultRough;data[dst+3]=spec?spec[src]:255;
      }
      if(metallic){metallic[dst]=metallic[dst+1]=metallic[dst+2]=metal[src];metallic[dst+3]=255;}
    }
    return {width,height,data,metallic};
  }
  function materialFresnel(mat){
    const ior=Number(mat?.ior);
    if(ior>=1&&ior<=5)return ((ior-1)/(ior+1))**2;
    if(mat?.roleName==="water"&&!(mat.fresnel0>=0))return .02037;
    return mat?.fresnel0??(mat?.roleName==="water"?.02037:.04);
  }
  // Middle gray is neutral in an authored roughness map. FBX keeps its imported calibration.
  function roughnessBaseline(mat){return mat?.roughnessMap&&!mat.custom?(mat.sourceRoughness??.5):128/255;}
  let surfaceFilterExt=null,surfaceFilterMax=1;
  function finishSurfaceMips(){
    gl.generateMipmap(gl.TEXTURE_2D);
    const level=Math.min(surfaceFilterMax,qualityCaps[state.qualityEffective].anisotropy);
    if(surfaceFilterExt&&level>1)gl.texParameterf(gl.TEXTURE_2D,surfaceFilterExt.TEXTURE_MAX_ANISOTROPY_EXT,level);
  }
  function linearMapGL(packed,bytes){
    const tex=gl.createTexture();gl.activeTexture(gl.TEXTURE4);gl.bindTexture(gl.TEXTURE_2D,tex);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,packed.width,packed.height,0,gl.RGBA,gl.UNSIGNED_BYTE,bytes);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);finishSurfaceMips();
    return tex;
  }
  async function uploadSurfaceGL(mat,texture,revision) {
    const packed=await loadSurfaceMap(mat,Math.min(qualityCaps[state.qualityEffective].texture,gl.getParameter(gl.MAX_TEXTURE_SIZE)));
    if(!packed||lost||revision!==generation||mat.tex!==texture)return;
    if(packed.data)mat.surfaceTexture=linearMapGL(packed,packed.data);
    if(packed.metallic)mat.metallicTexture=linearMapGL(packed,packed.metallic);
    requestRender();
  }
  const glMaterialSlots=[];
  function disposeMaterialGL(mat){
    if(!mat)return;
    for(const key of ["tex","surfaceTexture","metallicTexture"]){
      if(mat[key]&&gl.isTexture(mat[key]))gl.deleteTexture(mat[key]);
      mat[key]=null;
    }
    mat.loaded=false;mat.textureAlpha=undefined;
  }
  function refreshMaterialTextures(index){
    if(modern){modern.refreshMaterialTextures(index);return;}
    if(!gl||lost||!probeTextures)return;
    disposeMaterialGL(glMaterialSlots[index]);
    const mat=materials[index];glMaterialSlots[index]=mat;
    if(mat)makeTexture(mat);
    shadowDirty=true;requestRender();
  }
  function makeTexture(material) {
    gl.activeTexture(gl.TEXTURE1);
    const tex=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,tex);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([255,255,255,255]));
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);material.tex=tex;material.loaded=false;
    material.surfaceTexture=null;material.metallicTexture=null;
    if(material.normalMap||material.roughnessMap||material.reflectionMap||material.metallicMap){
      uploadSurfaceGL(material,tex,generation).catch(error=>console.warn("ProVision surface map",material.name,error.message));
    }
    if(!material.texture)return;
    const img=new Image(),revision=generation;img.crossOrigin="anonymous";img.onload=()=>{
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
      finishSurfaceMips();material.loaded=true;shadowDirty=true;requestRender();
    };img.src=material.texture;
  }
  function allocateShadow(requested) {
    const max=Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE),gl.getParameter(gl.MAX_RENDERBUFFER_SIZE)),size=Math.min(max,requested);
    const fb=gl.createFramebuffer(),tex=gl.createTexture(),dep=gl.createRenderbuffer();
    gl.bindTexture(gl.TEXTURE_2D,tex);gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,size,size,0,gl.RGBA,gl.UNSIGNED_BYTE,null);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER,fb);gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,tex,0);
    gl.bindRenderbuffer(gl.RENDERBUFFER,dep);gl.renderbufferStorage(gl.RENDERBUFFER,webgl2?gl.DEPTH_COMPONENT24:gl.DEPTH_COMPONENT16,size,size);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.RENDERBUFFER,dep);
    const ok=gl.checkFramebufferStatus(gl.FRAMEBUFFER)===gl.FRAMEBUFFER_COMPLETE;gl.bindFramebuffer(gl.FRAMEBUFFER,null);
    return {fb,tex,dep,size,ok:ok&&size>1};
  }
  function makeShadow(){
    makeLightMatrix();
    return allocateShadow(targetShadowSize());
  }
  function makeLightMatrix(){
    const sun=unit(sunDir);sunDir=sun;const theta=Math.atan2(sun[0],sun[2]),phi=Math.asin(sun[1]);
    // A ground shadow lies on the same light ray as its caster. Only depth
    // needs extension for low sun. Fit XY to actual mesh bounds in light space.
    const ax=basis(theta,phi),volume=blankBounds();
    for(const part of meshes)for(const p of corners(part.bounds)){
      const light=[dot(p,ax.right),dot(p,ax.up),dot(p,ax.view)];expand(volume,light);
      const travel=Math.min(sceneScale*5,Math.max(0,p[1]-floorY)/Math.max(sun[1],.001));
      expand(volume,[light[0],light[1],light[2]-travel]);
    }
    const c=center(volume),ext=dimensions(volume).map(v=>Math.max(v*.51,sceneScale*.005));
    // light-space depth and UVs have different extents. Convert the angular
    // radius of the sun into a UV radius per unit of blocker/receiver separation.
    const solarSlope = Math.tan(.00465);
    solarPenumbraScale[0]=solarSlope*ext[2]/ext[0];
    solarPenumbraScale[1]=solarSlope*ext[2]/ext[1];
    const target=add(add(mul(ax.right,c[0]),mul(ax.up,c[1])),mul(ax.view,c[2]));
    lightMatrix=orthoFrame(target,basis(theta,phi),ext[1],ext[0]/ext[1],ext[2]).m;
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
  function uploadHDRTexture(source){
    const texture=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,texture);
    for(const [level,mip] of source.mips.entries())gl.texImage2D(gl.TEXTURE_2D,level,gl.RGBA,mip.width,mip.height,0,gl.RGBA,gl.UNSIGNED_BYTE,mip.pixels);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.REPEAT);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    return texture;
  }
  function updateSkyTexture(){
    const version=daylight?.version??null;
    if(skyVersion===version&&skyTexture)return;
    if(skyOnlyTexture){gl.deleteTexture(skyOnlyTexture);skyOnlyTexture=null;}
    gl.activeTexture(gl.TEXTURE2);
    if(daylight?.hdri){
      if(skyTexture)gl.deleteTexture(skyTexture);
      skyTexture=uploadHDRTexture(daylight);
      if(daylight.skyOnly)skyOnlyTexture=uploadHDRTexture(daylight.skyOnly);
      skyWidth=0;skyHeight=0;
    }else if(daylight&&skyTexture&&skyWidth===daylight.width&&skyHeight===daylight.height){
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
    gl.activeTexture(gl.TEXTURE6);gl.bindTexture(gl.TEXTURE_2D,spotTarget?.ok?spotTarget.tex:probeTextures.none);
    gl.uniform1i(u.spotAtlas,6);gl.uniform1f(u.spotAtlasTexel,spotTarget?1/spotTarget.size:1);
    gl.uniform4fv(u.shadowSpots,spotMask);gl.uniformMatrix4fv(u["spotShadowVP[0]"],false,spotUniforms);
    gl.uniform4fv(u.fogParameters,fogUniform);
    gl.uniform4fv(u.fogLayer,fogLayer);gl.uniform4fv(u.fogScene,fogScene);gl.uniform4fv(u.sourceRadii,sourceRadii);
    gl.uniformMatrix4fv(u.lightVP,false,lightMatrix);
    gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,shadow.tex);
    gl.uniform1i(u.shadowMap,0);gl.uniform1f(u.shadowReady,shadow.ok?1:0);
    gl.uniform4fv(u["pointPositions[0]"],pointPositions);
    gl.uniform4fv(u["pointColors[0]"],pointColors);
    gl.uniform4fv(u["pointDirections[0]"],pointDirections);
    gl.uniform4fv(u.pointVolumes,pointVolumes);gl.uniform4fv(u.volumeControls,volumeControls);
    gl.uniform3fv(u.eyeAxis,frame.view);gl.uniform3fv(u.eyePosition,frame.eye||cam.target);
    gl.uniform1f(u.perspectiveCamera,frame.perspective?1:0);gl.uniform1f(u.eyeDistance,frame.distance||1);
    gl.uniform3fv(u.back,BACK);
    const turn=daylight?.hdri?hdrSettings.rotation/360:0;
    gl.uniform4f(u.hdrView,daylight?.hdri?2**hdrSettings.exposure:0,turn,Math.sin(turn*TAU),Math.cos(turn*TAU));
    gl.uniform2f(u.hdrGains,skySettings.skyBrightness,skyOnlyTexture?skySettings.sunBrightness:skySettings.skyBrightness);
    gl.activeTexture(gl.TEXTURE7);gl.bindTexture(gl.TEXTURE_2D,skyOnlyTexture||skyTexture);gl.uniform1i(u.skyOnlyMap,7);
    if(u.hasAmbientCube)gl.uniform1f(u.hasAmbientCube,daylight?.ambient?1:0);
    if(daylight?.ambient&&u["ambientCube[0]"])gl.uniform3fv(u["ambientCube[0]"],daylight.ambient);
    gl.activeTexture(gl.TEXTURE2);gl.bindTexture(gl.TEXTURE_2D,skyTexture);gl.uniform1i(u.skyMap,2);
    if(u.hasSky)gl.uniform1f(u.hasSky,daylight?1:0);
    gl.uniform3fv(u.skyForward,sub(mul(frame.view,-1),mul(frame.up,frame.lens*tan)));
    gl.uniform3fv(u.skyRight,mul(frame.right,tan*frame.aspect));gl.uniform3fv(u.skyUp,mul(frame.up,tan));
    gl.uniform2f(u.inverseViewport,1/canvas.width,1/canvas.height);
    gl.uniform3fv(u.sun,sunDir);gl.uniform3fv(u.sunColor,daylight?.sunColor||[1,1,1]);
    gl.uniform1f(u.sunIntensity,daylight?.intensity??1);
    if(u.skyGain)gl.uniform1f(u.skyGain,daylight?skySettings.skyBrightness**(1/2.2):1);
    gl.uniform1f(u.sunGain,directSunGain()**(1/2.2));
    gl.uniform1f(u.solarAA,clamp(1.6*tan/canvas.height,.00002,.016));
  }
  function drawSky(){
    const pg=programs.sky;gl.useProgram(pg.pr);skyUniforms(pg);
    gl.depthMask(false);attribute(pg.a.pos,skyTriangle,2);
    gl.drawArrays(gl.TRIANGLES,0,3);gl.depthMask(true);
  }
  function bindMaterial(pg,mat,mesh){
    gl.uniform4f(pg.u.surfaceParams,mat.uvScale??1,mat.normalScale??1,mesh.uvs?0:1,mat.metallicTexture?1:0);
    gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,mat.tex);gl.uniform1i(pg.u.colorMap,1);
    gl.uniform1f(pg.u.cutoff,mat.loaded?(mat.textureAlpha==="mask"?.31:mat.textureAlpha==="blend"?.01:0):0);
  }
  function startDepthPass(target,clear=true){
    gl.bindFramebuffer(gl.FRAMEBUFFER,target.fb);gl.clearColor(1,1,1,1);
    gl.disable(gl.DITHER);gl.disable(gl.BLEND);gl.enable(gl.DEPTH_TEST);gl.depthMask(true);gl.disable(gl.CULL_FACE);
    if(clear)gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);gl.useProgram(programs.depth.pr);
  }
  function drawCasters(matrix,local){
    const pg=programs.depth;gl.uniformMatrix4fv(pg.u.vp,false,matrix);
    const clip=local?window.RamenkiSurface.clipPlanes(matrix):null;
    for(const part of gpu){
      const mat=materials[part.src.mat];
      if((mat.opacity<=.025&&!mat.volume)||part.src.apertures||part.src.road5Context&&!state.road5)continue;
      if(clip&&!window.RamenkiSurface.intersectsFrustum(part.src.bounds,clip))continue;
      const v=mat.roleName==="glass"?mat.volume:null;
      const transmission=v?.[3]>0 ? .2126*Math.exp(-v[0])+.7152*Math.exp(-v[1])+.0722*Math.exp(-v[2]) : 1;
      gl.uniform1f(pg.u.shadowCoverage,1-(1-mat.opacity)*transmission);
      bindMaterial(pg,mat,part.src);issue(part,pg);
    }
  }
  function depthPass() {
    if(!shadow.ok)return;
    startDepthPass(shadow);gl.viewport(0,0,shadow.size,shadow.size);drawCasters(lightMatrix,false);
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);
  }
  let spotTarget=null,spotTileSize=0,spotRevision=-1;
  const slotRevisions=new Int32Array(4).fill(-1);
  const spotMask=new Float32Array(4),spotUniforms=new Float32Array(64);
  function updateSpotAtlas(dirty){
    const settings=getSpotShadows();
    if(settings.size!==spotTileSize){
      if(spotTarget){gl.deleteFramebuffer(spotTarget.fb);gl.deleteTexture(spotTarget.tex);gl.deleteRenderbuffer(spotTarget.dep);}
      gl.activeTexture(gl.TEXTURE6);
      spotTarget=settings.size>1?allocateShadow(settings.size*2):null;
      spotTileSize=settings.size;spotRevision=-1;spotMask.fill(0);slotRevisions.fill(-1);
    }
    if(!spotTarget?.ok||(!dirty&&settings.version===spotRevision))return;
    const tile=spotTarget.size/2;
    startDepthPass(spotTarget,false);gl.enable(gl.SCISSOR_TEST);
    for(const [index,slot] of settings.slots.entries()){
      if(!slot){spotMask[index]=0;slotRevisions[index]=-1;continue;}
      if(!dirty&&slotRevisions[index]===slot.version)continue;
      const x=(index%2)*tile,y=Math.floor(index/2)*tile;
      const omni=slot.type==="point",side=omni?Math.floor(tile/3):tile;
      gl.scissor(x,y,tile,tile);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
      for(const [face,matrix] of slot.matrices.entries()){
        gl.viewport(x+(face%3)*side,y+Math.floor(face/3)*side,side,side);
        drawCasters(matrix,true);
      }
      if(!omni)spotUniforms.set(slot.matrices[0],index*16);
      spotMask[index]=omni?2:1;slotRevisions[index]=slot.version;
    }
    gl.disable(gl.SCISSOR_TEST);gl.bindFramebuffer(gl.FRAMEBUFFER,null);spotRevision=settings.version;
  }
  function floorGroup(id) {
    const b=bounds.get(id);if(!valid(b))return [1e8,1e8,1];const c=center(b),d=dimensions(b);return [c[0],c[2],Math.max(d[0],d[2])*.85];
  }
  function setupGPU(){
    generation++;
    surfaceFilterExt=gl.getExtension("EXT_texture_filter_anisotropic")||gl.getExtension("WEBKIT_EXT_texture_filter_anisotropic");
    surfaceFilterMax=surfaceFilterExt?gl.getParameter(surfaceFilterExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT):1;
    spotTarget=null;spotTileSize=0;spotRevision=-1;spotMask.fill(0);
    const derivatives=webgl2?"#define SURFACE_DERIVATIVES 1\n":gl.getExtension("OES_standard_derivatives")?"#extension GL_OES_standard_derivatives : enable\n#define SURFACE_DERIVATIVES 1\n":"";
    const lod=webgl2?"#define PROBE_SAMPLE(s,uv,level) textureLod(s,uv,level)\n":gl.getExtension("EXT_shader_texture_lod")?"#extension GL_EXT_shader_texture_lod : enable\n#define PROBE_SAMPLE(s,uv,level) texture2DLodEXT(s,uv,level)\n":"#define PROBE_SAMPLE(s,uv,level) texture2D(s,uv)\n";
    programs={main:program(previewVert,lod+derivatives+previewFrag),depth:program(solidVert,depthFrag),line:program(solidVert,lineFrag),sky:program(skyVert,skyFrag)};
    programs.glassFilter=program(previewVert,glassFilterFrag);
    skyTriangle=buffer(new Float32Array([-1,-1,3,-1,-1,3]));skyTexture=null;skyOnlyTexture=null;skyVersion=null;
    gl.activeTexture(gl.TEXTURE3);probeTextures={none:panoramaTexture(null)};
    if(reflections)for(const key of ["tall","short"])probeTextures[key]=panoramaTexture(reflections[key],true);
    gl.activeTexture(gl.TEXTURE0);
    hasUint=webgl2||!!gl.getExtension("OES_element_index_uint");
    glMaterialSlots.length=0;materials.forEach((mat,i)=>{glMaterialSlots[i]=mat;makeTexture(mat);});
    gpu.length=0;for(const mesh of meshes)gpu.push(upload(mesh));
    floorMesh=upload(floorGeometry());
    shadow=makeShadow();shadowDirty=true;strokeBuffers=[];areaBuffers=[];syncStrokes();syncAreas();gl.depthFunc(gl.LEQUAL);
  }
  function floorGeometry(){
    const big=sceneScale*24,y=floorY,[gx,,gz]=center(baseBounds);
    return {positions:new Float32Array([gx-big,y,gz-big,gx-big,y,gz+big,gx+big,y,gz+big,gx+big,y,gz-big]),normals:new Float32Array([0,1,0,0,1,0,0,1,0,0,1,0]),indices:new Uint32Array([0,1,2,0,2,3])};
  }
  function draw(now){
    volumeControls[1]=state.qualityEffective==="low"?4:state.qualityEffective==="medium"?8:12;
    queued=0;if(lost||(!gl&&!modern)||!state.ready)return;
    if(animation){
      const a=animation,t=a.time?clamp((now-a.start)/a.time,0,1):1,k=t*t*(3-2*t);
      cam={theta:a.from.theta+(a.to.theta-a.from.theta)*k,phi:a.from.phi+(a.to.phi-a.from.phi)*k,
        span:Math.exp((1-k)*Math.log(a.from.span)+k*Math.log(a.to.span)),target:a.from.target.map((v,i)=>v+(a.to.target[i]-v)*k)};
      if(t<1)previewVolumeMotion();
      else {animation=null;endVolumePreview();}
    }
    refreshFrame();refreshDaylight();
    if(modern){
      try{modern.draw({frame,canvas,state,light:lightMatrix,footA:floorGroup("tall"),footB:floorGroup("short"),boxes:towerBoxes,axis:towerAxis,sun:sunDir,sky:daylight,reflections,floorY,
        hdri:hdrSettings,atmosphere,solarPenumbraScale,spotShadows:getSpotShadows(),
        skyBrightness:daylight?skySettings.skyBrightness:1,sunBrightness:directSunGain(),hdriSunBrightness:skySettings.sunBrightness,
        height:dimensions(baseBounds)[1],minY:baseBounds.min[1],background:BACK,worldPx:2*cam.span/layoutHeight,updateShadow:shadowDirty,
        distance:m=>dot(center(m.bounds||bounds.get(m.group)),frame.view),marks:[...areaBuffers,...strokeBuffers]});}
      catch(error){recoverWebGPU(error.message);return;}
      shadowDirty=false;emit("change");announceCamera();if(animation)requestRender();return;
    }
    updateSpotAtlas(shadowDirty);
    if(shadowDirty){depthPass();shadowDirty=false;}
    gl.enable(gl.DITHER);gl.bindFramebuffer(gl.FRAMEBUFFER,null);gl.viewport(0,0,canvas.width,canvas.height);gl.clearColor(...BACK,1);
    gl.depthMask(true);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);gl.enable(gl.DEPTH_TEST);gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);updateSkyTexture();
    const pg=programs.main;gl.useProgram(pg.pr);skyUniforms(pg);
    gl.uniform2f(pg.u.irradianceGain,daylight?skySettings.skyBrightness:1,directSunGain());
    gl.uniform2fv(pg.u.solarPenumbraScale,solarPenumbraScale);
    gl.uniform1f(pg.u.lowQuality,state.qualityEffective==="low"?1:0);
    gl.uniform1f(pg.u.groundY,reflections?.groundY??floorY);gl.activeTexture(gl.TEXTURE3);gl.bindTexture(gl.TEXTURE_2D,probeTextures.none);gl.uniform1i(pg.u.sceneProbe,3);
    gl.uniform1f(pg.u.scaleY,dimensions(baseBounds)[1]);gl.uniform1f(pg.u.baseY,baseBounds.min[1]);
    gl.uniformMatrix4fv(pg.u.vp,false,frame.m);gl.uniformMatrix4fv(pg.u.lightVP,false,lightMatrix);
    gl.uniform3fv(pg.u.ink,tint);
    gl.uniform3fv(pg.u.footA,floorGroup("tall"));gl.uniform3fv(pg.u.footB,floorGroup("short"));
    gl.uniform2fv(pg.u.boxAxis,towerAxis);
    gl.uniform3fv(pg.u.boxCenterA,towerBoxes[0].center);gl.uniform3fv(pg.u.halfA,towerBoxes[0].half);
    gl.uniform3fv(pg.u.boxCenterB,towerBoxes[1].center);gl.uniform3fv(pg.u.halfB,towerBoxes[1].half);
    gl.uniform1f(pg.u.worldPerPx,2*cam.span/layoutHeight);gl.uniform1f(pg.u.grid,state.grid?1:0);
    gl.uniform1f(pg.u.texel,1/shadow.size);gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,shadow.tex);
    gl.uniform1i(pg.u.shadowMap,0);gl.uniform1f(pg.u.shadowReady,shadow.ok?1:0);
    gl.uniform1f(pg.u.mode,state.mode==="model"?0:state.mode==="clay"?1:2);
    gl.activeTexture(gl.TEXTURE4);gl.bindTexture(gl.TEXTURE_2D,probeTextures.none);gl.uniform1i(pg.u.detailMap,4);
    gl.activeTexture(gl.TEXTURE5);gl.bindTexture(gl.TEXTURE_2D,probeTextures.none);gl.uniform1i(pg.u.metallicMap,5);
    gl.uniform1f(pg.u.isFloor,0);
    const clip=window.RamenkiSurface.clipPlanes(frame.m);
    const activeParts=gpu.filter((part,i)=>(state.road5||i<projectMeshCount)&&window.RamenkiSurface.intersectsFrustum(part.src.bounds,clip));
    const translucent=[];
    function drawPart(part,mat,blend){
      if(blend&&mat.volume&&mat.opacity<.995)filterGlassBackground(part,mat);
      bindMaterial(pg,mat,part.src);
      gl.uniform1f(pg.u.roughness,mat.roughness);gl.uniform1f(pg.u.metalness,mat.metalness);gl.uniform1f(pg.u.opacity,mat.opacity);
      const detail=mat.surfaceTexture;
      gl.activeTexture(gl.TEXTURE4);gl.bindTexture(gl.TEXTURE_2D,detail||probeTextures.none);
      gl.activeTexture(gl.TEXTURE5);gl.bindTexture(gl.TEXTURE_2D,mat.metallicTexture||probeTextures.none);
      gl.uniform1f(pg.u.useDetail,detail?1:0);gl.uniform1f(pg.u.sourceRough,roughnessBaseline(mat));gl.uniform1f(pg.u.fresnel0,materialFresnel(mat));gl.uniform1f(pg.u.specularLevel,mat.specularLevel??1);
      gl.uniform2f(pg.u.clearcoat,mat.clearcoat??0,mat.clearcoatRoughness??.1);
      gl.uniform1f(pg.u.owner,part.src.group==="tall"?0:part.src.group==="short"?1:2);
      const probe=(mat.roleName==="glass"||mat.roleName==="water"||mat.metalness>.1||mat.metallicTexture)&&reflections?.[part.src.group];
      gl.activeTexture(gl.TEXTURE3);gl.bindTexture(gl.TEXTURE_2D,probe?probeTextures[part.src.group]:probeTextures.none);
      gl.uniform1f(pg.u.probeLodScale,probe?probe.width*.125:0);gl.uniform1f(pg.u.useProbe,probe?1:0);gl.uniform3fv(pg.u.probeCenter,probe?probe.center:[0,0,0]);
      gl.uniform1f(pg.u.material,mat.wetAsphalt?8:mat.unlit?7:ROLES[mat.roleName]);gl.uniform3fv(pg.u.base,mat.color);
      if(mat.unlit)gl.uniform1f(pg.u.unlitGain,mat.interiorCard?state.interiorGlow:1);
      gl.uniform1f(pg.u.coatedGlass,mat.architecturalCoating?1:0);
      gl.uniform1f(pg.u.textured,mat.loaded?1:0);gl.uniform1f(pg.u.chosen,part.src.group===state.selected?1:0);
      const pairedStart=part.src.pairedIndexStart??part.draw.count;
      if(blend&&mat.roleName==="glass"&&state.qualityEffective!=="low"){
        // An FBX part can contain both sides of a tower. Composite the far panes first.
        gl.enable(gl.CULL_FACE);gl.cullFace(gl.FRONT);issue(part,pg,false,0,pairedStart);
        gl.cullFace(gl.BACK);issue(part,pg);gl.disable(gl.CULL_FACE);
      }else if(pairedStart<part.draw.count){
        issue(part,pg,false,0,pairedStart);
        gl.enable(gl.CULL_FACE);gl.cullFace(gl.BACK);
        issue(part,pg,false,pairedStart,part.draw.count-pairedStart);gl.disable(gl.CULL_FACE);
      }else issue(part,pg);
    }
    for(const part of activeParts){
      if(!part.draw)continue;
      const mat=materials[part.src.mat];
      if(state.mode==="model"&&(mat.opacity<.995||mat.textureAlpha==="blend"))translucent.push(part);
      else drawPart(part,mat,false);
    }
    // Opaque depth rejects expensive fog on hidden ground and sky. Glass still
    // composites onto a complete, fogged background.
    if(cam.phi>-.03){
      gl.uniform1f(pg.u.useDetail,0);gl.uniform1f(pg.u.isFloor,1);gl.uniform1f(pg.u.material,1);
      gl.uniform1f(pg.u.textured,0);gl.uniform1f(pg.u.cutoff,0);
      gl.depthFunc(gl.LESS);issue(floorMesh,pg);gl.depthFunc(gl.LEQUAL);gl.uniform1f(pg.u.isFloor,0);
    }
    if(daylight||fogUniform[3]>0){drawSky();gl.useProgram(pg.pr);}
    if(translucent.length){
      gl.enable(gl.BLEND);gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);gl.depthMask(false);
      translucent.sort((a,b)=>dot(sub(center(a.src.bounds),center(b.src.bounds)),frame.view));
      for(const part of translucent)drawPart(part,materials[part.src.mat],true);
    }
    const lp=programs.line;gl.useProgram(lp.pr);gl.uniformMatrix4fv(lp.u.vp,false,frame.m);
    gl.enable(gl.BLEND);gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);gl.depthMask(false);
    if(state.mode==="wire"||state.selected){
      for(const part of activeParts){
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
      if(dy)previewVolumeMotion();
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
      previewVolumeMotion();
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
      }else if(!pointerPositions.size){gesture=null;canvas.classList.remove("is-dragging");endVolumePreview();}
    }
    canvas.addEventListener("pointerup",ev=>end(ev,false));canvas.addEventListener("pointercancel",ev=>end(ev,true));
    canvas.addEventListener("lostpointercapture",ev=>end(ev,true));canvas.addEventListener("pointerleave",ev=>{if(gesture?.kind==="reserved")end(ev,true);});
    canvas.addEventListener("dblclick",ev=>{if(markedTool()||state.tool==="material-picker"||!cameraControl)return;const [x,y]=local(ev),g=pick(x,y);if(g)focus(g);else setPreset("overview");});
  }
  function volumeMotionPixels(){
    const budget=qualityCaps[state.qualityEffective].motionPixels;
    // WebGL performs the local shadow comparisons in the fragment shader.
    return state.backend==="webgpu"?budget:budget*.68;
  }
  function sizeDrawingBuffer(){
    const cap=qualityCaps[state.qualityEffective],budget=volumePreview?volumeMotionPixels():cap.pixels;
    const dpr=Math.min(cap.dpr,window.devicePixelRatio||1,Math.sqrt(budget/(layoutWidth*layoutHeight)));
    const w=Math.max(1,Math.round(layoutWidth*dpr)),h=Math.max(1,Math.round(layoutHeight*dpr));
    if(canvas.width===w&&canvas.height===h)return false;
    canvas.width=w;canvas.height=h;return true;
  }
  function endVolumePreview(){
    if(!volumePreview)return;
    clearTimeout(volumePreviewTimer);volumePreview=false;
    sizeDrawingBuffer();requestRender();
  }
  function previewVolumeMotion(){
    if(state.quality!=="auto"||activeVolumeLights<3||!state.ready)return;
    if(!volumePreview){
      if(canvas.width*canvas.height<volumeMotionPixels()*1.12)return;
      volumePreview=true;sizeDrawingBuffer();
    }
    clearTimeout(volumePreviewTimer);
    volumePreviewTimer=setTimeout(endVolumePreview,240);
  }
  function resize() {
    const r=canvas.getBoundingClientRect();if(r.width<1||r.height<1)return;
    const layoutChanged=r.width!==layoutWidth||r.height!==layoutHeight;
    layoutWidth=r.width;layoutHeight=r.height;
    if(!sizeDrawingBuffer()&&!layoutChanged)return;
    if(layoutChanged&&baseBounds){
      referenceSpan=chooseView("overview").span;
      if(cam&&state.preset!=="custom"){animation=null;cam=chooseView(state.preset,state.preset==="focus"?state.selected:null);}
      refreshFrame();
    }
    requestRender();
  }
  function reflectionBoxes(){
    let ca=0,sa=0;
    for(const mesh of meshes)if(!mesh.road5Context&&["tall","short"].includes(mesh.group)&&materials[mesh.mat].roleName==="glass"&&mesh.normals){
      for(let i=0;i<mesh.normals.length;i+=12)if(Math.abs(mesh.normals[i+1])<.12){
        const a=4*Math.atan2(mesh.normals[i+2],mesh.normals[i]);ca+=Math.cos(a);sa+=Math.sin(a);
      }
    }
    const ang=Math.atan2(sa,ca)/4,c=Math.cos(ang),u=Math.sin(ang);towerAxis=[c,u];
    towerBoxes=["tall","short"].map(group=>{
      const b=blankBounds();for(const mesh of meshes)if(mesh.group===group&&!mesh.road5Context){
        const p=mesh.positions;for(let i=0;i<p.length;i+=3)expand(b,[p[i]*c+p[i+2]*u,p[i+1],-p[i]*u+p[i+2]*c]);
      }
      if(!valid(b))return {center:[0,0,0],half:[0,0,0]};
      const v=center(b);return {center:[v[0]*c-v[2]*u,v[1],v[0]*u+v[2]*c],half:mul(dimensions(b),.5)};
    });
  }

  function readScene(data) {
    if(!Array.isArray(data?.meshes)||!data.meshes.length)throw new Error("Файл геометрии сцены не прочитан.");
    // Both the renderer and interior-card generator consume typed geometry. Drop the
    // encoded transport strings once loaded and share these arrays with picking.
    for (const mesh of data.meshes) {
      mesh.positions=decode(mesh.positions,Float32Array);
      mesh.normals=decode(mesh.normals,Float32Array);
      mesh.indices=decode(mesh.indices,Uint32Array);
      if(mesh.edges)mesh.edges=decode(mesh.edges,Uint32Array);
      if(mesh.uvs)mesh.uvs=decode(mesh.uvs,Float32Array);
    }
    const interiors=window.ProVisionRoad5Interiors?.create(data);
    state.hasInteriorCards=!!interiors?.meshes.length;
    const allMaterials=[...(data.materials||[]),...(interiors?.materials||[])];
    projectMaterialCount=(data.materials||[]).length||1;
    const sourceMaterials=new Map(),probes=window.ProVisionReflections;
    if(probes?.tall&&probes.short&&probes.sourceHash&&probes.sourceHash===(data.metadata?.sourceSHA256||data.metadata?.sourceHash))reflections=probes;
    for(const mat of allMaterials){
      const roleName=mat.role==="terrain"?"ground":identify(mat);
      sourceMaterials.set(mat.id,materials.length);
      materials.push({...mat,roleName,color:parseHex(mat.color),interiorCard:!!interiors?.materials.includes(mat)});
    }
    if(!materials.length)materials.push({id:0,roleName:"stone",color:[.85,.85,.83]});
    for(const [i,mat] of materials.entries()){
      materialLookup.set(String(mat.id??i),i);
      mat.architecturalCoating=!!reflections&&mat.roleName==="glass"&&["Glass_Base","Стекло - Прозрачное"].includes(mat.name);
      mat.roughness=clamp(Number(mat.roughness??({glass:.18,metal:.27,wood:.59,stone:.64,foliage:.77,ground:.83,paving:.75,water:.07}[mat.roleName]??.5)),0,1);
      mat.sourceRoughness=mat.roughness;
      mat.clearcoat=Number.isFinite(mat.clearcoat)?clamp(mat.clearcoat,0,1):0;
      mat.clearcoatRoughness=Number.isFinite(mat.clearcoatRoughness)?clamp(mat.clearcoatRoughness,0,1):.1;
      mat.thickness=clamp(Number(mat.thickness)||0,0,2);mat.attenuationDistance=clamp(Number(mat.attenuationDistance)||1,.001,10000);
      mat.attenuationColor=mat.attenuationColor||"#ffffff";mat.volume=glassVolume(mat);
      const spec=mat.sourceReflection;
      mat.specularLevel=Array.isArray(spec)&&spec.length===3?clamp(.2126*spec[0]+.7152*spec[1]+.0722*spec[2],0,1):1;
      const ior=Number(mat.ior);
      mat.fresnel0=Number.isFinite(ior)&&ior>=1&&ior<=5?((ior-1)/(ior+1))**2:-1;
      mat.metalness=clamp(Number(mat.metalness??(mat.roleName==="metal"?.80:mat.roleName==="glass"?.16:mat.roleName==="water"?0:.02)),0,1);
      mat.opacity=clamp(Number(mat.opacity??(mat.roleName==="water"?.34:1)),0,1);
      mat.wetAsphalt=false;
      materialDefaults.push({color:[...mat.color],roughness:mat.roughness,metalness:mat.metalness,opacity:mat.opacity,
        thickness:mat.thickness,attenuationDistance:mat.attenuationDistance,attenuationColor:mat.attenuationColor,volume:mat.volume,ior:mat.ior,fresnel0:mat.fresnel0,
        clearcoat:mat.clearcoat,clearcoatRoughness:mat.clearcoatRoughness,roleName:mat.roleName,wetAsphalt:mat.wetAsphalt});
    }
    baseBounds=blankBounds();for(const group of GROUPS)bounds.set(group,blankBounds());
    const bakedAO=window.ProVisionAO;
    const aoMeshes=bakedAO?.sourceHash&&bakedAO.sourceHash===data.metadata?.sourceSHA256&&bakedAO.meshes?.length===data.meshes.length?bakedAO.meshes:null;
    const allMeshes=[...data.meshes,...(interiors?.meshes||[])];
    for(const [sourceIndex,mesh] of allMeshes.entries()){
      const positions=decode(mesh.positions,Float32Array),indices=decode(mesh.indices,Uint32Array);
      if(!positions||!indices)continue;
      const road5Context=sourceIndex>=data.meshes.length;
      if(road5Context&&!indices.length)continue;
      if(!road5Context)projectMeshCount++;
      const group=typeof mesh.group==="string"&&mesh.group.trim()?mesh.group:"site";
      if(!bounds.has(group))bounds.set(group,blankBounds());
      const supplied=mesh.bounds,partBounds=blankBounds();
      if(supplied?.min?.length===3&&supplied.max?.length===3&&supplied.min.every((a,i)=>Number.isFinite(a)&&Number.isFinite(supplied.max[i])&&a<=supplied.max[i]))union(partBounds,supplied);
      else for(let i=0;i<positions.length;i+=3)for(let k=0;k<3;k++){partBounds.min[k]=Math.min(partBounds.min[k],positions[i+k]);partBounds.max[k]=Math.max(partBounds.max[k],positions[i+k]);}
      if(!road5Context)union(bounds.get(group),partBounds);
      const visibility=aoMeshes?.[sourceIndex],ao=visibility instanceof Uint8Array&&visibility.length===positions.length/3?visibility:null;
      meshes.push({name:mesh.name,group,road5Context,ao,bounds:partBounds,mat:sourceMaterials.get(mesh.material)??0,positions,normals:decode(mesh.normals,Float32Array),
        indices,edges:decode(mesh.edges,Uint32Array),uvs:decode(mesh.uvs,Float32Array),apertures:road5Context?mesh.apertures:null});
    }
    window.RamenkiSurface.classifyCoincidentFaces?.(meshes.slice(0,projectMeshCount));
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
    updateFogLayer();
    if(valid(t)&&valid(s)){const d=sub(center(s),center(t));orbitOverview=Math.atan2(-d[2],d[0])-.23;}else orbitOverview=.65;
    reflectionBoxes();surface=window.RamenkiSurface?.create(meshes.slice(0,projectMeshCount))||null;
  }
  let cameraControl=true,silentCamera=false,lastCameraKey="";
  const materialLookup=new Map(), materialDefaults=[], meshDefaults=[];
  const legacyAssignments=new Map(), librarySlots=new Map();
  let libraryAssignments={};
  function applyLibraryAssignments() {
    for(let i=0;i<projectMeshCount;i++){
      const selected=materialIndex(libraryAssignments[i]);
      meshes[i].mat=selected??legacyAssignments.get(i)??meshDefaults[i];
    }
    shadowDirty=true;requestRender();
  }
  function setProjectLibrary(definitions={},assignments={}) {
    for(const [id,index] of librarySlots){
      if(definitions[id] || !materials[index].custom)continue;
      const mat=materials[index];mat.custom=false;materialLookup.delete(id);
      mat.texture=mat.normalMap=mat.roughnessMap=mat.metallicMap=null;
      refreshMaterialTextures(index);
    }
    for(const item of Object.values(definitions)){
      const id=String(item.id);
      let index=librarySlots.get(id);
      if(index==null){
        if(materialLookup.has(id))continue;
        index=materials.length;materials.push({});librarySlots.set(id,index);
      }
      const mat=materials[index],maps=item.resolved||{};
      const bindings={texture:maps.baseColor||null,normalMap:maps.normal||null,roughnessMap:maps.roughness||null,metallicMap:maps.metalness||null};
      const reload=!mat.custom||Object.keys(bindings).some(k=>mat[k]!==bindings[k]);
      const ior=item.ior??1.5;
      Object.assign(mat,bindings,{id:item.id,custom:true,name:item.name,role:item.kind,roleName:item.kind,
        color:parseHex(item.color),roughness:item.roughness??.5,sourceRoughness:item.roughness??.5,
        metalness:item.metalness??0,opacity:item.opacity??1,ior,fresnel0:((ior-1)/(ior+1))**2,
        normalScale:item.normalScale??1,uvScale:item.uvScale??1,specularLevel:1});
      mat.clearcoat=item.clearcoat??0;mat.clearcoatRoughness=item.clearcoatRoughness??.1;
      mat.thickness=item.thickness??0;mat.attenuationDistance=item.attenuationDistance??1;
      mat.attenuationColor=item.attenuationColor??"#ffffff";mat.volume=glassVolume(mat);
      materialLookup.set(id,index);
      if(reload)refreshMaterialTextures(index);
    }
    libraryAssignments=assignments;applyLibraryAssignments();
  }
  function getAssignedMaterialId(index){return materials[meshes[index]?.mat]?.id;}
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
    if(cameraControl===!!enabled)return;
    cameraControl=!!enabled;if(!cameraControl){animation=null;gesture=null;pointerPositions.clear();canvas?.classList.remove("is-dragging");}
    requestRender();
  }
  function announceCamera(){
    const pose=getCamera(),key=pose&&pose.projection+":"+[pose.yaw,pose.pitch,pose.zoom,pose.fov,pose.shift,...pose.target].map(n=>n.toFixed(6)).join(",");
    if(key!==lastCameraKey&&!silentCamera&&cameraControl&&pose)window.dispatchEvent(new CustomEvent("ramenki:camera",{detail:pose}));
    lastCameraKey=key;silentCamera=false;
  }
  function getMaterials() {
    return materials.filter((m,i)=>i<projectMaterialCount||m.custom).map((m,i)=>({id:m.id??i,name:m.name??String(i),role:m.roleName||m.role||"paint",custom:!!m.custom,color:[...m.color],roughness:m.roughness,metalness:m.metalness,opacity:m.opacity,
      clearcoat:m.clearcoat,clearcoatRoughness:m.clearcoatRoughness,thickness:m.thickness,attenuationDistance:m.attenuationDistance,attenuationColor:m.attenuationColor,textureName:m.textureName||null}));
  }
  function materialIndex(id){return materialLookup.get(String(id));}
  function glassVolume(mat){
    if(mat.roleName!=="glass"||!(mat.thickness>0))return null;
    const color=parseHex(mat.attenuationColor||"#ffffff");
    if(color.every(c=>c===1))return null;
    const lengthRatio=mat.thickness/Math.max(.001,mat.attenuationDistance??1);
    const depth=color.map(c=>{
      const linear=c<=.04045?c/12.92:((c+.055)/1.055)**2.4;
      return Math.min(80,-Math.log(Math.max(1e-35,linear))*lengthRatio);
    });
    return [...depth,1/(Math.max(1,Number(mat.ior)||1.5)**2)];
  }
  function applyRoadMaterials(){
    for(let i=0;i<projectMaterialCount;i++){
      const mat=materials[i],preset=roadMaterials[mat.name];
      if(!preset)continue;
      Object.assign(mat,materialDefaults[i],state.road5?{...preset,color:parseHex(preset.color)}:{},projectMaterials.get(i));
      mat.volume=glassVolume(mat);
    }
    shadowDirty=true;
  }
  function setMaterial(id,patch={}) {
    const index=materialIndex(id);if(index==null||index>=projectMaterialCount&&!materials[index].custom)return false;const mat=materials[index],color=patch.color??patch.baseColor;
    const change={};
    if(color!==undefined){const c=parseHex(color);if(c.every(Number.isFinite))change.color=c.map(v=>clamp(v,0,1));}
    for(const key of ["roughness","metalness","opacity","clearcoat","clearcoatRoughness"])if(Number.isFinite(Number(patch[key]))&&patch[key]!=null)change[key]=clamp(Number(patch[key]),0,1);
    for(const [key,min,max] of [["thickness",0,2],["attenuationDistance",.001,10000],["ior",1,3]]){
      if(Number.isFinite(patch[key]))change[key]=clamp(patch[key],min,max);
    }
    if(/^#[a-f0-9]{6}$/i.test(patch.attenuationColor))change.attenuationColor=patch.attenuationColor;
    if(change.ior!==undefined)change.fresnel0=((change.ior-1)/(change.ior+1))**2;
    const shadowChanged=Object.keys(change).some(key=>["opacity","thickness","attenuationDistance","attenuationColor","ior"].includes(key)&&mat[key]!==change[key]);
    Object.assign(mat,change);mat.volume=glassVolume(mat);
    if(!mat.custom)projectMaterials.set(index,{...projectMaterials.get(index),...change,volume:mat.volume});
    if(shadowChanged)shadowDirty=true;
    requestRender();return true;
  }
  function assignMaterial(meshIndex,id) {
    const mat=materialIndex(id),part=meshes[Number(meshIndex)];if(!part||mat==null)return false;
    legacyAssignments.set(Number(meshIndex),mat);part.mat=materialIndex(libraryAssignments[meshIndex])??mat;shadowDirty=true;requestRender();return true;
  }
  function restoreMaterials(value={}) {
    projectMaterials.clear();legacyAssignments.clear();
    for(let i=0;i<materialDefaults.length;i++)Object.assign(materials[i],materialDefaults[i],{color:[...materialDefaults[i].color]});
    for(let i=0;i<meshes.length;i++)meshes[i].mat=meshDefaults[i];
    if(state.road5)applyRoadMaterials();
    const overrides=value?.overrides||{},assignments=value?.assignments||{};
    if(Array.isArray(overrides)){for(const entry of overrides)if(entry)setMaterial(entry.id,entry);}
    else{for(const [id,entry] of Object.entries(overrides))setMaterial(id,entry);}
    if(Array.isArray(assignments)){for(const [i,entry] of assignments.entries())if(entry!=null)assignMaterial(typeof entry==="object"?entry.meshIndex:i,typeof entry==="object"?entry.materialId:entry);}
    else{for(const [i,id] of Object.entries(assignments))assignMaterial(i,id?.materialId??id);}
    applyLibraryAssignments();return true;
  }


  const renderSessionKey=()=> "provision.render.session:"+location.pathname+":"+(window.provisionProjectId||"local");
  function rememberCamera(reason=""){
    try{sessionStorage.setItem(renderSessionKey(),JSON.stringify({pose:getCamera(),reason,road5:!!state.road5,preset:state.preset}));return true;}catch{return false;}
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
  function setShadowQuality(value){
    if(!shadowOptions.includes(value))return false;
    state.shadowQuality=value;
    try{localStorage.setItem("provision.render.shadows",value);}catch{}
    if(modern)modern.updateShadowSize();
    if(gl&&shadow&&!lost){
      gl.deleteFramebuffer(shadow.fb);gl.deleteTexture(shadow.tex);gl.deleteRenderbuffer(shadow.dep);
      shadow=makeShadow();
    }
    shadowDirty=true;requestRender();return true;
  }
  function setQuality(value){
    if(!qualityOptions.includes(value))return false;
    const previous=state.qualityEffective;state.quality=value;state.qualityEffective=value==="auto"?autoQuality():value;
    if(value!=="auto")endVolumePreview();
    try{localStorage.setItem("provision.render.quality",value);}catch{}
    if(previous!==state.qualityEffective){
      skyDirty=true;
      if(modern)modern.setQuality(state.qualityEffective);
      if(gl&&shadow&&!lost){
        gl.deleteFramebuffer(shadow.fb);gl.deleteTexture(shadow.tex);gl.deleteRenderbuffer(shadow.dep);
        shadow=makeShadow();shadowDirty=true;materials.forEach((mat,i)=>refreshMaterialTextures(i));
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
      skySettings=normalizedSky(skySettings,readStoredSky()||{});
      readScene(window.RAMENKI_MODEL);resize();referenceSpan=chooseView("overview").span;cam=chooseView("overview");refreshFrame();
      if(resume?.pose){
        if(resume.road5)setPreset("road5");
        if(resume.preset!=="road5"||!state.road5)setCamera(resume.pose,{silent:true});
      }else{
        const openingView=query.get("view")||(window.ProVisionRoad5Interiors?"road5":"overview");
        if(openingView!=="overview")setPreset(openingView);
      }
      state.backendReason=resume?.reason||(query.get("rendererRecovery")==="webgl"?"Восстановление рендера через WebGL.":"");
      if(state.backendPreference!=="webgl"&&!state.backendReason){
        let captured=false;
        try{
          if(!window.ProVisionWebGPU)throw new Error("Модуль WebGPU недоступен.");
          modernDevice=await window.ProVisionWebGPU.prepare(state.qualityEffective);makeLightMatrix();
          modernDevice.pushErrorScope("validation");
          modern=await window.ProVisionWebGPU.create(modernDevice,{meshes,materials,floor:floorGeometry(),textureAlphaMode,loadSurfaceMap,materialFresnel,roughnessBaseline,linearProbePixels,targetShadowSize},state.qualityEffective,requestRender,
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
  Object.assign(window.RamenkiViewer,{setProjectLibrary,getAssignedMaterialId,setShadowQuality,prepareHDRI,applyHDRI});
  Object.assign(window.RamenkiViewer,{setHDRI,setHDRISettings,setProjectAtmosphere,setInteriorGlow});
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start,{once:true});else start();
})();
