import { randomBytes } from 'node:crypto';
import { renderMobileHtmlReport } from './html-report.mjs';
import { sanitizeFactory, validBaseUrl } from './needs-you-sync.mjs';
import { STANDARD_TOPICS, standardRoute } from './router.mjs';
import { createQuietDigest } from './quiet-digest.mjs';
import { publishProjectReport } from './topic-publisher.mjs';

const auxiliary = new Set(['needs-you', 'ideas', 'toolbox', 'alerts']);
const destructive = new Set(['kill', 'approve-red-stop', 'trigger-deploy-rollback']);
const taskPattern = /^(?:[1-9]\d{0,14}|ci-[a-f0-9]{56}-[12])$/;
const sessionPattern = /^(?:t[0-9a-z]{1,12}|df-[a-z0-9_-]{1,12}-[0-9a-f]{10})$/;
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const array = value => Array.isArray(value) ? value : [];
const fault = code => Object.assign(new Error(code), { cockpitCode: code });
const failureText = err => `Cockpit: ${err.cockpitCode ?? 'service_unavailable'}.`;
const taskId = row => String(row?.taskId ?? row?.task_id ?? '');
const repo = row => row?.repoId ?? row?.repo_id ?? row?.project;

export function createCockpit({ store, api, baseUrl, actionUrl = baseUrl, writeToken, timeZone = 'UTC', signal,
  snapshotImpl, loadRegistry = async () => ({roles:[]}), fetchImpl = globalThis.fetch }) {
  const reader = baseUrl && validBaseUrl(baseUrl);
  const gate = actionUrl && validBaseUrl(actionUrl);
  const safe = sanitizeFactory(writeToken);
  const transport = { async call(method, payload) {
    const result = await api.call(method, payload, signal);
    if (!Number.isSafeInteger(result?.message_id) || result.message_id <= 0) throw fault('report_delivery_unconfirmed');
    return result;
  } };
  const owner = store.kvGet('owner_id');
  const group = store.kvGet('group_chat_id');

  async function request(origin, path, init = {}) {
    if (!origin) throw fault('control_room_unconfigured');
    const timeout = AbortSignal.timeout(10_000);
    const response = await fetchImpl(new URL(path, origin), { method:'GET', redirect:'error',
      signal:signal ? AbortSignal.any([signal, timeout]) : timeout, ...init });
    if (response.status !== 200) throw Object.assign(fault('control_room_unavailable'), { status:response.status });
    return response.json();
  }
  async function snapshot() {
    const value = snapshotImpl ? await snapshotImpl() : await request(reader, '/api/snapshot');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw fault('snapshot_unavailable');
    return value;
  }
  function projects(registry, chat) {
    const rows = store.routesForChat(chat);
    const bound = new Set(rows.map(row => row.route));
    return STANDARD_TOPICS.filter(t => !auxiliary.has(t.slug)).map(t => {
      const route = standardRoute(t, registry, bound);
      return { project:t.slug, route, thread:rows.find(row => row.route === route)?.message_thread_id };
    });
  }
  function destination(project, registry) {
    const topics = projects(registry, group);
    const dest = topics.find(t => t.project === project);
    if (!dest?.thread || !group || topics.filter(t => t.thread === dest.thread).length !== 1) throw fault('project_topic_not_bound');
    return dest;
  }
  function originProject(message, registry) {
    if (!message.message_thread_id) return 'cto';
    const matches = projects(registry, message.chat.id).filter(t => t.thread === message.message_thread_id);
    if (matches.length !== 1) throw fault('unknown_project_topic');
    return matches[0].project;
  }
  const scoped = (rows, project) => array(rows).filter(row => row && (project === 'cto' || repo(row) === project));
  function overview(snap, project) {
    const count = key => Array.isArray(snap[key]) ? scoped(snap[key], project).length : 'unknown';
    const boardOk = snap.boardStatus?.ok !== false;
    const needs = project === 'cto' && Number.isSafeInteger(snap.needsYouCount) ? snap.needsYouCount : count('needsYou');
    return `${project === 'cto' ? 'Factory' : project}: ${boardOk ? count('running') : 'unknown'} running · ${count('slots')} slots · ${boardOk ? needs : 'unknown'} need attention${boardOk ? '' : ' · Board unavailable'}`;
  }
  async function publish(dest, title, claim) {
    const snap = await snapshot();
    const summary = overview(snap, dest.project);
    const items = scoped(snap.activeTrees, dest.project).slice(0,40).map(row => `#${safe(taskId(row),64)} · ${safe(row.status ?? 'status unknown',64)}`);
    const needs = scoped(snap.needsYou, dest.project).slice(0,20).map(row => safe(row.title || 'Owner review requested', 160));
    const htmlDoc = renderMobileHtmlReport({ project:dest.project, title, subtitle:summary, generatedAt:new Date().toISOString(),
      sections:[{ title:'Active attempts', ...(items.length ? {items} : {body:'No attempt details available.'}) },
        ...(needs.length ? [{ title:'Needs attention', items:needs }] : [])] });
    if (claim && !claim()) return;
    return publishProjectReport({ topicStore:store, transport, project:{slug:dest.route,chatId:group}, expectedThreadId:dest.thread, summaryText:`${title}\n${summary}`, htmlDoc });
  }
  const digest = createQuietDigest({ store, timeZone, publish:async (title, claim) => publish(destination('cto', await loadRegistry()), title, claim) });

  async function diff(task) {
    if (!taskPattern.test(task)) throw fault('invalid_task_id');
    let data;
    try { data = await request(reader, `/api/attempt-artifacts/${task}`); }
    catch (err) { if (![404,405,501].includes(err.status)) throw err; }
    function bound(value) {
      if (value?.taskId != null && String(value.taskId) !== task) throw fault('task_mismatch');
    }
    bound(data);
    let text = data?.diffSummary ?? data?.diff;
    if (typeof text !== 'string' || !text.trim()) {
      const inspect = await request(reader, `/api/inspect/${task}`); bound(inspect);
      text = inspect?.text || array(inspect?.artifacts).filter(s=>typeof s === 'string').slice(0,10).join('\n');
    }
    const sha = typeof data?.sha === 'string' && /^[a-f0-9]{40,64}$/.test(data.sha) ? ` · ${data.sha.slice(0,12)}` : '';
    return [{kind:'text', text:`Diff summary · #${task}${sha}\n`}, {kind:'details', text:safe(text || 'No diff summary available.', 580)}];
  }

  function button(text, action, message, style) {
    const token = randomBytes(16).toString('hex');
    const expires = Date.now() + 15 * 60_000;
    const chat = message.chat.id, thread = message.message_thread_id ?? null;
    const binding = store.topicForThread(chat, thread);
    const service = action.kind === 'report' || action.kind === 'diff' ? reader : gate;
    store.putCallbackToken(`cp:${token}`, JSON.stringify({ ...action, chat, thread, binding, group,
      service:service ?? null, expires }), expires);
    return { text, callback_data:`cp:${action.confirm ? 'y' : 'v'}:${token}`, style };
  }
  function send(message, id, suffix, params) {
    store.enqueue(`cockpit:${id}:${suffix}`, 'sendMessage', {chat_id:message.chat.id, message_thread_id:message.message_thread_id, ...params});
  }
  function status(message, id, project, snap, registry) {
    const cards = scoped(snap.activeTrees,project).filter(row => taskPattern.test(taskId(row)));
    const dest = projects(registry,group).find(t => t.project === project && t.thread);
    const buttons = dest ? [[button('Open HTML report', {kind:'report', dest}, message)]] : [];
    send(message,id,'status',{text:overview(snap,project),buttons});
    for (const [index,row] of cards.slice(0,5).entries()) {
      const task = taskId(row), session = row.worker?.threadId, attempt = row.attemptId;
      const rows = [[button('View diff summary',{kind:'diff',task},message)]];
      if (writeToken && gate && typeof session === 'string' && sessionPattern.test(session) && typeof attempt === 'string' && idPattern.test(attempt)) {
        const control = (kind,label) => button(label, {kind,task,session,attempt}, message);
        rows.push([control('pause','Pause slot'),control('resume','Resume slot')], [...destructive].map(kind=>control(kind,kind)));
      }
      send(message,id,`task:${index}`,{text:`#${task} · ${safe(row.status ?? 'status unknown',64)}`,buttons:rows});
    }
  }
  async function command(message, cmd, args, id, registry) {
    if (message.from?.id !== owner || !store.isAuthorizedChatId(message.chat?.id)) return;
    try {
      if (args.length > 1) throw fault('invalid_arguments');
      if (cmd === 'digest') return send(message,id,cmd,{text:await digest.command(args[0])});
      if (cmd === 'report') {
        const project = args[0] ?? originProject(message,registry);
        await publish(destination(project,registry),'Cockpit report');
        return;
      }
      const project = originProject(message,registry);
      if (cmd === 'status') { status(message,id,project,await snapshot(),registry); return; }
      let task = args[0];
      if (task && !taskPattern.test(task)) throw fault('invalid_task_id');
      if (!task || project !== 'cto') {
        const snap = await snapshot();
        const ids = new Set([...scoped(snap.activeTrees,project), ...scoped(snap.running,project)].map(taskId).filter(v => taskPattern.test(v)));
        if (!task && ids.size === 1) [task] = ids;
        const board = array(snap.boardExplorer?.projects).find(b => b?.id === project);
        const inProjectHistory = task && Object.values(board?.lanes ?? {}).some(lane => array(lane).some(row => String(row?.id) === task));
        if (!ids.has(task) && !inProjectHistory) throw fault('specify_a_task_in_this_project');
      }
      send(message,id,cmd,{blocks:await diff(task)});
    } catch (err) { send(message,id,'error',{text:failureText(err)}); }
  }

  async function dispatch({kind,task,session,attempt}) {
    if (!writeToken || !gate) throw fault('action_gate_unconfigured');
    const origin = new URL(gate);
    const post = (path, auth, body, extra) => request(origin,path,{method:'POST', headers:{
      Host:origin.host, Origin:origin.origin, 'Content-Type':'application/json', Authorization:`Bearer ${auth}`, ...extra,
    }, body:JSON.stringify(body)});
    const login = await post('/api/action-session',writeToken,{});
    if (![login?.sessionId,login?.nonce].every(s=>typeof s === 'string' && /^[\x21-\x7e]{1,512}$/.test(s))) throw fault('invalid_action_session');
    const result = await post('/api/action',login.sessionId,{action:kind,task,session,attempt},{'x-csrf-nonce':login.nonce});
    if (result?.ok !== true) throw fault('action_unconfirmed');
  }
  async function callback(query, id) {
    const message = query.message;
    if (query.from?.id !== owner || !store.isAuthorizedChatId(message?.chat?.id) || !(Number.isSafeInteger(message.message_id) && message.message_id > 0)) return;
    const match = /^cp:([vyn]):([a-f0-9]{32})$/.exec(query.data);
    if (!match) return;
    const [,choice,token] = match;
    const raw = store.takeCallbackToken(`cp:${token}`, a => a.chat === message.chat.id && a.thread === (message.message_thread_id ?? null)
      && (choice === 'v' ? !a.confirm : a.confirm === message.message_id));
    if (!raw) return;
    const a = JSON.parse(raw);
    const edit = params => store.enqueue(`cockpit:${id}:receipt`,'editMessageText',{chat_id:a.chat,message_id:message.message_id,...params});
    try {
      const service = a.kind === 'report' || a.kind === 'diff' ? reader : gate;
      if (a.service !== (service ?? null) || a.group !== group || a.binding !== store.topicForThread(a.chat, a.thread)) throw fault('cockpit_binding_changed');
      if (a.kind === 'diff') return send(message,id,'diff',{blocks:await diff(a.task)});
      if (a.kind === 'report') {
        const current = destination(a.dest.project, await loadRegistry());
        if (current.thread !== a.dest.thread || current.route !== a.dest.route) throw fault('topic_route_conflict');
        await publish(current,'Cockpit report'); return;
      }
      const label = `${a.kind} · #${a.task} · ${a.session} · ${a.attempt}`;
      if (destructive.has(a.kind)) {
        if (!a.confirm) {
          const yes = button('Confirm',{...a,confirm:message.message_id},message,'danger');
          return edit({text:`Confirm ${label}?`,buttons:[[yes,{text:'Cancel',callback_data:yes.callback_data.replace('cp:y:','cp:n:')}]]});
        }
        if (choice === 'n') return edit({text:`Cancelled: ${label}`});
      } else if (!['pause','resume'].includes(a.kind)) return;
      try { await dispatch(a); }
      catch (err) {
        if (!destructive.has(a.kind) && err.status >= 500 && err.status < 600 && a.expires > Date.now()) {
          store.putCallbackToken(`cp:${token}`,raw,a.expires);
          return edit({text:`Not confirmed: ${label}`,buttons:[[{text:'Retry',callback_data:query.data}]]});
        }
        throw err;
      }
      edit({text:`Accepted: ${label}`});
    } catch (err) { edit({text:failureText(err)}); }
  }
  return { command, callback, digest };
}
