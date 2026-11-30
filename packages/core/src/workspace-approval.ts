import { defineSignal, type ConversationId, type ToolSlot } from '@earendil-works/pi-durable';
import { bool, obj } from '@earendil-works/pi-schema';
import { delegatedConversation } from './view.ts';

export const WorkspaceDecision = defineSignal({
  name: 'pipal.workspace-decision', version: 1, schema: obj({ allow: bool() })
});

/**
 * What a parked workspace call keeps in its tool details until the user decides. `park` numbers the park the call
 * sleeps on. An earlier build stored no `park`: its call sleeps on the key that names it.
 */
export type ApprovalDetails = { workspaceScope: string; arguments: string; requestedAt?: number; park?: number };

export function approvalDetails(details: unknown): ApprovalDetails | undefined {
  if (!details || typeof details !== 'object' || !('workspaceScope' in details) || typeof details.workspaceScope !== 'string' ||
      !('arguments' in details) || typeof details.arguments !== 'string') return;
  const requestedAt = 'requestedAt' in details && typeof details.requestedAt === 'number' ? details.requestedAt : undefined;
  const park = 'park' in details && typeof details.park === 'number' && Number.isSafeInteger(details.park) && details.park >= 0
    ? details.park : undefined;
  return {
    workspaceScope: details.workspaceScope, arguments: details.arguments,
    ...(requestedAt !== undefined && { requestedAt }), ...(park !== undefined && { park })
  };
}

/** What a call that waits for a workspace decision parks with: the workspace it asked under and how many times it asked. */
export type ApprovalPark = { workspaceScope: string; parks: number };

export function approvalPark(checkpoint: unknown): ApprovalPark | undefined {
  if (!checkpoint || typeof checkpoint !== 'object' || !('workspaceScope' in checkpoint) || typeof checkpoint.workspaceScope !== 'string'
      || !('parks' in checkpoint) || typeof checkpoint.parks !== 'number' || !Number.isSafeInteger(checkpoint.parks)) return;
  return { workspaceScope: checkpoint.workspaceScope, parks: checkpoint.parks };
}

/**
 * The key a park waits on. A task's signal keys are single-use, so each park of a call has a key of its own,
 * also when the workspace changes back. An earlier build used the bare workspace for the only park.
 */
export const approvalKey = (park: ApprovalPark) => WorkspaceDecision.key(`${park.workspaceScope}#${park.parks}`);

/**
 * The park that the decision key `key` of a call asked under `workspaceScope` names: `<scope>#<n>` is park n, and the
 * bare workspace of an earlier build is park 0. Undefined for a key of another workspace.
 */
export function decisionPark(key: string, workspaceScope: string): number | undefined {
  if (key === workspaceScope) return 0;
  const park = key.startsWith(workspaceScope + '#') ? key.slice(workspaceScope.length + 1) : '';
  return /^[1-9]\d*$/.test(park) && Number.isSafeInteger(Number(park)) ? Number(park) : undefined;
}

type LiveReader = (id: ConversationId) => Promise<{ readonly tools?: readonly ToolSlot[] } | undefined>;
/** Whether a call of a chat's run, or of the specialist that its sleeping delegate call runs, waits for a workspace decision. */
export async function awaitingApproval(read: LiveReader, id: ConversationId): Promise<boolean> {
  for (const slot of (await read(id))?.tools ?? []) {
    if (slot.status !== 'sleeping') continue;
    const child = delegatedConversation(slot.name, slot.details);
    if (approvalDetails(slot.details) || (child !== undefined && await awaitingApproval(read, child))) return true;
  }
  return false;
}

export { visibleArguments } from './contracts.ts';
