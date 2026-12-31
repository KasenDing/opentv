import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { probeMedia, stitchClips } from '../server/media/ffmpeg.ts';
import type { AssetRef, CanvasDocument } from '../shared/types.ts';
import { createServer } from './fixtures/server.ts';
import { makeValidPng, makeValidWav } from './fixtures/media.ts';
import { stitchCase } from './helpers/stitch-cases.ts';

const exec = promisify(execFile);
const tones = 'ABCXY';

function tone(key: string, durationSec = 0.32) {
  const wav = makeValidWav(durationSec);
  const hz = 400 + 200 * tones.indexOf(key);
  for (let i = 0; i < (wav.length - 44) / 2; i++) wav.writeInt16LE(Math.round(4096 * Math.sin(i * hz * Math.PI / 4000)), 44 + 2 * i);
  return wav;
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stitch-overhang-'));
  const server = await createServer({ projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'), enableWatcher: false });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const { project, canvas } = await server.store.createProject({ name: 'Stitch Overhang' });
  const media: Record<string, AssetRef> = {};
  const file = path.join(root, 'clip.mp4');
  await exec('ffmpeg', ['-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
  const video = await readFile(file);
  const image = makeValidPng(640, 360);
  for (const key of tones + '1234ab') {
    const kind = tones.includes(key) ? 'audio' : /\d/.test(key) ? 'video' : 'image';
    const name = key + { audio: '.wav', video: '.mp4', image: '.png' }[kind];
    const relativePath = 'assets/' + { audio: 'audio', video: 'videos', image: 'images' }[kind] + '/' + name;
    const buffer = kind === 'audio' ? tone(key) : kind === 'image' ? image : video;
    await writeFile(path.join(project.rootDir, relativePath), buffer);
    media[key] = { id: key, kind, relativePath, name, createdAt: '', durationSec: kind === 'audio' ? 0.32 : 1 };
  }
  return { server, project, canvas, media };
}

async function renderOutput(server: Awaited<ReturnType<typeof createServer>>, doc: CanvasDocument,
  body: object, root: string) {
  await server.store.updateCanvas(doc.projectId, doc.id, { nodes: doc.nodes, edges: doc.edges });
  const res = await server.app.request('/api/projects/' + doc.projectId + '/canvases/' + doc.id + '/stitch?wait=1', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, resolution: '720p' }),
  });
  const result = await res.json() as { asset: AssetRef };
  assert.equal(res.status, 200, JSON.stringify(result));
  const file = path.join(root, result.asset.relativePath);
  const { stdout: srt } = await exec('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:s:0', '-f', 'srt', '-']);
  const { stdout: pcm } = await exec('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-ar', '8000',
    '-ac', '1', '-f', 's16le', '-'], { encoding: 'buffer' });
  return { srt, pcm, file };
}

function audible(pcm: Buffer, start: number) {
  return [...tones].filter((_, index) => {
    const hz = 400 + 200 * index;
    let real = 0, imaginary = 0;
    for (let i = 0; i < 800; i++) {
      const sample = pcm.readInt16LE((start * 8000 + 640 + i) * 2);
      real += sample * Math.cos(i * hz * Math.PI / 4000);
      imaginary += sample * Math.sin(i * hz * Math.PI / 4000);
    }
    return Math.hypot(real, imaginary) / 400 > 100;
  }).join('+');
}

