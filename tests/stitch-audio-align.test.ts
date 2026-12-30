import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { orderStitchAudioTracks, type StitchOrderableAudioTrack } from '../shared/stitch-sources.ts';
import { buildEditorSrt, ffmpegMedia, type MediaProbeResult, type StitchAudioInput, type StitchClipInput } from '../server/media/ffmpeg.ts';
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

describe('alignSequentialAudioTracks effective picture duration and shot boundaries', () => {
  const makeProbe = (
    durationSec: number,
    videoDurationSec?: number,
    videoStartSec = 0,
    hasAudio = true,
  ): MediaProbeResult => ({
    durationSec,
    ...(videoDurationSec !== undefined ? { videoDurationSec, videoStartSec } : {}),
    width: 160,
    height: 90,
    hasAudio,
    hasVideo: true,
  });

  const makeTracks = (yDur: number) => {
    const ordered = orderStitchAudioTracks([
      { id: 'X', dur: 1, overflowOrder: 0 },
      { id: 'A', dur: 1, clipIndex: 1 },
      { id: 'Y', dur: yDur },
    ]);
    const inputs: StitchAudioInput[] = ordered.map(track => ({
      path: `${track.id}.wav`,
      role: 'voiceover',
      ...(track.clipIndex !== undefined ? { clipIndex: track.clipIndex } : {}),
      ...(track.preferredClipIndex !== undefined ? { preferredClipIndex: track.preferredClipIndex } : {}),
      ...(track.fitBeforeClipIndex !== undefined ? { fitBeforeClipIndex: track.fitBeforeClipIndex } : {}),
      ...(track.packBeforeNextClip ? { packBeforeNextClip: true } : {}),
      ...(track.packIfTruncated ? { packIfTruncated: true } : {}),
      ...(track.allowEarlierGap ? { allowEarlierGap: true } : {}),
      ...(track.standalone ? { standalone: true } : {}),
      ...(track.origIndex !== undefined ? { origIndex: track.origIndex } : {}),
    }));
    return inputs;
  };

  it('uses final effective picture duration over longer clip 2 audio for both keepClipAudio modes', async t => {
    for (const [label, clip2AudioOverhang, yDur] of [
      ['1s overhang + 1s Y', 1, 1],
      ['0.35s overhang + 0.32s Y', 0.35, 0.32],
    ] as const) {
      const container2 = 2 + clip2AudioOverhang;
      const probes = new Map<string, MediaProbeResult>([
        ['c1.mp4', makeProbe(2, 2)],
        ['c2.mp4', makeProbe(container2, 2)],
        ['X.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
        ['A.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
        ['Y.wav', { durationSec: yDur, width: 0, height: 0, hasAudio: true, hasVideo: false }],
      ]);
      const mock = t.mock.method(ffmpegMedia, 'probeMedia', async (file: string) => {
        const probe = probes.get(file);
        if (!probe) throw new Error(`unexpected probe: ${file}`);
        return probe;
      });
      try {
        for (const keepClipAudio of [true, false] as const) {
          for (const clips of [
            [{ path: 'c1.mp4' }, { path: 'c2.mp4' }] as StitchClipInput[],
            [{ path: 'c1.mp4', durationSec: 2 }, { path: 'c2.mp4', durationSec: container2 }] as StitchClipInput[],
          ]) {
            const aligned = await ffmpegMedia.alignSequentialAudioTracks(clips, makeTracks(yDur), undefined, { keepClipAudio });
            assert.deepEqual(
              aligned.map(track => [track.path.replace(/\.wav$/, ''), track.startSec]),
              [['A', 2], ['X', 3], ['Y', 0]],
              `${label} (keepClipAudio=${keepClipAudio}, ${clips[1].durationSec ? 'container durationSec' : 'probed'})`,
            );
          }
        }
      } finally {
        mock.mock.restore();
      }
    }
  });

  it('advances past retained clip 1 source audio while cutting at picture duration when muted or transitioned', async t => {
    const probes = new Map<string, MediaProbeResult>([
      ['c1-2s.mp4', makeProbe(2, 1)],
      ['c1-tail.mp4', makeProbe(1.35, 1)],
      ['c2.mp4', makeProbe(2, 2)],
      ['c2-3s.mp4', makeProbe(3, 2)],
      ['A-short.wav', { durationSec: 0.7, width: 0, height: 0, hasAudio: true, hasVideo: false }],
      ['A.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
      ['X.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
      ['Y.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
    ]);
    t.mock.method(ffmpegMedia, 'probeMedia', async (file: string) => {
      const probe = probes.get(file) ?? probes.get(path.basename(file));
      if (!probe) throw new Error(`unexpected probe: ${file}`);
      return probe;
    });

    for (const [clip1, retainedStart] of [['c1-2s.mp4', 2], ['c1-tail.mp4', 1.35]] as const) {
      const retained = await ffmpegMedia.alignSequentialAudioTracks(
        [{ path: clip1 }, { path: 'c2.mp4' }],
        [{ path: 'A-short.wav', role: 'voiceover', clipIndex: 1 }],
        undefined,
        { keepClipAudio: true },
      );
      assert.equal(retained[0].startSec, retainedStart, `${clip1} keepClipAudio=true`);

      const muted = await ffmpegMedia.alignSequentialAudioTracks(
        [{ path: clip1 }, { path: 'c2.mp4' }],
        [{ path: 'A-short.wav', role: 'voiceover', clipIndex: 1 }],
        undefined,
        { keepClipAudio: false },
      );
      assert.equal(muted[0].startSec, 1, `${clip1} keepClipAudio=false`);

      const clipMuted = await ffmpegMedia.alignSequentialAudioTracks(
        [{ path: clip1, muted: true }, { path: 'c2.mp4' }],
        [{ path: 'A-short.wav', role: 'voiceover', clipIndex: 1 }],
        undefined,
        { keepClipAudio: true },
      );
      assert.equal(clipMuted[0].startSec, 1, `${clip1} clip.muted=true`);

      const transitioned = await ffmpegMedia.alignSequentialAudioTracks(
        [{ path: clip1 }, { path: 'c2.mp4', transitionIn: 'dissolve' }],
        [{ path: 'A-short.wav', role: 'voiceover', clipIndex: 1 }],
        undefined,
        { keepClipAudio: true },
      );
      assert.equal(transitioned[0].startSec, 1, `${clip1} hasTransitions=true`);
    }

    // Combined: clip 1 (1s pic, 2s aud) + clip 2 (2s pic, 3s aud) => clipStartTimes=[0, 2], totalClipSec=4.0 when retained.
    const combinedRetained = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'c1-2s.mp4' }, { path: 'c2-3s.mp4' }],
      makeTracks(1),
      undefined,
      { keepClipAudio: true },
    );
    assert.deepEqual(
      combinedRetained.map(track => [track.path.replace(/\.wav$/, ''), track.startSec]),
      [['A', 2], ['X', 3], ['Y', 0]],
      'combined retained: clipStartTimes=[0, 2], totalClipSec=4.0',
    );

    const combinedMuted = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'c1-2s.mp4' }, { path: 'c2-3s.mp4' }],
      makeTracks(1),
      undefined,
      { keepClipAudio: false },
    );
    assert.deepEqual(
      combinedMuted.map(track => [track.path.replace(/\.wav$/, ''), track.startSec]),
      [['A', 1], ['X', 2], ['Y', 0]],
      'combined muted: clipStartTimes=[0, 1], totalClipSec=3.0',
    );

    // Captions follow retained clip 1 source audio only when keepClipAudio is explicitly enabled and no transitions exist.
    const shots = [{ dialogue: 'B', durationSec: 1 }, { dialogue: 'A', durationSec: 2 }];
    const srtRetained = await buildEditorSrt(shots, [{ path: 'c1-2s.mp4' }, { path: 'c2.mp4' }], undefined, new Map(), { keepClipAudio: true });
    assert.match(srtRetained, /00:00:02,000 --> 00:00:03,850\nA/);
    const srtMuted = await buildEditorSrt(shots, [{ path: 'c1-2s.mp4' }, { path: 'c2.mp4' }], undefined, new Map(), { keepClipAudio: false });
    assert.match(srtMuted, /00:00:01,000 --> 00:00:02,850\nA/);
    const srtDefault = await buildEditorSrt(shots, [{ path: 'c1-2s.mp4' }, { path: 'c2.mp4' }], undefined, new Map());
    assert.match(srtDefault, /00:00:01,000 --> 00:00:02,850\nA/);
    const srtTransition = await buildEditorSrt(
      shots,
      [{ path: 'c1-2s.mp4' }, { path: 'c2.mp4', transitionIn: 'fade' }],
      undefined,
      new Map(),
      { keepClipAudio: true },
    );
    assert.match(srtTransition, /00:00:01,000 --> 00:00:02,850\nA/);
  });

  it('handles trims (matching tpad clone when retained), shorter durationSec, speed, and fallbacks', async t => {
    const probes = new Map<string, MediaProbeResult>([
      ['c1.mp4', makeProbe(3, 2)],
      ['c1-no-audio.mp4', makeProbe(3, 2, 0, false)],
      ['c2.mp4', makeProbe(2.5)],
      ['c-speed.mp4', makeProbe(4, 2)],
      ['A.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
      ['B.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
    ]);
    t.mock.method(ffmpegMedia, 'probeMedia', async (file: string) => {
      const probe = probes.get(file);
      if (!probe) throw new Error(`ENOENT: ${file}`);
      return probe;
    });

    // Trim [0.5, 3.0] with retained audio clones video to probe.durationSec (2.5s); muted/no-audio clamps to picture (1.5s).
    const trimmedRetained = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'c1.mp4', trimStartSec: 0.5, trimEndSec: 3 }, { path: 'c2.mp4' }],
      [{ path: 'A.wav', role: 'voiceover', clipIndex: 0 }, { path: 'B.wav', role: 'voiceover', clipIndex: 1 }],
      undefined,
      { keepClipAudio: true },
    );
    assert.deepEqual(trimmedRetained.map(track => track.startSec), [0, 2.5]);

    const trimmedMuted = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'c1.mp4', trimStartSec: 0.5, trimEndSec: 3 }, { path: 'c2.mp4' }],
      [{ path: 'A.wav', role: 'voiceover', clipIndex: 0 }, { path: 'B.wav', role: 'voiceover', clipIndex: 1 }],
      undefined,
      { keepClipAudio: false },
    );
    assert.deepEqual(trimmedMuted.map(track => track.startSec), [0, 1.5]);

    const trimmedNoAudio = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'c1-no-audio.mp4', trimStartSec: 0.5, trimEndSec: 3 }, { path: 'c2.mp4' }],
      [{ path: 'A.wav', role: 'voiceover', clipIndex: 0 }, { path: 'B.wav', role: 'voiceover', clipIndex: 1 }],
      undefined,
      { keepClipAudio: true },
    );
    assert.deepEqual(trimmedNoAudio.map(track => track.startSec), [0, 1.5]);

    // Explicit shorter durationSec (1.5s < videoDurationSec 2s) is preserved.
    const shorter = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'c1.mp4', durationSec: 1.5 }, { path: 'c2.mp4' }],
      [{ path: 'A.wav', role: 'voiceover', clipIndex: 0 }, { path: 'B.wav', role: 'voiceover', clipIndex: 1 }],
    );
    assert.deepEqual(shorter.map(track => track.startSec), [0, 1.5]);

    // Speed 2x halves both picture (1s) and retained audio advance (2s).
    const spedUp = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'c-speed.mp4', speed: 2 }, { path: 'c2.mp4' }],
      [{ path: 'A.wav', role: 'voiceover', clipIndex: 0 }, { path: 'B.wav', role: 'voiceover', clipIndex: 1 }],
      undefined,
      { keepClipAudio: true },
    );
    assert.deepEqual(spedUp.map(track => track.startSec), [0, 2]);

    // Probe failure falls back to clip.durationSec, or 5s when omitted.
    const fallback = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'missing1.mp4', durationSec: 1.2 }, { path: 'missing2.mp4' }],
      [{ path: 'A.wav', role: 'voiceover', clipIndex: 0 }, { path: 'B.wav', role: 'voiceover', clipIndex: 1 }],
    );
    assert.deepEqual(fallback.map(track => track.startSec), [0, 1.2]);
  });

  it('propagates abort signal instead of falling back on cancellation', async t => {
    const controller = new AbortController();
    t.mock.method(ffmpegMedia, 'probeMedia', async () => {
      controller.abort(new Error('cancelled'));
      throw new Error('probe failed');
    });
    await assert.rejects(
      () => ffmpegMedia.alignSequentialAudioTracks(
        [{ path: 'c1.mp4', durationSec: 2 }],
        [{ path: 'A.wav', role: 'voiceover' }],
        controller.signal,
      ),
      /cancelled/,
    );
  });
});
