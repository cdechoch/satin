// Looks: .cube parsing, the built-in looks, and the two online LUT libraries.

const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const mix = (a, b, t) => a + (b - a) * t;
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/* ---------- .cube files ---------- */

export function parseCube(text, name = 'Untitled') {
  let n3 = 0, n1 = 0, min = [0, 0, 0], max = [1, 1, 1];
  const vals = [];
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    if (!line || line[0] === '#') continue;
    if (/^[-+.\d]/.test(line)) {
      const p = line.split(/[\s,]+/);
      if (p.length < 3) continue;
      const r = +p[0], g = +p[1], b = +p[2];
      if (!Number.isFinite(r + g + b)) throw new Error('has a row that is not three numbers');
      vals.push(r, g, b);
      continue;
    }
    const [key, ...rest] = line.split(/\s+/), nums = rest.map(Number);
    switch (key.toUpperCase()) {
      case 'LUT_3D_SIZE': n3 = nums[0]; break;
      case 'LUT_1D_SIZE': n1 = nums[0]; break;
      case 'DOMAIN_MIN': min = nums.slice(0, 3); break;
      case 'DOMAIN_MAX': max = nums.slice(0, 3); break;
      case 'LUT_3D_INPUT_RANGE': case 'LUT_1D_INPUT_RANGE': min = [nums[0], nums[0], nums[0]]; max = [nums[1], nums[1], nums[1]]; break;
    }
  }
  if (!n3 && !n1) throw new Error('is not a .cube LUT');
  if (n3 && (n3 < 2 || n3 > 129)) throw new Error('uses a grid size this app cannot read');
  if (vals.length !== (n1 + n3 ** 3) * 3) throw new Error('is incomplete');
  const all = Float32Array.from(vals), curve = n1 ? all.subarray(0, n1 * 3) : null, cube = n3 ? all.slice(n1 * 3) : null;
  if (!curve) return { name, size: n3, data: cube, min, max };

  // A 1D curve, alone or in front of a cube, is baked into one 3D table.
  const n = Math.max(33, n3), data = new Float32Array(n ** 3 * 3);
  const c1 = (v, k) => { const x = clamp(v) * (n1 - 1), i = Math.min(n1 - 2, Math.floor(x)); return n1 < 2 ? curve[k] : mix(curve[i * 3 + k], curve[i * 3 + 3 + k], x - i); };
  let j = 0;
  for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) {
    const v = [c1(r / (n - 1), 0), c1(g / (n - 1), 1), c1(b / (n - 1), 2)];
    const o = cube ? sampleCube({ size: n3, data: cube }, v) : v;
    data[j++] = o[0]; data[j++] = o[1]; data[j++] = o[2];
  }
  return { name, size: n, data, min, max };
}

export function sampleCube({ size: n, data }, [r, g, b]) {
  const p = [r, g, b].map(v => clamp(v) * (n - 1)), i = p.map(v => Math.min(n - 2, Math.floor(v))), f = p.map((v, k) => v - i[k]), o = [0, 0, 0];
  for (let c = 0; c < 8; c++) {
    const d = [c & 1, c >> 1 & 1, c >> 2 & 1];
    const w = d.reduce((a, e, k) => a * (e ? f[k] : 1 - f[k]), 1);
    const at = ((i[0] + d[0]) + n * ((i[1] + d[1]) + n * (i[2] + d[2]))) * 3;
    for (let k = 0; k < 3; k++) o[k] += w * data[at + k];
  }
  return o;
}

// LUTs made for Apple Log footage need the picture turned into Apple Log first.
export const guessInput = s => /apple[\s_-]*log/i.test(s) ? 'applelog' : 'display';

/* ---------- built-in looks ---------- */