function cueStartsMs(srt: string) {
  return [...srt.matchAll(/(\d+):(\d+):(\d+),(\d+) --> [^\n]+\n([^\r\n]+)/g)].map(m => ({
    startMs: (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + Number(m[4]),
    text: m[5],
  }));
}

async function frameColor(file: string, timeSec: number): Promise<'red' | 'blue'> {
  const { stdout } = await exec('ffmpeg', [
    '-v', 'error', '-ss', String(timeSec), '-i', file,
    '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  ], { encoding: 'buffer' });
  assert.ok(stdout.length >= 3, `expected rgb frame at ${timeSec}s`);
  return stdout[0] > stdout[2] ? 'red' : 'blue';
}

test('second shot picture, caption, and dialogue follow retained source audio on the first clip', async t => {
  const { server, canvas, project, media } = await fixture(t);
  const clip2File = path.join(project.rootDir, media['2'].relativePath);
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip2File]);
  await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 0.7));

  for (const audioDur of [2, 1.35] as const) {
    const clip1File = path.join(project.rootDir, media['1'].relativePath);
    // Omit -shortest so clip 1 retains its source audio overhang past the 1 s picture.
    await exec('ffmpeg', ['-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=1:r=24',
      '-f', 'lavfi', '-i', `anullsrc=channel_layout=mono:sample_rate=44100:d=${audioDur}`,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip1File]);
    const caseMedia = {
      ...media,
      '1': { ...media['1'], durationSec: audioDur },
      '2': { ...media['2'], durationSec: 2 },
      A: { ...media.A, durationSec: 0.7 },
    };

    for (const keepClipAudio of [true, false] as const) {
      const shot2Start = keepClipAudio ? audioDur : 1;
      for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
        const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'A' };
        const { doc, body } = stitchCase({
          id: `clip1-audio-overhang-${audioDur}-kca${keepClipAudio}-${mode}`,
          shots: 'B- A2',
          silent: 'B',
          clips: '12',
          voices: 'A',
          ...modeField,
          sub: 'B/A',
          voice: '-/A',
        }, canvas, caseMedia);
        const { srt, pcm, file } = await renderOutput(server, doc, { ...body, keepClipAudio }, project.rootDir);
        const label = `${mode} (clip1 audio=${audioDur}s, keepClipAudio=${keepClipAudio})`;
        const cues = cueStartsMs(srt);
        assert.deepEqual(cues.map(c => c.text), ['B', 'A'], label + ' caption texts');
        assert.equal(cues[0].startMs, 0, label + ' shot 1 caption at 0 ms');
        assert.ok(Math.abs(cues[1].startMs - shot2Start * 1000) <= 50, `${label} shot 2 caption at ${cues[1].startMs} ms (expected ~${shot2Start * 1000} ms)`);
        assert.equal(await frameColor(file, shot2Start - 0.15), 'red', label + ' shot 1 picture before cut');
        assert.equal(await frameColor(file, shot2Start + 0.15), 'blue', label + ' shot 2 picture after cut');
        if (keepClipAudio) {
          assert.equal(audible(pcm, 1), '', label + ': A must not play at 1 s over shot 1');
          assert.equal(audible(pcm, shot2Start), 'A', label + `: A starts at ${shot2Start} s`);
          assert.equal(audible(pcm, shot2Start + 0.45), 'A', label + `: A tail at ${shot2Start + 0.45} s`);
        } else {
          assert.equal(audible(pcm, 1), 'A', label + ': A starts at 1 s when muted');
          assert.equal(audible(pcm, 1.45), 'A', label + ': A tail at 1.45 s when muted');
          assert.equal(audible(pcm, 1.75), '', label + ': silent after 0.7 s A ends');
        }
      }
    }
  }
});

