import type { StitchAudioInput } from './ffmpeg.ts';

interface VoiceInterval {
  start: number;
  end: number;
}

function computeSfxFallbacks(
  clipStartTimes: readonly number[],
  tracks: readonly StitchAudioInput[],
  voiceSteps: ReadonlyMap<number, number>,
): Map<number, number> {
  const fallbacks = new Map<number, number>();
  if (!tracks.some(track => track.role === 'sfx') || !tracks.some(track => track.origIndex !== undefined)) {
    return fallbacks;
  }
  const byOrig = Array.from({ length: tracks.length }, (_, idx) => idx)
    .sort((a, b) => (tracks[a].origIndex ?? a) - (tracks[b].origIndex ?? b));
  // Match main's pre-reorder bound-voice sort so fallback sfx tracks use the same voice cursor.
  const boundPositions: number[] = [];
  const boundIndices: number[] = [];
  for (let pos = 0; pos < byOrig.length; pos++) {
    const track = tracks[byOrig[pos]];
    if (track.startSec === undefined && track.role !== 'bgm' && track.role !== 'sfx' && track.clipIndex !== undefined) {
      boundPositions.push(pos);
      boundIndices.push(byOrig[pos]);
    }
  }
  boundIndices.sort((a, b) => tracks[a].clipIndex! - tracks[b].clipIndex!);
  for (let k = 0; k < boundPositions.length; k++) {
    byOrig[boundPositions[k]] = boundIndices[k];
  }
  let voiceIdx = 0;
  let nextVoiceSec = 0;
  for (const idx of byOrig) {
    const track = tracks[idx];
    if (track.startSec !== undefined || track.role === 'bgm') continue;
    if (track.role === 'sfx') {
      fallbacks.set(idx, nextVoiceSec);
      continue;
    }
    const step = voiceSteps.get(idx)!;
    const slot = (track.clipIndex !== undefined ? clipStartTimes[track.clipIndex] : undefined)
      ?? clipStartTimes[voiceIdx] ?? nextVoiceSec;
    const startSec = Math.max(nextVoiceSec, slot);
    nextVoiceSec = startSec + step;
    voiceIdx = track.clipIndex !== undefined ? Math.max(voiceIdx, track.clipIndex + 1) : voiceIdx + 1;
  }
  return fallbacks;
}

