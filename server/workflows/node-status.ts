import { createHash } from 'node:crypto';
import { withReferenceDependencies } from '../../shared/canvas-inputs.ts';
import type { CanvasDocument, CanvasNode, CanvasNodeData, NodeStatus, ProjectMetadata, WorkflowJob } from '../../shared/types.ts';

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

function pickKeys(data: CanvasNodeData, keys: readonly string[]): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const key of keys) {
    const value = data[key];
    if (value !== undefined) copy[key] = value;
  }
  return copy;
}

export function upstreamAncestors(canvas: CanvasDocument, nodeId: string): Set<string> {
  const visited = new Set<string>([nodeId]);
  const queue = [nodeId];
  for (let i = 0; i < queue.length; i++) {
    const target = queue[i];
    for (const edge of canvas.edges) {
      if (edge.target === target && !visited.has(edge.source)) {
        visited.add(edge.source);
        queue.push(edge.source);
      }
    }
  }
  visited.delete(nodeId);
  return visited;
}

export function executionInputDigest(
  canvas: CanvasDocument,
  nodeId: string,
  entities: ProjectMetadata['entities'],
): string | undefined {
  const deps = withReferenceDependencies(canvas, entities);
  const ancestors = [...upstreamAncestors(deps, nodeId)].sort();
  const targets = new Set<string>([nodeId, ...ancestors]);
  const byId = new Map(canvas.nodes.map(node => [node.id, node]));
  const self = byId.get(nodeId);
  if (!self) return undefined;
  const ancestorEntries: Array<[string, unknown]> = [];
  for (const id of ancestors) {
    const anc = byId.get(id);
    if (!anc) return undefined;
    ancestorEntries.push([id, canonicalize(pickKeys(anc.data, ancestorInputKeys))]);
  }
  const incomingEdges = deps.edges
    .filter(edge => targets.has(edge.target))
    .map(edge => JSON.stringify(canonicalize(edge)))
    .sort();
  return createHash('sha256').update(JSON.stringify([
    canonicalize(canvas.consistencyLock ?? null),
    incomingEdges,
    canonicalize(pickKeys(self.data, selfInputKeys)),
    ancestorEntries,
  ])).digest('hex');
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
  entities: ProjectMetadata['entities'],
  mediaBatches: boolean,
): CanvasNode[] {
  const existingById = mediaBatches ? new Map(existing.nodes.map(node => [node.id, node])) : undefined;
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
        const prevDigest = executionInputDigest(existing, node.id, entities);
        const updatedDigest = executionInputDigest(updated, node.id, entities);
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
