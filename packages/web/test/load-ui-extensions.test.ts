import { describe, expect, it, vi } from 'vitest';
import { loadUiExtensions } from '../src/lib/load-ui-extensions';
import { isUiCommandAvailable, type UiCommand, type UiContext, type UiExtension } from '../src/lib/ui-extensions';

const context: UiContext = {
  conversationId: null, model: 'faux/faux-1', draft: '', canEditDraft: true, setDraft: vi.fn()
};
function command(name: UiCommand['command']): UiCommand {
  return { command: name, label: name.slice(1), run: ctx => ctx.setDraft(name) };
}

describe('workspace extensions', () => {
  it('only requests host capabilities for registered extensions', async () => {
    const modules = {
      a: async () => ({ id: 'a', usesHostExtensions: true }),
      b: async () => ({ id: 'b', usesHostExtensions: true, commands: [command('/new')] })
    };
    expect((await loadUiExtensions(['/new'], modules, new Set(['a']))).usesHostExtensions).toBe(false);
    expect((await loadUiExtensions(['/new'], modules)).usesHostExtensions).toBe(true);
  });

  it('skips disabled modules before import and lets enabled extensions claim their commands', async () => {
    const first = vi.fn(async () => ({ id: 'a', commands: [command('/shared')] }));
    const modules = { a: first, b: async () => ({ id: 'b', commands: [command('/shared')] }) };
    const registry = await loadUiExtensions([], modules, new Set(['a']));
    expect(first).not.toHaveBeenCalled();
    expect(registry.ids).toEqual(['b']);
    expect(registry.commands.map(item => item.command)).toEqual(['/shared']);
    expect(registry.errors).toEqual([]);
  });

  it('registers valid modules in ID order and rejects conflicting contributions as a unit', async () => {
    const welcome = vi.fn();
    const control = vi.fn();
    const registry = await loadUiExtensions(['/new'], {
      d: async () => ({ id: 'd', commands: [command('/extra')], newConversation: welcome, composerActions: control }),
      c: async () => ({ id: 'c', commands: [command('/extra'), command('/shared')] }),
      b: async () => ({ id: 'b', commands: [command('/extra'), command('/new')] }),
      a: async () => ({ id: 'a', commands: [command('/shared')] }),
      e: async () => ({ id: 'a', commands: [command('/other')] }),
      f: async () => { throw new Error('Import failed'); },
      g: async () => ({ id: 'g', commands: [command('/end')] }),
      h: async () => ({ id: 'h' }),
      Upper: async () => ({ id: 'Upper', commands: [command('/upper')] })
    });
    expect(registry.ids).toEqual(['a', 'd', 'g', 'h']);
    expect(registry.commands.map(item => item.command)).toEqual(['/shared', '/extra', '/end']);
    expect(registry.newConversation).toEqual([{ id: 'd', component: welcome }]);
    expect(registry.composerActions).toEqual([{ id: 'd', component: control }]);
    expect(registry.errors).toEqual([
      'Upper: Expected a default export with a lowercase extension ID.', 'b: Duplicate command /new.', 'c: Duplicate command /shared.', 'e: Expected the enabled extension to export ID e.', 'f: Import failed'
    ]);
    registry.commands[1].run(context);
    expect(context.setDraft).toHaveBeenCalledWith('/extra');
  });

  it('reports malformed JavaScript modules and keeps their command names available', async () => {
    const registry = await loadUiExtensions([], {
      a: async () => ({ id: 'a', commands: [command('/hello'), command('/hello')] }),
      b: async () => ({ id: 'b', commands: [{ command: '/bad' }] }) as unknown as UiExtension,
      c: async () => ({ id: 'c', newConversation: vi.fn(), composerActions: 'broken' }) as unknown as UiExtension,
      d: async () => ({ id: 'd', commands: [command('/hello')] }),
      e: async () => ({ id: 'e', usesHostExtensions: 'false' }) as unknown as UiExtension
    });
    expect(registry.errors).toHaveLength(4);
    expect(registry.newConversation).toEqual([]);
    expect(registry.errors[2]).toContain('composerActions');
    expect(registry.errors[3]).toContain('usesHostExtensions');
    expect(registry.commands.map(item => item.command)).toEqual(['/hello']);
  });

  it('evaluates command availability in context and isolates a broken predicate', () => {
    const available = { ...command('/example'), available: (ctx: UiContext) => ctx.canEditDraft };
    expect(isUiCommandAvailable(available, context)).toBe(true);
    expect(isUiCommandAvailable(available, { ...context, canEditDraft: false })).toBe(false);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(isUiCommandAvailable({ ...available, available() { throw new Error('Unable to read settings'); } }, context)).toBe(false);
      expect(log).toHaveBeenCalledOnce();
    } finally { log.mockRestore(); }
  });
});
