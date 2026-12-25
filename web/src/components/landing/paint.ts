/**
 * One dry-brush stroke of green paint, lit from the upper left. Every stroke on
 * the page shares a single WebGL context and is copied into its own 2D canvas,
 * so nothing keeps running once a stroke has landed.
 */
const VERTEX = `attribute vec2 at; void main() { gl_Position = vec4(at, 0., 1.); }`;

const FRAGMENT = `
precision highp float;
uniform vec2 size;
uniform float progress, seed;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21) + seed);
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3. - 2. * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + 1.), f.x), f.y);
}
// Bristle tracks: long along the stroke (q.x), fine across it (q.y).
float fine;
float bristles(vec2 q) {
  q.y += .10 * noise(vec2(q.x * .5, q.y * 1.5));
  return .46 * noise(vec2(q.x * .26, q.y * 4.6 * fine)) + .34 * noise(vec2(q.x * .46 + 9., q.y * 12. * fine)) + .20 * noise(vec2(q.x * 1.1 + 3., q.y * 29. * fine));
}
float height(vec2 q) {
  float rim = smoothstep(.62, .93, abs(q.y)) * .22;
  return bristles(q) + rim + .10 * noise(q * vec2(1.6, 2.4));
}
void main() {
  vec2 p = gl_FragCoord.xy / size.y;
  float len = size.x / size.y;
  float t = p.x / len;
  float middle = .47 + .10 * t + .055 * sin(t * 5.2 + seed) + .012 * sin(t * 17. + seed * 3.);
  float half_ = .25 * (.90 + .20 * noise(vec2(t * 5., 2.))) * (1. - .10 * t);
  vec2 q = vec2(p.x / half_, (p.y - middle) / half_);

  fine = clamp(half_ * size.y / 60., .45, 1.); // Small strokes get fewer, thicker bristles.
  float body = bristles(q);
  float start = .55 + .16 * noise(vec2(q.y * 5., 4.)) - .62 * sqrt(max(0., 1. - q.y * q.y)) + .35;
  float track = noise(vec2(q.y * 15., 7.)) * .6 + noise(vec2(q.y * 44., 1.)) * .4;
  float reach = (len / half_ - .25) * progress - track * mix(1.1, 2.3, progress) + .5 * (1. - progress);

  float pixel = 1.2 / (half_ * size.y);
  float cover = 1.;
  cover = min(cover, (1. - abs(q.y) + (body - .55) * .5) / (pixel * 2.));
  cover = min(cover, (q.x - start) / (pixel * 2.));
  cover = min(cover, (reach - q.x) / (pixel * 3.));
  // The brush runs out of paint, so the old answer shows through toward the end.
  float dry = smoothstep(.25, 1.05, t) * .27 + .20 + .16 * noise(vec2(q.x * .7, q.y * 2.) + 5.);
  cover = min(cover, (body - dry) * 22.);
  float alpha = clamp(cover, 0., 1.);
  if (progress <= 0. || alpha <= 0.) { gl_FragColor = vec4(0.); return; }

  float e = .012;
  float h = height(q);
  vec3 n = normalize(vec3(-(height(q + vec2(e * 4., 0.)) - h) / (e * 4.) * .5, -(height(q + vec2(0., e)) - h) / e * .20, 1.));
  vec3 light = normalize(vec3(-.35, .62, .72));
  float diffuse = max(0., dot(n, light));
  float gloss = pow(max(0., dot(n, normalize(light + vec3(0., 0., 1.)))), 38.);
  vec3 ink = mix(vec3(0., .34, .235), vec3(0., .961, .627), smoothstep(.12, .74, diffuse));
  ink = mix(ink, vec3(.714, 1., .882), smoothstep(.80, 1., diffuse) * .55 + gloss * .75);
  gl_FragColor = vec4(ink * alpha, alpha);
}`;

type Painter = { gl: WebGLRenderingContext; uniform: (name: string) => WebGLUniformLocation | null };
let shared: Painter | null | undefined;

function painter(): Painter | null {
  if (shared !== undefined) return shared;
  shared = null;
  const gl = document.createElement("canvas").getContext("webgl", { premultipliedAlpha: true });
  if (!gl) return shared;
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type);
    if (!shader) return shared;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return shared;
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const at = gl.getAttribLocation(program, "at");
  gl.enableVertexAttribArray(at);
  gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
  return (shared = { gl, uniform: (name) => gl.getUniformLocation(program, name) });
}

/** Paints the stroke up to `progress` (0 to 1). Returns false when WebGL is unavailable. */
export function paint(canvas: HTMLCanvasElement, progress: number, seed: number): boolean {
  const tools = painter();
  const context = canvas.getContext("2d");
  if (!tools || !context || tools.gl.isContextLost()) return false;
  const { gl, uniform } = tools;
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  const width = Math.round(canvas.clientWidth * scale);
  const height = Math.round(canvas.clientHeight * scale);
  if (!width || !height) return true;
  if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
  if (gl.canvas.width !== width || gl.canvas.height !== height) Object.assign(gl.canvas, { width, height });
  gl.viewport(0, 0, width, height);
  gl.uniform2f(uniform("size"), width, height);
  gl.uniform1f(uniform("progress"), progress);
  gl.uniform1f(uniform("seed"), seed);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  context.clearRect(0, 0, width, height);
  context.drawImage(gl.canvas, 0, 0);
  return true;
}