const sCurve = (x, k) => mix(x, x * x * (3 - 2 * x), k);
const sat = (c, s) => { const l = lum(...c); return c.map(v => l + (v - l) * s); };
const toe = (x, lift, top) => lift + x * (top - lift);
// How strongly a color belongs to a hue (0 red, 120 green, 240 blue), scaled by its saturation.
function hue([r, g, b], at, width) {
  const hi = Math.max(r, g, b), lo = Math.min(r, g, b), d = hi - lo;
  if (d < 1e-5) return 0;
  let h = hi === r ? ((g - b) / d) % 6 : hi === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  const e = Math.abs((h - at + 540) % 360 - 180);
  return e >= width ? 0 : (0.5 + 0.5 * Math.cos(Math.PI * e / width)) * clamp(d / Math.max(hi, 0.15));
}
// Adds one color to the shadows and another to the highlights.
function split(c, sh, hi) {
  const l = clamp(lum(...c)), s = (1 - l) ** 2, h = l * l;
  return c.map((v, k) => v + sh[k] * s * Math.min(1, l * 6 + 0.25) + hi[k] * h * (1 - l * 0.6));
}

const RECIPES = [
  ['soft-negative', 'Soft negative', c => {
    const g = hue(c, 110, 70), s = hue(c, 25, 40), b = hue(c, 220, 60);
    c = [c[0] + 0.05 * g + 0.015 * s, c[1] - 0.02 * g + 0.012 * s + 0.02 * b, c[2] - 0.03 * g - 0.01 * s - 0.03 * b];
    c = split(sat(c, 0.9), [-0.012, 0.004, 0.02], [0.03, 0.016, -0.02]);
    return c.map(v => toe(sCurve(clamp(v), 0.18), 0.035, 0.975));
  }],
  ['green-negative', 'Everyday negative', c => {
    const r = hue(c, 0, 45), b = hue(c, 215, 60);
    c = [c[0] + 0.03 * r - 0.03 * b, c[1] + 0.03 * b, c[2] - 0.02 * r + 0.01 * b];
    c = split(sat(c, 1.02), [-0.03, 0.016, 0.012], [0.02, 0.014, -0.03]);
    return c.map(v => toe(sCurve(clamp(v), 0.42), 0.022, 0.98));
  }],
  ['slide', 'Slide', c => {
    const b = hue(c, 220, 60), g = hue(c, 125, 60), r = hue(c, 5, 45);
    c = [c[0] - 0.05 * b - 0.03 * g + 0.03 * r, c[1] - 0.03 * b + 0.01 * g - 0.02 * r, c[2] + 0.03 * b - 0.04 * g - 0.02 * r];
    c = sat(c.map(v => sCurve(clamp(v), 0.72)), 1.22);
    return split(c, [0.004, -0.004, 0.012], [0.012, 0.004, -0.008]);
  }],
  ['muted-chrome', 'Muted chrome', c => {
    const b = hue(c, 220, 65), g = hue(c, 110, 65), r = hue(c, 5, 50);
    c = [c[0] - 0.02 * b + 0.03 * g - 0.03 * r, c[1] + 0.03 * b - 0.03 * g + 0.005 * r, c[2] - 0.05 * b - 0.02 * g + 0.01 * r];
    c = split(sat(c, 0.72), [-0.006, 0.002, 0.01], [0.012, 0.008, -0.012]);
    return c.map(v => sCurve(clamp(v) ** 1.06, 0.55));
  }],
  ['cinema-print', 'Cinema print', c => {
    const s = hue(c, 25, 45), g = hue(c, 115, 70), b = hue(c, 215, 70);
    c = [c[0] + 0.03 * s + 0.02 * g - 0.03 * b, c[1] + 0.006 * s - 0.02 * g + 0.02 * b, c[2] - 0.03 * s - 0.01 * g - 0.01 * b];
    c = split(sat(c, 0.95), [-0.05, 0.01, 0.034], [0.05, 0.022, -0.05]);
    return c.map(v => toe(sCurve(clamp(v), 0.62), 0.012, 0.955));
  }],
  ['bleach', 'Bleach bypass', c => {
    const l = clamp(lum(...c));
    c = sat(c, 0.42).map(v => v < 0.5 ? mix(v, 2 * v * l, 0.55) : mix(v, 1 - 2 * (1 - v) * (1 - l), 0.55));
    return c.map(v => sCurve(clamp(v), 0.3));
  }],
  ['mono', 'Mono', c => {
    const v = toe(sCurve(clamp(0.3 * c[0] + 0.55 * c[1] + 0.15 * c[2]), 0.45), 0.012, 0.985);
    return [v, v, v];
  }],
  ['mono-red', 'Mono, red filter', c => {
    const v = toe(sCurve(clamp(0.95 * c[0] + 0.15 * c[1] - 0.1 * c[2]), 0.6), 0.008, 0.99);
    return [v, v, v];
  }],
];

