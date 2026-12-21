<script lang="ts" module>
  export interface ProviderStatus {
    enabled: boolean;
    connected: boolean;
    revoked?: boolean;
    profiles?: { id: number; email?: string }[];
    attempt?: { id:string; status:'pending'|'ready'|'failed'; url?:string; error?:string };
  }
</script>
<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { parseChatGPTCallback } from '@pipal/core/chatgpt-callback';
  import ChatGPTUsage from './ChatGPTUsage.svelte';
  import { api, getUnauthorizedHandler } from './api';
  let { initial, close, updated }: {
    initial: ProviderStatus;
    close: () => void;
    updated: (state: ProviderStatus) => Promise<void>;
  } = $props();
  const handleUnauthorized = getUnauthorizedHandler();
  const base = 'providers/openai/';
  let status = $derived(initial);
  let active = $derived(status.profiles?.[0]);
  let profile = $state<number | null>(untrack(() => initial.profiles?.[0]?.id ?? null));
  let pending = $derived(!status.connected && status.attempt && status.attempt.status !== 'failed');
  let dialog: HTMLDialogElement;
  let callback = $state('');
  let callbackError = $state('');
  let error = $state('');
  let busy = $state(false);
  let timer: ReturnType<typeof setTimeout>;
  let generation = 0;
  let authUrl = $derived.by(() => {
    if (!status.attempt?.url || status.attempt.status !== 'ready') return;
    const url = URL.parse(status.attempt.url);
    if (url?.origin === 'https://auth.openai.com' && !url.username && !url.password) return url;
  });

  function finish(input: string) {
    if (busy || !authUrl) return;
    const result = parseChatGPTCallback(input, authUrl.searchParams.get('state'), authUrl.searchParams.get('client_id'));
    if ('error' in result) {
      callbackError = result.error;
      return;
    }
    callbackError = '';
    callback = result.url.href;
    void update('callback');
  }

  function pasteReturnLink(event: ClipboardEvent) {
    const text = event.clipboardData?.getData('text/plain');
    if (!text) return;
    event.preventDefault();
    callback = '';
    finish(text);
  }

  async function pasteAndConnect() {
    try { finish(await navigator.clipboard.readText()); }
    catch { callbackError = 'Couldn’t read the clipboard. Paste the return link manually.'; }
  }

  async function update(action: 'refresh' | 'start' | 'callback' | 'disconnect' | 'forget' | 'cancel' = 'refresh') {
    const version = ++generation;
    clearTimeout(timer);
    busy = action !== 'refresh';
    error = '';
    try {
      let next: ProviderStatus;
      if (action === 'start') next = await api(base+'login', 'POST', {profile});
      else if (action === 'forget') next = await api(base+'profiles/'+profile, 'DELETE');
      else if (action === 'callback') next = await api(base+'login/'+status.attempt!.id+'/callback', 'POST', {callback:callback.trim()});
      else if (action === 'disconnect') next = await api(base+'connection', 'DELETE');
      else {
        if (action === 'cancel') await api(base+'login/'+status.attempt!.id, 'DELETE');
        if (version !== generation) return;
        next = await api(base+'status');
      }
      if (version !== generation) return;
      const first = next.profiles?.[0]?.id;
      if (next.connected || (profile === null ? first !== active?.id : !next.profiles?.some(entry => entry.id === profile))) {
        profile = first ?? null;
      }
      status = next;
      if (action === 'start' || action === 'callback' || !pending) {
        callback = '';
        callbackError = '';
      }
      if (pending) timer = setTimeout(update, 1000);
      if (next.connected !== initial.connected) await updated(next);
      if (action === 'cancel' && version === generation) dialog.close();
    } catch (e) {
      if (version !== generation || handleUnauthorized(e)) return;
      const message = e instanceof Error ? e.message : 'Could not reach Pipal.';
      if (action === 'callback') callbackError = message;
      else error = message;
      if (pending) timer = setTimeout(update, 2400);
    } finally {
      if (version === generation) busy = false;
    }
  }
  function dismiss() {
    if (busy) return;
    if (pending) void update('cancel');
    else dialog.close();
  }
  onMount(() => {
    dialog.showModal();
    void update();
    return () => { ++generation; clearTimeout(timer); };
  });
</script>