test('combined clip 1 audio overhang and clip 2 audio overhang align shot 2 and compact trailing narration', async t => {
  const { server, canvas, project, media } = await fixture(t);
  const clip1File = path.join(project.rootDir, media['1'].relativePath);
  const clip2File = path.join(project.rootDir, media['2'].relativePath);
  await exec('ffmpeg', ['-y',
    '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=1:r=24',
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=44100:d=2',
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip1File]);
  await exec('ffmpeg', ['-y',
    '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=44100:d=3',
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip2File]);
  for (const key of ['X', 'A', 'Y'] as const) {
    await writeFile(path.join(project.rootDir, media[key].relativePath), tone(key, 1));
  }
  const caseMedia = {
    ...media,
    '1': { ...media['1'], durationSec: 2 },
    '2': { ...media['2'], durationSec: 3 },
    X: { ...media.X, durationSec: 1 },
    A: { ...media.A, durationSec: 1 },
    Y: { ...media.Y, durationSec: 1 },
  };

  for (const keepClipAudio of [true, false] as const) {
    const shot2Start = keepClipAudio ? 2 : 1;
    for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
      const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'XAY' };
      const { doc, body } = stitchCase({
        id: `combined-audio-overhang-kca${keepClipAudio}-${mode}`,
        shots: 'B- A2 X-',
        silent: 'B',
        clips: '12',
        voices: 'XAY',
        ...modeField,
        sub: 'B/A',
        voice: 'Y/A~X',
      }, canvas, caseMedia);
      const { srt, pcm, file } = await renderOutput(server, doc, { ...body, keepClipAudio }, project.rootDir);
      const label = `${mode} combined overhang (keepClipAudio=${keepClipAudio})`;
      const cues = cueStartsMs(srt);
      assert.deepEqual(cues.map(c => c.text), ['B', 'A'], label + ' caption texts');
      assert.equal(cues[0].startMs, 0, label + ' shot 1 caption at 0 ms');
      assert.ok(Math.abs(cues[1].startMs - shot2Start * 1000) <= 50, `${label} shot 2 caption at ${cues[1].startMs} ms`);
      assert.equal(await frameColor(file, shot2Start - 0.15), 'red', label + ' shot 1 picture before cut');
      assert.equal(await frameColor(file, shot2Start + 0.15), 'blue', label + ' shot 2 picture after cut');
      assert.equal(audible(pcm, 0), 'Y', label + ': Y compacts into opening gap at 0 s');
      assert.equal(audible(pcm, 0.75), 'Y', label + ': Y tail audible at 0.75 s');
      assert.equal(audible(pcm, shot2Start), 'A', label + `: A starts at ${shot2Start} s`);
      assert.equal(audible(pcm, shot2Start + 1), 'X', label + `: X starts at ${shot2Start + 1} s`);
      assert.equal(audible(pcm, shot2Start + 1.75), 'X', label + `: X tail at ${shot2Start + 1.75} s`);
    }
  }
});

test('trailing standalone narration uses opening gap when second clip audio outlasts its picture', async t => {
  const { server, canvas, project, media } = await fixture(t);
  const clip1File = path.join(project.rootDir, media['1'].relativePath);
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip1File]);

  for (const [audioDur, yDur] of [[3, 1], [2.35, 0.32]] as const) {
    const clip2File = path.join(project.rootDir, media['2'].relativePath);
    // Do not pass -shortest so clip 2 keeps its audio overhang past the 2 s picture.
    await exec('ffmpeg', ['-y',
      '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
      '-f', 'lavfi', '-i', `anullsrc=channel_layout=mono:sample_rate=44100:d=${audioDur}`,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip2File]);
    await writeFile(path.join(project.rootDir, media.X.relativePath), tone('X', 1));
    await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 1));
    await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', yDur));
    const caseMedia = {
      ...media,
      '1': { ...media['1'], durationSec: 2 },
      '2': { ...media['2'], durationSec: audioDur },
      X: { ...media.X, durationSec: 1 },
      A: { ...media.A, durationSec: 1 },
      Y: { ...media.Y, durationSec: yDur },
    };

    for (const keepClipAudio of [true, false] as const) {
      for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
        const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'XAY' };
        const { doc, body } = stitchCase({
          id: `audio-overhang-${audioDur}-y${yDur}-kca${keepClipAudio}-${mode}`,
          shots: 'B- A2 X-',
          silent: 'B',
          clips: '12',
          voices: 'XAY',
          ...modeField,
          sub: 'B/A',
          voice: 'Y/A~X',
        }, canvas, caseMedia);
        const { srt, pcm } = await renderOutput(server, doc, { ...body, keepClipAudio }, project.rootDir);
        const cues = new Map([...srt.matchAll(/00:00:(\d+),\d+ --> [^\n]+\n([^\r\n]+)/g)].map(m => [Number(m[1]), m[2]]));
        const label = `${mode} XAY (clip2 audio=${audioDur}s, Y=${yDur}s, keepClipAudio=${keepClipAudio})`;
        assert.equal([cues.get(0) ?? '-', cues.get(2) ?? '-'].join('/'), 'B/A', label + ' captions');
        assert.equal(audible(pcm, 0), 'Y', label + ': Y plays in opening gap at 0 s');
        if (yDur === 1) assert.equal(audible(pcm, 0.8), 'Y', label + ': Y plays in full through 0.8 s');
        assert.equal(audible(pcm, 1.5), '', label + ': silent between Y and clip 2');
        assert.equal(audible(pcm, 2), 'A', label + ': A stays on shot 2 at 2 s');
        assert.equal(audible(pcm, 2.8), 'A', label + ': A tail at 2.8 s');
        assert.equal(audible(pcm, 3), 'X', label + ': X follows A at 3 s');
        assert.equal(audible(pcm, 3.8), 'X', label + ': X tail at 3.8 s');
      }
    }
  }
});

