import { LiveDoc, defineSignal, type ConversationId, type ToolSlot, type Tx } from '@earendil-works/pi-durable';
import { bool, obj } from '@earendil-works/pi-schema';
import { Chat, delegatedConversation } from './view.ts';

export const WorkspaceDecision = defineSignal({
  name: 'pipal.workspace-decision', version: 1, schema: obj({ allow: bool() })
});

/**
 * What a parked workspace call keeps in its tool details until the user decides. `park` numbers the park the call
 * sleeps on. An earlier build stored no `park`: its call sleeps on the key that names it.
 */
type ApprovalDetails = { workspaceScope: string; arguments: string; requestedAt?: number; park?: number };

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
type ApprovalPark = { workspaceScope: string; parks: number };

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

async function awaitingApproval(tx: Tx, tools: readonly ToolSlot[] = []): Promise<boolean> {
  for (const slot of tools) {
    if (slot.status !== 'sleeping') continue;
    if (approvalDetails(slot.details)) return true;
    const child = delegatedConversation(slot.name, slot.details);
    if (child !== undefined && await awaitingApproval(tx, (await tx.doc(LiveDoc, child)).tools)) return true;
  }
  return false;
}

/** A child's approval blocks the parent only while the parent is waiting for it. */
export async function waitingForUser(tx: Tx, id: ConversationId, tools: readonly ToolSlot[] = []) {
  if (!tools.length) return false;
  if (await awaitingApproval(tx, tools)) return true;
  for (const child of (await tx.doc(Chat, id)).delegations ?? []) {
    if (child.waiters?.some(waiter => tools.some(tool => tool.taskId === waiter && tool.status === 'sleeping'))
        && await awaitingApproval(tx, (await tx.doc(LiveDoc, child.child)).tools)) return true;
  }
  return false;
}
