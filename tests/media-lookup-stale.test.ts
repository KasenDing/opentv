import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CanvasDocument, CanvasNodeData } from '../shared/types.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { reconcileCanvasPatch } from '../server/workflows/run-review.ts';
import { replacement } from './fixtures/media-replacement.ts';
import { setup } from './fixtures/media-retry.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

const headers = { 'content-type': 'application/json' };
const warning = {
  stale: true,
  staleReason: 'Upstream "Source" updated',
  staleSince: '2026-01-01T00:00:00.000Z',
};
const cleared = { stale: false, staleReason: undefined, staleSince: undefined };

for (const kind of ['image', 'video'] as const) {
  for (const edit of ['prompt', 'upstream', 'disconnect', 'clear-upstream', 'aspectRatio'] as const) {
    test(`${kind} settled older-client lookup preserves warning after ${edit} change`, async (t) => {
      const f = await setup(t, kind, 1);
      const [projectId, canvasId, nodeId] = f.args;
      const url = f.url.split('/nodes/')[0];
      const read = () => f.store.getCanvas(projectId, canvasId);
      const needsText = edit === 'upstream' || edit === 'disconnect' || edit === 'clear-upstream';
      if (needsText) {
        const { nodes } = await read();
        nodes.push({
          id: 'text',
          type: 'text',
          position: { x: 0, y: 0 },
          data: { nodeType: 'text', label: 'Source', status: 'idle', prompt: 'upstream-v1' },
        });
        await f.store.updateCanvas(projectId, canvasId, {
          nodes,
          edges: [{ id: 'link', source: 'text', target: nodeId }],
        });
      }
      const generated = await f.submit();
      assert.equal(generated.status, 200, await generated.text());
      const keysBefore = f.keys();
      assert.equal(keysBefore.length, 1);

      const edited = await read();
      const media = edited.nodes.find((n) => n.id === nodeId)!;
      if (edit === 'prompt') media.data.prompt = 'edited-prompt';
      if (edit === 'aspectRatio') {
        const currentRatio = media.data.takeHistory?.[media.data.activeTakeIndex ?? -1]?.aspectRatio ?? media.data.aspectRatio;
        media.data.aspectRatio = currentRatio === '16:9' ? '1:1' : '16:9';
      }
      if (edit === 'upstream') edited.nodes.find((n) => n.id === 'text')!.data.prompt = 'upstream-v2';
      if (edit === 'clear-upstream') edited.nodes.find((n) => n.id === 'text')!.data.prompt = '   ';
      const nextEdges = edit === 'disconnect' ? [] : edited.edges;
      Object.assign(media.data, warning);
      await f.store.updateCanvas(projectId, canvasId, { nodes: edited.nodes, edges: nextEdges });

      const stored = await read();
      // Drop inputFingerprint on prompt/upstream/aspectRatio checks to verify pre-upgrade takes work too.
      if (edit === 'prompt' || edit === 'upstream' || edit === 'aspectRatio') {
        const target = stored.nodes.find((n) => n.id === nodeId)!;
        const idx = target.data.activeTakeIndex ?? (target.data.takeHistory!.length - 1);
        delete target.data.takeHistory![idx].inputFingerprint;
        await f.store.updateCanvas(projectId, canvasId, { nodes: stored.nodes });
      }
      const latest = await read();
      const legacyNodes = structuredClone(latest.nodes);
      Object.assign(legacyNodes.find((n) => n.id === nodeId)!.data, cleared);
      const put = await f.app.request(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ expectedRevision: latest.revision, nodes: legacyNodes, edges: latest.edges }),
      });
      assert.equal(put.status, 200, await put.text());

      const reloaded = await (await f.app.request(url)).json() as { canvas: CanvasDocument };
      const reloadedMedia = reloaded.canvas.nodes.find((n) => n.id === nodeId)!;
      assert.partialDeepStrictEqual(reloadedMedia.data, warning);
      assert.equal(reloadedMedia.data.status, 'completed');
      assert.deepEqual(f.keys(), keysBefore);

      // Run Stale Nodes includes the outdated media on its first invocation.
      const { useAppStore } = await loadCanvasStore(t);
      const key = `${projectId}:${canvasId}`;
      useAppStore.setState({
        activeProjectId: projectId,
        activeCanvasId: canvasId,
        canvases: { [key]: reloaded.canvas },
        pushToast: () => {},
        runWorkflow: async (scope: { nodeIds: string[] }) => {
          const result = await f.app.request(`${url}/run?wait=1`, {
            method: 'POST',
            headers,
            body: JSON.stringify(scope),
          });
          assert.equal(result.status, 200, await result.text());
        },
      });
      await useAppStore.getState().runStaleNodes();
      assert.equal(f.keys().length, keysBefore.length + 1);
      const regenerated = (await read()).nodes.find((n) => n.id === nodeId)!;
      assert.equal(regenerated.data.stale, false);
      assert.equal(regenerated.data.staleReason, undefined);
      assert.equal(regenerated.data.staleSince, undefined);
    });
  }
}

