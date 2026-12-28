// Satin image engine (WebGL2).
// Every frame goes: source -> grade (exposure, white balance, LUT, tone) -> bloom -> finish (halation, grain, assists).
// Two engines run side by side: one draws the viewfinder, one draws the clean full-size file.
// The grain, highlight and shadow curves are adapted from Film-Camera-IOS (MIT, see THIRD-PARTY.txt).

const VERT = `#version 300 es
uniform float u_flip;
out vec2 v_uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  v_uv = vec2(p.x, u_flip > 0.5 ? 1.0 - p.y : p.y);   // v = 0 is always the top of the picture
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler3D;
in vec2 v_uv;
out vec4 o;
const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
float luma(vec3 c) { return dot(c, LUMA); }
vec3 toLin(vec3 c) { return mix(pow((max(c, 0.0) + 0.055) / 1.055, vec3(2.4)), c / 12.92, vec3(lessThanEqual(c, vec3(0.04045)))); }
vec3 toSrgb(vec3 c) { c = max(c, 0.0); return mix(1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, c * 12.92, vec3(lessThanEqual(c, vec3(0.0031308)))); }
`;

// Adds one video frame, in linear light, to the long exposure.
const F_ACCUM = HEAD + `
uniform sampler2D u_src;
uniform float u_weight, u_got;
uvec3 pcg3d(uvec3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
void main() {
  vec3 c = toLin(texture(u_src, v_uv).rgb) * u_weight;
  // The buffer is 16-bit float. Random rounding keeps hundreds of small additions from drifting.
  vec3 r = vec3(pcg3d(uvec3(uvec2(gl_FragCoord.xy), uint(u_got)))) / 4294967295.0 - 0.5;
  if (u_got > 0.0) c += r * exp2(floor(log2(max(c * u_got, 1e-5))) - 10.0);
  o = vec4(c, u_weight);
}`;

const F_ADD = HEAD + `
uniform sampler2D u_src;
void main() { o = texture(u_src, v_uv); }`;

