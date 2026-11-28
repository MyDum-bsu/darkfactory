import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, readFile, stat, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { scanFactory, rollup, appendSample, createMonitor } from './df-herdr-telemetry.mjs';
import { projectsOverview, taskPipeline, sparkline, runMap } from './factory-map-v4.mjs';
import * as map from './factory-map-v4.mjs';

test('versioned entry points parse without running any services',()=>{
  for(const name of ['df-herdr-telemetry','factory-map-v4']) execFileSync(process.execPath,['--check',fileURLToPath(new URL(`./${name}.mjs`,import.meta.url))]);
});

test('discovers legacy, MR and dispatcher slots; repeated attempts do not multiply known spend',async t=>{
  const root=await mkdtemp(join(tmpdir(),'df-map-')); t.after(()=>rm(root,{recursive:true,force:true}));
  for(const [i,dir] of ['darkfactory/daemon-state2','darkfactory-b-state','darkfactory-mr-c-state','darkfactory/dispatcher/slots/d'].entries()) {
    const path=join(root,dir), id=String(40+i%2); await mkdir(path,{recursive:true});
    const rec={kind:'attempt_summary',schema:1,task_id:id,attempt_id:'a'+i,epoch:i,repo_id:i%2?'optimization':'darkfactory',tokens:{worker:{input:10,output:2,cached:5},critic:{input:3},arbiter:{output:1}},cost_usd:0.25};
    await writeFile(join(path,'telemetry.jsonl'),[rec,rec].map(x=>JSON.stringify(x)).join('\n'));
  }
  const scan=await scanFactory({stateHome:root,stateDirs:[]}); const data=rollup(scan.records);
  assert.equal(data.projects.length,2); assert.equal(data.total.tokens,64); assert.equal(data.total.usd,1);
  for(const p of data.projects){assert.equal(p.tasks.length,1);assert.deepEqual(p.tasks[0].roles.worker,{tokens:24,usd:null});assert.equal(p.total.tokens,32);}
  assert.equal(rollup([]).total.tokens,null);
});

