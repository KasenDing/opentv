import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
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
