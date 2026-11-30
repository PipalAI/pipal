export function lazyDialog<T>(load: () => Promise<{ default: T }>) {
  let component: T | undefined;
  let pending: Promise<T> | undefined;
  return () => component ?? (pending ??= load().then(module => component = module.default));
}