test('MKV and WebM final clips with longer audio preserve trailing standalone narration in opening gap', async t => {
  const { server, canvas, project, media } = await fixture(t);
  const clip1File = path.join(project.rootDir, media['1'].relativePath);
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip1File]);

  for (const ext of ['mkv', 'webm'] as const) {
    const rel = `assets/videos/2.${ext}`;
    const clip2File = path.join(project.rootDir, rel);
    for (const [audioDur, yDur] of [[3, 1], [2.35, 0.32]] as const) {
      const codecArgs = ext === 'mkv'
        ? ['-f', 'lavfi', '-i', `anullsrc=channel_layout=mono:sample_rate=44100:d=${audioDur}`,
          '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac']
        : ['-f', 'lavfi', '-i', `anullsrc=channel_layout=mono:sample_rate=48000:d=${audioDur}`,
          '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libvpx', '-b:v', '200k', '-pix_fmt', 'yuv420p', '-c:a', 'libopus'];
      await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24', ...codecArgs, clip2File]);
      await writeFile(path.join(project.rootDir, media.X.relativePath), tone('X', 1));
      await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 1));
      await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', yDur));
      const caseMedia = {
        ...media,
        '1': { ...media['1'], durationSec: 2 },
        '2': { ...media['2'], relativePath: rel, name: `2.${ext}`, durationSec: audioDur },
        X: { ...media.X, durationSec: 1 },
        A: { ...media.A, durationSec: 1 },
        Y: { ...media.Y, durationSec: yDur },
      };

      for (const keepClipAudio of [true, false] as const) {
        for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
          const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'XAY' };
          const { doc, body } = stitchCase({
            id: `${ext}-overhang-${audioDur}-y${yDur}-kca${keepClipAudio}-${mode}`,
            shots: 'B- A2 X-',
            silent: 'B',
            clips: '12',
            voices: 'XAY',
            ...modeField,
            sub: 'B/A',
            voice: 'Y/A~X',
          }, canvas, caseMedia);
          const { srt, pcm } = await renderOutput(server, doc, { ...body, keepClipAudio }, project.rootDir);
          const cues = new Map([...srt.matchAll(/00:00:(\d+),\d+ --> [^\n]+\n([^\r\n]+)/g)].map(m => [Number(m[1]), m[2]]));
          const label = `${ext} ${mode} XAY (clip2 audio=${audioDur}s, Y=${yDur}s, keepClipAudio=${keepClipAudio})`;
          assert.equal([cues.get(0) ?? '-', cues.get(2) ?? '-'].join('/'), 'B/A', label + ' captions');
          assert.equal(audible(pcm, 0), 'Y', label + ': Y plays in opening gap at 0 s');
          if (yDur === 1) assert.equal(audible(pcm, 0.8), 'Y', label + ': Y plays in full through 0.8 s');
          assert.equal(audible(pcm, 1.5), '', label + ': silent between Y and clip 2');
          assert.equal(audible(pcm, 2), 'A', label + ': A stays on shot 2 at 2 s');
          assert.equal(audible(pcm, 2.8), 'A', label + ': A tail at 2.8 s');
          assert.equal(audible(pcm, 3), 'X', label + ': X follows A at 3 s');
          assert.equal(audible(pcm, 3.8), 'X', label + ': X tail at 3.8 s');
        }
      }
    }
  }
});