const F_GRADE = HEAD + `
uniform sampler2D u_src;
uniform sampler3D u_lut;
uniform bool u_linear;        // source is the linear long-exposure buffer
uniform float u_accGain;
uniform vec2 u_scale, u_center, u_rot, u_texel;
uniform float u_mirror;
uniform vec2 u_outSize;
uniform vec3 u_gain;          // exposure and white balance together, linear light
uniform float u_knee, u_flat, u_soft;
uniform float u_lutMix, u_lutSize, u_lutLog;
uniform vec3 u_lutMin, u_lutMax;
uniform float u_contrast, u_highlights, u_shadows, u_saturation;
uniform bool u_edges;

vec3 src(vec2 uv) {
  vec3 c = texture(u_src, uv).rgb;
  return u_linear ? c * u_accGain : toLin(c);
}
vec3 appleLog(vec3 r) {
  vec3 lo = 47.28711236 * (r + 0.05641088) * (r + 0.05641088);
  vec3 hi = 0.08550479 * log2(max(r, 0.0) + 0.00964052) + 0.69336945;
  return mix(hi, lo, vec3(lessThan(r, vec3(0.01))));
}
const mat3 TO2020 = mat3(0.6274, 0.0691, 0.0164,  0.3293, 0.9195, 0.0880,  0.0433, 0.0114, 0.8956);

void main() {
  vec2 d = v_uv - 0.5;
  d.x *= u_mirror;
  d = vec2(d.x * u_rot.x + d.y * u_rot.y, -d.x * u_rot.y + d.y * u_rot.x);
  vec2 uv = u_center + d * u_scale;

  // Average a few source pixels when the picture is being shrunk, so the viewfinder does not shimmer.
  vec2 q = max(u_scale / u_outSize - u_texel, 0.0) * 0.25;
  vec3 lin;
  if (q.x + q.y > 0.0) {
    lin = 0.25 * (src(uv + q) + src(uv - q) + src(uv + vec2(q.x, -q.y)) + src(uv + vec2(-q.x, q.y)));
  } else {
    lin = src(uv);
  }

  // Undo some of the phone's sharpening halos with a one pixel blur.
  if (u_soft > 0.0) {
    vec2 t = u_texel;
    vec3 b = lin * 0.25;
    b += 0.125 * (src(uv + vec2(t.x, 0.0)) + src(uv - vec2(t.x, 0.0)) + src(uv + vec2(0.0, t.y)) + src(uv - vec2(0.0, t.y)));
    b += 0.0625 * (src(uv + t) + src(uv - t) + src(uv + vec2(t.x, -t.y)) + src(uv + vec2(-t.x, t.y)));
    lin = mix(lin, b, u_soft);
  }

  float edge = 0.0;
  if (u_edges) {
    vec2 t = u_texel * 1.5;
    float l0 = luma(toSrgb(lin));
    float gx = luma(toSrgb(src(uv + vec2(t.x, 0.0)))) - luma(toSrgb(src(uv - vec2(t.x, 0.0))));
    float gy = luma(toSrgb(src(uv + vec2(0.0, t.y)))) - luma(toSrgb(src(uv - vec2(0.0, t.y))));
    edge = clamp(length(vec2(gx, gy)) / (0.25 + 0.75 * l0), 0.0, 1.0);
  }

  lin *= u_gain;
  if (u_knee < 1.0) {
    vec3 over = u_knee + (1.0 - u_knee) * (1.0 - exp(-(lin - u_knee) / (1.0 - u_knee)));
    lin = mix(lin, over, vec3(greaterThan(lin, vec3(u_knee))));
  }

  vec3 c = clamp(toSrgb(lin), 0.0, 1.0);
  if (u_flat > 0.0) {
    vec3 f = 0.5 - sin(asin(1.0 - 2.0 * c) / 3.0);      // inverse of the usual S-curve
    f = mix(vec3(luma(f)), f, 0.94);
    c = mix(c, f, u_flat);
  }

  if (u_lutMix > 0.0) {
    vec3 x = u_lutLog > 0.5 ? appleLog(TO2020 * toLin(c)) : c;
    x = clamp((x - u_lutMin) / max(u_lutMax - u_lutMin, vec3(1e-5)), 0.0, 1.0);
    vec3 g = texture(u_lut, x * ((u_lutSize - 1.0) / u_lutSize) + 0.5 / u_lutSize).rgb;
    c = mix(c, g, u_lutMix);
  }

  float l = luma(c);
  c += u_shadows * 0.28 * (1.0 - smoothstep(0.0, 0.55, l));
  c += u_highlights * 0.28 * smoothstep(0.45, 1.0, l);
  c = (c - 0.5) * (u_contrast >= 0.0 ? 1.0 + u_contrast * 0.9 : 1.0 + u_contrast * 0.6) + 0.5;
  c = mix(vec3(luma(c)), c, 1.0 + u_saturation);
  o = vec4(clamp(c, 0.0, 1.0), edge);
}`;

const F_BRIGHT = HEAD + `
uniform sampler2D u_tex;
uniform vec2 u_px;
void main() {
  vec3 s = vec3(0.0);
  for (int y = 0; y < 4; y++) for (int x = 0; x < 4; x++)
    s += texture(u_tex, v_uv + (vec2(x, y) - 1.5) * 0.25 * u_px).rgb;
  s /= 16.0;
  o = vec4(toLin(s) * smoothstep(0.62, 0.97, luma(s)), 1.0);
}`;

const F_BLUR = HEAD + `
uniform sampler2D u_tex;
uniform vec2 u_dir;
void main() {
  vec3 s = texture(u_tex, v_uv).rgb;
  float w = 1.0;
  for (int i = 1; i <= 10; i++) {
    float g = exp(-float(i * i) / 40.0);
    s += g * (texture(u_tex, v_uv + u_dir * float(i)).rgb + texture(u_tex, v_uv - u_dir * float(i)).rgb);
    w += 2.0 * g;
  }
  o = vec4(s / w, 1.0);
}`;

