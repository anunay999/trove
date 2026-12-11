/**
 * UI sounds from Bencho (bencho.dev), synthesised with Web Audio: no files.
 * Tick marks a step on the depth gauge; Glint answers a copy.
 * Both are quiet by design and only ever play from a user gesture.
 */
type Note = { hz: number; to?: number; ms: number; gain?: number; wave?: OscillatorType; cut?: number; at?: number; atk?: number; noise?: BiquadFilterType; q?: number; glide?: number; lin?: boolean };

let ctx: AudioContext | null = null;
let noise: AudioBuffer | null = null;

function playNotes(notes: readonly Note[], volume = 1) {
  if (typeof window === "undefined" || !("AudioContext" in window)) return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  ctx ??= new AudioContext();
  const c = ctx;
  if (c.state !== "running") void c.resume();
  if (!noise) {
    noise = c.createBuffer(1, Math.floor(c.sampleRate * 2), c.sampleRate);
    const d = noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  const base = c.currentTime + 0.005;
  for (const n of notes) {
    const t0 = base + (n.at ?? 0) / 1000;
    const t1 = t0 + n.ms / 1000;
    const tg = n.glide ? t0 + n.glide / 1000 : t1;
    let src: AudioScheduledSourceNode;
    let head: AudioNode;
    if (n.noise) {
      const s = c.createBufferSource();
      s.buffer = noise;
      s.loop = true;
      const f = c.createBiquadFilter();
      f.type = n.noise;
      f.frequency.setValueAtTime(n.hz, t0);
      if (n.to) f.frequency.exponentialRampToValueAtTime(n.to, tg);
      if (n.q !== undefined) f.Q.value = n.q;
      s.connect(f);
      src = s;
      head = f;
    } else {
      const o = c.createOscillator();
      o.type = n.wave ?? "sine";
      o.frequency.setValueAtTime(n.hz, t0);
      if (n.to) o.frequency.exponentialRampToValueAtTime(n.to, tg);
      src = o;
      head = o;
    }
    const g = c.createGain();
    const atk = Math.min((n.atk ?? 4) / 1000, (n.ms / 1000) * 0.6);
    const peak = (n.gain ?? 0.05) * volume;
    g.gain.setValueAtTime(0.0001, t0);
    if (n.lin) g.gain.linearRampToValueAtTime(peak, t0 + atk);
    else g.gain.exponentialRampToValueAtTime(peak, t0 + atk);
    g.gain.exponentialRampToValueAtTime(0.0001, t1);
    let tail: AudioNode = head;
    if (n.cut) {
      const f = c.createBiquadFilter();
      f.type = "lowpass";
      f.frequency.value = n.cut;
      head.connect(f);
      tail = f;
    }
    tail.connect(g).connect(c.destination);
    if (n.noise) (src as AudioBufferSourceNode).start(t0, Math.random() * 1.5);
    else src.start(t0);
    src.stop(t1 + 0.02);
  }
}

const tickNotes: Note[] = [{ hz: 196, to: 130, ms: 150, gain: 0.07, wave: "sine", cut: 900 }];
const glintNotes: Note[] = [
  { hz: 2270, to: 2080, ms: 30, gain: 0.04, atk: 1, glide: 10 },
  { hz: 3370, to: 3100, ms: 26, gain: 0.032, atk: 1 },
  { hz: 4200, ms: 18, gain: 0.04, noise: "bandpass", q: 1.2, atk: 1 },
  { hz: 520, to: 420, ms: 30, gain: 0.0096, atk: 1 },
];

export const playTick = (volume = 1) => playNotes(tickNotes, volume);
export const playGlint = (volume = 1) => playNotes(glintNotes, volume);
