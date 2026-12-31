import { getAgentModelItems, matchSupportedReasoning } from './agent-utils.ts';
import type { LocalAgentInfo } from './types.ts';

export function resolveEffectiveReasoning(
  agent: Pick<LocalAgentInfo, 'models' | 'modelItems'> | undefined,
  modelId: string | undefined,
  reasoning: string | undefined,
): string | undefined {
  const candidate = reasoning?.trim();
  if (!candidate || candidate === 'default') return undefined;
  const modelMeta = modelId && modelId !== 'default'
    ? getAgentModelItems(agent).find((item) => item.id === modelId)
    : undefined;
  if (!modelMeta) return candidate;
  return matchSupportedReasoning(modelMeta.reasoning, candidate) ?? undefined;
}

export function resolveSubmittedReasoning(
  effectiveReasoning: string | undefined,
  rawReasoning: string | undefined,
): string | undefined {
  return effectiveReasoning ?? (rawReasoning && rawReasoning !== 'default' ? '' : undefined);
}