const F_FINISH = HEAD + `
uniform sampler2D u_tex, u_bloom;
uniform float u_halation, u_vignette, u_grain, u_seed, u_dither;
uniform vec2 u_frame;         // frame shape with the long side = 1, keeps grain the same size in preview and file
uniform float u_peak, u_zebra, u_false;
uniform vec3 u_peakColor;
uniform float u_stripe;

uvec3 pcg3d(uvec3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
vec3 rnd(ivec2 c, uint s) { return vec3(pcg3d(uvec3(uvec2(c), s))) / 4294967295.0; }
float gauss(ivec2 c, uint s) { vec3 a = rnd(c, s); return (a.x + a.y + a.z - 1.5) * 2.0; }
float noise(vec2 p, uint s) {
  vec2 i = floor(p), f = p - i, w = f * f * (3.0 - 2.0 * f);
  ivec2 c = ivec2(i);
  return 1.6 * mix(mix(gauss(c, s), gauss(c + ivec2(1, 0), s), w.x),
                   mix(gauss(c + ivec2(0, 1), s), gauss(c + ivec2(1, 1), s), w.x), w.y);
}
vec3 falseColor(float l) {
  if (l < 0.03) return vec3(0.36, 0.13, 0.55);
  if (l < 0.12) return vec3(0.10, 0.30, 0.75);
  if (l > 0.42 && l < 0.50) return vec3(0.20, 0.62, 0.25);
  if (l > 0.58 && l < 0.66) return vec3(0.93, 0.62, 0.66);
  if (l > 0.985) return vec3(0.85, 0.12, 0.10);
  if (l > 0.93) return vec3(0.95, 0.84, 0.20);
  return vec3(l);
}

void main() {
  vec4 t = texture(u_tex, v_uv);
  vec3 c = t.rgb;
  if (u_halation > 0.0) {
    vec3 b = texture(u_bloom, v_uv).rgb;
    vec3 lin = toLin(c);
    lin += b * u_halation * 0.22 + vec3(1.0, 0.24, 0.07) * luma(b) * u_halation * 0.55;
    lin = lin / (1.0 + max(lin - 0.8, 0.0) * 0.6);
    c = clamp(toSrgb(lin), 0.0, 1.0);
  }
  if (u_vignette > 0.0) {
    float r = length((v_uv - 0.5) * 2.0) * 0.7071;
    c *= 1.0 - u_vignette * 0.8 * smoothstep(0.35, 1.05, r);
  }
  if (u_grain > 0.0) {
    uint s = uint(u_seed) * 747796405u + 2891336453u;
    vec2 p = v_uv * u_frame * 1500.0;
    vec2 a = vec2(0.866 * p.x - 0.5 * p.y, 0.5 * p.x + 0.866 * p.y);
    vec2 b = vec2(0.342 * p.x + 0.940 * p.y, -0.940 * p.x + 0.342 * p.y);
    float g = noise(a, s) * 0.75 + noise(b * 0.45 + 17.0, s ^ 3037000493u) * 0.45;
    c += g * u_grain * 0.11 * pow(clamp(4.0 * c * (1.0 - c), 0.0, 1.0), vec3(0.75));
  }
  c = clamp(c, 0.0, 1.0);

  if (u_false > 0.5) c = falseColor(luma(c));
  if (u_zebra > 0.0 && max(c.r, max(c.g, c.b)) >= u_zebra && u_false < 0.5) {
    float s = mod(gl_FragCoord.x + gl_FragCoord.y, u_stripe * 2.0);
    c = mix(c, s < u_stripe ? vec3(0.0) : vec3(1.0), 0.6);
  }
  if (u_peak > 0.0) c = mix(c, u_peakColor, smoothstep(u_peak, u_peak * 1.7, t.a));
  if (u_dither > 0.0) c += (rnd(ivec2(gl_FragCoord.xy), uint(u_seed) + 7u) - 0.5) * u_dither;
  o = vec4(c, 1.0);
}`;

const F_COPY = HEAD + `
uniform sampler2D u_tex;
void main() { o = vec4(texture(u_tex, v_uv).rgb, 1.0); }`;

export const DEFAULTS = {
  gain: [1, 1, 1], flat: 0, soft: 0, contrast: 0, highlights: 0, shadows: 0, saturation: 0,
  halation: 0, vignette: 0, grain: 0, look: null, lookMix: 1,
  peak: 0, peakColor: [1, 0.15, 0.1], zebra: 0, falseColor: false,
};