test('unified registry pins slot inode; per-role USD preserves zero and does not double-count task cost',async t=>{
  const root=await mkdtemp(join(tmpdir(),'df-registry-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const registry=join(root,'darkfactory-lab','slots');await mkdir(registry,{recursive:true,mode:0o700});
  const rec={kind:'attempt_summary',schema:1,task_id:'70',epoch:4,attempt_id:'a',repo_id:'optimization',tokens:{worker:0,critic:12},costs:{worker:0,critic:0.2},cost_usd:0.2};
  for(const [index,name] of ['enrolled','stale'].entries()){
    const state=join(root,name);await mkdir(state);const info=await stat(state);
    await writeFile(join(registry,String(index).repeat(64)+'.json'),JSON.stringify({state,device:info.dev,inode:info.ino+index}));
    await writeFile(join(state,'telemetry.jsonl.1'),JSON.stringify({...rec,task_id:String(70+index)}));
  }
  const {records}=await scanFactory({stateHome:root,stateDirs:[]});assert.equal(records.length,1);
  const usage=rollup(records),task=usage.projects[0].tasks[0];
  assert.deepEqual(task.roles.worker,{tokens:0,usd:0});assert.deepEqual(task.roles.arbiter,{tokens:null,usd:null});
  assert.deepEqual(task.roles.critic,{tokens:12,usd:0.2});assert.deepEqual(usage.total,{tokens:12,usd:0.2});
});

test('overview exposes every project and one-hop task targets, pipeline has five always available stages',()=>{
  const snapshot={boardExplorer:{channels:[{name:'ops',tasks:[{id:'42',repoId:'darkfactory',state:'claimed',title:'Ship',labels:{owner_request:'Exact\nrequest',allowed_paths:'ops/a'}}]}]}};
  const model=projectsOverview({snapshot,slots:[{taskId:'42',repoId:'darkfactory',phase:'working',attemptId:'r1'}]});
  assert.equal(model.cards.length,6);const card=model.cards.find(p=>p.id==='darkfactory');
  assert.equal(card.live,1);assert.equal(card.tasks[0].id,'42');assert.equal(card.tasks[0].progress.length,4);
  const pipeline=taskPipeline(card.tasks[0],{attemptId:'r1',checks:[{tail:'failed'}]});
  assert.deepEqual(pipeline.map(p=>p.id),['intake','worker','l1','l2','merge']);
  assert.equal(pipeline[0].details.ownerRequest,'Exact\nrequest');assert.equal(pipeline[2].details.checks[0].tail,'failed');
});

test('taskPipeline fails closed when artifact attempt identity is missing or wrong',()=>{
  const explorer={projects:[{id:'darkfactory',lanes:{
    running:[{id:'42',channel:'darkfactory',title:'Ship',state:'claimed'}],
  }}]};
  const model=projectsOverview({snapshot:{boardExplorer:explorer},
    slots:[{taskId:'42',repoId:'darkfactory',phase:'working',attemptId:'r1'}]});
  const row=model.cards.find(project=>project.id==='darkfactory').tasks.find(task=>task.id==='42');
  assert.ok(row.slot);
  const unbound=taskPipeline(row,{taskId:'42',attemptId:null,checks:[{tail:'unbound'}]});
  assert.deepEqual(unbound[2].details.checks,[]);
  const wrong=taskPipeline(row,{taskId:'42',attemptId:'other-attempt',checks:[{tail:'wrong attempt'}]});
  assert.deepEqual(wrong[2].details.checks,[]);
});

test('mouse opens an active task and renders the fetched L1 tail without leaving the terminal',async()=>{
  const input=new PassThrough(),out=new PassThrough();let frame='';
  out.on('data',buf=>{frame=String(buf);});Object.assign(out,{isTTY:true,columns:100,rows:35});
  Object.assign(input,{isTTY:true,setRawMode:()=>{}});
  const calls=[];
  try {
    const artifact={taskId:'42',attemptId:'a',checks:[{status:'fail',tail:'fixture log message'}],
      scope_fence:{ok:false,reason:'outside scope'},reviews:[
        {role:'critic',verdict:'REWORK',findings:[{summary:'fix it'}],sessionId:'tc'},
        {role:'arbiter',verdict:'directed_rework',excerpt:'restrict change',sessionId:'ta'}]};
    await runMap({input,out,sample:async()=>({slots:[{taskId:'42',repoId:'darkfactory',attemptId:'a',phase:'working'}]}),
      readApi:async(port,path)=>{calls.push({port:String(port),path});return path==='/api/snapshot'?{}:artifact;}});
    assert.match(frame,/Projects Overview/);
    const click=label=>{const y=frame.split('\r\n').findIndex(line=>line.includes(label))+1;assert.ok(y>0,label);
      input.write(`\x1b[<0;4;${y}M\x1b[<0;4;${y}m`);};
    click('#42');await new Promise(r=>setImmediate(r));click('L1 & Tamper');
    assert.match(frame,/fixture log message/);const expectedPort=String(process.env.DF_CONTROL_ROOM_PORT??44110);
    assert.deepEqual(calls,[{port:expectedPort,path:'/api/snapshot'},
      {port:expectedPort,path:'/api/attempt-artifacts/42'}]);
    input.write('+');await new Promise(r=>setImmediate(r));
    click('Scope Fence');assert.match(frame,/outside scope/);
    click('Arbiter');assert.match(frame,/restrict change/);
    input.write('-');await new Promise(r=>setImmediate(r));assert.match(frame,/L1 & Tamper/);
    click('Projects Overview');assert.match(frame,/Music Restoration/);
  }finally{input.write('q');input.destroy();out.destroy();}
});

test('v5: zoom level of detail and stage detail blocks expose precise gate evidence',()=>{
  assert.equal(map.lodForZoom(1),'overview');
  assert.equal(map.lodForZoom(2),'detail');
  assert.equal(map.lodForZoom(NaN),'overview');

  const blocks=map.buildStageDetailBlocks({workerSession:'w',sha:'a'.repeat(40),
    checks:[{status:'fail',tail:'test failed'}],tamper:{ok:true},
    scope_fence:{ok:false,reason:'outside scope'},
    reviews:[{role:'critic',verdict:'REWORK',findings:[{summary:'fix it'}]},
      {role:'arbiter',verdict:'directed_rework',excerpt:'restrict change'}]});
  assert.deepEqual(blocks.map(block=>block.kind),
    ['worker','l1_local','tamper','scope_fence','l2_critic','arbiter']);
  const byKind=Object.fromEntries(blocks.map(block=>[block.kind,block]));
  assert.match(byKind.l1_local.summary,/fail/i);
  assert.match(byKind.tamper.summary,/pass/i);
  assert.match(byKind.scope_fence.summary,/fail/i);
  assert.match(byKind.l2_critic.summary,/REWORK/);
  assert.match(byKind.arbiter.summary,/directed_rework/);
  const criticDetails=JSON.stringify(byKind.l2_critic.details);
  assert.match(criticDetails,/fix it/);
  assert.doesNotMatch(criticDetails,/restrict change/);

  const missing=map.buildStageDetailBlocks({});
  assert.deepEqual(missing.map(block=>block.kind),
    ['worker','l1_local','tamper','scope_fence','l2_critic','arbiter']);
  assert.deepEqual(missing.map(block=>block.summary),Array(6).fill('unknown'));
});

test('v5: project board cards merge active trees and projects-only snapshots stay grouped',()=>{
  const boardTask={id:'42',channel:'optimization/generator',title:'mapped',state:'ready'};
  const tree={taskId:'42',repoId:'optimization',status:'running'};
  const explorer={projects:[{id:'optimization',lanes:{ready:[boardTask]}}]};
  const cards=map.buildProjectBoardCards(explorer,[tree]);
  const card=cards.find(project=>project.id==='optimization');
  assert.ok(card);
  assert.equal(card.id,'optimization');
  assert.equal(card.tasks.length,1);
  assert.equal(card.tasks[0].id,'42');
  assert.deepEqual(card.tasks[0].board,boardTask);
  assert.deepEqual(card.tasks[0].tree,tree);
  assert.equal(card.tasks[0].tree.status,'running');

  const overview=map.projectsOverview({snapshot:{boardExplorer:explorer,activeTrees:[tree]}});
  const overviewCard=overview.cards.find(project=>project.id==='optimization');
  assert.ok(overviewCard);
  assert.equal(overviewCard.tasks.length,1);
  assert.equal(overviewCard.tasks[0].id,'42');
  assert.equal(overviewCard.tasks[0].tree.status,'running');
});

test('project board cards keep foreign evidence off canonical rows and map channel-only trees',()=>{
  const boardTask={id:'42',channel:'optimization/generator',title:'mapped',state:'queued'};
  const explorer={projects:[{id:'optimization',lanes:{ready:[boardTask]}}]};
  const foreignTree={taskId:'42',repoId:'darkfactory',status:'running'};
  const foreignCards=map.buildProjectBoardCards(explorer,[foreignTree]);
  const foreignRow=foreignCards.find(project=>project.id==='optimization').tasks[0];
  assert.deepEqual(foreignRow.board,boardTask);
  assert.equal(foreignRow.tree,undefined);

  const channelTree={taskId:'42',channel:'optimization/generator',status:'running'};
  const channelCards=map.buildProjectBoardCards(explorer,[channelTree]);
  assert.deepEqual(channelCards.find(project=>project.id==='optimization').tasks[0].tree,channelTree);

  const ambiguousTree={taskId:'42',status:'running'};
  const knownTree={taskId:'42',repoId:'optimization',status:'running'};
  const preferred=map.buildProjectBoardCards(explorer,[ambiguousTree,knownTree]);
  assert.deepEqual(preferred.find(project=>project.id==='optimization').tasks[0].tree,knownTree);

  const treeOnly={taskId:'43',channel:'optimization/generator',status:'running'};
  const treeOnlyCards=map.buildProjectBoardCards({projects:[]},[treeOnly]);
  const treeOnlyCard=treeOnlyCards.find(project=>project.id==='optimization');
  assert.ok(treeOnlyCard);
  assert.equal(treeOnlyCard.tasks.length,1);
  assert.equal(treeOnlyCard.tasks[0].repoId,'optimization');
  assert.deepEqual(treeOnlyCard.tasks[0].tree,treeOnly);
});

test('projectsOverview keeps foreign slot and usage off canonical task and uses Board lane counters',()=>{
  const boardTask={id:'42',channel:'optimization/generator',title:'mapped',state:'queued'};
  const explorer={projects:[{id:'optimization',lanes:{ready:[boardTask]}}]};
  const usage={projects:[{id:'darkfactory',total:{tokens:5,usd:1},tasks:[{id:'42'}]}],total:{tokens:5,usd:1}};
  const model=map.projectsOverview({
    snapshot:{
      boardExplorer:explorer,
      slots:[{taskId:'42',repoId:'darkfactory',attemptId:'b1',phase:'working'}],
    },
    usage,
  });
  const optimization=model.cards.find(project=>project.id==='optimization');
  const darkfactory=model.cards.find(project=>project.id==='darkfactory');
  const row=optimization.tasks.find(task=>task.id==='42');
  assert.ok(row);
  assert.equal(row.repoId,'optimization');
  assert.equal(row.slot,undefined);
  assert.equal(row.usage,undefined);
  assert.equal(optimization.ready,1);
  assert.equal(darkfactory.live,1);
  assert.deepEqual(darkfactory.total,{tokens:5,usd:1});
});

test('monitor samples monthly FinOps totals and derives EUR/hour between polls', async t => {
  const stateHome = await mkdtemp(join(tmpdir(), 'df-finops-'));
  t.after(() => rm(stateHome, {recursive:true, force:true}));
  const sample = createMonitor({stateHome, stateDirs:[]});
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const cases = [
    // Shape returned by the Control Room FinOps provider.
    [{ok:true, totals:{spentMonthCostEur:12.5, estimatedMonthCostEur:12.5}, estimatedMonthCostEur:12.5}, 12.5, null],
    [{totals:{spentMonthCostEur:13.5}, estimatedMonthCostEur:99}, 13.5, 2],
    [{estimatedMonthCostEur:14, spentMonthCostEur:99}, 14, 1],
    [{spentMonthCostEur:15}, 15, 2],
    [{totals:{spentMonthCostEur:0}, estimatedMonthCostEur:99}, 0, null],
    [null, null, null],
  ];
  for (const [finops, spend, burn] of cases) {
    const {history} = await sample({finops});
    assert.equal(history.at(-1).cloudEur, spend);
    assert.equal(history.at(-1).cloudEurPerHour, burn);
    now += 30 * 60 * 1000;
  }
});

test('bounded dynamics history retains missing observations and samples token rates over elapsed time',()=>{
  let h=[]; for(let i=0;i<125;i++) h=appendSample(h,{at:i*60000,tokens:i*7,cloudEur:null});
  assert.equal(h.length,120);assert.equal(h.at(-1).tokensPerMinute,7);assert.equal(h.at(-1).cloudEur,null);
  assert.equal(appendSample(h,h.at(-1)).length,120);assert.equal(sparkline([null,0,4]),'·▁█');
});

test('monitor exposes provider task/project indexes and every fleet host without replacing local usage', async () => {
  const sample = createMonitor({ stateHome: null, stateDirs: [] });
  const taskUsage = { '42': { repoId: 'repo', attempts: 1, tokens: 5, usd: null } };
  const projectUsage = { repo: { all: { tasks: 1, tokens: 5, usd: null } } };
  const fleetTelemetry = { hosts: [{ host: 'build-a', memPct: 25 }, { host: 'build-b', memPct: 75 }],
    anomalies: [], summary: { hostCount: 2 } };
  const data = await sample({ telemetry: { taskUsage, projectUsage, attempts: [
    { taskId: '42', repoId: 'repo', tokens: { worker: { input: 5 } } }] }, fleetTelemetry });
  assert.deepEqual(data.taskUsage, taskUsage);
  assert.deepEqual(data.projectUsage, projectUsage);
  assert.deepEqual(data.fleetTelemetry, fleetTelemetry);
  assert.deepEqual(data.usage.total, { tokens: 5, usd: null });
});

test('monitor history is private, atomically replaced, bounded and reloadable across restarts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'df-history-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const historyPath = join(dir, 'history.json');
  const options = { stateHome: null, stateDirs: [], historyPath };
  await writeFile(historyPath, '{interrupted', { mode: 0o600 });
  const old = await stat(historyPath);
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const first = await createMonitor(options)({ finops: { spentMonthCostEur: 2 } });
  assert.equal(first.history.length, 1);
  const saved = await stat(historyPath);
  assert.notEqual(saved.ino, old.ino);
  assert.equal(saved.mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(historyPath, 'utf8')), first.history);
  const seed = Array.from({ length: 124 }, (_, at) => ({ ...first.history[0], at: at * 1000 }));
  await writeFile(historyPath, JSON.stringify(seed));
  now = 123000 + 3600000;
  const second = await createMonitor(options)({ finops: { spentMonthCostEur: 3 } });
  assert.equal(second.history.length, 120);
  assert.equal(second.history[0].at, 5000);
  assert.equal(second.history.at(-1).cloudEurPerHour, 1);
  assert.equal(second.history.at(-1).tokensPerMinute, null);
  assert.deepEqual(JSON.parse(await readFile(historyPath, 'utf8')), second.history);
});

test('monitor refuses a symlink history destination without modifying its target', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'df-history-link-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, 'unrelated'), historyPath = join(dir, 'history.json');
  await writeFile(target, 'private');
  await symlink(target, historyPath);
  await assert.rejects(createMonitor({ stateHome: null, stateDirs: [], historyPath })(),
    { code: 'unsafe_history_path' });
  assert.equal(await readFile(target, 'utf8'), 'private');
});