test('connected editor keepClipAudio=false aligns dialogue, caption, and picture with export request override', async t => {
  const { server, canvas, project, media } = await fixture(t);
  const clip1File = path.join(project.rootDir, media['1'].relativePath);
  const clip2File = path.join(project.rootDir, media['2'].relativePath);
  await exec('ffmpeg', ['-y',
    '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=1:r=24',
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=44100:d=2',
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip1File]);
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip2File]);
  await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 0.7));
  const caseMedia = {
    ...media,
    '1': { ...media['1'], durationSec: 2 },
    '2': { ...media['2'], durationSec: 2 },
    A: { ...media.A, durationSec: 0.7 },
  };

  for (const reqKeep of [undefined, false, true] as const) {
    const shot2Start = reqKeep === false ? 1 : 2;
    const { doc, body } = stitchCase({
      id: `connected-editor-kca-false-req-${String(reqKeep)}`,
      shots: 'B- A2',
      silent: 'B',
      clips: '12',
      voices: 'A',
      entry: 'E',
      script: true,
      sub: 'B/A',
      voice: '-/A',
    }, canvas, caseMedia);
    doc.nodes.find(n => n.id === 'edit')!.data.keepClipAudio = false;
    const reqBody = reqKeep === undefined ? body : { ...body, keepClipAudio: reqKeep };
    const { srt, pcm, file } = await renderOutput(server, doc, reqBody, project.rootDir);
    const label = `connected editor (node=false, request=${String(reqKeep)})`;
    const cues = cueStartsMs(srt);
    assert.deepEqual(cues.map(c => c.text), ['B', 'A'], label + ' caption texts');
    assert.equal(cues[0].startMs, 0, label + ' shot 1 caption at 0 ms');
    assert.ok(Math.abs(cues[1].startMs - shot2Start * 1000) <= 50, `${label} shot 2 caption at ${cues[1].startMs} ms`);
    assert.equal(await frameColor(file, shot2Start - 0.15), 'red', label + ' shot 1 picture before cut');
    assert.equal(await frameColor(file, shot2Start + 0.15), 'blue', label + ' shot 2 picture after cut');
    if (reqKeep === false) {
      assert.equal(audible(pcm, 1), 'A', label + ': A starts at 1 s');
      assert.equal(audible(pcm, 1.45), 'A', label + ': A tail at 1.45 s');
    } else {
      assert.equal(audible(pcm, 1), '', label + ': A must not play at 1 s over shot 1');
      assert.equal(audible(pcm, 2), 'A', label + ': A starts at 2 s');
      assert.equal(audible(pcm, 2.45), 'A', label + ': A tail at 2.45 s');
    }
  }
});

test('unused secondary audio stream does not delay shot 2 caption, picture, or dialogue', async t => {
  const { server, canvas, project, media } = await fixture(t);
  const clip2File = path.join(project.rootDir, media['2'].relativePath);
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip2File]);
  await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 0.7));

  for (const unusedDur of [4, 2] as const) {
    const clip1File = path.join(project.rootDir, media['1'].relativePath);
    await exec('ffmpeg', ['-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=1:r=24',
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=44100:d=1',
      '-f', 'lavfi', '-i', `anullsrc=channel_layout=mono:sample_rate=44100:d=${unusedDur}`,
      '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip1File]);
    const caseMedia = {
      ...media,
      '1': { ...media['1'], durationSec: unusedDur },
      '2': { ...media['2'], durationSec: 2 },
      A: { ...media.A, durationSec: 0.7 },
    };

    for (const keepClipAudio of [true, false] as const) {
      for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
        const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'A' };
        const { doc, body } = stitchCase({
          id: `unused-secondary-audio-${unusedDur}-kca${keepClipAudio}-${mode}`,
          shots: 'B- A2',
          silent: 'B',
          clips: '12',
          voices: 'A',
          ...modeField,
          sub: 'B/A',
          voice: '-/A',
        }, canvas, caseMedia);
        const { srt, pcm, file } = await renderOutput(server, doc, { ...body, keepClipAudio }, project.rootDir);
        const label = `${mode} (0:a:0=1s, 0:a:1=${unusedDur}s, keepClipAudio=${keepClipAudio})`;
        const cues = cueStartsMs(srt);
        assert.deepEqual(cues.map(c => c.text), ['B', 'A'], label + ' caption texts');
        assert.equal(cues[0].startMs, 0, label + ' shot 1 caption at 0 ms');
        assert.ok(Math.abs(cues[1].startMs - 1000) <= 50, `${label} shot 2 caption at ${cues[1].startMs} ms (expected ~1000 ms)`);
        assert.equal(await frameColor(file, 0.85), 'red', label + ' shot 1 picture before 1 s cut');
        assert.equal(await frameColor(file, 1.15), 'blue', label + ' shot 2 picture after 1 s cut');
        assert.equal(audible(pcm, 1), 'A', label + ': A starts at 1 s');
        assert.equal(audible(pcm, 1.45), 'A', label + ': A tail at 1.45 s');
      }
    }
  }
});

