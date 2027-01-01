import { createHash } from 'node:crypto';
import { imageAspectRatio } from '../../shared/image-ratios.ts';
import type { AspectRatio, CanvasDocument, CanvasNode, CanvasNodeData, NodeStatus, WorkflowJob } from '../../shared/types.ts';

export const transientExecutionKeys = new Set([
  'status', 'lastJobId', 'videoOrderCheck', 'lastDurationMs', 'errorMessage', 'errorCode', 'rejectedImage', 'batchWarning',
  'stale', 'staleReason', 'staleSince', 'staleCleanDigest',
]);

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== 'object') return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) sorted[key] = canonicalize(entry);
  }
  return sorted;
}

const selfInputKeys = [
  'prompt', 'negativePrompt', 'dialogueText', 'model', 'providerId', 'mode', 'aspectRatio',
  'resolution', 'outscale', 'videoUpscaleUrl', 'durationSec', 'generateAudio', 'voiceId',
  'speakerVoice', 'audioTrackKind', 'seed', 'presets', 'inputAssets', 'imageMask', 'imageExpand',
  'referenceLinks', 'scriptShots',
] as const;
const ancestorInputKeys = [...selfInputKeys, 'outputAssets', 'outputText', 'activeTakeIndex'] as const;

const stringInputKeys = new Set<string>([
  'prompt', 'negativePrompt', 'dialogueText', 'outputText', 'model', 'providerId', 'mode',
  'aspectRatio', 'resolution', 'videoUpscaleUrl', 'voiceId', 'speakerVoice', 'audioTrackKind',
]);
const arrayInputKeys = new Set<string>(['inputAssets', 'referenceLinks', 'scriptShots', 'outputAssets']);

function normalizePresets(value: unknown): unknown {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  if (Array.isArray(value)) {
    const items = value.map(normalizePresets).filter(item => item !== undefined);
    return items.length === 0 ? undefined : items;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const normalized = normalizePresets((value as Record<string, unknown>)[key]);
      if (normalized !== undefined) out[key] = normalized;
    }
    return Object.keys(out).length === 0 ? undefined : out;
  }
  return value === null ? undefined : value;
}

function pickKeys(node: CanvasNode, keys: readonly string[], projectAspectRatio?: AspectRatio): Record<string, unknown> {
  const { data } = node;
  const copy: Record<string, unknown> = {};
  for (const key of keys) {
    let value: unknown = data[key];
    if (value === undefined || value === null) continue;
    if (stringInputKeys.has(key) && typeof value === 'string') {
      value = value.trim();
      if (value === '') continue;
    } else if (arrayInputKeys.has(key) && Array.isArray(value) && value.length === 0) {
      continue;
    } else if (key === 'generateAudio' && value === false) {
      continue;
    } else if (key === 'presets') {
      value = normalizePresets(value);
      if (value === undefined) continue;
    }
    copy[key] = value;
  }
  const ratio = copy.aspectRatio as AspectRatio | undefined;
  if (node.type === 'image') copy.aspectRatio = imageAspectRatio(ratio, projectAspectRatio);
  else if (node.type === 'video') copy.aspectRatio = ratio ?? projectAspectRatio ?? '9:16';
  return copy;
}

