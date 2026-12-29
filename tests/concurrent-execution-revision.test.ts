import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { computeStructuralCanvasRevision, TurnGuard } from '../server/agents/turn-guard.ts';
import { CanvasRevisionConflictError } from '../server/projects/store.ts';
import { createQuotaFixture } from './fixtures/opendesign-quota.ts';

function pauseNextProjectMetaWrite(t: Parameters<typeof createQuotaFixture>[0]) {
  let armed = false;
  let paused = Promise.withResolvers<void>();
  let release: (() => void) | undefined;
  const realWriteFile = fs.writeFile;
  const mock = t.mock.method(fs, 'writeFile', (async (file: unknown, ...rest: unknown[]) => {
    if (armed && typeof file === 'string' && path.basename(file).startsWith('project.json.tmp-')) {
      armed = false;
      const gate = Promise.withResolvers<void>();
      release = () => gate.resolve();
      paused.resolve();
      await gate.promise;
    }
    return (realWriteFile as (...args: unknown[]) => Promise<void>)(file, ...rest);
  }) as typeof fs.writeFile);
  syncBuiltinESMExports();
  t.after(() => {
    release?.();
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return {
    arm() {
      paused = Promise.withResolvers<void>();
      release = undefined;
      armed = true;
    },
    get paused() { return paused.promise; },
    release() { release?.(); },
  };
}

test('concurrent Agent TurnGuard runWorkflow and manual runNode do not conflict while project metadata write is in flight', async (t) => {
  const metaGate = pauseNextProjectMetaWrite(t);
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 1 });
  const { project, canvas } = await studio.store.createProject({ name: 'Mid-commit Transition' });

  const nodes = [
    createVideoNode('v1', 'Shot 1', 'agent shot 1'),
    createVideoNode('v2', 'Shot 2', 'agent shot 2'),
    createVideoNode('v3', 'Shot 3', 'manual shot 3'),
  ];
  const saved = await studio.store.updateCanvas(project.id, canvas.id, { nodes });

  const guard = new TurnGuard(
    {
      projectId: project.id,
      canvasId: canvas.id,
      revision: saved.revision!,
      structuralRevision: computeStructuralCanvasRevision(saved),
      mode: 'auto',
      selectedNodeIds: ['v1', 'v2'],
      initialNodeIds: ['v1', 'v2', 'v3'],
      requiredProviderIds: { video: 'opendesign-account' },
    },
    'run shots 1 and 2',
  );

  const holdFirst = Promise.withResolvers<void>();
  const firstAccepted = Promise.withResolvers<string>();
  let acceptedOne = false;
  state.holdVideoCompletion = holdFirst.promise;
  state.onVideoAccepted = (_id, prompt) => {
    if (!acceptedOne) {
      acceptedOne = true;
      firstAccepted.resolve(prompt);
    }
  };

  const agentPromise = guard.invoke(studio.store, 'run_workflow', { nodeIds: ['v1', 'v2'] }, () =>
    studio.executor.runWorkflow(project.id, canvas.id, {
      ...guard.executionOptions(),
      nodeIds: ['v1', 'v2'],
    }),
  );

  await firstAccepted.promise;
  await t.waitFor(async () => {
    const cur = await studio.store.getCanvas(project.id, canvas.id);
    const agentNodes = cur.nodes.filter((n) => n.id === 'v1' || n.id === 'v2');
    assert.equal(agentNodes.filter((n) => n.data.status === 'running').length, 1);
    assert.equal(agentNodes.filter((n) => n.data.status === 'queued').length, 1);
  });

  // Pause v3 right after canvas.json commits v3=queued and before project.json finishes.
  const canvasBeforeManual = await studio.store.getCanvas(project.id, canvas.id);
  metaGate.arm();
  const manualPromise = studio.executor.runNode(project.id, canvas.id, 'v3', {
    expectedRevision: canvasBeforeManual.revision,
  });

  await metaGate.paused;
  const midCanvas = await studio.store.getCanvas(project.id, canvas.id);
  assert.equal(midCanvas.nodes.find((n) => n.id === 'v3')?.data.status, 'queued');

  // Let v1 finish and v2 check the canvas while v3's project.json write is still pending.
  state.holdVideoCompletion = undefined;
  holdFirst.resolve();
  const timer = setTimeout(() => metaGate.release(), 2_500);
  t.after(() => clearTimeout(timer));

  const [agentRes, manualRes] = await Promise.all([agentPromise, manualPromise]);
  assert.equal(agentRes.job.status, 'completed');
  assert.equal(manualRes.job.status, 'completed');

  const afterAll = await studio.store.getCanvas(project.id, canvas.id);
  for (const id of ['v1', 'v2', 'v3']) {
    assert.equal(afterAll.nodes.find((n) => n.id === id)?.data.status, 'completed');
  }
  assert.equal((await studio.store.getProject(project.id)).videoOrders?.length, 3);
  assert.equal(state.videoAttempts.filter((a) => a.status === 200).length, 3);
});

