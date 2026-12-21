import { developmentProjectName } from '@pipal/core/contracts';
import type { AgentInfo, ConversationPatch, ModelInfo, ThinkingLevel, WorkspaceChoice } from '@pipal/core/contracts';
import type { ProviderStatus } from './ChatGPTLogin.svelte';
import type { ChatWorkspace } from './chat-workspace.svelte';
import type { Draft, DraftSettings } from './attachments';
import { api, ApiError } from './api';
import { locationOptions, preferredProject, projectAccess, rememberProject } from './workspace-choice';

// Existing chats follow the server's summary. A new chat keeps its own settings
// so a refresh or a retry cannot silently change where the draft will run.
export class ChatRuntime {
  models = $state.raw<ModelInfo[]>([]);
  agent = $state.raw<AgentInfo>();
  provider = $state.raw<ProviderStatus>({ enabled: false, connected: false });
  #settings = $state<DraftSettings>({ model: '', thinkingLevel: null });
  #pickedModel = false;
  #catalogRequest = 0;
  #agentRequest = 0;
  #workspace: ChatWorkspace;
  constructor(workspace: ChatWorkspace) {
    this.#workspace = workspace;
  }
  #id = $derived.by(() => this.#workspace.active.id);
  row = $derived.by(() => this.#workspace.byId.get(this.#id));
  #source = $derived(this.row ?? this.#settings);
  model = $derived(this.#source.model);
  thinkingLevel = $derived(this.#source.thinkingLevel);
  project = $derived(this.#source.project);
  location = $derived(this.#source.location);
  activeModel = $derived(this.models.find(item => item.id === this.model));
  managed = $derived(!!this.agent?.locations);
  #defaultLocation = $derived<WorkspaceChoice | undefined>(this.managed ? this.agent?.defaultLocation ?? 'none' : undefined);
  #projects = $derived(projectAccess(this.agent, this.location));
  locations = $derived(this.#id ? [] : locationOptions(this.agent?.locations, this.location));
  unavailableReason = $derived.by(() => {
    if (!this.location || this.location === 'none') return '';
    // The stream verifies pinned identities, even in a tab with older workspace settings.
    if (this.#id && !this.row?.workspaceUnavailable) return '';
    const destination = this.agent?.locations?.find(item => item.id === this.location);
    if (!destination && (!this.#id || this.managed)) return 'disabled';
    if (this.#id || destination?.unavailable) return 'unavailable';
    return '';
  });
  invalidProject = $derived(!this.#id && this.#projects?.canCreateProjects && !developmentProjectName.test(this.project ?? ''));
  yolo = $derived(this.#id ? this.row?.yolo :
    !this.unavailableReason && (this.location ? !!this.#projects : !!this.agent?.workspace)
    && (this.#settings.yolo ?? this.agent?.defaultYolo ?? false));

  creationSettings = $derived({ ...this.#settings, yolo: !!this.yolo });

  unsaved = $derived.by(() => this.#workspace.drafts.unsaved.has(this.#id));
  draft: Draft = $derived.by(() => this.#workspace.drafts.get(this.#id) ?? { text: '', attachments: [] });

  draftModelChanged = $derived.by(() => !!this.#id && this.#workspace.drafts.has(this.#id) && this.draft.settings?.model !== this.model);

  updateDraft(next: Draft) {
    const id = this.#id;
    const settings = id ? next.settings ?? { model: this.model, thinkingLevel: this.thinkingLevel } : { ...this.#settings };
    this.#workspace.drafts.set(id, { ...next, settings });
  }

  clearCommand(command?: string) {
    if (!this.#id && command !== '/new' && this.#settings.yolo !== undefined) {
      this.updateDraft({ text: '', attachments: [] });
    } else this.#workspace.drafts.delete(this.#id);
  }

  #compatibleLevel(model: string, level?: ThinkingLevel | null) {
    return level && this.models.find(item => item.id === model)?.thinkingLevels?.includes(level) ? level : null;
  }

  openDraft() {
    const saved = this.#workspace.drafts.get('')?.settings;
    this.#pickedModel = !!saved;
    const model = this.agent?.model ?? '';
    const settings = saved ?? { model, thinkingLevel: this.#compatibleLevel(model, this.agent?.thinkingLevel) };
    const location = settings.location ?? this.#defaultLocation;
    this.#settings = { ...settings, location, project: settings.project ?? preferredProject(this.agent, location) };
  }

  changeDraft(patch: ConversationPatch) {
    if (patch.location !== undefined) {
      if (patch.location === this.location) return;
      if (this.location && this.#projects?.canCreateProjects && this.project && developmentProjectName.test(this.project)) {
        rememberProject(this.project, this.location);
      }
      this.#settings = { ...this.#settings, location: patch.location,
        project: patch.project ?? preferredProject(this.agent, patch.location),
        yolo: this.#settings.yolo === false ? false : undefined };
    } else if (patch.model) {
      this.#pickedModel = true;
      this.#settings.thinkingLevel = this.#compatibleLevel(patch.model, this.thinkingLevel);
      this.#settings.model = patch.model;
    } else if (patch.thinkingLevel !== undefined) this.#settings.thinkingLevel = patch.thinkingLevel;
    else if (patch.project !== undefined) {
      this.#settings.project = patch.project;
      if (this.#projects?.projects?.includes(patch.project)) rememberProject(patch.project, this.location);
    } else if (patch.yolo !== undefined) this.#settings.yolo = patch.yolo;
    if (patch.location !== undefined || patch.project !== undefined || patch.yolo !== undefined || this.#workspace.drafts.has('')) {
      this.updateDraft(this.draft);
    }
  }

  invalidate(all = false) {
    if (all) ++this.#catalogRequest;
    ++this.#agentRequest;
  }
  async refreshCatalog(next?: ProviderStatus) {
    const request = ++this.#catalogRequest;
    const metadata = ++this.#agentRequest;
    const result = await Promise.all([
      api<ModelInfo[]>('models'), api<AgentInfo>('agent'), next ?? api<ProviderStatus>('providers/openai/status')
    ]).catch(error => { if (request === this.#catalogRequest) throw error; });
    if (!result || request !== this.#catalogRequest) return;
    [this.models, , this.provider] = result;
    if (metadata === this.#agentRequest) this.agent = result[1];
    if (this.#id) return;
    // A connection change may alter both the default and the set of billable providers.
    const keep = this.#pickedModel || !!this.draft.text || !!this.draft.attachments.length;
    if (keep && !this.activeModel) return;
    const model = keep ? this.model : (this.agent?.model ?? '');
    const thinkingLevel = this.#compatibleLevel(model, this.thinkingLevel);
    if (model !== this.model || thinkingLevel !== this.thinkingLevel) {
      this.#settings = { ...this.#settings, model, thinkingLevel };
      if (this.#workspace.drafts.has('')) this.updateDraft(this.draft);
    }
  }

  async refreshAgent(applyDefault = false) {
    const request = ++this.#agentRequest;
    const agent = await api<AgentInfo>('agent').catch(error => {
      if (request === this.#agentRequest && (applyDefault || (error instanceof ApiError && error.status === 401))) this.#workspace.report(error);
    });
    if (!agent || request !== this.#agentRequest) return;
    const previous = this.#settings.location;
    const followDefault = !this.#workspace.drafts.has('') && (applyDefault || (previous === this.#defaultLocation && !this.unavailableReason));
    this.agent = agent;
    if (this.#id) return;
    const location = followDefault ? this.#defaultLocation : previous;
    const sameLocation = location === previous;
    const project = (sameLocation ? this.#settings.project : undefined) ?? preferredProject(agent, location);
    if (!sameLocation || project !== this.#settings.project) {
      this.#settings = { ...this.#settings, location, project,
        yolo: sameLocation || this.#settings.yolo === false ? this.#settings.yolo : undefined };
      if (this.#workspace.drafts.has('')) this.updateDraft(this.draft);
    }
  }

  rememberProject(project?: string, location?: WorkspaceChoice) {
    if (!project) return;
    rememberProject(project, location);
    // Hosts without location selection share one project list. Managed locations refresh on opening a draft.
    if (!location && this.agent?.canCreateProjects && this.agent.projects && !this.agent.projects.includes(project)) {
      this.agent = { ...this.agent, projects: [...this.agent.projects, project] };
    }
  }
}
