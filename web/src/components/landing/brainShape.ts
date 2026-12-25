/** Points on the surface of a brain, with folds, as [x, y, z, normal x, y, z, light] per point. */
export const STRIDE = 7;

function hash(x: number, y: number, z: number) {
  const s = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453;
  return s - Math.floor(s);
}
const smooth = (t: number) => t * t * (3 - 2 * t);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

function noise(x: number, y: number, z: number) {
  const [i, j, k] = [Math.floor(x), Math.floor(y), Math.floor(z)];
  const [u, v, w] = [smooth(x - i), smooth(y - j), smooth(z - k)];
  const plane = (d: number) => mix(
    mix(hash(i, j, k + d), hash(i + 1, j, k + d), u),
    mix(hash(i, j + 1, k + d), hash(i + 1, j + 1, k + d), u), v);
  return mix(plane(0), plane(1), w) * 2 - 1;
}

/** 0 at the bottom of a fold, 1 on the ridge. The folds are where warped noise crosses zero. */
function ridge(x: number, y: number, z: number) {
  const side = z < 0 ? 40 : 0; // The two halves fold differently.
  const warp = noise(x * 2.6 + side, y * 2.6, z * 2.6);
  const n = noise(x * 6.2 + warp * 1.5 + side, y * 6.2 + warp * 1.7, z * 6.2 - warp * 1.5);
  return smooth(Math.min(1, Math.abs(n) / 0.24));
}

export function brainPoints(count: number, random: () => number): Float32Array {
  const out = new Float32Array(count * STRIDE);
  let filled = 0;
  function add(...point: number[]) { out.set(point, filled++ * STRIDE); }

  while (filled < count) {
    // A random direction, spread evenly over the sphere.
    const dy = random() * 2 - 1;
    const turn = random() * Math.PI * 2;
    const flat = Math.sqrt(1 - dy * dy);
    const dx = Math.cos(turn) * flat;
    const dz = Math.sin(turn) * flat;
    const part = random();
    // Skip the far side. Nobody sees it, and the dots are better spent in front.
    if (dz * 0.88 + dx * 0.48 < -0.45) continue;

    if (part < 0.13) { // Cerebellum: tight, level grooves under the back.
      const groove = 0.5 + 0.5 * Math.cos(dy * 34);
      if (random() > 0.12 + groove) continue;
      add(-0.66 + dx * 0.35, -0.55 + dy * 0.25, dz * 0.46, dx, dy, dz, 0.3 + groove * 0.55);
      continue;
    }
    if (part < 0.165) { // Brainstem.
      const down = random();
      add(-0.3 - down * 0.12 + dx * 0.12 * (1.2 - down * 0.4), -0.5 - down * 0.62, dz * 0.13, dx, 0, dz, 0.55 - down * 0.35);
      continue;
    }

    let r = 1 / Math.hypot(dx / 1.08, dy / 0.83, dz / 0.8);
    if (dy < 0) r *= 1 - 0.34 * smooth(Math.min(1, -dy * 1.5)) * (dx < 0 ? 1 : 0.85);
    // The lobe at the temple, then the long groove above it.
    r += 0.2 * Math.exp(-((dx - 0.32) ** 2 + (dy + 0.52) ** 2) / 0.07) * Math.min(1, Math.abs(dz) * 2);
    const groove = Math.exp(-(((dy + 0.2 - dx * 0.22) / 0.055) ** 2)) * (dx > -0.4 ? 1 : 0) * Math.min(1, Math.abs(dz) * 1.6);
    const split = Math.exp(-((dz / 0.055) ** 2)) * (dy > -0.1 ? 1 : 0);
    const fold = ridge(dx * r, dy * r, dz * r) * (1 - groove) * (1 - split);
    if (random() > 0.03 + fold) continue;
    r *= 0.93 + 0.07 * Math.sqrt(fold) - 0.09 * split;
    const length = Math.hypot(dx / 1.17, dy / 0.69, dz / 0.64);
    add(dx * r, dy * r, dz * r, dx / 1.17 / length, dy / 0.69 / length, dz / 0.64 / length, 0.12 + fold * 0.88);
  }
  return out;
}