test('launch-time manual runNode fast-forwards cleanly while an Agent canvas write is mid-commit', async (t) => {
  const metaGate = pauseNextProjectMetaWrite(t);
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 1 });
  const { project, canvas } = await studio.store.createProject({ name: 'Launch Mid-commit' });

  const nodes = [
    createVideoNode('v1', 'Shot 1', 'agent shot 1'),
    createVideoNode('v3', 'Shot 3', 'manual shot 3'),
  ];
  const saved = await studio.store.updateCanvas(project.id, canvas.id, { nodes });

  // Pause Agent's first canvas write right after canvas.json commits, before project.json finishes.
  metaGate.arm();
  const agentPromise = studio.executor.runWorkflow(project.id, canvas.id, {
    guarded: true,
    nodeIds: ['v1'],
    expectedRevision: saved.revision,
  });

  await metaGate.paused;
  const timer = setTimeout(() => metaGate.release(), 300);
  t.after(() => clearTimeout(timer));

  // Manual runNode launches with the pre-transition revision while Agent's write is still mid-commit.
  const manualPromise = studio.executor.runNode(project.id, canvas.id, 'v3', {
    expectedRevision: saved.revision,
  });

  const [agentRes, manualRes] = await Promise.all([agentPromise, manualPromise]);
  assert.equal(agentRes.job.status, 'completed');
  assert.equal(manualRes.job.status, 'completed');
  assert.equal((await studio.store.getProject(project.id)).videoOrders?.length, 2);
  assert.equal(state.videoAttempts.filter((a) => a.status === 200).length, 2);
});

test('genuine external user edit during queued execution still throws CanvasRevisionConflictError before POST', async (t) => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 1 });
  const { project, canvas } = await studio.store.createProject({ name: 'External Edit Still Conflicts' });

  const nodes = [
    createVideoNode('v1', 'Shot 1', 'agent shot 1'),
    createVideoNode('v2', 'Shot 2', 'agent shot 2'),
  ];
  const saved = await studio.store.updateCanvas(project.id, canvas.id, { nodes });

  const hold = Promise.withResolvers<void>();
  const firstAccepted = Promise.withResolvers<string>();
  let acceptedOne = false;
  state.holdVideoCompletion = hold.promise;
  state.onVideoAccepted = (_id, prompt) => {
    if (!acceptedOne) {
      acceptedOne = true;
      firstAccepted.resolve(prompt);
    }
  };

  const wfPromise = studio.executor.runWorkflow(project.id, canvas.id, {
    guarded: true,
    nodeIds: ['v1', 'v2'],
    expectedRevision: saved.revision,
  });

  await firstAccepted.promise;
  let queuedId = '';
  await t.waitFor(async () => {
    const cur = await studio.store.getCanvas(project.id, canvas.id);
    assert.equal(cur.nodes.filter((n) => n.data.status === 'running').length, 1);
    const queued = cur.nodes.find((n) => n.data.status === 'queued');
    assert.ok(queued);
    queuedId = queued.id;
  });

  const queuedPrompt = queuedId === 'v1' ? 'agent shot 1' : 'agent shot 2';
  await studio.store.updateNode(project.id, canvas.id, queuedId, { data: { prompt: 'edited by user' } });
  state.holdVideoCompletion = undefined;
  hold.resolve();

  await assert.rejects(wfPromise, CanvasRevisionConflictError);
  assert.equal(
    state.videoAttempts.some((a) => (a.prompt === queuedPrompt || a.prompt === 'edited by user') && a.status === 200),
    false,
  );
});