export function planSequentialAudioTimings(
  clipStartTimes: readonly number[],
  totalClipSec: number,
  tracks: readonly StitchAudioInput[],
  voiceDurs: ReadonlyMap<number, number>,
): StitchAudioInput[] {
  const voiceSteps = new Map<number, number>();
  for (const [idx, dur] of voiceDurs) voiceSteps.set(idx, Math.max(0.5, dur));
  const sfxFallbacks = computeSfxFallbacks(clipStartTimes, tracks, voiceSteps);

  const shouldPackForReordered = (startIndex: number, nextClip: number, packedAt: number): boolean => {
    let span = 0;
    let runEnd = 0;
    let runHasReordered = false;
    let inRun = true;
    let tCut = nextClip;
    let tPack = packedAt;
    let cutEnd = 0;
    let packEnd = 0;
    let anyReordered = false;
    for (let j = startIndex; j < tracks.length; j++) {
      const dur = voiceDurs.get(j);
      if (dur === undefined) continue;
      const step = voiceSteps.get(j)!;
      if (j > startIndex && tracks[j].clipIndex !== undefined) {
        inRun = false;
        const boundStart = clipStartTimes[tracks[j].clipIndex!];
        if (boundStart !== undefined) {
          tCut = Math.max(tCut, boundStart);
          tPack = Math.max(tPack, boundStart);
        }
      }
      if (tracks[j].packIfTruncated) {
        anyReordered = true;
        if (inRun) runHasReordered = true;
      }
      if (inRun) {
        runEnd = Math.max(runEnd, span + dur);
        span += step;
      }
      cutEnd = Math.max(cutEnd, tCut + dur);
      tCut += step;
      packEnd = Math.max(packEnd, tPack + dur);
      tPack += step;
    }
    return (runHasReordered && nextClip + runEnd > totalClipSec + 1e-6)
      || (anyReordered && nextClip > packedAt + 1e-6 && cutEnd > totalClipSec + 1e-6 && packEnd < cutEnd - 1e-6);
  };

  const remainingVoiceEnd = (startIndex: number, startAt: number): number => {
    let cursor = startAt;
    let maxEnd = 0;
    for (let j = startIndex; j < tracks.length; j++) {
      const dur = voiceDurs.get(j);
      if (dur === undefined) continue;
      if (j > startIndex && tracks[j].clipIndex !== undefined) {
        const boundStart = clipStartTimes[tracks[j].clipIndex!];
        if (boundStart !== undefined) cursor = Math.max(cursor, boundStart);
      }
      maxEnd = Math.max(maxEnd, cursor + dur);
      cursor += voiceSteps.get(j)!;
    }
    return maxEnd;
  };

  const runPass = (compactEarlierStandalone: boolean): StitchAudioInput[] => {
    const occupiedVoices: VoiceInterval[] = [];
    let minEarlierGapCursor = 0;
    const findEarlierGap = (dur: number, beforeSec: number): number | undefined => {
      const sorted = [...occupiedVoices].sort((a, b) => a.start - b.start);
      let cursorSec = minEarlierGapCursor;
      for (const seg of sorted) {
        if (seg.start >= beforeSec) break;
        if (seg.start > cursorSec && cursorSec + dur <= seg.start + 1e-6 && cursorSec + dur <= totalClipSec + 1e-6) {
          return cursorSec;
        }
        if (seg.end > cursorSec) cursorSec = seg.end;
      }
      if (beforeSec > cursorSec && cursorSec + dur <= beforeSec + 1e-6 && cursorSec + dur <= totalClipSec + 1e-6) {
        return cursorSec;
      }
      return undefined;
    };

    let voiceoverIdx = 0;
    let nextVoiceoverSec = 0;
    let sfxIdx = 0;
    const aligned: StitchAudioInput[] = [];
    for (let i = 0; i < tracks.length; i++) {
      const track = tracks[i];
      if (track.startSec !== undefined) {
        aligned.push(track);
        continue;
      }
      if (track.role === 'bgm') {
        aligned.push({ ...track, startSec: 0, volume: track.volume ?? 0.25, loop: track.loop ?? true });
        continue;
      }
      if (track.role === 'sfx') {
        const startSec = (track.clipIndex !== undefined ? clipStartTimes[track.clipIndex] : undefined)
          ?? clipStartTimes[sfxIdx] ?? sfxFallbacks.get(i) ?? nextVoiceoverSec;
        sfxIdx = track.clipIndex !== undefined ? Math.max(sfxIdx, track.clipIndex + 1) : sfxIdx + 1;
        aligned.push({ ...track, startSec: Number(startSec.toFixed(3)), volume: track.volume ?? 0.8 });
        continue;
      }
      const dur = voiceDurs.get(i)!;
      const step = voiceSteps.get(i)!;
      const compactThis = compactEarlierStandalone
        && Boolean(track.standalone)
        && !track.allowEarlierGap
        && track.clipIndex === undefined;
      let clipIdx = track.clipIndex;
      if (clipIdx === undefined && !compactThis && track.preferredClipIndex !== undefined) {
        const pref = clipStartTimes[track.preferredClipIndex];
        const limit = track.fitBeforeClipIndex !== undefined ? clipStartTimes[track.fitBeforeClipIndex] : undefined;
        if (pref !== undefined && (limit === undefined || Math.max(nextVoiceoverSec, pref) + step <= limit + 1e-6)) {
          clipIdx = track.preferredClipIndex;
        }
      }
      const nextClip = clipStartTimes[voiceoverIdx];
      const pack = compactThis || (clipIdx === undefined && nextClip !== undefined
        && (Boolean(track.packBeforeNextClip) || shouldPackForReordered(i, nextClip, nextVoiceoverSec)));
      const slotStart = pack
        ? nextVoiceoverSec
        : (clipIdx !== undefined ? clipStartTimes[clipIdx] : undefined) ?? nextClip ?? nextVoiceoverSec;
      let startSec = Math.max(nextVoiceoverSec, slotStart);
      let placedEarlier = false;
      if ((compactThis || (track.allowEarlierGap && remainingVoiceEnd(i, startSec) > totalClipSec + 1e-6))
        && clipIdx === undefined) {
        const gapStart = findEarlierGap(dur, startSec);
        if (gapStart !== undefined) {
          startSec = gapStart;
          placedEarlier = true;
          occupiedVoices.push({ start: gapStart, end: gapStart + step });
          minEarlierGapCursor = gapStart + step;
        }
      }
      if (!placedEarlier) {
        occupiedVoices.push({ start: startSec, end: startSec + step });
        nextVoiceoverSec = startSec + step;
        if (!pack) voiceoverIdx = clipIdx !== undefined ? Math.max(voiceoverIdx, clipIdx + 1) : voiceoverIdx + 1;
      }
      if (track.standalone || track.allowEarlierGap) {
        minEarlierGapCursor = Math.max(minEarlierGapCursor, startSec + step);
      }
      aligned.push({ ...track, startSec: Number(startSec.toFixed(3)), volume: track.volume ?? 1.0 });
    }
    return aligned;
  };

  const scorePass = (aligned: readonly StitchAudioInput[]) => {
    let allFit = true;
    let droppedCount = 0;
    let audibleSec = 0;
    for (const [idx, dur] of voiceDurs) {
      const startSec = aligned[idx].startSec ?? 0;
      if (startSec + dur > totalClipSec + 1e-6) allFit = false;
      if (startSec >= totalClipSec - 1e-6) droppedCount++;
      audibleSec += Math.max(0, Math.min(startSec + dur, totalClipSec) - Math.min(startSec, totalClipSec));
    }
    return { allFit, droppedCount, audibleSec };
  };

  const pass1 = runPass(false);
  const s1 = scorePass(pass1);
  if (s1.allFit || !tracks.some(t => t.allowEarlierGap || t.packBeforeNextClip)) return pass1;
  const pass2 = runPass(true);
  const s2 = scorePass(pass2);
  if (s2.droppedCount < s1.droppedCount || (s2.droppedCount === s1.droppedCount && s2.audibleSec > s1.audibleSec + 1e-6)) {
    return pass2;
  }
  return pass1;
}
