import type { StitchAudioInput } from './ffmpeg.ts';

interface Span { start: number; end: number }

function sfxFallbacksOf(starts: readonly number[], tracks: readonly StitchAudioInput[], steps: ReadonlyMap<number, number>) {
  const fb = new Map<number, number>();
  if (!tracks.some(t => t.role === 'sfx') || !tracks.some(t => t.origIndex !== undefined)) return fb;
  const order = Array.from({ length: tracks.length }, (_, i) => i)
    .sort((a, b) => (tracks[a].origIndex ?? a) - (tracks[b].origIndex ?? b));
  // Match main's pre-reorder bound-voice sort so fallback sfx tracks use the same cursor.
  const bPos: number[] = [];
  const bIdx: number[] = [];
  for (let p = 0; p < order.length; p++) {
    const t = tracks[order[p]];
    if (t.startSec === undefined && t.role !== 'bgm' && t.role !== 'sfx' && t.clipIndex !== undefined) {
      bPos.push(p);
      bIdx.push(order[p]);
    }
  }
  bIdx.sort((a, b) => tracks[a].clipIndex! - tracks[b].clipIndex!);
  for (let k = 0; k < bPos.length; k++) order[bPos[k]] = bIdx[k];
  let vIdx = 0;
  let vSec = 0;
  for (const i of order) {
    const t = tracks[i];
    if (t.startSec !== undefined || t.role === 'bgm') continue;
    if (t.role === 'sfx') { fb.set(i, vSec); continue; }
    const slot = (t.clipIndex !== undefined ? starts[t.clipIndex] : undefined) ?? starts[vIdx] ?? vSec;
    vSec = Math.max(vSec, slot) + steps.get(i)!;
    vIdx = t.clipIndex !== undefined ? Math.max(vIdx, t.clipIndex + 1) : vIdx + 1;
  }
  return fb;
}

