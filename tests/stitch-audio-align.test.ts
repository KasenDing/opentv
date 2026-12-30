import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { orderStitchAudioTracks, type StitchOrderableAudioTrack } from '../shared/stitch-sources.ts';
import type { StitchAudioInput } from '../server/media/ffmpeg.ts';
import { planSequentialAudioTimings } from '../server/media/stitch-audio-align.ts';

interface Spec extends StitchOrderableAudioTrack {
  id: string;
  dur: number;
}

function schedule(clips: number[], specs: Spec[]) {
  const clipStartTimes: number[] = [];
  let totalClipSec = 0;
  for (const dur of clips) {
    clipStartTimes.push(Number(totalClipSec.toFixed(3)));
    totalClipSec += dur;
  }
  const ordered = orderStitchAudioTracks(specs);
  const voiceDurs = new Map<number, number>();
  const inputs: StitchAudioInput[] = ordered.map((track, idx) => {
    if (track.role !== 'bgm' && track.role !== 'sfx') voiceDurs.set(idx, track.dur);
    return {
      path: `${track.id}.wav`,
      role: track.role ?? 'voiceover',
      ...(track.clipIndex !== undefined ? { clipIndex: track.clipIndex } : {}),
      ...(track.preferredClipIndex !== undefined ? { preferredClipIndex: track.preferredClipIndex } : {}),
      ...(track.fitBeforeClipIndex !== undefined ? { fitBeforeClipIndex: track.fitBeforeClipIndex } : {}),
      ...(track.packBeforeNextClip ? { packBeforeNextClip: true } : {}),
      ...(track.packIfTruncated ? { packIfTruncated: true } : {}),
      ...(track.allowEarlierGap ? { allowEarlierGap: true } : {}),
      ...(track.standalone ? { standalone: true } : {}),
      ...(track.origIndex !== undefined ? { origIndex: track.origIndex } : {}),
    };
  });
  return planSequentialAudioTimings(clipStartTimes, totalClipSec, inputs, voiceDurs)
    .map(track => [track.path.replace(/\.wav$/, ''), track.startSec]);
}

describe('planSequentialAudioTimings', () => {
  it('places deferred trailing standalone narration in an earlier opening gap without moving bound dialogue', () => {
    const timed = schedule([2, 2], [
      { id: 'X', dur: 1, overflowOrder: 0 },
      { id: 'A', dur: 1, clipIndex: 1 },
      { id: 'Y', dur: 1 },
    ]);
    assert.deepEqual(timed, [['A', 2], ['X', 3], ['Y', 0]]);
  });

  it('preserves relative order across multiple trailing standalone narrations moved into an earlier gap', () => {
    const timed = schedule([2, 2], [
      { id: 'X', dur: 1, overflowOrder: 0 },
      { id: 'A', dur: 0.5, clipIndex: 1 },
      { id: 'Y1', dur: 0.5 },
      { id: 'Y2', dur: 1 },
    ]);
    assert.deepEqual(timed, [['A', 2], ['X', 2.5], ['Y1', 0], ['Y2', 0.5]]);
  });

  it('uses an available middle gap between bound cuts without overlapping prior dialogue', () => {
    const timed = schedule([1, 2, 2], [
      { id: 'A', dur: 1, clipIndex: 0 },
      { id: 'X', dur: 1, overflowOrder: 0 },
      { id: 'B', dur: 1, clipIndex: 2 },
      { id: 'Y', dur: 1 },
    ]);
    assert.deepEqual(timed, [['A', 0], ['B', 3], ['X', 4], ['Y', 1]]);
  });

  it('never moves a trailing standalone narration ahead of an earlier standalone narration', () => {
    const timed = schedule([1, 1, 2], [
      { id: 'X', dur: 1, overflowOrder: 0 },
      { id: 'S1', dur: 1 },
      { id: 'B', dur: 1, clipIndex: 2 },
      { id: 'S2', dur: 1 },
    ]);
    const s1 = timed.find(([id]) => id === 'S1')![1] as number;
    const s2 = timed.find(([id]) => id === 'S2')![1] as number;
    assert.ok(s2 >= s1 + 1, `Expected S2 (${s2}) after S1 (${s1})`);
  });

  it('preserves fallback sfx timing independently of reordered speech', () => {
    for (const aDur of [1.5, 2]) {
      const timed = schedule([1, 1], [
        { id: 'B', dur: 0.32, role: 'sfx' },
        { id: 'C', dur: 0.32, role: 'sfx' },
        { id: 'X', dur: 0.5, overflowOrder: 0 },
        { id: 'Y', dur: 1.5, role: 'sfx' },
        { id: 'A', dur: aDur, clipIndex: 0 },
      ]);
      assert.deepEqual(timed, [['B', 0], ['C', 1], ['A', 0], ['Y', 0.5], ['X', aDur]]);
    }
  });
});