test('full-range trim preserves 0.45 s audio starting at 1.05 s with or without unused secondary audio', async t => {
  const { project, media } = await fixture(t);
  const clip2File = path.join(project.rootDir, media['2'].relativePath);
  const toneA = path.join(project.rootDir, media.A.relativePath);
  await writeFile(toneA, tone('A', 0.45));
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip2File]);

  for (const unusedSecondary of [false, true] as const) {
    const clip1File = path.join(project.rootDir, `assets/videos/delayed-045-${unusedSecondary}.mp4`);
    await exec('ffmpeg', ['-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=1:r=24',
      '-itsoffset', '1.05', '-i', toneA,
      ...(unusedSecondary ? ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=44100:d=3'] : []),
      '-map', '0:v:0', '-map', '1:a:0', ...(unusedSecondary ? ['-map', '2:a:0'] : []),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '44100', clip1File]);
    const p = await probeMedia(clip1File);
    assert.ok(Math.abs((p.audioStartSec ?? 0) - 1.05) <= 0.05, `audioStartSec=${p.audioStartSec}`);
    assert.ok(Math.abs((p.audioDurationSec ?? 0) - 0.45) <= 0.05, `audioDurationSec=${p.audioDurationSec}`);

    const outputPath = path.join(project.rootDir, `assets/videos/out-delayed-045-${unusedSecondary}.mp4`);
    await stitchClips({
      clips: [{ path: clip1File, trimStartSec: 0, trimEndSec: 1.5 }, { path: clip2File, muted: true, trimEndSec: 1 }],
      outputPath, width: 160, height: 90, fps: 24,
    });
    const outProbe = await probeMedia(outputPath);
    assert.ok(Math.abs(outProbe.durationSec - 2.5) <= 0.15, `unusedSecondary=${unusedSecondary} duration=${outProbe.durationSec}`);
    assert.equal(await frameColor(outputPath, 1.35), 'red', `held frame before 1.5s (unusedSecondary=${unusedSecondary})`);
    assert.equal(await frameColor(outputPath, 1.65), 'blue', `clip 2 after 1.5s (unusedSecondary=${unusedSecondary})`);
    const { stdout: pcm } = await exec('ffmpeg', ['-v', 'error', '-i', outputPath, '-vn', '-ar', '8000',
      '-ac', '1', '-f', 's16le', '-'], { encoding: 'buffer' });
    assert.equal(audible(pcm, 0.8), '', `silent before 1.05s (unusedSecondary=${unusedSecondary})`);
    assert.equal(audible(pcm, 1.05), 'A', `A starts at 1.05s (unusedSecondary=${unusedSecondary})`);
    assert.equal(audible(pcm, 1.25), 'A', `A plays through 1.43s (unusedSecondary=${unusedSecondary})`);
    assert.equal(audible(pcm, 1.6), '', `silent after 1.5s (unusedSecondary=${unusedSecondary})`);
  }
});

