import { afterEach, expect, it, vi } from 'vitest';
import { preferredProject, rememberProject } from '../src/lib/workspace-choice';

afterEach(() => { vi.unstubAllGlobals(); });

it('keeps project preferences for hosts without locations separate from SSH', () => {
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: saved.get.bind(saved), setItem: saved.set.bind(saved) });
  const projects = ['first', 'second'];
  const ssh = { model: 'test', locations: [{ id: 'ssh' as const, projects }] };
  rememberProject('second');
  expect(preferredProject({ model: 'test', projects })).toBe('second');
  expect(preferredProject(ssh, 'ssh')).toBe('first');
  rememberProject('second', 'ssh');
  expect(preferredProject(ssh, 'ssh')).toBe('second');
});
