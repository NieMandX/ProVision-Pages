// Layer height and the wavelength of the density field are in world metres.
(() => {
  'use strict';
  const types = Object.freeze({layered:0, uniform:1, patchy:2, bands:3});
  const noiseTypes = Object.freeze({smooth:0, billows:1, cellular:2, streaks:3});
  const defaults = Object.freeze({height:42, variation:.45, anisotropy:.45, type:'layered', noiseScale:118, noiseType:'smooth'});
  const preset = (label, color, density, height, variation, anisotropy) =>
    Object.freeze({label, fog: Object.freeze({color, density, height, variation, anisotropy,
      type:'layered', noiseScale:noiseScaleFor({height}), noiseType:'smooth'})});
  const presets = Object.freeze({
    mist: preset('Лёгкая дымка', '#b9c9d6', .12, 118, .18, .34),
    ground: preset('Низкий туман', '#c4ced0', .53, 24, .76, .52),
    dusk: preset('Вечерний туман', '#b6adc0', .30, 55, .50, .64)
  });
  function bounded(value, fallback, min, max) {
    return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
  }
  function noiseScaleFor(fog) {
    // Older projects derived the bank width from the height of the layer.
    const height=bounded(fog?.height, defaults.height, 2, 400);
    return bounded(fog?.noiseScale, Math.min(230, Math.max(70, 2.8*height)), 5, 2000);
  }
  function parameters(fog, groundY) {
    const height = bounded(fog?.height, defaults.height, 2, 400);
    const base = Number.isFinite(groundY) ? groundY : 0;
    return {
      layer: [base, height, bounded(fog?.variation, defaults.variation, 0, 1),
        bounded(fog?.anisotropy, defaults.anisotropy, 0, .85)],
      scene: [noiseScaleFor(fog), .045, Object.hasOwn(noiseTypes,fog?.noiseType)?noiseTypes[fog.noiseType]:noiseTypes.smooth,
        Object.hasOwn(types,fog?.type)?types[fog.type]:types.layered]
    };
  }
  window.ProVisionAtmosphere = Object.freeze({defaults, presets, parameters, noiseScaleFor});
})();
