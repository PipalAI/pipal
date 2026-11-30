import { flushSync, mount, unmount } from 'svelte';
import Markdown from '../src/lib/Markdown.svelte';

declare global {
  interface Window {
    markdownFixture: {
      update: (text: string) => void;
      full: (text: string) => string;
      compareStream: (text: string, offsets: number[]) => object | null;
    };
  }
}

const props = $state({ text: '' });
mount(Markdown, { target: document.body, props });

window.markdownFixture = {
  update: text => flushSync(() => { props.text = text; }),
  full(text) {
    const target = document.createElement('div');
    const instance = flushSync(() => mount(Markdown, { target, props: { text } }));
    const html = target.querySelector('.markdown')!.innerHTML;
    void unmount(instance);
    return html;
  },
  compareStream(text, offsets) {
    const { update, full } = window.markdownFixture;
    const root = document.querySelector('.markdown')!;
    update('');
    for (const offset of offsets) {
      const prefix = text.slice(0, offset);
      update(prefix);
      const expected = full(prefix);
      if (root.innerHTML !== expected) return { text, offsets, offset, actual: root.innerHTML, expected };
    }
    return null;
  }
};