export const builtIns = RECIPES.map(([id, name, f]) => {
  let data;
  return {
    id, name, size: 33, min: [0, 0, 0], max: [1, 1, 1], input: 'display', builtIn: true,
    get data() {
      if (data) return data;
      const n = 33;
      data = new Float32Array(n ** 3 * 3);
      let j = 0;
      for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) {
        const o = f([r / (n - 1), g / (n - 1), b / (n - 1)]);
        data[j++] = clamp(o[0]); data[j++] = clamp(o[1]); data[j++] = clamp(o[2]);
      }
      return data;
    },
  };
});

/* ---------- online libraries, fetched from their own GitHub repositories when asked ---------- */

const RAW = 'https://raw.githubusercontent.com/';
const encodePath = p => p.split('/').map(encodeURIComponent).join('/');
const tidy = s => s.replace(/\.cube$/i, '').replace(/^(\[[^\]]*\])+_?/, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();

export const libraries = {
  film: {
    name: 'Film stocks', repo: 'YahiaAngelo/Film-Luts',
    async load() {
      const root = RAW + this.repo + '/main/';
      const d = await getJson(root + 'film_luts.json');
      return d.filmLUTs.map(x => ({ id: 'film:' + x.lut_file, name: x.name, group: FILM_GROUPS[x.category] || x.category, url: root + encodePath(x.lut_file), input: 'display' }));
    },
  },
  vault: {
    name: 'LUT vault', repo: 'Hoggormino/free-lut-mega-vault',
    async load() {
      const root = RAW + this.repo + '/main/';
      const d = await getJson(root + 'lut_index.json');
      // Only LUTs that make sense on a finished picture or on Apple Log. Sony, Canon, ARRI and ACES ones would look broken.
      return d.filter(x => VAULT_GROUPS[x.color_space]).map(x => ({
        id: 'vault:' + x.path, name: tidy(x.filename), group: VAULT_GROUPS[x.color_space] + ', ' + x.style.replace(/-/g, ' ').toLowerCase(),
        url: root + encodePath(x.path), kb: x.size_kb, input: x.color_space.startsWith('Apple-Log') ? 'applelog' : 'display',
      }));
    },
  },
};
const FILM_GROUPS = {
  'Print': 'Cinema print', 'Negative Color': 'Color negative', 'Negative New': 'Color negative', 'Negative Old': 'Older negative',
  'Colorslide': 'Slide', 'Bw': 'Black and white', 'Instant Pro': 'Instant', 'Instant Consumer': 'Instant', 'Fujixtransiii': 'Fuji simulation',
};
const VAULT_GROUPS = { 'Film-Print-Stock': 'Film', 'Rec709-Creative': 'Creative', 'Rec709-Mono': 'Black and white', 'Apple-Log-v1': 'Apple Log', 'Apple-Log-2': 'Apple Log 2' };

async function getJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('The library did not answer (' + r.status + ')');
  return r.json();
}

export async function fetchLook(item) {
  const r = await fetch(item.url);
  if (!r.ok) throw new Error('That LUT did not download (' + r.status + ')');
  return { ...parseCube(await r.text(), item.name), id: item.id, input: item.input, source: item.id.split(':')[0] };
}
