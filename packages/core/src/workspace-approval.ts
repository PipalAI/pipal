import { LiveDoc, defineSignal, type ConversationId, type ToolSlot, type Tx } from '@earendil-works/pi-durable';
import { bool, obj } from '@earendil-works/pi-schema';
import { Chat } from './chat.ts';
import { delegatedConversation } from './view.ts';

export const WorkspaceDecision = defineSignal({
  name: 'pipal.workspace-decision', version: 1, schema: obj({ allow: bool() })
});

function validPark(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** What a parked workspace call keeps in its tool details until the user decides. */
type ApprovalDetails = { workspaceScope: string; arguments: string; requestedAt?: number; park: number };

export function approvalDetails(details: unknown): ApprovalDetails | undefined {
  if (!details || typeof details !== 'object' || !('workspaceScope' in details) || typeof details.workspaceScope !== 'string' ||
      !('arguments' in details) || typeof details.arguments !== 'string' || !('park' in details) || !validPark(details.park)) return;
  const requestedAt = 'requestedAt' in details && typeof details.requestedAt === 'number' ? details.requestedAt : undefined;
  return {
    workspaceScope: details.workspaceScope, arguments: details.arguments, park: details.park,
    ...(requestedAt !== undefined && { requestedAt })
  };
}

/** A task's signal keys are single-use, even when the workspace changes back. */
export const approvalKey = (workspaceScope: string, park: number) => `${workspaceScope}#${park}`;

export type ApprovalPark = { workspaceScope: string; parks: number };

/** A decision can wake only the park that asked for it. */
export function approvalPark(checkpoint: unknown, key: string): ApprovalPark | undefined {
  if (!checkpoint || typeof checkpoint !== 'object' || !('workspaceScope' in checkpoint) || typeof checkpoint.workspaceScope !== 'string'
      || !('parks' in checkpoint) || !validPark(checkpoint.parks) || key !== approvalKey(checkpoint.workspaceScope, checkpoint.parks)) return;
  return { workspaceScope: checkpoint.workspaceScope, parks: checkpoint.parks };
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
