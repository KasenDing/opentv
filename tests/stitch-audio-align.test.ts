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
    assert.deepEqual(timed, [['S1', 0], ['B', 2], ['X', 3], ['S2', 1]]);
  });

  it('compacts earlier standalone narration so trailing narration fits without dropping or losing order', () => {
    const cases: Array<{
      name: string;
      clips: number[];
      specs: Spec[];
      expected: Array<[string, number]>;
    }> = [
      {
        name: 'equal 1s recordings on [1, 1, 2]',
        clips: [1, 1, 2],
        specs: [
          { id: 'X', dur: 1, overflowOrder: 0 },
          { id: 'A', dur: 1 },
          { id: 'B', dur: 1, clipIndex: 2 },
          { id: 'Y', dur: 1 },
        ],
        expected: [['A', 0], ['B', 2], ['X', 3], ['Y', 1]],
      },
      {
        name: 'short A and long Y on [1, 1, 2]',
        clips: [1, 1, 2],
        specs: [
          { id: 'X', dur: 1, overflowOrder: 0 },
          { id: 'A', dur: 0.5 },
          { id: 'B', dur: 1, clipIndex: 2 },
          { id: 'Y', dur: 1.5 },
        ],
        expected: [['A', 0], ['B', 2], ['X', 3], ['Y', 0.5]],
      },
      {
        name: 'partial tail Y gains full audibility on [1, 1, 2]',
        clips: [1, 1, 2],
        specs: [
          { id: 'X', dur: 0.5, overflowOrder: 0 },
          { id: 'A', dur: 0.5 },
          { id: 'B', dur: 1, clipIndex: 2 },
          { id: 'Y', dur: 1 },
        ],
        expected: [['A', 0], ['B', 2], ['X', 3], ['Y', 0.5]],
      },
      {
        name: 'sub-0.5s recordings on [1, 1, 2] use 0.5s voice cursor step',
        clips: [1, 1, 2],
        specs: [
          { id: 'X', dur: 1, overflowOrder: 0 },
          { id: 'A', dur: 0.32 },
          { id: 'B', dur: 0.32, clipIndex: 2 },
          { id: 'Y', dur: 1.2 },
        ],
        expected: [['A', 0], ['B', 2], ['X', 2.5], ['Y', 0.5]],
      },
      {
        name: 'multiple earlier standalone narrations pack tightly on [1, 1, 1, 2]',
        clips: [1, 1, 1, 2],
        specs: [
          { id: 'X', dur: 1, overflowOrder: 0 },
          { id: 'A1', dur: 0.5 },
          { id: 'A2', dur: 0.5 },
          { id: 'B', dur: 1, clipIndex: 3 },
          { id: 'Y', dur: 1.5 },
        ],
        expected: [['A1', 0], ['A2', 0.5], ['B', 3], ['X', 4], ['Y', 1]],
      },
      {
        name: 'preserves preferred slot when Y cannot fit in the opening gap anyway',
        clips: [1, 1, 2],
        specs: [
          { id: 'X', dur: 1, overflowOrder: 0 },
          { id: 'A', dur: 1 },
          { id: 'B', dur: 1, clipIndex: 2 },
          { id: 'Y', dur: 1.2 },
        ],
        expected: [['A', 1], ['B', 2], ['X', 3], ['Y', 4]],
      },
      {
        name: 'preserves preferred slot when all voices already fit',
        clips: [1, 1, 2, 1],
        specs: [
          { id: 'X', dur: 1, overflowOrder: 0 },
          { id: 'A', dur: 1 },
          { id: 'B', dur: 1, clipIndex: 2 },
          { id: 'Y', dur: 1 },
        ],
        expected: [['A', 1], ['B', 2], ['X', 3], ['Y', 4]],
      },
    ];
    for (const c of cases) {
      assert.deepEqual(schedule(c.clips, c.specs), c.expected, c.name);
    }
  });

  it('places earlier standalone narration into a gap ahead of intervening bound dialogue', () => {
    const cases: Array<{
      name: string;
      clips: number[];
      specs: Spec[];
      expected: Array<[string, number]>;
    }> = [
      {
        name: 'uniform 1s recordings on [1, 1, 1, 2]',
        clips: [1, 1, 1, 2],
        specs: [
          { id: 'X', dur: 1, overflowOrder: 0 },
          { id: 'C', dur: 1, clipIndex: 1 },
          { id: 'A', dur: 1 },
          { id: 'B', dur: 1, clipIndex: 3 },
          { id: 'Y', dur: 1 },
        ],
        expected: [['C', 1], ['A', 0], ['B', 3], ['X', 4], ['Y', 2]],
      },
      {
        name: 'varied recording lengths on [1, 1, 1, 2]',
        clips: [1, 1, 1, 2],
        specs: [
          { id: 'X', dur: 0.8, overflowOrder: 0 },
          { id: 'C', dur: 0.6, clipIndex: 1 },
          { id: 'A', dur: 0.7 },
          { id: 'B', dur: 0.9, clipIndex: 3 },
          { id: 'Y', dur: 1.0 },
        ],
        expected: [['C', 1], ['A', 0], ['B', 3], ['X', 3.9], ['Y', 1.6]],
      },
    ];
    for (const c of cases) {
      const timed = schedule(c.clips, c.specs);
      assert.deepEqual(timed, c.expected, c.name);
      const pos = new Map(timed);
      assert.ok((pos.get('Y') as number) > (pos.get('A') as number), c.name + ': Y follows A');
      assert.equal(pos.get('C'), 1, c.name + ': C stays on shot 2');
      assert.equal(pos.get('B'), 3, c.name + ': B stays on shot 4');
      assert.ok((pos.get('X') as number) > (pos.get('B') as number), c.name + ': X follows B');
    }
  });

  it('preserves main timing on already-ordered tracks without deferred overflow', () => {
    const timed = schedule([3, 2, 2], [
      { id: 'S1', dur: 0.8 },
      { id: 'S2', dur: 2.5 },
      { id: 'B', dur: 1.2, clipIndex: 2 },
      { id: 'X', dur: 1.5, overflowOrder: 0 },
    ]);
    assert.deepEqual(timed, [['S1', 0], ['S2', 3], ['B', 5.5], ['X', 6.7]]);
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

  it('matches main fallback sfx timing when bound voices are supplied in reverse shot order', () => {
    for (const clipDur of [1, 2]) {
      const timed = schedule([clipDur, clipDur], [
        { id: 'B', dur: 0.32, clipIndex: 1 },
        { id: 'S1', dur: 0.32, role: 'sfx' },
        { id: 'S2', dur: 0.32, role: 'sfx' },
        { id: 'S3', dur: 1, role: 'sfx' },
        { id: 'A', dur: 0.32, clipIndex: 0 },
      ]);
      assert.deepEqual(timed, [
        ['A', 0],
        ['S1', 0],
        ['S2', clipDur],
        ['S3', 0.5],
        ['B', clipDur],
      ], `clipDur=${clipDur}s`);
    }
  });
});