for (const kind of ['image', 'video'] as const) {
  for (const complete of [true, false]) {
    test(`${kind} unchanged settled lookup preserves warning on ${complete ? 'complete' : 'partial'} batch`, async (t) => {
      const f = await replacement(t, kind, 4, complete);
      const [projectId, canvasId, nodeId] = f.args;
      const url = f.url.split('/nodes/')[0];
      const read = () => f.store.getCanvas(projectId, canvasId);
      const keysBefore = f.keys();

      const current = await read();
      Object.assign(current.nodes.find((n) => n.id === nodeId)!.data, {
        ...warning,
        prompt: 'changed-after-batch',
      });
      await f.store.updateCanvas(projectId, canvasId, { nodes: current.nodes });

      const latest = await read();
      const legacyNodes = structuredClone(latest.nodes);
      Object.assign(legacyNodes.find((n) => n.id === nodeId)!.data, cleared);
      const put = await f.app.request(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ expectedRevision: latest.revision, nodes: legacyNodes }),
      });
      assert.equal(put.status, 200, await put.text());
      const saved = (await read()).nodes.find((n) => n.id === nodeId)!;
      assert.partialDeepStrictEqual(saved.data, warning);
      assert.equal(saved.data.status, f.before.status);
      assert.equal(saved.data.errorMessage, f.before.errorMessage);
      assert.deepEqual(f.keys(), keysBefore);

      // Explicit historyRestore still clears even when the prompt differs from the take.
      const undoPut = await f.app.request(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ expectedRevision: (await read()).revision, nodes: legacyNodes, historyRestore: true }),
      });
      assert.equal(undoPut.status, 200, await undoPut.text());
      assert.equal((await read()).nodes.find((n) => n.id === nodeId)!.data.stale, false);
    });
  }
}

test('video settled older-client lookup preserves warning when connected image input changed', async (t) => {
  const f = await setup(t, 'video', 1);
  const [projectId, canvasId, nodeId] = f.args;
  const url = f.url.split('/nodes/')[0];
  const read = () => f.store.getCanvas(projectId, canvasId);

  const imgAsset = {
    id: 'img-a',
    kind: 'image' as const,
    name: 'a.png',
    relativePath: 'assets/a.png',
    mimeType: 'image/png',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const path = await import('node:path');
  const { VALID_PNG_BUFFER } = await import('./fixtures/media.ts');
  mkdirSync(path.join(f.project.rootDir, 'assets'), { recursive: true });
  writeFileSync(path.join(f.project.rootDir, 'assets/a.png'), VALID_PNG_BUFFER);

  const initial = await read();
  initial.nodes.find((n) => n.id === nodeId)!.data.mode = 'image-to-video';
  initial.nodes.push({
    id: 'img',
    type: 'image',
    position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: 'Ref', status: 'completed', outputAssets: [imgAsset] },
  });
  await f.store.updateCanvas(projectId, canvasId, {
    nodes: initial.nodes,
    edges: [{ id: 'img-link', source: 'img', target: nodeId }],
  });

  const generated = await f.submit();
  assert.equal(generated.status, 200, await generated.text());
  const keysBefore = f.keys();
  assert.equal(keysBefore.length, 1);

  const afterGen = await read();
  const vid = afterGen.nodes.find((n) => n.id === nodeId)!;
  Object.assign(vid.data, warning);
  // Disconnect the source image and simulate an older-client settled lookup.
  await f.store.updateCanvas(projectId, canvasId, { nodes: afterGen.nodes, edges: [] });
  const latest = await read();
  const legacyNodes = structuredClone(latest.nodes);
  Object.assign(legacyNodes.find((n) => n.id === nodeId)!.data, cleared);
  const put = await f.app.request(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ expectedRevision: latest.revision, nodes: legacyNodes, edges: [] }),
  });
  assert.equal(put.status, 200, await put.text());
  assert.partialDeepStrictEqual((await read()).nodes.find((n) => n.id === nodeId)!.data, warning);
  assert.deepEqual(f.keys(), keysBefore);

  // Undoing the disconnect restores the recorded imageInputs key, so an older client clears cleanly.
  const latestWithWarning = await read();
  const undoneNodes = structuredClone(latestWithWarning.nodes);
  Object.assign(undoneNodes.find((n) => n.id === nodeId)!.data, cleared);
  const undoPut = await f.app.request(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      expectedRevision: latestWithWarning.revision,
      nodes: undoneNodes,
      edges: [{ id: 'img-link', source: 'img', target: nodeId }],
    }),
  });
  assert.equal(undoPut.status, 200, await undoPut.text());
  assert.equal((await read()).nodes.find((n) => n.id === nodeId)!.data.stale, false);
  assert.deepEqual(f.keys(), keysBefore);
});

