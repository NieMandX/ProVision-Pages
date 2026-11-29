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
  function displayByte(value) {
    const linear = Math.max(0, value) * 0.11;
    const t = linear / (1 + linear);
    const srgb = t <= 0.0031308 ? 12.92*t : 1.055*t**(1/2.4) - 0.055;
    return Math.round(255*srgb);
  }

  // World Y up. u=.5 looks toward +Z, increasing u turns toward +X. Top row
  // faces the zenith. Ground plus a short horizon blend fill the lower half.
  // Cache the unexposed sky so adjusting a light does not refit the atmosphere.
  function buildDome(width,height,sun,turbidity,albedo) {
    const state = prepare({sun, turbidity, albedo});
    const ground = groundRadiance(state), radiances=new Float32Array(width*height*3);
    const groundWeights=new Float64Array(height);
    const azimuthDot = new Float64Array(width);
    const horizon = new Float64Array(width*3);
    const rgb = [0, 0, 0];
    for (let x = 0; x < width; x++) {
      const phi = ((x+0.5)/width - 0.5)*2*PI;
      azimuthDot[x] = sun[0]*Math.sin(phi) + sun[2]*Math.cos(phi);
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
      for (let x = 0; x < width; x++) {
        if(cosTheta>=0)evaluate(state.coefficients,cosTheta,cosTheta*sun[1]+sinTheta*azimuthDot[x],rgb);
        else for(let c=0;c<3;c++)rgb[c]=horizon[3*x+c]*(1-fade);
        radiances.set(rgb,3*(y*width+x));
      }
    }
    return {ground,radiances,groundWeights,sunColor:state.sunColor,intensity:state.intensity};
  }

  // Combine sky and direct ground illumination before tone mapping. The renderers
  // draw the solar disc separately so a dark sky can still contain a bright sun.
  function texture(options = {}) {
    const width=clamp(Math.round(finiteOr(options.width,256)),4,1024);
    const height=clamp(Math.round(finiteOr(options.height,128)),2,512);
    const sun=direction(options.sun,true), turbidity=clamp(finiteOr(options.turbidity,3),1,10);
    const albedo=clamp(finiteOr(options.albedo,.25),0,1);
    const skyBrightness=clamp(finiteOr(options.skyBrightness,1),0,3);
    const sunBrightness=clamp(finiteOr(options.sunBrightness,1),0,3);
    const shape=[width,height,...sun,turbidity,albedo].join('/');
    const version=[shape,skyBrightness,sunBrightness].join('/');
    if(lastTexture?.version===version)return lastTexture;
    if(lastDome?.shape!==shape)lastDome={shape,...buildDome(width,height,sun,turbidity,albedo)};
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
    lastTexture={width,height,pixels,sun,sunColor,intensity,version};
    return lastTexture;
  }

  window.ProVisionSky = Object.freeze({prepare, radiance, texture});
})();