export function planSequentialAudioTimings(
  starts: readonly number[],
  total: number,
  tracks: readonly StitchAudioInput[],
  durs: ReadonlyMap<number, number>,
): StitchAudioInput[] {
  const steps = new Map<number, number>();
  for (const [i, d] of durs) steps.set(i, Math.max(0.5, d));
  const fb = sfxFallbacksOf(starts, tracks, steps);

  const packReorder = (from: number, nextCut: number, packedAt: number) => {
    let span = 0, runEnd = 0, runR = false, inRun = true;
    let tCut = nextCut, tPack = packedAt, cutEnd = 0, packEnd = 0, anyR = false;
    for (let j = from; j < tracks.length; j++) {
      const d = durs.get(j);
      if (d === undefined) continue;
      const st = steps.get(j)!;
      if (j > from && tracks[j].clipIndex !== undefined) {
        inRun = false;
        const b = starts[tracks[j].clipIndex!];
        if (b !== undefined) { tCut = Math.max(tCut, b); tPack = Math.max(tPack, b); }
      }
      if (tracks[j].packIfTruncated) { anyR = true; if (inRun) runR = true; }
      if (inRun) { runEnd = Math.max(runEnd, span + d); span += st; }
      cutEnd = Math.max(cutEnd, tCut + d);
      tCut += st;
      packEnd = Math.max(packEnd, tPack + d);
      tPack += st;
    }
    return (runR && nextCut + runEnd > total + 1e-6)
      || (anyR && nextCut > packedAt + 1e-6 && cutEnd > total + 1e-6 && packEnd < cutEnd - 1e-6);
  };

  const remEnd = (from: number, at: number) => {
    let c = at, max = 0;
    for (let j = from; j < tracks.length; j++) {
      const d = durs.get(j);
      if (d === undefined) continue;
      if (j > from && tracks[j].clipIndex !== undefined) {
        const b = starts[tracks[j].clipIndex!];
        if (b !== undefined) c = Math.max(c, b);
      }
      max = Math.max(max, c + d);
      c += steps.get(j)!;
    }
    return max;
  };

  const runPass = (compact: boolean): StitchAudioInput[] => {
    const occ: Span[] = [];
    let minGap = 0;
    const findGap = (d: number, before: number) => {
      let c = minGap;
      for (const s of [...occ].sort((a, b) => a.start - b.start)) {
        if (s.start >= before) break;
        if (s.start > c && c + d <= s.start + 1e-6 && c + d <= total + 1e-6) return c;
        if (s.end > c) c = s.end;
      }
      return before > c && c + d <= before + 1e-6 && c + d <= total + 1e-6 ? c : undefined;
    };

    let vIdx = 0, vSec = 0, sIdx = 0;
    const out: StitchAudioInput[] = [];
    for (let i = 0; i < tracks.length; i++) {
      const t = tracks[i];
      if (t.startSec !== undefined) { out.push(t); continue; }
      if (t.role === 'bgm') { out.push({ ...t, startSec: 0, volume: t.volume ?? 0.25, loop: t.loop ?? true }); continue; }
      if (t.role === 'sfx') {
        const s = (t.clipIndex !== undefined ? starts[t.clipIndex] : undefined) ?? starts[sIdx] ?? fb.get(i) ?? vSec;
        sIdx = t.clipIndex !== undefined ? Math.max(sIdx, t.clipIndex + 1) : sIdx + 1;
        out.push({ ...t, startSec: Number(s.toFixed(3)), volume: t.volume ?? 0.8 });
        continue;
      }
      const d = durs.get(i)!, st = steps.get(i)!;
      const comp = compact && Boolean(t.standalone) && !t.allowEarlierGap && t.clipIndex === undefined;
      let ci = t.clipIndex;
      if (ci === undefined && !comp && t.preferredClipIndex !== undefined) {
        const p = starts[t.preferredClipIndex];
        const lim = t.fitBeforeClipIndex !== undefined ? starts[t.fitBeforeClipIndex] : undefined;
        if (p !== undefined && (lim === undefined || Math.max(vSec, p) + st <= lim + 1e-6)) ci = t.preferredClipIndex;
      }
      const next = starts[vIdx];
      const pack = comp || (ci === undefined && next !== undefined && (Boolean(t.packBeforeNextClip) || packReorder(i, next, vSec)));
      let s = Math.max(vSec, pack ? vSec : (ci !== undefined ? starts[ci] : undefined) ?? next ?? vSec);
      let early = false;
      if ((comp || (t.allowEarlierGap && remEnd(i, s) > total + 1e-6)) && ci === undefined) {
        const g = findGap(d, s);
        if (g !== undefined) { s = g; early = true; occ.push({ start: g, end: g + st }); minGap = g + st; }
      }
      if (!early) {
        occ.push({ start: s, end: s + st });
        vSec = s + st;
        if (!pack) vIdx = ci !== undefined ? Math.max(vIdx, ci + 1) : vIdx + 1;
      }
      if (t.standalone || t.allowEarlierGap) minGap = Math.max(minGap, s + st);
      out.push({ ...t, startSec: Number(s.toFixed(3)), volume: t.volume ?? 1.0 });
    }
    return out;
  };

  const score = (res: readonly StitchAudioInput[]) => {
    let fit = true, drops = 0, aud = 0;
    for (const [i, d] of durs) {
      const s = res[i].startSec ?? 0;
      if (s + d > total + 1e-6) fit = false;
      if (s >= total - 1e-6) drops++;
      aud += Math.max(0, Math.min(s + d, total) - Math.min(s, total));
    }
    return { fit, drops, aud };
  };

  const p1 = runPass(false), s1 = score(p1);
  if (s1.fit || !tracks.some(t => t.allowEarlierGap || t.packBeforeNextClip)) return p1;
  const p2 = runPass(true), s2 = score(p2);
  return s2.drops < s1.drops || (s2.drops === s1.drops && s2.aud > s1.aud + 1e-6) ? p2 : p1;
}