export class Engine {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance' });
    if (!gl) throw new Error('This browser cannot run WebGL2.');
    this.gl = gl;
    this.init();
    canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); this.lost = true; });
    canvas.addEventListener('webglcontextrestored', () => { this.init(); this.lost = false; });
  }

  init() {
    const gl = this.gl;
    this.float = !!(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
    this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.progs = {};
    this.targets = {};
    this.luts = new Map();
    this.srcSize = [0, 0];
    this.accum = null;
    this.stats = null;
    gl.bindVertexArray(gl.createVertexArray());
    this.srcTex = this.texture(gl.LINEAR);
    this.blackTex = this.texture(gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    this.nullLut = this.lutTexture({ size: 2, data: Float32Array.from([0,0,0, 1,0,0, 0,1,0, 1,1,0, 0,0,1, 1,0,1, 0,1,1, 1,1,1]) });
  }

  texture(filter) {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  program(name, frag) {
    if (this.progs[name]) return this.progs[name];
    const gl = this.gl, p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, frag]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(name + ': ' + gl.getShaderInfoLog(s));
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(name + ': ' + gl.getProgramInfoLog(p));
    const u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) || 0;
    for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(p, i); u[a.name] = gl.getUniformLocation(p, a.name); }
    return (this.progs[name] = { p, u });
  }

  // A render target that is only rebuilt when its size or format changes.
  target(name, w, h, float) {
    const gl = this.gl;
    let t = this.targets[name];
    if (t && t.w === w && t.h === h && t.float === float) return t;
    if (t) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); }
    t = { w, h, float, tex: this.texture(gl.LINEAR), fb: gl.createFramebuffer() };
    if (float) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.tex, 0);
    return (this.targets[name] = t);
  }

  dropTarget(name) {
    const t = this.targets[name];
    if (t) { this.gl.deleteTexture(t.tex); this.gl.deleteFramebuffer(t.fb); delete this.targets[name]; }
  }

  use(prog, target) {
    const gl = this.gl;
    gl.useProgram(prog.p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fb : null);
    gl.viewport(0, 0, target ? target.w : this.canvas.width, target ? target.h : this.canvas.height);
    gl.uniform1f(prog.u.u_flip, target ? 0 : 1);
  }

  bind(unit, tex, loc, kind) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(kind || gl.TEXTURE_2D, tex);
    gl.uniform1i(loc, unit);
  }

  lutTexture(look) {
    const gl = this.gl, n = look.size, src = look.data, rgba = new Float32Array(n * n * n * 4);
    for (let i = 0, j = 0; i < src.length; i += 3, j += 4) { rgba[j] = src[i]; rgba[j + 1] = src[i + 1]; rgba[j + 2] = src[i + 2]; rgba[j + 3] = 1; }
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, t);
    for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_3D, k, gl.LINEAR);
    for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, k, gl.CLAMP_TO_EDGE);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, n, n, n, 0, gl.RGBA, gl.FLOAT, rgba);
    return t;
  }

  lutFor(look) {
    let t = this.luts.get(look.id);
    if (t) { this.luts.delete(look.id); this.luts.set(look.id, t); return t; }
    t = this.lutTexture(look);
    this.luts.set(look.id, t);
    if (this.luts.size > 16) { const [k, old] = this.luts.entries().next().value; this.gl.deleteTexture(old); this.luts.delete(k); }
    return t;
  }

  // Load the current picture from a <video>, <img> or canvas.
  upload(source, w, h) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    this.srcSize = [w, h];
  }

  // Long exposure: begin, add frames, then render({ stacked: true }).
  // Frames are summed in small batches and the batches are summed again, because adding hundreds
  // of tiny amounts to one 16-bit float buffer would slowly darken the picture.
  beginStack(planned) {
    planned = Math.max(1, planned);
    this.accum = { planned, got: 0, inBatch: 0, batch: planned > 24 ? Math.round(Math.sqrt(planned)) : Infinity, sums: 0 };
  }
  sum(prog, target, tex, first, weight, got) {
    const gl = this.gl;
    this.use(prog, target);
    if (first) { gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); }
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    this.bind(0, tex, prog.u.u_src);
    gl.uniform1f(prog.u.u_weight, weight);
    gl.uniform1f(prog.u.u_got, got);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.disable(gl.BLEND);
  }
  addToStack() {
    const a = this.accum, [w, h] = this.srcSize;
    const t = this.target(a.batch === Infinity ? 'accum' : 'part', w, h, true);
    this.sum(this.program('accum', F_ACCUM), t, this.srcTex, a.inBatch === 0, 1 / a.planned, a.inBatch);
    a.got++;
    if (++a.inBatch >= a.batch) this.closeBatch();
    return a.got;
  }
  closeBatch() {
    const a = this.accum;
    if (a.batch === Infinity || !a.inBatch) return;
    const p = this.targets.part;
    this.sum(this.program('add', F_ADD), this.target('accum', p.w, p.h, true), p.tex, a.sums++ === 0, 1, 0);
    a.inBatch = 0;
  }
  endStack() { this.accum = null; this.dropTarget('accum'); this.dropTarget('part'); }

  // frame: { w, h, scale:[x,y], center:[x,y], rot:degrees clockwise, mirror:boolean }
  render(params, frame, opts = {}) {
    if (this.lost || !this.srcSize[0]) return;
    const p = { ...DEFAULTS, ...params }, gl = this.gl, { w, h } = frame;
    if (!opts.float && (this.canvas.width !== w || this.canvas.height !== h)) { this.canvas.width = w; this.canvas.height = h; }
    const hi = !!opts.quality && this.float;

    if (opts.stacked && this.accum) this.closeBatch();

    // 1. grade
    const graded = this.target('graded', w, h, hi), g = this.program('grade', F_GRADE);
    this.use(g, graded);
    const stacked = opts.stacked && this.accum;
    this.bind(0, stacked ? this.targets.accum.tex : this.srcTex, g.u.u_src);
    const look = p.look;
    this.bind(1, look ? this.lutFor(look) : this.nullLut, g.u.u_lut, gl.TEXTURE_3D);
    gl.uniform1i(g.u.u_linear, stacked ? 1 : 0);
    gl.uniform1f(g.u.u_accGain, stacked ? this.accum.planned / this.accum.got : 1);
    gl.uniform2fv(g.u.u_scale, frame.scale);
    gl.uniform2fv(g.u.u_center, frame.center || [0.5, 0.5]);
    const a = (frame.rot || 0) * Math.PI / 180;
    gl.uniform2f(g.u.u_rot, Math.cos(a), Math.sin(a));
    gl.uniform1f(g.u.u_mirror, frame.mirror ? -1 : 1);
    gl.uniform2f(g.u.u_texel, 1 / this.srcSize[0], 1 / this.srcSize[1]);
    const turned = Math.abs(Math.sin(a)) > 0.5;
    gl.uniform2f(g.u.u_outSize, turned ? h : w, turned ? w : h);
    gl.uniform3fv(g.u.u_gain, p.gain);
    const top = Math.max(...p.gain);
    gl.uniform1f(g.u.u_knee, top > 1.001 ? Math.max(0.6, 1 - (top - 1) * 0.5) : 1);
    gl.uniform1f(g.u.u_flat, p.flat);
    gl.uniform1f(g.u.u_soft, p.soft);
    gl.uniform1f(g.u.u_lutMix, look ? p.lookMix : 0);
    gl.uniform1f(g.u.u_lutSize, look ? look.size : 2);
    gl.uniform1f(g.u.u_lutLog, look && look.input === 'applelog' ? 1 : 0);
    gl.uniform3fv(g.u.u_lutMin, look?.min || [0, 0, 0]);
    gl.uniform3fv(g.u.u_lutMax, look?.max || [1, 1, 1]);
    gl.uniform1f(g.u.u_contrast, p.contrast);
    gl.uniform1f(g.u.u_highlights, p.highlights);
    gl.uniform1f(g.u.u_shadows, p.shadows);
    gl.uniform1f(g.u.u_saturation, p.saturation);
    gl.uniform1i(g.u.u_edges, p.peak > 0 ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 2. bloom, always at the same small size so preview and file match
    let bloom = this.blackTex;
    if (p.halation > 0) {
      const k = 360 / Math.max(w, h), bw = Math.max(2, Math.round(w * k)), bh = Math.max(2, Math.round(h * k));
      const A = this.target('bloomA', bw, bh, this.float), B = this.target('bloomB', bw, bh, this.float);
      const br = this.program('bright', F_BRIGHT), bl = this.program('blur', F_BLUR);
      this.use(br, A);
      this.bind(0, graded.tex, br.u.u_tex);
      gl.uniform2f(br.u.u_px, 1 / bw, 1 / bh);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      this.use(bl, B);
      this.bind(0, A.tex, bl.u.u_tex);
      gl.uniform2f(bl.u.u_dir, 1 / bw, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      this.use(bl, A);
      this.bind(0, B.tex, bl.u.u_tex);
      gl.uniform2f(bl.u.u_dir, 0, 1 / bh);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      bloom = A.tex;
    }

    // 3. finish
    const f = this.program('finish', F_FINISH), out = opts.float ? this.target('float', w, h, true) : null;
    this.use(f, out);
    this.bind(0, graded.tex, f.u.u_tex);
    this.bind(2, bloom, f.u.u_bloom);
    gl.uniform1f(f.u.u_halation, p.halation);
    gl.uniform1f(f.u.u_vignette, p.vignette);
    gl.uniform1f(f.u.u_grain, p.grain);
    gl.uniform1f(f.u.u_seed, opts.seed || 1);
    gl.uniform1f(f.u.u_dither, hi && !opts.float ? 1 / 255 : 0);
    const long = Math.max(w, h);
    gl.uniform2f(f.u.u_frame, w / long, h / long);
    gl.uniform1f(f.u.u_peak, p.peak);
    gl.uniform3fv(f.u.u_peakColor, p.peakColor);
    gl.uniform1f(f.u.u_zebra, p.zebra);
    gl.uniform1f(f.u.u_false, p.falseColor ? 1 : 0);
    gl.uniform1f(f.u.u_stripe, Math.max(3, Math.round(Math.min(w, h) / 160)));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // Shrinks the graded picture to 128x96 and reads it back without stalling. Returns pixels, or null until ready.
  readStats() {
    const gl = this.gl, W = 128, H = 96;
    if (this.lost || !this.targets.graded) return null;
    if (!this.stats) {
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buf);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, W * H * 4, gl.STREAM_READ);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      this.stats = { buf, sync: null, out: new Uint8Array(W * H * 4) };
    }
    const s = this.stats;
    let ready = null;
    if (s.sync) {
      const st = gl.clientWaitSync(s.sync, 0, 0);
      if (st === gl.TIMEOUT_EXPIRED) return null;
      gl.deleteSync(s.sync);
      s.sync = null;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, s.buf);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, s.out);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      ready = s.out;
    }
    const t = this.target('stats', W, H, false), c = this.program('copy', F_COPY);
    this.use(c, t);
    this.bind(0, this.targets.graded.tex, c.u.u_tex);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, s.buf);
    gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    s.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    return ready;
  }

  // Average linear color of the middle of the raw frame, for a gray-card white balance.
  sampleCenter() {
    const gl = this.gl, n = 32, px = new Uint8Array(n * n * 4);
    this.render({}, { w: n, h: n, scale: [0.12, 0.12] });
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.targets.graded.fb);
    gl.readPixels(0, 0, n, n, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const lin = v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4, s = [0, 0, 0];
    for (let i = 0; i < px.length; i += 4) for (let k = 0; k < 3; k++) s[k] += lin(px[i + k]) / (n * n);
    return s;
  }

  // Reads the 16-bit picture made by render(..., { float: true }) as big rows of RGB values, top row first.
  readRgb16(w, h) {
    const gl = this.gl, t = this.targets.float, out = new Uint16Array(w * h * 3), step = 128, buf = new Float32Array(w * step * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
    for (let y = 0; y < h; y += step) {
      const n = Math.min(step, h - y);
      gl.readPixels(0, y, w, n, gl.RGBA, gl.FLOAT, buf);
      for (let i = 0, j = y * w * 3; i < w * n * 4; i += 4) {
        for (let k = 0; k < 3; k++) out[j++] = Math.max(0, Math.min(65535, Math.round(buf[i + k] * 65535)));
      }
    }
    this.dropTarget('float');
    return out;
  }
}