for (const kind of ['image', 'video'] as const) {
  for (const seed of [0, 7]) {
    test(`${kind} legacy Undo after rename, batchCount change, negativePrompt and seed ${seed} adds no extra requests`, async (t) => {
      const f = await setup(t, kind, 1);
      const [projectId, canvasId, nodeId] = f.args;
      const url = f.url.split('/nodes/')[0];
      const read = () => f.store.getCanvas(projectId, canvasId);
      const { nodes } = await read();
      nodes[0].data.seed = seed;
      nodes[0].data.negativePrompt = 'blurry';
      nodes[0].data.prompt = 'original-prompt';
      nodes[0].data.label = 'Original';
      nodes.push({
        id: 'text',
        type: 'text',
        position: { x: 0, y: 0 },
        data: { nodeType: 'text', label: 'Source', status: 'idle', prompt: 'upstream' },
      });
      await f.store.updateCanvas(projectId, canvasId, {
        nodes,
        edges: [{ id: 'link', source: 'text', target: nodeId }],
      });

      const generated = await f.submit();
      assert.equal(generated.status, 200, await generated.text());
      assert.equal(f.keys().length, 1);

      const post = await read();
      const target = post.nodes.find((n) => n.id === nodeId)!;
      target.data.label = 'Renamed';
      target.data.batchCount = 2;
      target.data.prompt = 'edited-prompt';
      Object.assign(target.data, warning);
      await f.store.updateCanvas(projectId, canvasId, { nodes: post.nodes });

      // Older client undoes the prompt edit while keeping label and batchCount changes.
      const latest = await read();
      const legacyNodes = structuredClone(latest.nodes);
      Object.assign(legacyNodes.find((n) => n.id === nodeId)!.data, {
        ...cleared,
        prompt: 'original-prompt',
      } satisfies Partial<CanvasNodeData>);
      const put = await f.app.request(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ expectedRevision: latest.revision, nodes: legacyNodes, edges: latest.edges }),
      });
      assert.equal(put.status, 200, await put.text());

      const reloaded = (await read()).nodes.find((n) => n.id === nodeId)!;
      assert.equal(reloaded.data.stale, false);
      assert.equal(reloaded.data.staleReason, undefined);
      assert.equal(reloaded.data.staleSince, undefined);

      const { useAppStore } = await loadCanvasStore(t);
      const key = `${projectId}:${canvasId}`;
      useAppStore.setState({
        activeProjectId: projectId,
        activeCanvasId: canvasId,
        canvases: { [key]: await read() },
        pushToast: () => {},
        runWorkflow: async (scope: { nodeIds: string[] }) => {
          const result = await f.app.request(`${url}/run?wait=1`, {
            method: 'POST',
            headers,
            body: JSON.stringify(scope),
          });
          assert.equal(result.status, 200, await result.text());
        },
      });
      await useAppStore.getState().runStaleNodes();
      assert.equal(f.keys().length, 1);
      assert.equal((await read()).nodes.find((n) => n.id === nodeId)!.data.takeHistory?.length, 1);
    });
  }
}

test('retainOutdatedWarnings leaves non-batch stores and ambiguous seed-only saves unchanged', async (t) => {
  const path = await import('node:path');
  const f = await setup(t, 'image', 1);
  const [projectId, canvasId] = f.args;
  const read = () => f.store.getCanvas(projectId, canvasId);
  const generated = await f.submit();
  assert.equal(generated.status, 200, await generated.text());

  const current = await read();
  current.nodes[0].data.seed = 99;
  Object.assign(current.nodes[0].data, warning);
  await f.store.updateCanvas(projectId, canvasId, { nodes: current.nodes });
  const latest = await read();
  const legacyNodes = structuredClone(latest.nodes);
  Object.assign(legacyNodes[0].data, cleared);

  // Ambiguous save (only seed changed, which NodeTake does not record) leaves main behavior unchanged.
  const merged = f.reopen().mergeClientCanvasNodes(latest, legacyNodes);
  const result = await reconcileCanvasPatch(
    f.store,
    projectId,
    latest,
    { nodes: legacyNodes } as Partial<Pick<CanvasDocument, 'name' | 'edges' | 'groups' | 'viewport' | 'consistencyLock'>>,
    merged,
    () => true,
    f.studio.providers,
    false,
  );
  assert.equal(result.patch.nodes?.[0].data.stale, false);

  // With OPENTV_MEDIA_BATCHES off, even a prompt mismatch is left untouched.
  const promptEdited = structuredClone(latest);
  promptEdited.nodes[0].data.prompt = 'different';
  const promptLegacy = structuredClone(promptEdited.nodes);
  Object.assign(promptLegacy[0].data, cleared);
  const offStore = new ProjectStore(path.dirname(f.project.rootDir), {}, {});
  const offExec = new WorkflowExecutor(offStore, createWorkflowProviderAdapter(f.studio.providers));
  const offResult = await reconcileCanvasPatch(
    offStore,
    projectId,
    promptEdited,
    {},
    offExec.mergeClientCanvasNodes(promptEdited, promptLegacy),
    () => true,
    f.studio.providers,
    false,
  );
  assert.equal(offResult.patch.nodes?.[0].data.stale, false);
});