test('late-starting MP4 and Matroska video keep shot 2 picture, dialogue, and caption aligned', async t => {
  const { server, canvas, project, media } = await fixture(t);
  const clip2File = path.join(project.rootDir, media['2'].relativePath);
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip2File]);
  await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 0.7));

  const cases = [
    { ext: 'mp4', dur: 1, offset: 0.75 },
    { ext: 'mkv', dur: 3, offset: 1 },
    { ext: 'mkv', dur: 3, offset: 2 },
  ] as const;

  for (const { ext, dur, offset } of cases) {
    const rel = `assets/videos/late-${dur}-${offset}.${ext}`;
    const clip1File = path.join(project.rootDir, rel);
    await exec('ffmpeg', ['-y',
      '-f', 'lavfi', '-i', `anullsrc=channel_layout=mono:sample_rate=44100:d=${dur}`,
      '-itsoffset', String(offset), '-f', 'lavfi', '-i', `color=c=red:s=160x90:d=${dur}:r=24`,
      '-map', '1:v:0', '-map', '0:a:0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip1File]);
    const shot2Start = dur + offset;
    const caseMedia = {
      ...media,
      '1': { ...media['1'], relativePath: rel, name: path.basename(rel), durationSec: shot2Start },
      '2': { ...media['2'], durationSec: 2 },
      A: { ...media.A, durationSec: 0.7 },
    };

    for (const keepClipAudio of [true, false] as const) {
      for (const mode of ['storyboard', 'canvas'] as const) {
        const { doc, body } = stitchCase({
          id: `late-${ext}-${dur}-${offset}-kca${keepClipAudio}-${mode}`,
          shots: 'B- A2',
          silent: 'B',
          clips: '12',
          voices: 'A',
          entry: mode === 'storyboard' ? 'B' : 'C',
          sub: 'B/A',
          voice: '-/A',
        }, canvas, caseMedia);
        const { srt, pcm, file } = await renderOutput(server, doc, { ...body, keepClipAudio }, project.rootDir);
        const label = `${ext} ${mode} (dur=${dur}s, offset=${offset}s, keepClipAudio=${keepClipAudio})`;
        const cues = cueStartsMs(srt);
        assert.deepEqual(cues.map(c => c.text), ['B', 'A'], label + ' caption texts');
        assert.equal(cues[0].startMs, 0, label + ' shot 1 caption at 0 ms');
        assert.ok(Math.abs(cues[1].startMs - shot2Start * 1000) <= 50, `${label} shot 2 caption at ${cues[1].startMs} ms (expected ~${shot2Start * 1000} ms)`);
        assert.equal(await frameColor(file, shot2Start - 0.15), 'red', label + ' shot 1 picture before cut');
        assert.equal(await frameColor(file, shot2Start + 0.15), 'blue', label + ' shot 2 picture after cut');
        assert.equal(audible(pcm, shot2Start - 0.5), '', label + ': A must not play before cut');
        assert.equal(audible(pcm, shot2Start), 'A', label + `: A starts at ${shot2Start} s`);
        assert.equal(audible(pcm, shot2Start + 0.45), 'A', label + `: A tail at ${shot2Start + 0.45} s`);
      }
    }
  }
});