export function upstreamAncestors(canvas: CanvasDocument, nodeId: string): Set<string> {
  const parentsByTarget = new Map<string, string[]>();
  for (const edge of canvas.edges) {
    let list = parentsByTarget.get(edge.target);
    if (!list) {
      list = [];
      parentsByTarget.set(edge.target, list);
    }
    list.push(edge.source);
  }
  const visited = new Set<string>([nodeId]);
  const queue = [nodeId];
  for (let i = 0; i < queue.length; i++) {
    const parents = parentsByTarget.get(queue[i]);
    if (!parents) continue;
    for (const source of parents) {
      if (!visited.has(source)) {
        visited.add(source);
        queue.push(source);
      }
    }
  }
  visited.delete(nodeId);
  return visited;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function structuralEdgeJson(edge: CanvasDocument['edges'][number]): string {
  return JSON.stringify([edge.source, edge.target, edge.sourceHandle ?? null, edge.targetHandle ?? null]);
}

export function createExecutionDigestIndex(
  canvas: CanvasDocument,
  projectAspectRatio?: AspectRatio,
): { digest: (nodeId: string) => string | undefined } {
  let byId: Map<string, CanvasNode> | undefined;
  let parentsByTarget: Map<string, string[]> | undefined;
  let incomingByTarget: Map<string, string[]> | undefined;
  const selfJsonCache = new Map<string, string>();
  const ancestorJsonCache = new Map<string, string>();
  const subgraphCache = new Map<string, string | null>();
  const empty: string[] = [];

  const ensureIndex = () => {
    if (byId) return;
    byId = new Map(canvas.nodes.map(node => [node.id, node]));
    const parentSets = new Map<string, Set<string>>();
    incomingByTarget = new Map();
    for (const edge of canvas.edges) {
      let parents = parentSets.get(edge.target);
      if (!parents) {
        parents = new Set();
        parentSets.set(edge.target, parents);
      }
      parents.add(edge.source);
      let incoming = incomingByTarget.get(edge.target);
      if (!incoming) {
        incoming = [];
        incomingByTarget.set(edge.target, incoming);
      }
      incoming.push(structuralEdgeJson(edge));
    }
    parentsByTarget = new Map();
    for (const [target, set] of parentSets) parentsByTarget.set(target, [...set].sort());
    for (const list of incomingByTarget.values()) list.sort();
  };

  const selfJson = (id: string): string => {
    let cached = selfJsonCache.get(id);
    if (cached === undefined) {
      cached = JSON.stringify(canonicalize(pickKeys(byId!.get(id)!, selfInputKeys, projectAspectRatio)));
      selfJsonCache.set(id, cached);
    }
    return cached;
  };

  const ancestorJson = (id: string): string => {
    let cached = ancestorJsonCache.get(id);
    if (cached === undefined) {
      cached = JSON.stringify(canonicalize(pickKeys(byId!.get(id)!, ancestorInputKeys, projectAspectRatio)));
      ancestorJsonCache.set(id, cached);
    }
    return cached;
  };

  let sccDigestFn: ((nodeId: string) => string | undefined) | undefined;
  let sccOfRef: Map<string, number> | undefined;
  let sccCyclicRef: boolean[] | undefined;

  const ensureSccDigest = () => {
    if (sccDigestFn) return sccDigestFn;
    const allIdSet = new Set<string>(byId!.keys());
    for (const [target, parents] of parentsByTarget!) {
      allIdSet.add(target);
      for (const p of parents) allIdSet.add(p);
    }
    const allIds = [...allIdSet].sort();
    let nextIdx = 0;
    const indices = new Map<string, number>();
    const low = new Map<string, number>();
    const onStack = new Set<string>();
    const tarjanStack: string[] = [];
    const sccOf = new Map<string, number>();
    const sccs: string[][] = [];

    for (const start of allIds) {
      if (indices.has(start)) continue;
      indices.set(start, nextIdx);
      low.set(start, nextIdx);
      nextIdx++;
      tarjanStack.push(start);
      onStack.add(start);
      const callStack: Array<{ u: string; pi: number }> = [{ u: start, pi: 0 }];
      while (callStack.length > 0) {
        const frame = callStack[callStack.length - 1];
        const parents = parentsByTarget!.get(frame.u) ?? empty;
        if (frame.pi < parents.length) {
          const p = parents[frame.pi++];
          if (!indices.has(p)) {
            indices.set(p, nextIdx);
            low.set(p, nextIdx);
            nextIdx++;
            tarjanStack.push(p);
            onStack.add(p);
            callStack.push({ u: p, pi: 0 });
          } else if (onStack.has(p)) {
            low.set(frame.u, Math.min(low.get(frame.u)!, indices.get(p)!));
          }
        } else {
          callStack.pop();
          if (callStack.length > 0) {
            const caller = callStack[callStack.length - 1].u;
            low.set(caller, Math.min(low.get(caller)!, low.get(frame.u)!));
          }
          if (low.get(frame.u) === indices.get(frame.u)) {
            const sid = sccs.length;
            const comp: string[] = [];
            while (true) {
              const w = tarjanStack.pop()!;
              onStack.delete(w);
              sccOf.set(w, sid);
              comp.push(w);
              if (w === frame.u) break;
            }
            comp.sort();
            sccs.push(comp);
          }
        }
      }
    }

    const sccDigest: Array<string | null> = Array.from({ length: sccs.length }, () => null);
    const sccCyclic: boolean[] = Array.from({ length: sccs.length }, () => false);
    const sccMeta: Array<{
      pos: Map<string, number>; sharedDigest: string; prefix: string[]; suffix: string[];
    } | null> = Array.from({ length: sccs.length }, () => null);

    for (let sid = 0; sid < sccs.length; sid++) {
      const ids = sccs[sid];
      let missing = false;
      let cyclic = ids.length > 1;
      const upSet = new Set<number>();
      for (const u of ids) {
        if (!byId!.has(u)) { missing = true; break; }
        for (const p of parentsByTarget!.get(u) ?? empty) {
          if (p === u) cyclic = true;
          const pid = sccOf.get(p)!;
          if (pid === sid) continue;
          if (sccCyclic[pid]) cyclic = true;
          if (sccDigest[pid] === null) { missing = true; break; }
          upSet.add(pid);
        }
        if (missing) break;
      }
      sccCyclic[sid] = cyclic;
      if (missing) {
        sccDigest[sid] = null;
        sccMeta[sid] = null;
        continue;
      }
      const upstream = [...upSet].map(pid => [sccs[pid][0], sccDigest[pid]!] as [string, string])
        .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
      const sccEdges: string[] = [];
      const pos = new Map<string, number>();
      const ancEntries: Array<[string, string]> = [];
      for (let i = 0; i < ids.length; i++) {
        const u = ids[i];
        pos.set(u, i);
        ancEntries.push([u, ancestorJson(u)]);
        const inc = incomingByTarget!.get(u);
        if (inc) for (const edge of inc) sccEdges.push(edge);
      }
      sccEdges.sort();
      const k = ids.length;
      const prefix: string[] = [''];
      for (let i = 0; i < k; i++) {
        prefix.push(sha256(JSON.stringify([prefix[i], ancEntries[i][0], ancEntries[i][1]])));
      }
      const suffix: string[] = Array.from({ length: k + 1 }, () => '');
      for (let i = k - 1; i >= 0; i--) {
        suffix[i] = sha256(JSON.stringify([suffix[i + 1], ancEntries[i][0], ancEntries[i][1]]));
      }
      const sharedDigest = sha256(JSON.stringify([sccEdges, upstream]));
      sccDigest[sid] = sha256(JSON.stringify([sharedDigest, ancEntries]));
      sccMeta[sid] = { pos, sharedDigest, prefix, suffix };
    }

    const nodeCache = new Map<string, string | null>();
    sccOfRef = sccOf;
    sccCyclicRef = sccCyclic;
    sccDigestFn = (nodeId: string): string | undefined => {
      if (nodeCache.has(nodeId)) return nodeCache.get(nodeId) ?? undefined;
      const sid = sccOf.get(nodeId);
      const meta = sid === undefined ? null : sccMeta[sid];
      if (!meta) {
        nodeCache.set(nodeId, null);
        return undefined;
      }
      const idx = meta.pos.get(nodeId)!;
      const result = sha256(JSON.stringify([
        'scc', nodeId, selfJson(nodeId), meta.sharedDigest, meta.prefix[idx], meta.suffix[idx + 1],
      ]));
      nodeCache.set(nodeId, result);
      return result;
    };
    return sccDigestFn;
  };

  const computeSubgraph = (startId: string, rootId: string): string | null | 'cycle' => {
    if (subgraphCache.has(startId)) return subgraphCache.get(startId)!;
    const active = new Set<string>([rootId]);
    const stack: Array<{ id: string; expanded: boolean }> = [{ id: startId, expanded: false }];
    while (stack.length > 0) {
      const item = stack.pop()!;
      const { id } = item;
      if (item.expanded) {
        active.delete(id);
        const parents = parentsByTarget!.get(id) ?? empty;
        const parentEntries: Array<[string, string]> = [];
        let missing = false;
        for (const p of parents) {
          const pd = subgraphCache.get(p);
          if (pd === null || pd === undefined) {
            missing = true;
            break;
          }
          parentEntries.push([p, pd]);
        }
        subgraphCache.set(id, missing ? null : sha256(JSON.stringify([
          id, ancestorJson(id), incomingByTarget!.get(id) ?? empty, parentEntries,
        ])));
        continue;
      }
      if (subgraphCache.has(id)) continue;
      if (active.has(id)) return 'cycle';
      if (!byId!.has(id)) {
        subgraphCache.set(id, null);
        continue;
      }
      active.add(id);
      stack.push({ id, expanded: true });
      const parents = parentsByTarget!.get(id) ?? empty;
      for (const p of parents) {
        if (active.has(p)) return 'cycle';
        if (!subgraphCache.has(p)) stack.push({ id: p, expanded: false });
      }
    }
    return subgraphCache.get(startId) ?? null;
  };

  return {
    digest(nodeId: string): string | undefined {
      ensureIndex();
      if (!byId!.has(nodeId)) return undefined;
      if (sccDigestFn) {
        const sid = sccOfRef!.get(nodeId);
        if (sid !== undefined && sccCyclicRef![sid]) return sccDigestFn(nodeId);
      }
      const parents = parentsByTarget!.get(nodeId) ?? empty;
      const parentEntries: Array<[string, string]> = [];
      for (const p of parents) {
        const pd = computeSubgraph(p, nodeId);
        if (pd === 'cycle') return ensureSccDigest()(nodeId);
        if (pd === null) return undefined;
        parentEntries.push([p, pd]);
      }
      return sha256(JSON.stringify([
        selfJson(nodeId), incomingByTarget!.get(nodeId) ?? empty, parentEntries,
      ]));
    },
  };
}

export function executionInputDigest(
  canvas: CanvasDocument,
  nodeId: string,
  projectAspectRatio?: AspectRatio,
): string | undefined {
  return createExecutionDigestIndex(canvas, projectAspectRatio).digest(nodeId);
}

export function tagServerPropagatedStale(
  existingNodes: CanvasNode[],
  marked: { nodes: CanvasNode[]; staleIds: string[] },
): CanvasNode[] {
  if (!marked.staleIds.length) return marked.nodes;
  const staleIds = new Set(marked.staleIds);
  const existingById = new Map(existingNodes.map(node => [node.id, node]));
  let changed = false;
  const nodes = marked.nodes.map((node) => {
    if (!staleIds.has(node.id) || (node.type !== 'image' && node.type !== 'video') || !node.data.stale) return node;
    if (existingById.get(node.id)?.data.stale) return node;
    changed = true;
    return { ...node, data: { ...node.data, staleCleanDigest: '' } };
  });
  return changed ? nodes : marked.nodes;
}

export function stampStaleCleanDigests(
  existing: CanvasDocument,
  updated: CanvasDocument,
  projectAspectRatio: AspectRatio | undefined,
  mediaBatches: boolean,
): CanvasNode[] {
  const existingById = mediaBatches ? new Map(existing.nodes.map(node => [node.id, node])) : undefined;
  const existingIndex = mediaBatches ? createExecutionDigestIndex(existing, projectAspectRatio) : undefined;
  const updatedIndex = mediaBatches ? createExecutionDigestIndex(updated, projectAspectRatio) : undefined;
  let changed = false;
  const nodes = updated.nodes.map((node) => {
    const currentDigest = node.data.staleCleanDigest;
    if (!mediaBatches || (node.type !== 'image' && node.type !== 'video') || !node.data.stale) {
      if (currentDigest === undefined) return node;
      const data = { ...node.data };
      delete data.staleCleanDigest;
      changed = true;
      return { ...node, data };
    }
    const prev = existingById!.get(node.id);
    let nextDigest: string | undefined;
    if (!prev) {
      if (typeof currentDigest === 'string') nextDigest = currentDigest;
    } else if (!prev.data.stale && (prev.data.status === 'completed' || prev.data.status === 'error')) {
      if (currentDigest === '') {
        nextDigest = '';
      } else {
        const prevDigest = existingIndex!.digest(node.id);
        const updatedDigest = updatedIndex!.digest(node.id);
        if (prevDigest && updatedDigest && prevDigest !== updatedDigest) nextDigest = prevDigest;
      }
    } else if (prev.data.stale) {
      if (typeof prev.data.staleCleanDigest === 'string') nextDigest = prev.data.staleCleanDigest;
      else if (typeof currentDigest === 'string') nextDigest = currentDigest;
    }
    if (nextDigest === currentDigest) return node;
    const data = { ...node.data };
    if (nextDigest === undefined) delete data.staleCleanDigest;
    else data.staleCleanDigest = nextDigest;
    changed = true;
    return { ...node, data };
  });
  return changed ? nodes : updated.nodes;
}

export function sameMediaSelection(previous: CanvasNodeData, incoming: CanvasNodeData) {
  const selected = previous.takeHistory?.at(previous.activeTakeIndex ?? -1);
  const outputs = previous.outputAssets ?? [];
  return selected && previous.lastJobId === incoming.lastJobId &&
    selected.id === incoming.takeHistory?.at(incoming.activeTakeIndex ?? -1)?.id &&
    outputs.length === (incoming.outputAssets?.length ?? 0) &&
    outputs.every((asset, index) => asset.id === incoming.outputAssets?.[index]?.id);
}

export function retainOrderState(incoming: CanvasNode, previous: CanvasNodeData, mediaBatches: boolean, historyRestore = false) {
  const { batchWarning, videoOrderCheck, status, errorMessage, errorCode } = previous;
  const { data } = incoming;
  const settledMedia = mediaBatches && (incoming.type === 'image' || incoming.type === 'video') &&
    (status === 'completed' || status === 'error');
  const history = previous.takeHistory;
  const sent = data.takeHistory;
  // Undo can restore a different selection from before recovery appended a take.
  // Resolve an implicit selection against that snapshot before extending it.
  const restored = settledMedia && history && sent && sent.length > 0 && history.length > sent.length &&
    sent.every((take, index) => take.id === history[index].id)
    ? { takeHistory: history, activeTakeIndex: data.activeTakeIndex ?? sent.length - 1 }
    : undefined;
  // A lookup in an older renderer can write running, error or completed for the same selection.
  if (settledMedia && sameMediaSelection(previous, data)) {
    // Legacy Undo restores the settled order fields. Only protect a cleared
    // warning when the save carries a lookup update or predates its delivery.
    const lookup = data.status !== status || data.errorMessage !== errorMessage || data.errorCode !== errorCode || restored;
    return { ...incoming, data: { ...data, status, errorMessage, errorCode, batchWarning, videoOrderCheck,
      ...(previous.stale && !data.stale && !historyRestore && lookup && {
        stale: true, staleReason: previous.staleReason, staleSince: previous.staleSince,
      }),
      ...restored } };
  }
  if (!restored && data.batchWarning === batchWarning && data.videoOrderCheck === videoOrderCheck) return incoming;
  return { ...incoming, data: { ...data, batchWarning, videoOrderCheck, ...restored } };
}

export function classifyNodeStatusPatch(extra: Partial<CanvasNodeData>) {
  for (const key of Object.keys(extra)) {
    if (key !== 'adaptFrameReview' && !transientExecutionKeys.has(key)) return 'node_output';
  }
  return 'transient';
}

function hasNodeOutput(node: CanvasNode): boolean {
  return Boolean(
    (node.data.outputAssets && node.data.outputAssets.length > 0) ||
      (typeof node.data.outputText === 'string' && node.data.outputText.length > 0),
  );
}

export function settledIdleStatus(node: CanvasNode): NodeStatus {
  return hasNodeOutput(node) ? 'completed' : 'idle';
}

export function staleErrorUpdates(nodes: CanvasNode[], planned: (id: string) => boolean) {
  const updates = new Map<string, { status: (node: CanvasNode) => NodeStatus; extra: Partial<CanvasNodeData> }>();
  for (const { id, data } of nodes) {
    if (!planned(id) || !(data.status === 'error' || data.errorMessage || data.errorCode)) continue;
    updates.set(id, {
      status: node => node.data.status === 'error' ? settledIdleStatus(node) : node.data.status,
      extra: { errorMessage: undefined },
    });
  }
  return updates;
}

export function finishUnstartedJob(existingJob: WorkflowJob, frameError: string | undefined, cancelledMessage: string): WorkflowJob {
  return {
    ...existingJob,
    status: frameError ? 'error' : 'cancelled',
    progress: 100,
    queueAhead: undefined,
    queueReason: undefined,
    videoDispatch: undefined,
    error: frameError,
    message: frameError ?? cancelledMessage,
    finishedAt: new Date().toISOString(),
  };
}