<dialog class="workspace-dialog" closedby="any" bind:this={dialog} aria-labelledby="provider-title" oncancel={(event) => { event.preventDefault(); dismiss(); }} onclose={close}>
  <div class="dialog-head">
    <h2 id="provider-title">ChatGPT connection</h2>
    <button class="dismiss" aria-label="Close connection dialog" disabled={busy} onclick={dismiss}>×</button>
  </div>
  {#if !status.enabled}
    <p>This server uses an OpenAI model configured by its operator.</p>
  {:else if status.connected}
    <p role="status">
      <strong>{active ? 'Connection ' + active.id + ' is active' : 'Connected'}</strong>
      {#if active?.email}<span class="email">{active.email}</span>{/if}
      Eligible requests use your ChatGPT plan.
    </p>
    <p>Eligible personal plans can use credits after the plan limit. Review automatic purchases first. To opt in, allow apps to use credits in ChatGPT and set this app’s weekly limit to 100%.</p>
    <p><ChatGPTUsage/></p>
    <div class="actions">
      <button disabled={busy} onclick={() => update('disconnect')}>Disconnect from Pipal</button>
      <button class="primary" disabled={busy} onclick={() => dialog.close()}>Done</button>
    </div>
  {:else if pending}
    {#if authUrl}
      <ol class="steps">
        <li>
          <strong>Approve access on OpenAI</strong>
          <p>Keep this Pipal tab open. Choose your ChatGPT account in the new tab.</p>
          <a class="continue" href={authUrl.href} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Continue to OpenAI ↗</a>
        </li>
        <li>
          <strong>Return to Pipal</strong>
          <p id="oauth-help">If the new tab says “This site can’t be reached,” copy the whole address from the top of that tab and paste it below to finish. If it says “Authentication successful,” you’re done.</p>
          <form onsubmit={(event) => { event.preventDefault(); finish(callback); }}>
            <label for="oauth-return">Return link</label>
            <input id="oauth-return" type="password" bind:value={callback} onpaste={pasteReturnLink} oninput={() => callbackError = ''}
              placeholder="Paste the address here" aria-describedby="oauth-help" aria-invalid={!!callbackError}
              autocomplete="off" spellcheck="false" disabled={busy} required />
            {#if callbackError}<p class="error" role="alert">{callbackError}</p>{/if}
            {#if callback.trim()}
              <button disabled={busy}>{busy ? 'Connecting…' : 'Finish connecting'}</button>
            {:else if typeof navigator.clipboard?.readText === 'function'}
              <button type="button" disabled={busy} onclick={pasteAndConnect}>Paste and connect</button>
            {/if}
          </form>
        </li>
      </ol>
    {:else}
      <p role="status">Waiting for OpenAI sign-in…</p>
    {/if}
    <button class="cancel" disabled={busy} onclick={() => update('cancel')}>Cancel sign-in</button>
  {:else}
    {#if status.revoked === false}
      <p class="error" role="alert">Disconnected from Pipal. OpenAI didn’t confirm sign-out. Remove Pipal in ChatGPT Settings to revoke access.</p>
    {/if}
    <p>Anyone with workspace access can use the connected plan for eligible chats and routines.</p>
    {#if status.profiles?.length}
      <fieldset disabled={busy}>
        <legend>ChatGPT account</legend>
        {#each status.profiles as entry (entry.id)}
          <label>
            <input type="radio" name="connection" bind:group={profile} value={entry.id}/>
            <span>Connection {entry.id}{#if entry.email}<span class="email">{entry.email}</span>{/if}</span>
          </label>
        {/each}
        <label><input type="radio" name="connection" bind:group={profile} value={null}/>Use a different account</label>
      </fieldset>
    {/if}
    {#if status.attempt?.error}<p class="error" role="alert">{status.attempt.error}</p>{/if}
    <div class="actions">
      <button class="primary" disabled={busy} onclick={() => update('start')}>Continue with ChatGPT</button>
      {#if profile != null}
        <button disabled={busy} onclick={() => update('forget')}>Forget connection</button>
      {/if}
    </div>
  {/if}
  {#if error}<div class="failure"><p class="error" role="alert">{error}</p><button disabled={busy} onclick={() => update()}>Refresh status</button></div>{/if}
</dialog>

<style>
  dialog { padding:1.35rem 1.35rem calc(1.35rem + var(--dialog-bottom,0px)); }
  .dialog-head,.actions { display:flex; align-items:center; justify-content:space-between; gap:1rem; }
  .dialog-head h2 { font-size:.9rem; font-weight:700; }
  .dismiss { background:transparent; border:0; font-size:1.35rem; line-height:1; }
  p { color:var(--muted); line-height:1.55; font-size:.91rem; margin:.8rem 0; }
  .actions { flex-wrap:wrap; gap:.6rem; }
  fieldset { margin:0; padding:0; border:none; min-width:0; font-size:.86rem; }
  legend { font-weight:600; padding:0 0 .4rem; }
  fieldset label { display:flex; align-items:center; gap:.6rem; padding:.5rem; min-height:44px; cursor:pointer; border-radius:var(--radius-sm); }
  fieldset label:has(:checked) { background:var(--tint); }
  input[type="radio"] { accent-color:var(--pipal-accent); margin:0; flex:none; }
  .email { display:block; overflow-wrap:anywhere; color:var(--muted); font-size:.82rem; }
  p strong { color:var(--pipal-foreground); display:block; }
  .actions,.failure { margin-top:1rem; }
  dialog button,.continue { font-size:.85rem; }
  .steps { padding-left:1.4rem; margin:1rem 0; }
  .steps li + li { margin-top:1rem; }
  .steps p { margin:.4rem 0 .65rem; }
  .continue { display:inline-block; border-radius:var(--radius-sm); padding:.6rem .85rem; background:var(--pipal-accent); color:var(--palette-on); text-decoration:none; font-weight:600; }
  form label, form input { display:block; width:100%; }
  form input { padding:.55rem; margin:.35rem 0 .65rem; }
  .cancel { margin-top:.6rem; }
</style>
