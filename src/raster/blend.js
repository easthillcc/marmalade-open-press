// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// The blend modes of PDF (ISO 32000-1, 11.3.5), on CMYK. The formulas are written for light, 0 for none and 1 for
// full, so an ink goes in as its complement.

/**
 * The modes that work on one colour component at a time. backdrop and source are light, 0 to 1.
 * @type {Record<string, (backdrop: number, source: number) => number>}
 */
const SEPARABLE = {
  Multiply: (backdrop, source) => backdrop * source,
  Screen: (backdrop, source) => backdrop + source - backdrop * source,
  Overlay: (backdrop, source) => SEPARABLE.HardLight(source, backdrop),
  Darken: (backdrop, source) => Math.min(backdrop, source),
  Lighten: (backdrop, source) => Math.max(backdrop, source),
  ColorDodge: (backdrop, source) => {
    if (backdrop === 0) return 0;
    return source >= 1 ? 1 : Math.min(1, backdrop / (1 - source));
  },
  ColorBurn: (backdrop, source) => {
    if (backdrop >= 1) return 1;
    return source <= 0 ? 0 : 1 - Math.min(1, (1 - backdrop) / source);
  },
  HardLight: (backdrop, source) => (source <= 0.5 ? backdrop * 2 * source : SEPARABLE.Screen(backdrop, 2 * source - 1)),
  SoftLight: (backdrop, source) => {
    if (source <= 0.5) return backdrop - (1 - 2 * source) * backdrop * (1 - backdrop);
    const lifted = backdrop <= 0.25 ? ((16 * backdrop - 12) * backdrop + 4) * backdrop : Math.sqrt(backdrop);
    return backdrop + (2 * source - 1) * (lifted - backdrop);
  },
  Difference: (backdrop, source) => Math.abs(backdrop - source),
  Exclusion: (backdrop, source) => backdrop + source - 2 * backdrop * source,
};

/** @param {number[]} rgb @returns {number} How light a colour is, as 11.3.5.3 weighs red, green and blue. */
const luminosity = (rgb) => 0.3 * rgb[0] + 0.59 * rgb[1] + 0.11 * rgb[2];

/** @param {number[]} rgb @returns {number} The distance from the weakest to the strongest component. */
const saturation = (rgb) => Math.max(rgb[0], rgb[1], rgb[2]) - Math.min(rgb[0], rgb[1], rgb[2]);

/**
 * Brings a colour back into 0 to 1 without changing how light it is, in place (ClipColor of 11.3.5.3).
 * @param {number[]} rgb
 * @returns {number[]}
 */
function clipColour(rgb) {
  const light = luminosity(rgb);
  const lowest = Math.min(rgb[0], rgb[1], rgb[2]);
  const highest = Math.max(rgb[0], rgb[1], rgb[2]);
  if (lowest < 0) for (let i = 0; i < 3; i += 1) rgb[i] = light + ((rgb[i] - light) * light) / (light - lowest);
  if (highest > 1) for (let i = 0; i < 3; i += 1) rgb[i] = light + ((rgb[i] - light) * (1 - light)) / (highest - light);
  return rgb;
}

/**
 * @param {number[]} rgb
 * @param {number} light
 * @returns {number[]} The colour, made as light as asked (SetLum of 11.3.5.3).
 */
function withLuminosity(rgb, light) {
  const shift = light - luminosity(rgb);
  return clipColour([rgb[0] + shift, rgb[1] + shift, rgb[2] + shift]);
}

/**
 * @param {number[]} rgb
 * @param {number} strength
 * @returns {number[]} The colour, with the saturation asked for (SetSat of 11.3.5.3).
 */
function withSaturation(rgb, strength) {
  const [weakest, middle, strongest] = [0, 1, 2].sort((a, b) => rgb[a] - rgb[b]);
  const out = [0, 0, 0];
  if (rgb[strongest] > rgb[weakest]) {
    out[middle] = ((rgb[middle] - rgb[weakest]) * strength) / (rgb[strongest] - rgb[weakest]);
    out[strongest] = strength;
  }
  return out;
}

/**
 * The modes that work on a whole colour. backdrop and source are [red, green, blue], 0 to 1.
 * @type {Record<string, (backdrop: number[], source: number[]) => number[]>}
 */
const NON_SEPARABLE = {
  Hue: (backdrop, source) => withLuminosity(withSaturation(source, saturation(backdrop)), luminosity(backdrop)),
  Saturation: (backdrop, source) => withLuminosity(withSaturation(backdrop, saturation(source)), luminosity(backdrop)),
  Color: (backdrop, source) => withLuminosity(source, luminosity(backdrop)),
  Luminosity: (backdrop, source) => withLuminosity(backdrop, luminosity(source)),
};

/** The names of the blend modes that are drawn. Normal and Compatible need no blending and are not listed. @type {Set<string>} */
export const BLEND_MODES = new Set([...Object.keys(SEPARABLE), ...Object.keys(NON_SEPARABLE)]);

/**
 * Blends a CMYK source with a CMYK backdrop: the colour the mode gives where both are fully there.
 * A separable mode works on the complement of each ink, black included. A non-separable mode reads cyan, magenta
 * and yellow as the complements of red, green and blue; the black is the backdrop's for Hue, Saturation and Color,
 * and the source's for Luminosity (the CMYK paragraph of 11.3.5.3).
 * @param {string} mode  One of BLEND_MODES.
 * @param {ArrayLike<number>} backdrop  Four inks, 0 to 255.
 * @param {ArrayLike<number>} source  Four inks, 0 to 255.
 * @param {number[]} out  Receives the four inks, 0 to 255, not rounded.
 */
export function blendCmyk(mode, backdrop, source, out) {
  if (NON_SEPARABLE[mode]) {
    const rgb = NON_SEPARABLE[mode](
      [1 - backdrop[0] / 255, 1 - backdrop[1] / 255, 1 - backdrop[2] / 255],
      [1 - source[0] / 255, 1 - source[1] / 255, 1 - source[2] / 255],
    );
    out[0] = 255 - 255 * rgb[0];
    out[1] = 255 - 255 * rgb[1];
    out[2] = 255 - 255 * rgb[2];
    out[3] = mode === 'Luminosity' ? source[3] : backdrop[3];
    return;
  }
  const blend = SEPARABLE[mode];
  for (let ink = 0; ink < 4; ink += 1) out[ink] = 255 - 255 * blend(1 - backdrop[ink] / 255, 1 - source[ink] / 255);
}
