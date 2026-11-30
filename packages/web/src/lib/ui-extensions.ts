import type { Component } from 'svelte';

/** The workspace passes its current state to commands and components. */
export interface UiContext {
  /** IDs of browser extensions that registered successfully in this workspace. */
  readonly uiExtensions?: readonly string[];
  readonly conversationId: string | null;
  readonly profile: string;
  readonly model: string;
  readonly thinkingLevel?: string | null;
  readonly draft: string;
  readonly canEditDraft: boolean;
  setDraft(text: string): void;
}

export interface UiCommand {
  command: `/${string}`;
  label: string;
  available?(context: UiContext): boolean;
  run(context: UiContext): void | Promise<void>;
}

export function isUiCommandAvailable(command: UiCommand, context: UiContext) {
  try {
    return command.available?.(context) ?? true;
  } catch (error) {
    console.error(`Error checking availability of ${command.command}.`, error);
    return false;
  }
}

export type UiComponent = Component<{ context: UiContext }>;

export interface UiSearchResult {
  id: string;
  label: string;
  run(): void | Promise<void>;
}

export interface UiExtension {
  headerActions?: UiComponent;
  sidebar?: UiComponent;
  appearance?: UiComponent;
  search?(query: string, context: UiContext): Promise<UiSearchResult[]>;
  id: string;
  commands?: readonly UiCommand[];
  newConversation?: UiComponent;
  composerActions?: UiComponent;
}
