// Stand-ins for the native Herdr modules. Keep the element tree and event
// callbacks; drawing, telemetry polling and external commands aren't needed.
export const host = { spaces: [], shared: new Map(), actions: [], execCalls: [], execImpl: null, machines: null,
  panes: null, terminals: null, notifications: null, props: null, scrollHandles: [] };
export const spaces = () => host.spaces;
export const shared = key => host.shared.get(key);
export const setShared = (key, value) => host.shared.set(key, value);
export function run(action, args) {
  host.actions.push([action, args]);
  if (action === 'space.select') {
    for (const space of spaces()) space.active = space.id === args.id;
  }
  if (action === 'tab.select') {
    const space = spaces().find(s => s.active);
    for (const tab of space.tabs) tab.active = tab.id === args.id;
  }
  if (action === 'tab.new') {
    const space = spaces().find(s => s.id === (args.space ?? spaces().find(s => s.active)?.id));
    if (space) {
      for (const tab of space.tabs) tab.active = false;
      host.tabSeq = (host.tabSeq ?? 0) + 1;
      space.tabs.push({ ...args, id: `new-${host.tabSeq}`, active: true });
    }
  }
  host.afterRun?.();
}
export const machines = () => host.machines ?? [{ name: 'cloud-worker', layout: 'ready' }];
export const checking = () => true;
export const panes = () => host.panes ?? [];
export const terminals = () => host.terminals ?? [];
export const agents = () => [], keys = agents;
export const knownAgents = async (...args) => host.knownAgents ? host.knownAgents(...args) : [];
export const watchFolder = () => Object.assign(new Promise(() => {}), { cancel() {} });
export const hc = async () => ({ code: 0, stdout: '{"machines":[]}', stderr: '' });
export const closeOverlay = () => {};
export const appHome = () => '';
export const notify = notice => (host.notifications ??= []).push(notice);
export const theme = () => ({}), settings = theme;
export const props = () => host.props ?? {};
export const window = () => null, layout = window, focused = window;
export function exec(...args) {
  host.execCalls.push(args);
  if (host.execImpl) return host.execImpl(...args);
  throw Error('unexpected exec');
}
export const openOverlay = exec;
export class View {}
export const ScrollHandle = { new: () => {
  const handle = { calls: [], scroll_to_item(...args) { handle.calls.push(args); } };
  host.scrollHandles.push(handle);
  return handle;
} };
export const TextView = { markdown: () => div() };
export const PathBuilder = {};

export function div() {
  const node = { kids: [], events: {} };
  const el = new Proxy(node, {
    get(target, key) {
      if (key in target) return target[key];
      return (...args) => {
        if (key === 'id') target.key = args[0];
        else if (key === 'child') target.kids.push(args[0]);
        else if (key === 'children') target.kids.push(...args[0]);
        else if (key === 'when' && args[0]) args[1](el);
        else if (key.startsWith('on_')) {
          target.events[key] = args.at(-1);
          if (typeof args[0] === 'string') target.events[`${key}:${args[0]}`] = args.at(-1);
        }
        return el;
      };
    },
  });
  return el;
}
export const h_flex = div, v_flex = div, svg = div, image = div;