test('repeated clips with slight retained audio overhang stay locked to decoded cuts within one frame', async t => {
  const { server, canvas, project, media } = await fixture(t);
  await writeFile(path.join(project.rootDir, media.B.relativePath), tone('B', 0.45));
  await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 0.6));
  const audibleAt = (pcm: Buffer, startSec: number) => audible(pcm, Math.round(startSec * 8000) / 8000);
  const fps = 24;
  const maxDriftMs = 1000 / fps;

  for (const [label, count, audioDur, midIdx] of [
    ['12x1.005s', 12, 1.005, 5],
    ['16x1.35s', 16, 1.35, 7],
  ] as const) {
    const redFile = path.join(project.rootDir, `assets/videos/rep-${count}-red.mp4`);
    const blueFile = path.join(project.rootDir, `assets/videos/rep-${count}-blue.mp4`);
    for (const [dest, color] of [[redFile, 'red'], [blueFile, 'blue']] as const) {
      await exec('ffmpeg', ['-y',
        '-f', 'lavfi', '-i', `color=c=${color}:s=160x90:d=1:r=${fps}`,
        '-f', 'lavfi', '-i', `anullsrc=channel_layout=mono:sample_rate=44100:d=${audioDur}`,
        '-map', '0:v:0', '-map', '1:a:0',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', dest]);
    }
    const videoNodes: CanvasDocument['nodes'] = [];
    for (let i = 0; i < count; i++) {
      const rel = `assets/videos/rep-${count}-${i}.mp4`;
      await copyFile(i % 2 === 0 ? redFile : blueFile, path.join(project.rootDir, rel));
      videoNodes.push({
        id: `v${i}`, type: 'video', position: { x: i * 100, y: 0 },
        data: {
          nodeType: 'video', label: `v${i}`, status: 'completed',
          outputAssets: [{ id: `va${i}`, kind: 'video', relativePath: rel, name: path.basename(rel), createdAt: '', durationSec: audioDur }],
        },
      });
    }
    const audioNodes: CanvasDocument['nodes'] = [
      { id: 'aB', type: 'audio', position: { x: 0, y: 200 }, data: { nodeType: 'audio', label: 'aB', status: 'completed', outputAssets: [{ ...media.B, durationSec: 0.45 }] } },
      { id: 'aA', type: 'audio', position: { x: 200, y: 200 }, data: { nodeType: 'audio', label: 'aA', status: 'completed', outputAssets: [{ ...media.A, durationSec: 0.6 }] } },
    ];
    const lastIdx = count - 1;
    const scriptNode: CanvasDocument['nodes'][number] = {
      id: 's0', type: 'script', position: { x: 0, y: 400 },
      data: {
        nodeType: 'script', label: 's0', status: 'completed',
        scriptShots: videoNodes.map((v, i) => ({
          id: `sh${i}`, index: i + 1, title: '', scene: '', visualPrompt: '', durationSec: audioDur, dialogue: `S${i + 1}`,
          videoNodeId: v.id,
          ...(i === midIdx ? { audioNodeId: 'aB' } : i === lastIdx ? { audioNodeId: 'aA' } : {}),
        })),
      },
    };
    const doc: CanvasDocument = { ...canvas, nodes: [...videoNodes, ...audioNodes, scriptNode], edges: [] };
    const clipPaths = videoNodes.map(n => n.data.outputAssets![0].relativePath);
    const audioPaths = [media.B.relativePath, media.A.relativePath];
    const { srt, pcm, file } = await renderOutput(server, doc, {
      clipPaths, audioPaths, generateSrt: true, fps, keepClipAudio: true,
    }, project.rootDir);

    const { stdout: rgb } = await exec('ffmpeg', [
      '-v', 'error', '-i', file, '-vf', 'scale=1:1:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
    ], { encoding: 'buffer', maxBuffer: 1024 * 1024 });
    const totalFrames = Math.floor(rgb.length / 3);
    const isRed = (f: number) => rgb[f * 3] > rgb[f * 3 + 2];
    const cutFrames: number[] = [];
    for (let f = 1; f < totalFrames; f++) {
      if (isRed(f) !== isRed(f - 1)) cutFrames.push(f);
    }
    assert.equal(cutFrames.length, count - 1, `${label}: expected ${count - 1} color cuts, got ${cutFrames.length}`);

    const cues = cueStartsMs(srt);
    assert.equal(cues.length, count, `${label}: cue count`);
    assert.equal(cues[0].startMs, 0, `${label}: cue 0 starts at 0 ms`);
    for (let i = 1; i < count; i++) {
      const cutMs = cutFrames[i - 1] * 1000 / fps;
      const driftMs = Math.abs(cues[i].startMs - cutMs);
      assert.ok(driftMs <= maxDriftMs, `${label}: cut ${i} cue ${cues[i].startMs}ms vs frame ${cutMs.toFixed(1)}ms (drift ${driftMs.toFixed(1)}ms)`);
    }

    const midCutSec = cutFrames[midIdx - 1] / fps;
    const lastCutSec = cutFrames[lastIdx - 1] / fps;
    assert.equal(audibleAt(pcm, midCutSec - 0.25), '', `${label}: B must not start before shot ${midIdx + 1}`);
    assert.equal(audibleAt(pcm, midCutSec + 0.05), 'B', `${label}: B plays on shot ${midIdx + 1}`);
    assert.equal(audibleAt(pcm, lastCutSec - 0.25), '', `${label}: A must not start before shot ${lastIdx + 1}`);
    assert.equal(audibleAt(pcm, lastCutSec + 0.05), 'A', `${label}: A plays on shot ${lastIdx + 1}`);
  }
});
