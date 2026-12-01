// Daylight sky, based on Hošek and Wilkie (2012, 2013), BSD-3-Clause.
// See licenses/Hosek-Wilkie.txt for original authors, data sources and licenses.
(() => {
  'use strict';

  const PI = Math.PI;
  const HALF_PI = PI / 2;
  const DEFAULT_SUN = [-0.49, 0.84, 0.27];
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const finiteOr = (x, other) => Number.isFinite(x) ? x : other;
  let lastDome = null, lastTexture = null;

  function direction(v, isSun = false) {
    if (!v || ![v[0], v[1], v[2]].every(Number.isFinite)) v = DEFAULT_SUN;
    // The fitted daylight model covers elevations from the horizon to the zenith.
    const y = isSun ? Math.max(0, v[1]) : v[1];
    const length = Math.hypot(v[0], y, v[2]);
    return length ? [v[0] / length, y / length, v[2] / length] : [0, 0, 1];
  }

  // Each of the two albedos has ten turbidity tables. Each table has six
  // elevation control points, with nine parameters or one radiance per point.
  function fit(table, stride, parameter, turbidity, albedo, weights) {
    const low = Math.floor(turbidity) - 1;
    const high = Math.min(low + 1, 9);
    const frac = turbidity - (low + 1);
    let value = 0;
    for (let j = 0; j < 6; j++) {
      const offset = j * stride + parameter;
      const lowIndex = low * 6 * stride + offset;
      const highIndex = high * 6 * stride + offset;
      const white = 60 * stride;
      const blackGround = (1 - frac) * table[lowIndex] + frac * table[highIndex];
      const whiteGround = (1 - frac) * table[white + lowIndex] + frac * table[white + highIndex];
      value += weights[j] * ((1 - albedo) * blackGround + albedo * whiteGround);
    }
    return value;
  }

  // This data comes from the authors' spectral direct solar function, integrated
  // over the projected disc and converted to linear sRGB. Cubic evaluation and
  // turbidity interpolation commute with that linear colour integration.
  function directSun(elevation, turbidity) {
    const solar = window.ProVisionHosekData.solar;
    const piece = Math.min(44, Math.floor(45 * Math.cbrt(elevation / HALF_PI)));
    const dx = elevation - HALF_PI * (piece / 45) ** 3;
    const low = Math.floor(turbidity) - 1;
    const high = Math.min(low + 1, 9);
    const frac = turbidity - low - 1;
    const sample = (t, c) => {
      const i = (t * 45 + piece) * 12 + c;
      return ((solar[i] * dx + solar[i + 3]) * dx + solar[i + 6]) * dx + solar[i + 9];
    };
    const linear = [0, 1, 2].map(c => Math.max(0, (1 - frac) * sample(low, c) + frac * sample(high, c)));
    const peak = Math.max(...linear);
    return {
      sunColor: peak > 0 ? linear.map(x => x / peak) : [1, 0, 0],
      intensity: clamp(peak, 0, 1),
    };
  }

  function prepare(options = {}) {
    const sun = direction(options.sun, true);
    const elevation = Math.asin(clamp(sun[1], 0, 1));
    const turbidity = clamp(finiteOr(options.turbidity, 3), 1, 10);
    const albedo = clamp(finiteOr(options.albedo, 0.25), 0, 1);
    const t = Math.cbrt(elevation / HALF_PI);
    const s = 1 - t;
    const weights = [s ** 5, 5*s**4*t, 10*s**3*t**2, 10*s**2*t**3, 5*s*t**4, t**5];
    // Ten vec4s, coefficient-major, channels RGB in xyz, w reserved. Preserve
    // the double coefficients on CPU; uniforms offer the usual GPU float layout.
    const coefficients = new Float64Array(40);
    const channels = window.ProVisionHosekData.channels;
    for (let c = 0; c < 3; c++) {
      for (let i = 0; i < 9; i++) {
        coefficients[4*i+c] = fit(channels[c].coefficients, 9, i, turbidity, albedo, weights);
      }
      coefficients[36+c] = fit(channels[c].radiances, 1, 0, turbidity, albedo, weights);
    }
    return {sun, elevation, turbidity, albedo, coefficients,
      uniforms: Float32Array.from(coefficients), ...directSun(elevation, turbidity)};
  }

  function evaluate(k, cosTheta, cosGamma, out) {
    const cg = clamp(cosGamma, -1, 1);
    const gamma = Math.acos(cg);
    const rayleigh = cg * cg;
    const zenith = Math.sqrt(cosTheta);
    for (let c = 0; c < 3; c++) {
      const g = k[32+c];
      const mieBase = 1 + g*g - 2*g*cg;
      const mie = (1 + rayleigh) / (mieBase * Math.sqrt(mieBase));
      const horizon = 1 + k[c] * Math.exp(k[4+c] / (cosTheta + 0.01));
      const scattering = k[8+c] + k[12+c]*Math.exp(k[16+c]*gamma) +
        k[20+c]*rayleigh + k[24+c]*mie + k[28+c]*zenith;
      out[c] = k[36+c] * horizon * scattering;
    }
    return out;
  }

  // Upper-hemisphere radiance, unexposed/linear with sRGB primaries. The fit
  // can contain small negative channel values; only the display path clips them.
  function radiance(state, ray) {
    const d = direction(ray);
    if (d[1] < 0) throw new RangeError('Sky radiance requires an upper-hemisphere direction');
    const s = state.sun;
    return evaluate(state.coefficients, d[1], s[0]*d[0] + s[1]*d[1] + s[2]*d[2], [0, 0, 0]);
  }

  // Cosine-weighted hemisphere quadrature gives irradiance/pi for a Lambertian
  // ground surface. The direct term uses the solar disc's projected solid angle.
  function groundRadiance(state) {
    const sky = [0, 0, 0], sample = [0, 0, 0], s = state.sun;
    const bands = 6, around = 20;
    for (let j = 0; j < bands; j++) {
      const y = Math.sqrt((j + 0.5) / bands), horiz = Math.sqrt(1-y*y);
      for (let i = 0; i < around; i++) {
        const phi = (i + 0.5*(j%2)) * 2*PI/around;
        evaluate(state.coefficients, y, y*s[1] + horiz*(Math.sin(phi)*s[0] + Math.cos(phi)*s[2]), sample);
        for (let c = 0; c < 3; c++) sky[c] += Math.max(0, sample[c]);
      }
    }
    const projectedDisc = Math.sin(0.255*PI/180) ** 2;
    const direct = 2308924.167307654 * projectedDisc * state.sun[1] * state.intensity;
    return {diffuse:sky.map(total=>state.albedo*total/(bands*around)),
      direct:state.sunColor.map(channel=>state.albedo*direct*channel)};
  }

  // Fixed daylight exposure, per-channel Reinhard, then the standard sRGB OETF.
  // Store ordinary RGBA8, with the presentation transfer already applied once.
  function displayLevel(value) {
    const linear = Math.max(0, value) * 0.11;
    const t = linear / (1 + linear);
    const srgb = t <= 0.0031308 ? 12.92*t : 1.055*t**(1/2.4) - 0.055;
    return 255*srgb;
  }
  const displayByte=value=>Math.round(displayLevel(value));

  // A fixed noise field in world space keeps the cloud deck stationary when
  // the camera orbits, and continuous across the environment-map meridian.
  const cloudNoise = new Float32Array(64*64);
  let seed = 3911;
  for (let i=0; i<cloudNoise.length; i++) {
    seed = (Math.imul(seed,1664525)+1013904223)>>>0;
    cloudNoise[i] = seed/4294967296;
  }
  function noise(x,z) {
    const ix=Math.floor(x), iz=Math.floor(z);
    const fx=x-ix, fz=z-iz;
    const tx=fx*fx*(3-2*fx), tz=fz*fz*(3-2*fz);
    const x0=ix&63, x1=(ix+1)&63, z0=(iz&63)*64, z1=((iz+1)&63)*64;
    const a=cloudNoise[z0+x0]+tx*(cloudNoise[z0+x1]-cloudNoise[z0+x0]);
    const b=cloudNoise[z1+x0]+tx*(cloudNoise[z1+x1]-cloudNoise[z1+x0]);
    return a+tz*(b-a);
  }
  function overcast(x,y,z,sunDot,dayLevel,rgb) {
    const u=x/(.2+y), v=z/(.2+y);
    const warp=noise(u*1.1+11,v*1.1+3);
    const a=3.4*u+1.6*warp+8, b=2.7*v+1.4*warp+17;
    const layers=.50*noise(a,b)+.29*noise(1.7*a+.7*b,1.7*b-.7*a)+
      .15*noise(3.2*a-1.6*b,3.2*b+1.6*a)+.06*noise(7*a,7*b);
    const light=clamp(.5+(layers-.5)*2.1,0,1);
    const level=dayLevel*(8+5*y+12*(light-.5)*(.35+.65*Math.sqrt(y))+
      1.6*Math.max(0,sunDot));
    rgb[0]=level*.94;
    rgb[1]=level*(.93+.025*light);
    rgb[2]=level*(1.17-.10*light);
  }

  // World Y up. u=.5 looks toward +Z, increasing u turns toward +X. Top row
  // faces the zenith. Ground plus a short horizon blend fill the lower half.
  // Cache the unexposed sky so adjusting a light does not refit the atmosphere.
  function buildDome(width,height,sun,turbidity,albedo,cloudCover) {
    const state = prepare({sun, turbidity, albedo});
    const ground = groundRadiance(state), radiances=new Float32Array(width*height*3);
    const groundWeights=new Float64Array(height);
    const azimuthDot = new Float64Array(width);
    const horizon = new Float64Array(width*3);
    const rgb = [0, 0, 0], cloud=[0,0,0], irradiance=[0,0,0];
    const axisX=new Float64Array(width), axisZ=new Float64Array(width);
    const dayLevel=.48+.60*Math.sqrt(sun[1]);
    let totalWeight=0;
    for (let x = 0; x < width; x++) {
      const phi = ((x+0.5)/width - 0.5)*2*PI;
      axisX[x]=Math.sin(phi); axisZ[x]=Math.cos(phi);
      azimuthDot[x] = sun[0]*axisX[x] + sun[2]*axisZ[x];
      evaluate(state.coefficients, 0, azimuthDot[x], rgb);
      horizon.set(rgb, x*3);
    }
    for (let y = 0; y < height; y++) {
      const theta = (y+0.5)/height*PI;
      const cosTheta = Math.cos(theta), sinTheta = Math.sin(theta);
      const fraction = clamp(-cosTheta / 0.12, 0, 1);
      const fade = fraction*fraction*(3 - 2*fraction);
      groundWeights[y]=fade;
      if(fade===1)continue;
      const elevation=Math.max(0,cosTheta), horizontal=cosTheta<0?1:sinTheta;
      const weight=elevation*sinTheta;
      if(cloudCover)totalWeight+=width*weight;
      for (let x = 0; x < width; x++) {
        if(cosTheta>=0)evaluate(state.coefficients,cosTheta,cosTheta*sun[1]+sinTheta*azimuthDot[x],rgb);
        else for(let c=0;c<3;c++)rgb[c]=horizon[3*x+c]*(1-fade);
        if(cloudCover){
          overcast(horizontal*axisX[x],elevation,horizontal*axisZ[x],
            elevation*sun[1]+horizontal*azimuthDot[x],dayLevel,cloud);
          for(let c=0;c<3;c++){
            irradiance[c]+=weight*cloud[c];
            rgb[c]+=cloudCover*(cloud[c]*(1-fade)-rgb[c]);
          }
        }
        radiances.set(rgb,3*(y*width+x));
      }
    }
    // Cloud cover sets the diffuse sky. The sun control independently sets the
    // direct beam, including the direct light reflected by the ground.
    if(cloudCover)for(let c=0;c<3;c++)ground.diffuse[c]+=cloudCover*(albedo*irradiance[c]/totalWeight-ground.diffuse[c]);
    return {ground,radiances,groundWeights,sunColor:state.sunColor,intensity:state.intensity};
  }

  const scriptURL=typeof document!=="undefined" && document.currentScript?.src;
  let cloudImage=null, cloudRequested=false, cloudMap=null;
  function loadCloudImage() {
    if(cloudRequested || !scriptURL)return;
    cloudRequested=true;
    const image=new Image();
    image.onload=()=>{
      cloudImage=image;
      window.dispatchEvent(new Event("ramenki:cloudsready"));
    };
    image.src=window.ProVisionRoad5Offline?.sky || new URL("ramenki-road5-sky.jpg",scriptURL).href;
  }

  // The atlas stores exposed display colours. Undo the same transfer used by
  // displayByte before mixing the cloud light, the analytic sky and the ground.
  const skyLight=new Float32Array(256), fastDisplay=new Float32Array(16385), lowDisplay=new Float32Array(16385);
  for(let i=0;i<256;i++){
    const s=i/255, linear=s<=.04045?s/12.92:((s+.055)/1.055)**2.4;
    skyLight[i]=linear/(.11*Math.max(.003,1-linear));
  }
  for(let i=0;i<fastDisplay.length;i++){fastDisplay[i]=displayLevel(i/64);lowDisplay[i]=displayLevel(i/4096);}
  // Integrate the sky before its display shoulder. The sky map excludes the solar
  // disc; direct sunlight and its shadow map are evaluated separately by the viewer.
  function diffuseLighting(pixels,width,height){
    if(!window.ProVisionHDRI?.diffuseCube)return null;
    const w=Math.min(64,width),h=Math.min(32,height),linear=new Float32Array(w*h*3);
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
      const source=4*(Math.floor((y+.5)*height/h)*width+Math.floor((x+.5)*width/w));
      for(let c=0;c<3;c++)linear[3*(y*w+x)+c]=skyLight[pixels[source+c]]*.11;
    }
    const irradiance=window.ProVisionHDRI.diffuseCube(linear,w,h);
    // Procedural-sky mode stores lighting in the same exposed space as the sky.
    return irradiance.map(channel=>channel/(1+channel));
  }
  // Sub-LSB dither is anchored in the environment, so it remains stationary
  // when the camera rotates and gives neutral gradients no chromatic noise.
  const dither=Float32Array.from([0,8,2,10,12,4,14,6,3,11,1,9,15,7,13,5],v=>(v+.5)/16);
  function skyLevel(light,grain){
    return (light<4?lowDisplay[Math.max(0,Math.round(light*4096))]:fastDisplay[Math.min(16384,Math.round(light*64))])+grain;
  }
  function readCloudMap(width,height) {
    if(cloudMap?.width===width && cloudMap.height===height)return cloudMap;
    const canvas=document.createElement("canvas");
    canvas.width=width;canvas.height=height;
    const ctx=canvas.getContext("2d",{willReadFrequently:true});
    if(!ctx)return null;
    let pixels;
    try{
      ctx.drawImage(cloudImage,0,0,width,height);
      pixels=ctx.getImageData(0,0,width,height).data;
    }catch{cloudImage=null;return null;}
    const diffuse=[0,0,0];
    let sum=0;
    for(let y=0;y<height;y+=4){
      const theta=(y+.5)*HALF_PI/height,weight=Math.sin(theta)*Math.cos(theta);
      for(let x=0;x<width;x+=4){
        const i=4*(y*width+x);
        for(let c=0;c<3;c++)diffuse[c]+=skyLight[pixels[i+c]]*weight;
        sum+=weight;
      }
    }
    cloudMap={width,height,pixels,diffuse:diffuse.map(total=>total/sum)};
    return cloudMap;
  }

  function photographicSky(width,height,sun,turbidity,albedo,cover,skyGain,sunGain) {
    // Keep multi-scale clouds sharp in the road camera's narrow field of view.
    // The daylight fit is smooth enough to evaluate separately on a coarser grid.
    const w=Math.min(2048,width*4),h=Math.min(1024,height*4), upper=Math.floor(h/2);
    const shape=["cloud atlas",w,h,...sun,turbidity,albedo,cover].join("/");
    const upperKey=[shape,skyGain].join("/"),version=[upperKey,sunGain].join("/");
    if(lastTexture?.version===version)return lastTexture;
    const atlas=readCloudMap(w,upper);
    if(!atlas)return null;
    const sw=Math.min(256,width),sh=Math.min(128,height);
    const clearShape=[sw,sh,...sun,turbidity,albedo,0].join("/");
    if(lastDome?.shape!==clearShape)lastDome={shape:clearShape,...buildDome(sw,sh,sun,turbidity,albedo,0)};
    const {radiances,ground,intensity,sunColor}=lastDome;
    const daylight=.75+.52*Math.sqrt(sun[1]);
    const skyFraction=skyGain*(1-cover),cloudFraction=skyGain*cover*daylight;
    const floor=ground.diffuse.map((value,c)=>skyFraction*value+
      cloudFraction*atlas.diffuse[c]*albedo+sunGain*ground.direct[c]);
    const pixels=new Uint8Array(w*h*4);
    const groundPixel=Uint8Array.from([...floor.map(displayByte),255]);
    const groundWord=new Uint32Array(groundPixel.buffer)[0],words=new Uint32Array(pixels.buffer);
    // Inside one pair of coarse columns radiance changes by a constant
    // increment per pixel. Reuse these spans for every row of the sky.
    const spans=[],step=sw/w;
    for(let x=0;x<w;){
      const sourceX=(x+.5)*step-.5,left=Math.floor(sourceX);
      const end=Math.min(w,Math.max(x+1,Math.ceil((left+1.5)/step-.5)));
      spans.push({x,end,left:3*((left+sw)%sw),right:3*((left+1)%sw),fraction:sourceX-left});x=end;
    }
    const clearScan=new Float32Array(sw*3);
    const data=atlas.pixels;
    // Dragging the sun changes only the lower hemisphere of this panorama.
    // Preserve the photographed sky byte-for-byte, including its dither.
    const firstRow=lastTexture?.upperKey===upperKey?upper:0;
    if(firstRow)pixels.set(lastTexture.pixels.subarray(0,firstRow*w*4));
    for(let y=firstRow;y<h;y++){
      const cosine=Math.cos((y+.5)*PI/h), f=clamp(-cosine/.12,0,1), fade=f*f*(3-2*f);
      const row=y*w*4;
      if(fade===1){
        // The entire lower cap is uniform. Fill all remaining rows at once.
        words.fill(groundWord,y*w);break;
      }
      // Interpolate the coarse analytic dome in radiance (periodic U); sampling
      // the nearest row was visible as horizontal bands across the horizon.
      const v=clamp((y+.5)*sh/h-.5,0,sh-1),y0=Math.floor(v),fy=v-y0;
      const top=y0*sw*3,bottom=Math.min(sh-1,y0+1)*sw*3;
      for(let i=0;i<clearScan.length;i++)clearScan[i]=skyFraction*(radiances[top+i]+fy*(radiances[bottom+i]-radiances[top+i]));
      const photoRow=Math.min(upper-1,y)*w*4, cloudWeight=cloudFraction*(1-fade);
      const pattern=(y%4)*4;
      for(const span of spans){
        const {left,right,fraction}=span;
        const dr=clearScan[right]-clearScan[left],dg=clearScan[right+1]-clearScan[left+1],db=clearScan[right+2]-clearScan[left+2];
        let r=clearScan[left]+fraction*dr+fade*floor[0],g=clearScan[left+1]+fraction*dg+fade*floor[1],b=clearScan[left+2]+fraction*db+fade*floor[2];
        const redStep=dr*step,greenStep=dg*step,blueStep=db*step;
        for(let x=span.x;x<span.end;x++){
          const src=photoRow+x*4,k=row+x*4,grain=dither[pattern+x%4];
          pixels[k]=skyLevel(r+cloudWeight*skyLight[data[src]],grain);
          pixels[k+1]=skyLevel(g+cloudWeight*skyLight[data[src+1]],grain);
          pixels[k+2]=skyLevel(b+cloudWeight*skyLight[data[src+2]],grain);
          pixels[k+3]=255;r+=redStep;g+=greenStep;b+=blueStep;
        }
      }
    }
    lastTexture={width:w,height:h,pixels,ambient:diffuseLighting(pixels,w,h),sun,sunColor,intensity,sunTransmission:1,upperKey,version};
    return lastTexture;
  }

  // Combine sky and direct ground illumination before tone mapping. The renderers
  // draw the solar disc separately so a dark sky can still contain a bright sun.
  function texture(options = {}) {
    const width=clamp(Math.round(finiteOr(options.width,256)),4,1024);
    const height=clamp(Math.round(finiteOr(options.height,128)),2,512);
    const sun=direction(options.sun,true), turbidity=clamp(finiteOr(options.turbidity,3),1,10);
    const albedo=clamp(finiteOr(options.albedo,.25),0,1);
    const cloudCover=clamp(finiteOr(options.cloudCover,0),0,1);
    const skyBrightness=clamp(finiteOr(options.skyBrightness,1),0,3);
    const sunBrightness=clamp(finiteOr(options.sunBrightness,1),0,3);
    if(cloudCover){
      loadCloudImage();
      if(cloudImage){
        const result=photographicSky(width,height,sun,turbidity,albedo,cloudCover,skyBrightness,sunBrightness);
        if(result)return result;
      }
    }
    const shape=[width,height,...sun,turbidity,albedo,cloudCover].join('/');
    const version=[shape,skyBrightness,sunBrightness].join('/');
    if(lastTexture?.version===version)return lastTexture;
    if(lastDome?.shape!==shape)lastDome={shape,...buildDome(width,height,sun,turbidity,albedo,cloudCover)};
    const {ground,radiances,groundWeights,sunColor,intensity}=lastDome;
    const floor=ground.diffuse.map((value,c)=>value*skyBrightness+ground.direct[c]*sunBrightness);
    const groundPixel=Uint8Array.from([...floor.map(displayByte),255]);
    const pixels=new Uint8Array(width*height*4);
    for(let y=0;y<height;y++){
      const weight=groundWeights[y], rowStart=y*width;
      if(weight===1){
        for(let x=0;x<width;x++)pixels.set(groundPixel,(rowStart+x)*4);
        continue;
      }
      for(let i=rowStart;i<rowStart+width;i++){
        for(let c=0;c<3;c++)pixels[4*i+c]=displayByte(skyBrightness*radiances[3*i+c]+weight*floor[c]);
        pixels[4*i+3]=255;
      }
    }
    lastTexture={width,height,pixels,ambient:diffuseLighting(pixels,width,height),sun,sunColor,intensity,sunTransmission:1,version};
    return lastTexture;
  }

  window.ProVisionSky = Object.freeze({prepare, radiance, texture});
})();
