/* Native WebGPU backend. Camera matrices and all annotation coordinates are supplied in model space. */
(() => {
  "use strict";
  const shader = `
struct Globals {
  vp: mat4x4f, light: mat4x4f, eyeAxis: vec4f, eye: vec4f, sun: vec4f,
  back: vec4f, view: vec4f, footA: vec4f, footB: vec4f, towerA: vec4f,
  halfA: vec4f, towerB: vec4f, halfB: vec4f, axis: vec4f
};
struct Item { color: vec4f, props: vec4f, flags: vec4f, line: vec4f };
@group(0) @binding(0) var<uniform> g: Globals;
@group(1) @binding(0) var<uniform> item: Item;
@group(1) @binding(1) var albedo: texture_2d<f32>;
@group(1) @binding(2) var sampleColor: sampler;
@group(2) @binding(0) var shadowMap: texture_depth_2d;
@group(2) @binding(1) var shadowSampler: sampler_comparison;
struct Out { @builtin(position) position: vec4f, @location(0) world: vec3f, @location(1) normal: vec3f,
  @location(2) tex: vec2f, @location(3) shadow: vec3f };
fn clip(p: vec4f) -> vec4f {return vec4f(p.xy,(p.z+p.w)*.5,p.w);}
@vertex fn solid(@location(0) p:vec3f,@location(1) n:vec3f,@location(2) uv:vec2f)->Out {
  var o:Out; o.position=clip(g.vp*vec4f(p,1));o.world=p;o.normal=n;o.tex=uv;
  let light=g.light*vec4f(p,1);o.shadow=vec3f(light.x*.5+.5,.5-light.y*.5,light.z*.5+.5);return o;
}
struct ShadowVertex { @builtin(position) position: vec4f,@location(0) uv:vec2f };
@vertex fn shadowVert(@location(0) p:vec3f,@location(2) uv:vec2f)->ShadowVertex {
  var o:ShadowVertex;o.position=clip(g.light*vec4f(p,1));o.uv=uv;return o;
}
@fragment fn shadowFrag(i:ShadowVertex) {let tex=textureSample(albedo,sampleColor,i.uv);if(tex.a<item.flags.y||item.color.a<.025){discard;}}
fn contact(pos:vec3f, foot:vec4f)->f32 {let q=(pos.xz-foot.xy)/max(foot.z,.001);return exp(-dot(q,q)*1.6);}
fn shadows(uvz:vec3f,n:vec3f,floor:f32)->f32 {
  if(g.view.z<.5 || any(uvz.xy<vec2f(0)) || any(uvz.xy>vec2f(1)) || uvz.z>1. || uvz.z<0.){return 1.;}
  let bias=.00038+.00065*(1.-max(dot(n,g.sun.xyz),0.));let stepUV=select(1.8,8.,floor>.5)/vec2f(textureDimensions(shadowMap));
  var desktop=0.;for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){desktop+=textureSampleCompareLevel(shadowMap,shadowSampler,uvz.xy+vec2f(f32(x),f32(y))*stepUV,uvz.z-bias);}}
  return desktop/9.;
}
fn reflectTower(p:vec3f,ray:vec3f,c:vec3f,h:vec3f)->f32 {
  if(min(h.x,h.z)<=0.){return 0.;}let axis=g.axis.xy;let zAxis=vec2f(-axis.y,axis.x);let offset=p-c;
  let o=vec3f(dot(offset.xz,axis),offset.y,dot(offset.xz,zAxis));let d=vec3f(dot(ray.xz,axis),ray.y,dot(ray.xz,zAxis));
  let inv=select(vec3f(-1),vec3f(1),d>=vec3f(0))/max(abs(d),vec3f(.00001));let l=(-h-o)*inv;let hi=(h-o)*inv;
  let t0=min(l,hi);let t1=max(l,hi);let enter=max(max(t0.x,t0.y),max(t0.z,.02));let exit=min(min(t1.x,t1.y),t1.z);
  return smoothstep(0.,max(.001,g.eye.w*.017),exit-enter);
}
// Trowbridge–Reitz microfacet reflectance with Schlick Fresnel and Smith masking.
fn ggx(n:vec3f,v:vec3f,l:vec3f,rough:f32,f0:vec3f)->vec3f {
  let nL=max(dot(n,l),0.);let nV=max(dot(n,v),.001);let h=normalize(v+l);let nh=max(dot(n,h),0.);
  let a2=pow(max(.09,rough),4.);let d=a2/(3.14159265*pow(nh*nh*(a2-1.)+1.,2.)+.00001);
  let k=(rough+1.)*(rough+1.)*.125;let vis=nL/(nL*(1.-k)+k)*nV/(nV*(1.-k)+k);
  let f=f0+(vec3f(1)-f0)*pow(1.-max(dot(v,h),0.),5.);return min(vec3f(.8),f*(d*vis/(4.*nV*max(nL,.001))))*nL;
}
@fragment fn photograph(i:Out,@builtin(front_facing) front:bool)->@location(0) vec4f {
  let tex=textureSample(albedo,sampleColor,i.tex);if(tex.a<item.flags.y){discard;}
  let n=normalize(select(-i.normal,i.normal,front));let v=select(g.eyeAxis.xyz,normalize(g.eye.xyz-i.world),g.eyeAxis.w>.5);
  let lit=max(dot(n,g.sun.xyz),0.);let sh=shadows(i.shadow,n,item.flags.x);let rough=item.props.y;let metal=item.props.z;
  if(item.flags.x>.5){
    let shade=(1.-sh)*.092+max(contact(i.world,g.footA),contact(i.world,g.footB))*.085;
    var col=g.back.rgb-shade*vec3f(1.03,.99,.91);
    if(g.view.y>.5){let px=max(.001,g.view.x*select(1.,max(.008,dot(g.eye.xyz-i.world,g.eyeAxis.xyz)/g.view.w),g.eyeAxis.w>.5));
      let lines=abs(fract(i.world.xz/10.+.5)-.5)*10.;let big=abs(fract(i.world.xz/50.+.5)-.5)*50.;
      col-=(.058*(1.-smoothstep(px*.2,px*1.1,min(lines.x,lines.y)))+.037*(1.-smoothstep(px*.28,px*1.2,min(big.x,big.y))))*(1.-smoothstep(.7,2.5,px));}
    return vec4f(col,1);
  }
  let mode=g.back.w;let hemi=clamp(.5+.5*n.y,0.,1.);let illumination=.73+.095*hemi+.225*lit*(.48+.52*sh)-.045*(1.-sh);
  if(mode>1.5){return vec4f(mix(vec3f(.925,.929,.908),vec3f(.79,.81,.79),(.35-.25*n.y)*(1.-.18*lit)),1);}
  var color=item.color.rgb;let reflected=reflect(-v,n);let facing=abs(dot(n,v));let fres=pow(1.-facing,3.);
  let env=mix(vec3f(.46,.464,.424),vec3f(.67,.767,.815),smoothstep(-.51,.40,reflected.y))*(.73+.32*clamp(dot(reflected,normalize(vec3f(.78,.12,-.54)))*.59+.46,0.,1.));
  if(mode>.5){color=mix(vec3f(.82,.81,.775),vec3f(.91,.90,.853),hemi*.6+.2)*illumination+vec3f(.018,.015,.009)*lit;}
  else if(item.props.x<.5){
    let face=smoothstep(-.28,.90,dot(n,normalize(vec3f(.46,.03,-.89))));let height=clamp((i.world.y-g.sun.w)/max(g.eye.w,.001),0.,1.);
    let glass=mix(color*vec3f(.31,.425,.52),color*vec3f(1.17,1.21,1.23),.09+.49*face+.33*height);
    let sheen=pow(max(dot(reflected,normalize(vec3f(.60,.11,-.79))),0.),mix(15.,2.,rough));
    let optical=env*(.69+.18*face+.16*height)+vec3f(.055,.048,.038)*exp(-pow((reflected.y+.018)/.208,2.));
    color=mix(glass,optical,clamp(.16+.32*fres+.38*metal+.11*(1.-rough),.05,.94))*(.90+.085*sh+.035*lit)+(.012+.084*(1.-rough))*sheen;
    var other=0.;if(item.flags.z<.5){other=reflectTower(i.world,reflected,g.towerB.xyz,g.halfB.xyz);}else if(item.flags.z<1.5){other=reflectTower(i.world,reflected,g.towerA.xyz,g.halfA.xyz);}
    color=mix(color,color*vec3f(.81,.855,.90),other*(1.-rough)*.78)+ggx(n,v,g.sun.xyz,rough,vec3f(.04))*.14*sh;
    if(item.props.w>.5){color+=(tex.rgb-.5)*vec3f(.015,.019,.021);}
  }else{
    if(item.props.w>.5){color=mix(color,tex.rgb,select(.70,.93,item.props.x==4.));}
    let pigment=color;color=mix(color*illumination,env*mix(vec3f(1.),pigment,.53),metal*(.34+.40*(1.-rough)));
    color+=ggx(n,v,g.sun.xyz,rough,mix(vec3f(.04),pigment,metal))*(.34+.30*sh)+.015*fres*(1.-rough);
  }
  if(item.flags.w>.5){color=mix(color,vec3f(.77,.35,.22),.12+.18*pow(1.-facing,2.7));}
  return vec4f(clamp(color,vec3f(0),vec3f(1)),select(item.color.a*tex.a,1.,mode>.5));
}
@vertex fn lineVert(@location(0) p:vec3f)->@builtin(position) vec4f {var q=clip(g.vp*vec4f(p,1));q.z-=q.w*.000015;return q;}
@fragment fn lineFrag()->@location(0) vec4f{return item.line;}
`;

  const shadeRoles={glass:0,stone:1,metal:2,ground:3,foliage:4,wood:5,paving:6};
  const qualities={low:{shadow:1,samples:1,texture:512},medium:{shadow:1024,samples:1,texture:1024},high:{shadow:2048,samples:4,texture:2048}};
  const alphaBlend={color:{srcFactor:"src-alpha",dstFactor:"one-minus-src-alpha",operation:"add"},alpha:{srcFactor:"one",dstFactor:"one-minus-src-alpha",operation:"add"}};
  const meshLayout=[{arrayStride:12,attributes:[{shaderLocation:0,offset:0,format:"float32x3"}]},
    {arrayStride:12,attributes:[{shaderLocation:1,offset:0,format:"float32x3"}]},{arrayStride:8,attributes:[{shaderLocation:2,offset:0,format:"float32x2"}]}];
  const lineLayout=[meshLayout[0]];
  const shadowLayout=[meshLayout[0],meshLayout[2]];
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
    const globals=device.createBindGroupLayout({entries:[{binding:0,visibility:S.VERTEX|S.FRAGMENT,buffer:{type:"uniform"}}]});
    const objectLayout=device.createBindGroupLayout({entries:[{binding:0,visibility:S.VERTEX|S.FRAGMENT,buffer:{type:"uniform"}},
      {binding:1,visibility:S.FRAGMENT,texture:{sampleType:"float"}},{binding:2,visibility:S.FRAGMENT,sampler:{type:"filtering"}}]});
    const shadowLayoutGroup=device.createBindGroupLayout({entries:[{binding:0,visibility:S.FRAGMENT,texture:{sampleType:"depth"}},{binding:1,visibility:S.FRAGMENT,sampler:{type:"comparison"}}]});
    const scenePipelineLayout=device.createPipelineLayout({bindGroupLayouts:[globals,objectLayout,shadowLayoutGroup]});
    const simplePipelineLayout=device.createPipelineLayout({bindGroupLayouts:[globals,objectLayout]});
    const globalsBuffer=device.createBuffer({size:416,usage:U.UNIFORM|U.COPY_DST});
    const globalGroup=device.createBindGroup({layout:globals,entries:[{binding:0,resource:{buffer:globalsBuffer}}]});
    const sampler=device.createSampler({addressModeU:"repeat",addressModeV:"repeat",magFilter:"linear",minFilter:"linear",mipmapFilter:"linear"});
    const comparison=device.createSampler({compare:"less-equal",minFilter:"linear",magFilter:"linear"});
    const white=device.createTexture({size:[1,1],format:"rgba8unorm",usage:T.TEXTURE_BINDING|T.COPY_DST});
    device.queue.writeTexture({texture:white},new Uint8Array([255,255,255,255]),{bytesPerRow:4},[1,1,1]);const whiteView=white.createView();
    const gpuTextures=scene.materials.map(()=>({view:whiteView,tex:null,ticket:0}));
    let sampleCount=0,shadowSize=0,shadowTexture,shadowView,shadowGroup,depth,msaa,screenW=0,screenH=0,context=null;
    let currentQuality=quality,valid=true,needsShadow=true,screenPipelines=null;
    device.lost.then(info=>{if(valid){valid=false;onLost(info.message||"Устройство WebGPU отключилось.");}});
    function makeBuffer(data,usage){
      const size=Math.max(4,Math.ceil(data.byteLength/4)*4),buf=device.createBuffer({size,usage,mappedAtCreation:true});
      new Uint8Array(buf.getMappedRange()).set(new Uint8Array(data.buffer,data.byteOffset,data.byteLength));buf.unmap();return buf;
    }
    function objectBinding() {
      const uniform=device.createBuffer({size:64,usage:U.UNIFORM|U.COPY_DST});
      return {uniform,view:null,group:null,cache:new Float32Array(16).fill(NaN)};
    }
    function materialGroup(binding,view,data){
      if(binding.view!==view){binding.group=device.createBindGroup({layout:objectLayout,entries:[{binding:0,resource:{buffer:binding.uniform}},{binding:1,resource:view},{binding:2,resource:sampler}]});binding.view=view;}
      if(data.some((v,i)=>v!==binding.cache[i])){binding.cache.set(data);device.queue.writeBuffer(binding.uniform,0,binding.cache);}
      return binding.group;
    }
    function part(m){
      const count=m.positions.length/3,norm=m.normals||new Float32Array(count*3),uv=m.uvs||new Float32Array(count*2);
      if(!m.normals)for(let i=1;i<norm.length;i+=3)norm[i]=1;
      return {src:m,pos:makeBuffer(m.positions,U.VERTEX),norm:makeBuffer(norm,U.VERTEX),uv:makeBuffer(uv,U.VERTEX),
        triangles:makeBuffer(m.indices,U.INDEX),edges:m.edges?.length?makeBuffer(m.edges,U.INDEX):null,object:objectBinding()};
    }
    const parts=scene.meshes.map(part),floor=part(scene.floor);
    function writeObject(part,mode,selected) {
      const m=part.src,mat=scene.materials[m.mat],floorFlag=part===floor;
      const texture=!floorFlag&&gpuTextures[m.mat].tex?gpuTextures[m.mat].view:whiteView;
      const isSelected=m.group===selected&&selected!=null;
      const line=isSelected?[.67,.295,.19,.70]:[.19,.235,.235,.63];
      const cutoff=texture===whiteView?0:mat.textureAlpha==="mask"?.31:mat.textureAlpha==="blend"?.01:0;
      const values=new Float32Array([...(!floorFlag?mat.color:[1,1,1]),floorFlag?1:mat.opacity,floorFlag?1:shadeRoles[mat.roleName]??1,floorFlag?.64:mat.roughness,floorFlag?0:mat.metalness,texture===whiteView?0:1,floorFlag?1:0,cutoff,m.group==="tall"?0:m.group==="short"?1:2,isSelected?1:0,...line]);
      materialGroup(part.object,texture,values);
    }
    function pipeline(count,kind) {
      const isEdge=kind==="line"||kind==="mark",isShadow=kind==="shadow";
      return device.createRenderPipeline({label:"ProVision "+kind,layout:isShadow||isEdge?simplePipelineLayout:scenePipelineLayout,
        vertex:{module,entryPoint:isShadow?"shadowVert":isEdge?"lineVert":"solid",buffers:isShadow?shadowLayout:isEdge?lineLayout:meshLayout},
        fragment:{module,entryPoint:isShadow?"shadowFrag":isEdge?"lineFrag":"photograph",targets:isShadow?[]:[{format,blend:kind==="transparent"||isEdge?alphaBlend:undefined}]},
        primitive:{topology:kind==="line"?"line-list":"triangle-list",cullMode:"none"},
        depthStencil:{format:"depth24plus",depthWriteEnabled:kind==="opaque"||isShadow,depthCompare:"less-equal",depthBias:kind==="mark"?-1:0},
        multisample:{count}});
    }
    const shadowPipeline=pipeline(1,"shadow");
    function setQuality(next) {
      if(!qualities[next])return;currentQuality=next;
      const q=qualities[next];
      if(sampleCount!==q.samples){sampleCount=q.samples;screenW=0;screenPipelines=Object.fromEntries(["opaque","transparent","line","mark"].map(key=>[key,pipeline(sampleCount,key)]));}
      if(shadowSize!==q.shadow){shadowSize=q.shadow;shadowTexture?.destroy();shadowTexture=device.createTexture({size:[shadowSize,shadowSize],format:"depth24plus",usage:T.RENDER_ATTACHMENT|T.TEXTURE_BINDING});
        shadowView=shadowTexture.createView();shadowGroup=device.createBindGroup({layout:shadowLayoutGroup,entries:[{binding:0,resource:shadowView},{binding:1,resource:comparison}]});needsShadow=true;}
    }
    async function loadImage(mat,index,limit){
      const record=gpuTextures[index],ticket=++record.ticket;if(!mat.texture)return;
      const image=new Image();image.src=mat.texture;await image.decode();if(!valid||record.ticket!==ticket)return;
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
    function textures(){scene.materials.forEach((mat,i)=>{if(mat.texture)loadImage(mat,i,qualities[currentQuality].texture).catch(error=>console.warn("ProVision texture",mat.name,error.message));});}
    function screenTargets(w,h){
      if(w===screenW&&h===screenH)return;screenW=w;screenH=h;depth?.destroy();msaa?.destroy();
      depth=device.createTexture({size:[w,h],sampleCount,format:"depth24plus",usage:T.RENDER_ATTACHMENT});
      msaa=sampleCount===1?null:device.createTexture({size:[w,h],sampleCount,format,usage:T.RENDER_ATTACHMENT});
    }
    function indices(pass,part,shadowOnly=false){
      pass.setBindGroup(1,part.object.group);pass.setVertexBuffer(0,part.pos);
      if(shadowOnly){pass.setVertexBuffer(1,part.uv);}else{pass.setVertexBuffer(1,part.norm);pass.setVertexBuffer(2,part.uv);}
      pass.setIndexBuffer(part.triangles,"uint32");pass.drawIndexed(part.src.indices.length);
    }
    function createMarkup(data,color,opacity){
      const object=objectBinding();materialGroup(object,whiteView,new Float32Array([1,1,1,1,1,1,0,0,0,0,0,0,...color,opacity]));
      return {vertex:makeBuffer(data,U.VERTEX),object,count:data.length/3};
    }
    function deleteMarkup(mark){mark.vertex.destroy();mark.object.uniform.destroy();}
    const uniforms=new Float32Array(104);
    function draw(params) {
      if(!valid||!context)return;
      const {frame,state,light,footA,footB,boxes,axis,canvas}=params;
      screenTargets(canvas.width,canvas.height);uniforms.set(frame.m);uniforms.set(light,16);
      uniforms.set([...frame.view,frame.perspective?1:0],32);uniforms.set([...(frame.eye||frame.target),params.height],36);
      uniforms.set([...params.sun,params.minY],40);uniforms.set([...params.background,state.mode==="model"?0:state.mode==="clay"?1:2],44);
      uniforms.set([params.worldPx,state.grid?1:0,shadowSize>1?1:0,frame.distance||1],48);uniforms.set(footA,52);uniforms.set(footB,56);
      uniforms.set(boxes[0].center,60);uniforms.set(boxes[0].half,64);uniforms.set(boxes[1].center,68);uniforms.set(boxes[1].half,72);uniforms.set(axis,76);
      device.queue.writeBuffer(globalsBuffer,0,uniforms);for(const part of parts)writeObject(part,state.mode,state.selected);writeObject(floor,state.mode,null);
      const encoder=device.createCommandEncoder();
      if(shadowSize>1&&(needsShadow||params.updateShadow)){
        const pass=encoder.beginRenderPass({colorAttachments:[],depthStencilAttachment:{view:shadowView,depthClearValue:1,depthLoadOp:"clear",depthStoreOp:"store"}});
        pass.setPipeline(shadowPipeline);pass.setBindGroup(0,globalGroup);
        for(const part of parts)if(scene.materials[part.src.mat].opacity>.025)indices(pass,part,true);
        pass.end();needsShadow=false;
      }
      const target=context.getCurrentTexture().createView(),bg=params.background;
      const render=encoder.beginRenderPass({colorAttachments:[{view:msaa?msaa.createView():target,resolveTarget:msaa?target:undefined,clearValue:{r:bg[0],g:bg[1],b:bg[2],a:1},loadOp:"clear",storeOp:msaa?"discard":"store"}],
        depthStencilAttachment:{view:depth.createView(),depthClearValue:1,depthLoadOp:"clear",depthStoreOp:"store"}});
      render.setPipeline(screenPipelines.opaque);render.setBindGroup(0,globalGroup);render.setBindGroup(2,shadowGroup);
      indices(render,floor);const transparent=[];
      for(const part of parts){const mat=scene.materials[part.src.mat];if(state.mode==="model"&&(mat.opacity<.995||mat.textureAlpha==="blend")){if(mat.opacity>.001)transparent.push(part);}else indices(render,part);}
      if(transparent.length){transparent.sort((a,b)=>params.distance(a.src)-params.distance(b.src));render.setPipeline(screenPipelines.transparent);for(const part of transparent)indices(render,part);}
      if(state.mode==="wire"||state.selected){render.setPipeline(screenPipelines.line);render.setBindGroup(0,globalGroup);for(const part of parts){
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
      draw,createMarkup,deleteMarkup,setQuality(value){if(value!==currentQuality){setQuality(value);textures();onChange();}},destroy(){valid=false;device.destroy();}};
  }
  window.ProVisionWebGPU={prepare,create};
})();
