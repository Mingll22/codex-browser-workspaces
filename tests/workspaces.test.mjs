import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,mkdir,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Workspaces} from '../dist/adapter/src/workspaces.js';
import {LEASE_MS,UNKNOWN_LEASE_MS} from '../dist/adapter/src/leases.js';
import {controllerProcess} from '../dist/adapter/src/controller-process.js';
import {OperationError,operations} from '../dist/adapter/src/operation.js';
import {UpstreamExecutionError} from '../dist/adapter/src/upstream.js';
import {Journal} from '../dist/adapter/src/journal.js';

// The rows describe actual Chrome group membership, including foreign tabs.
class FakeBridge {
 generation='g1';extensionVersion='0.4.0';pageModelVersion=2;rows=new Map();groups=new Map();tabs=new Map();
 next=0;nextGroup=100;nextMembership=0;opens=0;requests=[];activeTabId;
 group(root,title=''){
  let group=this.groups.get(root);
  if(!group){group={id:++this.nextGroup,title};this.groups.set(root,group);}
  return group;
 }
 create(root,options={}){
  const tabId=++this.next,external=options.source==='external',group=root?this.group(root):undefined;
  const page={tabId,targetId:'t'+tabId,groupId:group?.id??-1,windowId:1,url:'about:blank',title:'Tab '+tabId,active:false,
   slot:null,retained:false,membershipId:'m'+(++this.nextMembership),source:external?'external':'managed',protected:external,
   canClose:!external,reusable:!external,...options};
  this.tabs.set(tabId,page);
  if(root){const rows=this.rows.get(root)??[];rows.push(page);this.rows.set(root,rows);}
  return page;
 }
 leave(root,page,{close=false}={}){
  this.rows.set(root,(this.rows.get(root)??[]).filter(row=>row!==page));
  if(!this.rows.get(root).length)this.groups.delete(root);
  page.groupId=-1;if(close)this.tabs.delete(page.tabId);
 }
 join(root,page){
  for(const [other,rows] of this.rows)if(rows.includes(page))this.leave(other,page);
  page.groupId=this.group(root).id;page.membershipId='m'+(++this.nextMembership);
  page.source='external';page.protected=true;page.canClose=false;page.reusable=false;page.slot=null;
  const rows=this.rows.get(root)??[];rows.push(page);this.rows.set(root,rows);
 }
 async request(method,a={}){
  this.requests.push({method,args:structuredClone(a)});
  const pages=this.rows.get(a.threadId)??[];
  if(method==='ping')return {generation:this.generation};
  if(method==='get_active_tab')return {generation:this.generation,page:this.activeTabId?structuredClone(this.tabs.get(this.activeTabId)):null};
  if(method==='title'){const group=this.groups.get(a.threadId);if(group)group.title=a.title;return {};}
  if(method==='finish_capture')return {generation:this.generation};
  if(method==='list')return {generation:this.generation,pages:pages.map((page,i)=>({...structuredClone(page),position:i+1})),
   workspace:{status:pages.length?'READY':this.groups.has(a.threadId)?'GROUP_PRESENT':'EMPTY',groupId:this.groups.get(a.threadId)?.id??null,restored:this.groups.get(a.threadId)?.restored},runtime:{extension:this.extensionVersion}};
  if(method==='open'){
   await new Promise(resolve=>setImmediate(resolve));
   const old=pages.find(page=>page.slot===a.slot&&page.reusable);
   if(old){if(a.allowedTargetIds&&!a.allowedTargetIds.includes(old.targetId))throw new Error('PAGE_LEASE_BUSY');return {generation:this.generation,page:structuredClone(old),reused:true};}
   if(pages.length>=a.maxTabs)throw new Error('TAB_LIMIT_REACHED');
   const createdGroup=!this.groups.has(a.threadId);this.group(a.threadId,a.title).title=a.title;
   const page=this.create(a.threadId,{slot:a.slot});this.opens++;
   return {generation:this.generation,page:structuredClone(page),reused:false,createdGroup};
  }
  if(method==='move_tab_to_workspace'){
   const page=this.tabs.get(a.tabId);if(!page||page.targetId!==a.targetId)throw new Error('PAGE_TARGET_CHANGED');
   for(const [root,rows] of this.rows)if(root!==a.threadId&&rows.includes(page))throw new Error('PAGE_IN_ANOTHER_WORKSPACE');
   const reused=pages.includes(page);if(!reused)this.join(a.threadId,page);
   this.groups.get(a.threadId).title=a.title;this.activeTabId=page.tabId;page.active=true;
   return {generation:this.generation,page:structuredClone(page),reused};
  }
  const page=pages.find(page=>page.tabId===a.tabId&&page.targetId===a.targetId&&page.groupId===this.groups.get(a.threadId)?.id);
  if(!page)throw new Error('PAGE_NOT_OWNED');
  if(a.membershipId&&a.membershipId!==page.membershipId)throw new Error('PAGE_REFERENCE_EXPIRED');
  if(method==='ungroup'){assert.equal(a.generation,this.generation);assert.equal(page.canClose,false);assert.equal(page.retained,false);this.leave(a.threadId,page);}
  if(method==='close_idle'){
   assert.equal(a.generation,this.generation);
   if(page.active||page.retained||!page.reusable||page.url!==a.url)return {closed:false};
   this.leave(a.threadId,page,{close:true});
   return {closed:true};
  }
  if(method==='close'){if(!page.canClose)throw new Error('PAGE_CLOSE_PROTECTED');this.leave(a.threadId,page,{close:true});}
  if(method==='retain')page.retained=a.retained;
  if(method==='prepare_capture')return {generation:this.generation,token:'capture-'+a.threadId};
  return {generation:this.generation,page:structuredClone(page)};
 }
}
const unwrap=result=>JSON.parse(result.content[0].text);
const liveOwner=()=>controllerProcess(process.pid);
const exitedOwner=()=>({...liveOwner(),startTime:'0'});
const deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};};
async function setup(t,{ttl=null,grace=30000,maxTabs=2,families={},title=root=>'[Project]'+root}={}){
 const dir=await mkdtemp(join(tmpdir(),'cbw-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const clock={value:Date.now(),now(){return this.value;},advance(ms){this.value+=ms;}};
 const bridge=new FakeBridge();
 const upstream={epoch:'e1',calls:[],async mapping(ids){return new Map(ids.map(id=>[id,Number(id.slice(1))]));},async call(name,args,scope){
  this.calls.push({name,args:structuredClone(args),scope:[...scope]});
  if(name==='navigate_page'){const page=bridge.tabs.get(args.pageId);if(page)page.url=args.url;}
  return {content:[{type:'text',text:name==='take_snapshot'?'uid=1_2 button "Save"':'ok'}]};
 }};
 const threads={resolveRoot:caller=>families[caller]??caller,displayTitle:title},stateFile=join(dir,'state.json');
 const make=()=>new Workspaces(bridge,upstream,stateFile,maxTabs,ttl,undefined,grace,threads,()=>clock.now());
 const ws=make();await ws.load();return {ws,bridge,upstream,stateFile,clock,make};
}

async function unknownRecovery(t){
 const fixture=await setup(t),{ws,upstream,stateFile}=fixture;
 const page=unwrap(await ws.call('original','root','open_page',{url:'about:blank'}));
 upstream.call=async()=>{throw new OperationError('UPSTREAM_TIMEOUT_OUTCOME_UNKNOWN',{outcome:'UNKNOWN'});};
 await assert.rejects(ws.call('original','root','evaluate_script',{pageId:page.pageId,function:'()=>true'}),/OUTCOME_UNKNOWN/);
 const lease=ws.leases.snapshot()['g1/t1'],journalPath=stateFile+'.events';
 await writeFile(journalPath,JSON.stringify([
  {at:lease.lastUsed-1,event:'request_started',requestId:'request',thread:'root',tool:'evaluate_script'},
  {at:lease.lastUsed+25000,event:'request_failed',requestId:'request',thread:'root',tool:'evaluate_script',outcome:'UNKNOWN'}
 ]));
 const journal=new Journal(journalPath);await journal.load();
 const plan={root:'root',pageId:page.pageId,requestId:'request',tool:'evaluate_script',lastUsed:lease.lastUsed,closePage:true,upstreamPid:123};
 return {...fixture,journal,plan,lease};
}

test('admin reconciliation holds UNKNOWN until original queue proof, closes and releases only the exact target',async t=>{
 const {ws,bridge,upstream,journal,plan,lease}=await unknownRecovery(t),gate=deferred();
 const unrelated=ws.leases.begin('g1/unrelated','other',1);ws.leases.finish(unrelated,true);
 upstream.drainExecution=async(target,pid)=>{assert.equal(target,'t1');assert.equal(pid,123);await gate.promise;return {epoch:'e1',upstreamPageId:1,terminalEvidence:'same_original_process_page_snapshot_completed',readPages:async()=>({content:[],structuredContent:{pages:[]}})};};
 const recovery=ws.reconcileExecution(plan,journal);await new Promise(done=>setImmediate(done));
 assert.equal(lease.unknown,true);assert.equal(bridge.tabs.size,1);assert.throws(()=>ws.leases.release('g1/t1','root',1),/PAGE_EXECUTION_UNKNOWN/);
 gate.resolve();const result=await recovery;
 assert.equal(result.originalOutcome,'UNKNOWN');assert.equal(result.execution,'TERMINATED');assert.equal(result.closed,true);assert.equal(result.released,true);
 assert.equal(bridge.tabs.size,0);assert.equal(lease.unknown,false);assert.equal(lease.expiresAt,0);assert.equal(ws.leases.snapshot()['g1/unrelated'].unknown,true);
 assert.equal(ws.controllers.attached('root'),true);assert.equal(ws.controllers.count,1);
 assert.equal(journal.recent('root').at(-1).event,'execution_reconciled');
});

test('failed proof, changed membership and wrong request cannot clear UNKNOWN or close a page',async t=>{
 for(const mode of ['proof','membership','request']){
  const {ws,bridge,upstream,journal,plan,lease}=await unknownRecovery(t);
  upstream.drainExecution=async()=>{if(mode==='proof')throw Error('EXECUTION_RECONCILE_UNPROVEN');bridge.rows.get('root')[0].membershipId='changed';return {};};
  if(mode==='request')plan.requestId='other';
  await assert.rejects(ws.reconcileExecution(plan,journal));assert.equal(lease.unknown,true);assert.equal(bridge.tabs.size,1);
 }
});

test('uncertain close after terminal proof creates a new UNKNOWN and does not release',async t=>{
 const {ws,bridge,upstream,journal,plan,lease}=await unknownRecovery(t);
 upstream.drainExecution=async()=>({epoch:'e1'});
 const request=bridge.request.bind(bridge);bridge.request=async(method,args)=>{if(method==='close')throw new OperationError('BRIDGE_TIMEOUT_OUTCOME_UNKNOWN',{outcome:'UNKNOWN'});return request(method,args);};
 await assert.rejects(ws.reconcileExecution(plan,journal),/BRIDGE_TIMEOUT/);assert.equal(lease.unknown,true);assert.equal(bridge.tabs.size,1);
});

test('admin close preserves external-page protection before any drain',async t=>{
 const {ws,bridge,upstream,journal,plan,lease}=await unknownRecovery(t);bridge.rows.get('root')[0].canClose=false;
 upstream.drainExecution=async()=>assert.fail('protected page must not be drained for close');
 await assert.rejects(ws.reconcileExecution(plan,journal),/PAGE_CLOSE_PROTECTED/);assert.equal(lease.unknown,true);
});

test('lazy workspace creation, atomic slot reuse, same-URL preservation and hard cap',async t=>{
 const {ws,bridge,upstream}=await setup(t);
 assert.deepEqual(unwrap(await ws.call('c','a','list_pages',{})).pages,[]);assert.equal(bridge.groups.size,0);
 const results=await Promise.all(Array.from({length:20},()=>ws.call('c','a','open_page',{url:'https://example.org/'})));
 assert.equal(new Set(results.map(result=>unwrap(result).pageId)).size,1);assert.equal(bridge.opens,1);
 assert.equal(upstream.calls.filter(call=>call.name==='navigate_page').length,1);
 await ws.call('c','a','open_page',{url:'https://example.org/edit',slot:'edit'});
 await assert.rejects(ws.call('c','a','open_page',{url:'https://example.org/third',slot:'third'}),/TAB_LIMIT_REACHED/);
 assert.equal(bridge.groups.size,1);assert.equal(bridge.rows.get('a').length,2);
});

test('an extension without the required page model is refused before any browser request',async t=>{
 const {ws,bridge}=await setup(t);bridge.pageModelVersion=undefined;bridge.extensionVersion='0.3.1';
 await assert.rejects(ws.call('c','a','list_pages',{}),/EXTENSION_UPGRADE_REQUIRED/);assert.equal(bridge.requests.length,0);
});

test('a new slot name reuses the exact URL without navigating or allocating a tab',async t=>{
 const {ws,bridge,upstream}=await setup(t,{maxTabs:4});
 const open=async args=>unwrap(await ws.call('c','a','open_page',args));
 const url='https://example.org/replay?run=1#draft';
 const first=await open({url,slot:'replay'});
 await open({url:'https://example.org/home'});
 const before=upstream.calls.length;
 for(const args of [{url,slot:'today-replay'},{url}]){
   assert.deepEqual(await open(args),{...first,reused:true,reason:'exact_url'});
 }
 assert.equal(bridge.opens,2);
 assert.equal(upstream.calls.length,before);
 const copy=await open({url,slot:'comparison',separate:true});
 assert.notEqual(copy.pageId,first.pageId);
 assert.equal(copy.reused,false);
 assert.deepEqual(await open({url,slot:'comparison'}),{...copy,reused:true,reason:'exact_url'});
 const otherRun=await open({url:'https://example.org/replay?run=2#draft',slot:'other-run'});
 assert.equal(otherRun.reused,false);
 assert.equal(bridge.opens,4);
});

test('same-URL reuse respects leases and excludes external pages',async t=>{
 const {ws,bridge}=await setup(t,{families:{a:'root',b:'root'}});
 const url='https://example.org/';
 const external=bridge.create('root',{url,source:'external'});
 const first=unwrap(await ws.call('ca','a','open_page',{url,slot:'reference'}));
 assert.equal(first.reused,false);
 await assert.rejects(ws.call('cb','b','open_page',{url,slot:'new-name'}),/PAGE_LEASE_BUSY/);
 assert.equal(bridge.opens,1);
 assert.equal(bridge.tabs.get(external.tabId).url,url);
});

test('a same-URL candidate that navigates after discovery is preserved',async t=>{
 const {ws,bridge,upstream}=await setup(t);
 const url='https://example.org/';
 const page=bridge.create('a',{url,slot:'old'});
 const request=bridge.request.bind(bridge);
 bridge.request=async (method,args)=>{
   if(method==='check')page.url='https://example.org/other';
   return request(method,args);
 };
 await assert.rejects(ws.call('c','a','open_page',{url,slot:'new-name'}),/PAGE_URL_CHANGED/);
 assert.equal(page.url,'https://example.org/other');
 assert.equal(bridge.opens,0);
 assert.equal(upstream.calls.length,0);
});

test('siblings share the root group and title; another root cannot operate its pages',async t=>{
 const {ws,bridge,upstream}=await setup(t,{families:{child:'root',sibling:'root'},title:root=>'[Project]Title of '+root});
 const page=unwrap(await ws.call('child-connection','child','open_page',{url:'about:blank'}));
 assert.equal(bridge.groups.get('root').title,'[Project]Title of root');assert.equal(bridge.groups.has('child'),false);
 assert.deepEqual(unwrap(await ws.call('sibling-connection','sibling','list_pages',{})).pages,[]);
 await assert.rejects(ws.call('sibling-connection','sibling','open_page',{url:'about:blank'}),/PAGE_LEASE_BUSY/);assert.equal(bridge.opens,1);
 const calls=upstream.calls.length;
 for(const name of ['close_page','evaluate_script','take_screenshot','fill_form'])await assert.rejects(ws.call('foreign','other',name,{pageId:page.pageId}),/PAGE_NOT_OWNED/);
 assert.equal(upstream.calls.length,calls);
 await assert.rejects(ws.call('duplicate','child','list_pages',{}),/THREAD_ALREADY_ATTACHED/);
});

test('list does not renew a lease; page operations renew it up to the exact five-minute boundary',async t=>{
 const {ws,clock}=await setup(t,{families:{a:'root',b:'root'}});
 const page=unwrap(await ws.call('ca','a','open_page',{url:'about:blank'}));
 const initial=unwrap(await ws.call('ca','a','list_pages',{})).pages[0].lease.expiresAt;
 clock.advance(LEASE_MS-1);
 assert.equal(unwrap(await ws.call('ca','a','list_pages',{})).pages[0].lease.expiresAt,initial);
 assert.deepEqual(unwrap(await ws.call('cb','b','list_pages',{})).pages,[]);
 await ws.call('ca','a','take_snapshot',{pageId:page.pageId});
 const renewed=unwrap(await ws.call('ca','a','list_pages',{})).pages[0].lease.expiresAt;assert.equal(renewed,clock.now()+LEASE_MS);
 clock.advance(1);assert.deepEqual(unwrap(await ws.call('cb','b','list_pages',{})).pages,[]);
 clock.advance(LEASE_MS-2);assert.deepEqual(unwrap(await ws.call('cb','b','list_pages',{})).pages,[]);
 clock.advance(1);const available=unwrap(await ws.call('cb','b','list_pages',{})).pages[0];assert.equal(available.lease.status,'AVAILABLE');assert.notEqual(available.pageId,page.pageId);
 await assert.rejects(ws.call('ca','a','take_snapshot',{pageId:page.pageId}),/PAGE_LEASE_EXPIRED/);
});

test('simultaneous siblings can claim an available page only once',async t=>{
 const {ws,clock,upstream}=await setup(t,{families:{a:'root',b:'root',c:'root'}});
 await ws.call('ca','a','open_page',{url:'about:blank'});clock.advance(LEASE_MS);
 const b=unwrap(await ws.call('cb','b','list_pages',{})).pages[0],c=unwrap(await ws.call('cc','c','list_pages',{})).pages[0];assert.equal(b.pageId,c.pageId);
 const before=upstream.calls.length;
 const results=await Promise.allSettled([ws.call('cb','b','evaluate_script',{pageId:b.pageId,function:'()=>1'}),ws.call('cc','c','evaluate_script',{pageId:c.pageId,function:'()=>2'})]);
 assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
 assert.match(results.find(result=>result.status==='rejected').reason.message,/PAGE_LEASE_BUSY/);assert.equal(upstream.calls.length-before,1);
});

test('positions keep actual group gaps; a position number cannot authorize an operation',async t=>{
 const {ws,bridge}=await setup(t,{families:{a:'root',b:'root'},maxTabs:3});
 const first=unwrap(await ws.call('ca','a','open_page',{url:'about:blank',slot:'one'}));
 await ws.call('cb','b','open_page',{url:'about:blank',slot:'two'});await ws.call('ca','a','open_page',{url:'about:blank',slot:'three'});
 const pages=unwrap(await ws.call('ca','a','list_pages',{})).pages;
 assert.deepEqual(pages.map(page=>page.position),[1,3]);assert.deepEqual(pages.map(page=>page.title),['Tab 1','Tab 3']);
 assert.equal(pages[0].pageId,first.pageId);assert.equal(pages[0].active,false);
 const before=bridge.requests.filter(request=>request.method==='close').length;
 await assert.rejects(ws.call('ca','a','close_page',{pageId:'2'}),/PAGE_NOT_OWNED/);
 assert.equal(bridge.requests.filter(request=>request.method==='close').length,before);
});

test('release enables a fresh lease; old lease handles and element UIDs cannot cross the handover',async t=>{
 const {ws,upstream}=await setup(t,{families:{a:'root',b:'root'}});
 const first=unwrap(await ws.call('ca','a','open_page',{url:'about:blank'}));
 const snapshot=await ws.call('ca','a','take_snapshot',{pageId:first.pageId}),oldUid=snapshot.content[0].text.match(/uid=(\S+)/)[1];
 await ws.call('ca','a','release_page',{pageId:first.pageId});
 const second=unwrap(await ws.call('cb','b','list_pages',{})).pages[0];assert.notEqual(second.pageId,first.pageId);
 await ws.call('cb','b','take_snapshot',{pageId:second.pageId});const before=upstream.calls.length;
 await assert.rejects(ws.call('cb','b','click',{pageId:second.pageId,uid:oldUid}),/PAGE_NOT_OWNED/);
 await assert.rejects(ws.call('cb','b','take_snapshot',{pageId:first.pageId}),/PAGE_LEASE_EXPIRED/);assert.equal(upstream.calls.length,before);
});

test('manual removal and re-entry of the same target revokes its old membership handle',async t=>{
 const {ws,bridge,upstream}=await setup(t);
 const first=unwrap(await ws.call('c','a','open_page',{url:'about:blank'})),tab=bridge.rows.get('a')[0];
 bridge.leave('a',tab);bridge.join('a',tab);
 const second=unwrap(await ws.call('c','a','list_pages',{})).pages[0];assert.notEqual(second.pageId,first.pageId);assert.equal(second.canClose,false);
 const before=upstream.calls.length;await assert.rejects(ws.call('c','a','take_snapshot',{pageId:first.pageId}),/PAGE_NOT_OWNED|PAGE_REFERENCE_EXPIRED/);assert.equal(upstream.calls.length,before);
});

test('in-flight execution stays exclusive past expiry while a different page can progress',async t=>{
 const {ws,clock,upstream}=await setup(t,{families:{a:'root',b:'root'}});
 const page=unwrap(await ws.call('ca','a','open_page',{url:'about:blank'}));
 const gate=deferred(),started=deferred(),original=upstream.call.bind(upstream);
 upstream.call=async(name,args,scope)=>{if(name==='evaluate_script'&&args.pageId===1){started.resolve();await gate.promise;}return original(name,args,scope);};
 const pending=ws.call('ca','a','evaluate_script',{pageId:page.pageId,function:'()=>true'});await started.promise;clock.advance(LEASE_MS*2);
 assert.deepEqual(unwrap(await ws.call('cb','b','list_pages',{})).pages,[]);
 await assert.rejects(ws.call('cb','b','take_snapshot',{pageId:page.pageId}),/PAGE_LEASE_BUSY/);
 const other=unwrap(await ws.call('cc','other','open_page',{url:'about:blank'}));await ws.call('cc','other','take_snapshot',{pageId:other.pageId});
 gate.resolve();await pending;assert.equal(unwrap(await ws.call('cb','b','list_pages',{})).pages[0].lease.status,'AVAILABLE');
});

test('unknown upstream outcomes survive timeout and broker reload without releasing a sibling lease',async t=>{
 const {ws,clock,upstream,make}=await setup(t,{families:{a:'root',b:'root'}});
 const page=unwrap(await ws.call('ca','a','open_page',{url:'about:blank'}));
 upstream.call=async()=>{throw new OperationError('UPSTREAM_TIMEOUT_OUTCOME_UNKNOWN',{outcome:'UNKNOWN'});};
 await assert.rejects(ws.call('ca','a','evaluate_script',{pageId:page.pageId,function:'()=>true'}),/UPSTREAM_TIMEOUT_OUTCOME_UNKNOWN/);clock.advance(LEASE_MS*10);
 assert.equal(unwrap(await ws.call('ca','a','list_pages',{})).pages[0].lease.status,'UNKNOWN');assert.deepEqual(unwrap(await ws.call('cb','b','list_pages',{})).pages,[]);
 await assert.rejects(ws.call('ca','a','release_page',{pageId:page.pageId}),/PAGE_EXECUTION_UNKNOWN/);
 const restored=make();await restored.load();assert.deepEqual(unwrap(await restored.call('new-b','b','list_pages',{})).pages,[]);
 await assert.rejects(restored.call('new-a','a','take_snapshot',{pageId:page.pageId}),/PAGE_EXECUTION_UNKNOWN/);
});

async function timedOutPage(t) {
 const fixture=await setup(t,{families:{a:'root',b:'root'}});
 const {ws,upstream,stateFile}=fixture;
 const {pageId}=unwrap(await ws.call('ca','a','open_page',{url:'about:blank'}));
 const originalCall=upstream.call;
 const execution={targetId:'t1',pageId:1,epoch:upstream.epoch};
 const failure=new UpstreamExecutionError('UPSTREAM_TIMEOUT_OUTCOME_UNKNOWN',execution,{outcome:'UNKNOWN'});
 upstream.call=async()=>{throw failure;};
 const op={id:'original-request',deadline:Date.now()+60000,signal:new AbortController().signal};
 await assert.rejects(operations.run(op,()=>ws.call('ca','a','evaluate_script',{pageId,function:'()=>true'})),
   error=>error===failure&&error.details.outcome==='UNKNOWN');
 upstream.call=originalCall;
 const journal=new Journal(stateFile+'.events');
 await journal.load();
 return {...fixture,pageId,execution,journal};
}

test('the first minute check clears protection after the original page queue drains',async t=>{
 const {ws,bridge,clock,upstream,stateFile,execution,pageId,journal}=await timedOutPage(t);
 const gate=deferred(),started=deferred();
 upstream.checkPageExecution=async receipt=>{assert.deepEqual(receipt,execution);started.resolve();return gate.promise;};
 const list=async()=>unwrap(await ws.call('ca','a','list_pages',{})).pages[0].lease;
 const due=clock.now()+UNKNOWN_LEASE_MS;
 assert.deepEqual(await list(),{status:'UNKNOWN',expiresAt:due});
 const stored=JSON.parse(await readFile(stateFile,'utf8')).leases['g1/t1'].unknownCheck;
 assert.equal(stored.receipt.requestId,'original-request');
 assert.deepEqual(stored.receipt.upstream,execution);
 clock.advance(UNKNOWN_LEASE_MS-1);
 assert.equal(await ws.checkUnknownExecutions(journal,clock.now()),false);
 clock.advance(1);
 const checking=ws.checkUnknownExecutions(journal,clock.now());
 await started.promise;
 await assert.rejects(ws.call('ca','a','release_page',{pageId}),/PAGE_EXECUTION_UNKNOWN/);
 assert.equal(bridge.tabs.size,1);
 gate.resolve(true);
 assert.equal(await checking,true);
 assert.equal((await list()).status,'OWNED');
 assert.equal(upstream.calls.filter(call=>call.name==='evaluate_script').length,0);
 assert.equal(journal.recent('a').at(-1).event,'execution_reconciled');
 assert.equal(journal.recent('a').at(-1).outcome,'UNKNOWN');
 await ws.call('ca','a','release_page',{pageId});
 await journal.flush();
});

test('three unknown checks release protection and preserve the original uncertainty across broker restarts',async t=>{
 const {ws,clock,upstream,make,bridge,journal,execution,pageId}=await timedOutPage(t);
 let checks=0;
 upstream.checkPageExecution=async receipt=>{assert.deepEqual(receipt,execution);checks++;return false;};
 clock.advance(UNKNOWN_LEASE_MS);
 assert.equal(await ws.checkUnknownExecutions(journal,clock.now()),true);
 const pending=ws.leases.snapshot()['g1/t1'].unknownCheck;
 const restored=make();
 await restored.load();
 assert.deepEqual(restored.leases.snapshot()['g1/t1'].unknownCheck,pending);
 assert.equal(await restored.checkUnknownExecutions(journal,clock.now()),false);
 clock.advance(UNKNOWN_LEASE_MS);
 assert.equal(await restored.checkUnknownExecutions(journal,clock.now()),true);
 const read=async()=>unwrap(await restored.call('new-a','a','list_pages',{})).pages[0].lease;
 assert.deepEqual(await read(),{status:'UNKNOWN',expiresAt:clock.now()+UNKNOWN_LEASE_MS});
 await assert.rejects(restored.call('new-a','a','release_page',{pageId}),/PAGE_EXECUTION_UNKNOWN/);
 clock.advance(UNKNOWN_LEASE_MS);
 assert.equal(await restored.checkUnknownExecutions(journal,clock.now()),true);
 assert.equal(checks,3);
 assert.equal(await restored.checkUnknownExecutions(journal,clock.now()),false);
 assert.equal((await read()).status,'OWNED');
 assert.equal(bridge.tabs.size,1);
 assert.deepEqual(journal.recent('a').map(row=>[row.event,row.outcome]),[
   ['execution_check_unknown','UNKNOWN'],['execution_check_unknown','UNKNOWN'],['execution_protection_expired','UNKNOWN'],
 ]);
 await restored.call('new-a','a','release_page',{pageId});
 await journal.flush();
});

test('automatic proof cannot clear protection for a moved page',async t=>{
 const {ws,clock,upstream,bridge,journal}=await timedOutPage(t);
 upstream.checkPageExecution=async()=>{
   bridge.join('other',bridge.tabs.get(1));
   return true;
 };
 clock.advance(UNKNOWN_LEASE_MS);
 assert.equal(await ws.checkUnknownExecutions(journal,clock.now()),true);
 assert.equal(ws.leases.snapshot()['g1/t1'].unknown,true);
 assert.equal(journal.recent('a').at(-1).event,'execution_check_unknown');
 assert.equal(bridge.tabs.size,1);
 await journal.flush();
});

test('target execution remains occupied after manual movement to another family and a new membership',async t=>{
 const {ws,bridge,clock,upstream}=await setup(t,{families:{a:'root-a',observer:'root-a',b:'root-b'}});
 const first=unwrap(await ws.call('ca','a','open_page',{url:'about:blank'})),tab=bridge.rows.get('root-a')[0];
 const gate=deferred(),started=deferred(),original=upstream.call.bind(upstream);
 upstream.call=async(name,args,scope)=>{started.resolve();await gate.promise;return original(name,args,scope);};
 const pending=ws.call('ca','a','evaluate_script',{pageId:first.pageId,function:'()=>true'}),rejected=assert.rejects(pending,/PAGE_NOT_OWNED|PAGE_REFERENCE_EXPIRED/);await started.promise;
 bridge.leave('root-a',tab);bridge.join('root-b',tab);bridge.activeTabId=tab.tabId;clock.advance(LEASE_MS*2);
 assert.deepEqual(unwrap(await ws.call('observe','observer','list_pages',{})).pages,[]);
 assert.deepEqual(unwrap(await ws.call('cb','b','list_pages',{})).pages,[]);
 const candidate=unwrap(await ws.call('cb','b','get_active_tab',{})).page,before=bridge.requests.filter(request=>request.method==='move_tab_to_workspace').length;
 await assert.rejects(ws.call('cb','b','move_tab_to_workspace',{pageId:candidate.pageId}),/PAGE_OPERATION_IN_PROGRESS|PAGE_LEASE_BUSY/);
 assert.equal(bridge.requests.filter(request=>request.method==='move_tab_to_workspace').length,before);
 gate.resolve();await rejected;assert.equal(unwrap(await ws.call('cb','b','list_pages',{})).pages[0].lease.status,'AVAILABLE');
});

test('unknown target execution cannot be cleared by moving the tab into a different family',async t=>{
 const {ws,bridge,upstream,clock}=await setup(t,{families:{a:'root-a',observer:'root-a',b:'root-b'}});
 const first=unwrap(await ws.call('ca','a','open_page',{url:'about:blank'})),tab=bridge.rows.get('root-a')[0];
 upstream.call=async()=>{throw new OperationError('UPSTREAM_TIMEOUT_OUTCOME_UNKNOWN',{outcome:'UNKNOWN'});};
 await assert.rejects(ws.call('ca','a','evaluate_script',{pageId:first.pageId,function:'()=>true'}),/UPSTREAM_TIMEOUT_OUTCOME_UNKNOWN/);
 bridge.leave('root-a',tab);bridge.join('root-b',tab);bridge.activeTabId=tab.tabId;clock.advance(LEASE_MS*10);
 await ws.call('observe','observer','list_pages',{});assert.deepEqual(unwrap(await ws.call('cb','b','list_pages',{})).pages,[]);
 const candidate=unwrap(await ws.call('cb','b','get_active_tab',{})).page,before=bridge.requests.filter(request=>request.method==='move_tab_to_workspace').length;
 await assert.rejects(ws.call('cb','b','move_tab_to_workspace',{pageId:candidate.pageId}),/PAGE_EXECUTION_UNKNOWN/);
 assert.equal(bridge.requests.filter(request=>request.method==='move_tab_to_workspace').length,before);
});

test('a failed ownership query preserves the existing handle and lease instead of revoking them',async t=>{
 const {ws,bridge}=await setup(t,{families:{a:'root',b:'root'}});
 const page=unwrap(await ws.call('ca','a','open_page',{url:'about:blank'})),original=bridge.request.bind(bridge);let fail=true;
 bridge.request=async(method,args)=>{if(method==='check'&&fail){fail=false;throw new OperationError('BRIDGE_TIMEOUT_OUTCOME_UNKNOWN',{outcome:'UNKNOWN'});}return original(method,args);};
 await assert.rejects(ws.call('ca','a','take_snapshot',{pageId:page.pageId}),/BRIDGE_TIMEOUT_OUTCOME_UNKNOWN/);
 assert.deepEqual(unwrap(await ws.call('cb','b','list_pages',{})).pages,[]);
 assert.match((await ws.call('ca','a','take_snapshot',{pageId:page.pageId})).content[0].text,/uid=/);
});

test('stale lease moves are rejected before bridge mutation; failed slot reuse keeps an unknown lease',async t=>{
 const {ws,bridge,clock}=await setup(t,{families:{a:'root',b:'root'}});
 const page=unwrap(await ws.call('ca','a','open_page',{url:'about:blank'}));clock.advance(LEASE_MS);
 const before=bridge.requests.filter(request=>request.method==='move_tab_to_workspace').length;
 await assert.rejects(ws.call('ca','a','move_tab_to_workspace',{pageId:page.pageId}),/PAGE_LEASE_EXPIRED/);
 assert.equal(bridge.requests.filter(request=>request.method==='move_tab_to_workspace').length,before);
 const original=bridge.request.bind(bridge);
 bridge.request=async(method,args)=>{if(method==='check')throw new OperationError('BRIDGE_DISCONNECTED',{outcome:'UNKNOWN'});return original(method,args);};
 await assert.rejects(ws.call('ca','a','open_page',{url:'about:blank'}),/BRIDGE_DISCONNECTED/);clock.advance(LEASE_MS*2);
 assert.equal(unwrap(await ws.call('ca','a','list_pages',{})).pages[0].lease.status,'UNKNOWN');assert.deepEqual(unwrap(await ws.call('cb','b','list_pages',{})).pages,[]);
});

test('active-tab discovery grants no authority; explicit move preserves the external tab protection',async t=>{
 const {ws,bridge,upstream,clock}=await setup(t,{ttl:1000});
 const external=bridge.create(undefined,{source:'external',url:'https://external.test/',active:true});bridge.activeTabId=external.tabId;
 const candidate=unwrap(await ws.call('c','a','get_active_tab',{})).page;assert.equal(bridge.groups.size,0);
 await assert.rejects(ws.call('c','a','take_snapshot',{pageId:candidate.pageId}),/PAGE_NOT_OWNED/);
 const moved=unwrap(await ws.call('c','a','move_tab_to_workspace',{pageId:candidate.pageId}));assert.equal(moved.canClose,false);
 const listed=unwrap(await ws.call('c','a','list_pages',{})).pages[0];
 assert.equal(listed.source,'external');assert.equal(listed.canClose,false);assert.equal(listed.reusable,false);assert.equal(listed.active,true);
 const calls=upstream.calls.length;await assert.rejects(ws.call('c','a','close_page',{pageId:moved.pageId}),/PAGE_CLOSE_PROTECTED/);assert.equal(upstream.calls.length,calls);
 await ws.call('c','a','open_page',{url:'about:blank'});assert.equal(bridge.tabs.get(external.tabId).url,'https://external.test/');
 await ws.detach('c');clock.advance(LEASE_MS*2);await ws.collect(clock.now());assert.equal(bridge.tabs.has(external.tabId),true);
});

test('reimport after leaving the family returns a usable lease and revokes the old membership',async t=>{
 const {ws,bridge,upstream}=await setup(t,{families:{a:'root',b:'root'}});
 const first=unwrap(await ws.call('ca','a','open_page',{url:'https://state.test/'})),tab=bridge.rows.get('root')[0];
 bridge.leave('root',tab);bridge.activeTabId=tab.tabId;
 const candidate=unwrap(await ws.call('ca','a','get_active_tab',{})).page;
 const moved=unwrap(await ws.call('ca','a','move_tab_to_workspace',{pageId:candidate.pageId}));
 assert.notEqual(moved.pageId,first.pageId);assert.equal(moved.canClose,false);
 await ws.call('ca','a','evaluate_script',{pageId:moved.pageId,function:'()=>true'});
 assert.equal(upstream.calls.at(-1).name,'evaluate_script');assert.equal(tab.url,'https://state.test/');
 assert.equal(unwrap(await ws.call('ca','a','list_pages',{})).pages[0].pageId,moved.pageId);
 assert.deepEqual(unwrap(await ws.call('cb','b','list_pages',{})).pages,[]);
 await assert.rejects(ws.call('ca','a','evaluate_script',{pageId:first.pageId,function:'()=>true'}),/PAGE_NOT_OWNED/);
 await assert.rejects(ws.call('cb','b','move_tab_to_workspace',{pageId:candidate.pageId}),/PAGE_LEASE_BUSY/);
});

test('released target can enter another family and return with usable fresh handles',async t=>{
 const {ws,bridge}=await setup(t);
 const first=unwrap(await ws.call('ca','a','open_page',{url:'about:blank'})),tab=bridge.rows.get('a')[0];
 await ws.call('ca','a','release_page',{pageId:first.pageId});bridge.leave('a',tab);bridge.activeTabId=tab.tabId;
 const candidate=unwrap(await ws.call('cb','b','get_active_tab',{})).page;
 const second=unwrap(await ws.call('cb','b','move_tab_to_workspace',{pageId:candidate.pageId}));
 await ws.call('cb','b','evaluate_script',{pageId:second.pageId,function:'()=>true'});
 await assert.rejects(ws.call('ca','a','take_snapshot',{pageId:first.pageId}),/PAGE_NOT_OWNED/);
 await ws.call('cb','b','release_page',{pageId:second.pageId});bridge.leave('b',tab);
 const returned=unwrap(await ws.call('ca','a','move_tab_to_workspace',{pageId:candidate.pageId}));
 await ws.call('ca','a','evaluate_script',{pageId:returned.pageId,function:'()=>true'});
 assert.notEqual(returned.pageId,first.pageId);assert.notEqual(returned.pageId,second.pageId);
 await assert.rejects(ws.call('cb','b','take_snapshot',{pageId:second.pageId}),/PAGE_NOT_OWNED/);
});

test('pending reimport keeps the target occupied across membership observation and timeout',async t=>{
 const {ws,bridge,clock}=await setup(t,{families:{a:'root',observer:'root',sibling:'root'}});
 await ws.call('ca','a','open_page',{url:'about:blank'});const tab=bridge.rows.get('root')[0];
 bridge.leave('root',tab);bridge.activeTabId=tab.tabId;
 const candidate=unwrap(await ws.call('ca','a','get_active_tab',{})).page;
 const gate=deferred(),started=deferred(),original=bridge.request.bind(bridge);
 bridge.request=async(method,args)=>{const result=await original(method,args);if(method==='move_tab_to_workspace'){started.resolve();await gate.promise;}return result;};
 const pending=ws.call('ca','a','move_tab_to_workspace',{pageId:candidate.pageId});await started.promise;
 // A sibling list observes the new membership before the initiating move returns.
 assert.deepEqual(unwrap(await ws.call('observe','observer','list_pages',{})).pages,[]);clock.advance(LEASE_MS*2);
 const before=bridge.requests.filter(request=>request.method==='move_tab_to_workspace').length;
 await assert.rejects(ws.call('foreign','foreign','move_tab_to_workspace',{pageId:candidate.pageId}),/PAGE_OPERATION_IN_PROGRESS|PAGE_LEASE_BUSY/);
 assert.equal(bridge.requests.filter(request=>request.method==='move_tab_to_workspace').length,before);
 gate.resolve();const moved=unwrap(await pending);
 assert.deepEqual(unwrap(await ws.call('sibling','sibling','list_pages',{})).pages,[]);
 await ws.call('ca','a','evaluate_script',{pageId:moved.pageId,function:'()=>true'});
});

test('foreign tabs inserted into the group stay protected and are never reused for a matching slot',async t=>{
 const {ws,bridge}=await setup(t,{maxTabs:3});await ws.call('c','a','open_page',{url:'about:blank'});
 const foreign=bridge.create('a',{source:'external',slot:'reference',url:'https://user.test/'});
 const rows=unwrap(await ws.call('c','a','list_pages',{})).pages;
 assert.equal(rows[1].position,2);assert.equal(rows[1].source,'external');assert.equal(rows[1].canClose,false);
 await ws.call('c','a','open_page',{url:'https://new.test/',slot:'reference'});assert.equal(bridge.rows.get('a').length,3);assert.equal(foreign.url,'https://user.test/');
});

test('last-tab closure and manual group removal stay empty on list and background collection',async t=>{
 const {ws,bridge,clock}=await setup(t,{ttl:1000});
 const page=unwrap(await ws.call('c','a','open_page',{url:'about:blank'}));await ws.call('c','a','close_page',{pageId:page.pageId});
 const opens=bridge.opens;assert.equal(bridge.groups.size,0);
 for(let i=0;i<3;i++)assert.equal(unwrap(await ws.call('c','a','list_pages',{})).workspace.status,'EMPTY');
 await ws.detach('c');clock.advance(LEASE_MS*2);await ws.collect(clock.now());assert.equal(bridge.groups.size,0);assert.equal(bridge.opens,opens);
 const fresh=unwrap(await ws.call('resume','a','open_page',{url:'about:blank'}));assert.notEqual(fresh.pageId,page.pageId);
 bridge.leave('a',bridge.rows.get('a')[0]);assert.deepEqual(unwrap(await ws.call('resume','a','list_pages',{})).pages,[]);assert.equal(bridge.groups.size,0);
});

test('child exit cannot collect its root family while the parent is attached or its controller is alive',async t=>{
 const {ws,bridge,clock}=await setup(t,{families:{child:'root'},ttl:1000});
 await ws.call('root-connection','root','list_pages',{},liveOwner());await ws.call('child-connection','child','open_page',{url:'about:blank'},exitedOwner());await ws.detach('child-connection');
 clock.advance(LEASE_MS*2);await ws.collect(clock.now());assert.equal(bridge.rows.get('root').length,1);
 await ws.detach('root-connection');clock.advance(LEASE_MS*2);await ws.collect(clock.now());assert.equal(bridge.rows.get('root').length,1);
});

test('root cleanup waits for exit, grace and leases, then closes disposable pages and ungroups external pages',async t=>{
 const {ws,bridge,clock}=await setup(t,{maxTabs:3});
 const retained=unwrap(await ws.call('c','a','open_page',{url:'about:blank',slot:'retained'},exitedOwner()));
 await ws.call('c','a','set_page_retention',{pageId:retained.pageId,retained:true},exitedOwner());
 await ws.call('c','a','open_page',{url:'about:blank',slot:'disposable'},exitedOwner());const external=bridge.create('a',{source:'external'});
 const listed=unwrap(await ws.call('c','a','list_pages',{},exitedOwner()));
 await ws.call('c','a','take_snapshot',{pageId:listed.pages[2].pageId},exitedOwner());await ws.detach('c');
 await ws.collect(clock.now());clock.advance(29999);await ws.collect(clock.now());assert.equal(bridge.rows.get('a').length,3);
 clock.advance(1);await ws.collect(clock.now());assert.equal(bridge.rows.get('a').length,3);
 clock.advance(LEASE_MS);await ws.collect(clock.now());assert.deepEqual(bridge.rows.get('a').map(page=>page.tabId),[1]);assert.equal(bridge.groups.has('a'),true);
 assert.equal(bridge.tabs.get(external.tabId),external);assert.equal(external.groupId,-1);
});

test('legacy completed cleanup revisits only current-generation groups and preserves explicit retention',async t=>{
 const {ws,bridge,clock,make,stateFile}=await setup(t);
 for(const root of ['current','historical']){
  await ws.call(root,root,'list_pages',{},exitedOwner());await ws.detach(root);
 }
 const external=bridge.create('current',{source:'external'});
 const retained=bridge.create('current',{source:'external',retained:true});
 const historical=bridge.create('historical',{source:'external'});
 const state=JSON.parse(await readFile(stateFile,'utf8'));
 state.workspaces.current.cleanupDone=true;
 state.workspaces.historical.generation='old-session';
 for(const actor of Object.values(state.actors))actor.closedAt=clock.now();
 await writeFile(stateFile,JSON.stringify(state));clock.advance(LEASE_MS);
 const upgraded=make();await upgraded.load();await upgraded.collect(clock.now());
 assert.equal(external.groupId,-1);assert.equal(bridge.tabs.get(external.tabId),external);
 assert.deepEqual(bridge.rows.get('current'),[retained]);assert.deepEqual(bridge.rows.get('historical'),[historical]);
 const persisted=JSON.parse(await readFile(stateFile,'utf8'));
 assert.equal(persisted.workspaces.current.cleanupDone,'protected-released');
 assert.equal(persisted.workspaces.historical.generation,'old-session');
});

test('a newly attached family child during listing cancels automatic ungroup',async t=>{
 const {ws,bridge,clock}=await setup(t,{families:{child:'root'}});
 await ws.call('root','root','list_pages',{},exitedOwner());await ws.detach('root');
 const external=bridge.create('root',{source:'external'});
 await ws.collect(clock.now());clock.advance(LEASE_MS);
 const listed=deferred(),finish=deferred(),request=bridge.request.bind(bridge);
 let pause=true;
 bridge.request=async(method,args)=>{
  if(pause&&method==='list'){pause=false;listed.resolve();await finish.promise;}
  return request(method,args);
 };
 const collecting=ws.collect(clock.now());await listed.promise;
 await ws.call('child','child','list_pages',{},liveOwner());
 finish.resolve();await collecting;
 assert.deepEqual(bridge.rows.get('root'),[external]);
 assert.equal(bridge.requests.filter(r=>r.method==='ungroup').length,0);
});

test('counts attached MCP connections by root across child calls, switches and disconnects',async t=>{
 const {ws}=await setup(t,{families:{child:'root'}});
 await ws.call('main-socket','root','list_pages',{});
 await ws.call('child-socket','child','list_pages',{});
 await ws.call('separate-socket','separate','list_pages',{});
 assert.deepEqual(ws.diagnostics().workspaceMcpConnections,{root:2,separate:1});
 await ws.call('child-socket','switched','list_pages',{});
 assert.deepEqual(ws.diagnostics().workspaceMcpConnections,{root:1,switched:1,separate:1});
 await ws.detach('main-socket');
 assert.deepEqual(ws.diagnostics().workspaceMcpConnections,{switched:1,separate:1});
});

test('reconnect preserves the exact page and cancels process-exit cleanup',async t=>{
 const {ws,bridge,clock}=await setup(t,{ttl:1000});
 const page=unwrap(await ws.call('old','a','open_page',{url:'about:blank'},exitedOwner()));await ws.detach('old');
 assert.equal(unwrap(await ws.call('new','a','list_pages',{},liveOwner())).pages[0].pageId,page.pageId);
 await ws.detach('new');clock.advance(LEASE_MS*2);await ws.collect(clock.now());assert.equal(bridge.rows.get('a').length,1);
});

test('uncertain automatic close is not replayed and does not block another root cleanup',async t=>{
 const {ws,bridge,clock}=await setup(t,{ttl:1000});
 await ws.call('a','a','open_page',{url:'about:blank'});await ws.call('b','b','open_page',{url:'about:blank'});await ws.detach('a');await ws.detach('b');clock.advance(LEASE_MS*2);
 const original=bridge.request.bind(bridge);let closes=0;
 bridge.request=async(method,args)=>{if(method==='close'&&args.threadId==='a'){closes++;throw new Error('PAGE_CLOSE_PENDING');}return original(method,args);};
 await assert.rejects(ws.collect(clock.now()),/PAGE_CLOSE_PENDING/);assert.equal(bridge.rows.get('b').length,0);assert.equal(bridge.rows.get('a').length,1);
 await ws.collect(clock.now()+LEASE_MS);assert.equal(closes,1);
});

// Only the extension can attest the binding. Model its list response without
// exposing a title marker or carrying managed slots into the next generation.
function restoreGroup(bridge,root){
 const pages=[...bridge.rows.get(root)];
 bridge.groups.delete(root);
 for(const page of pages)bridge.join(root,page);
 const group=bridge.groups.get(root);
 group.restored=true;
 return group;
}

test('confirmed restoration advances only the resumed root and rejects old handles after broker reload',async t=>{
 const {ws,bridge,stateFile,make,upstream}=await setup(t,{families:{child:'root'}});
 const old=unwrap(await ws.call('a','root','open_page',{url:'about:blank'}));
 await ws.call('b','other','open_page',{url:'about:blank'});
 bridge.generation='g2';
 const group=restoreGroup(bridge,'root');
 const result=unwrap(await ws.call('c','child','list_pages',{}));
 assert.deepEqual(result.workspace,{status:'READY',groupId:group.id,restored:true});
 const [page]=result.pages;
 assert.match(page.pageId,/^p:g2:t1:/);
 assert.deepEqual([page.source,page.canClose,page.reusable,page.slot,page.lease.status],['external',false,false,null,'AVAILABLE']);
 assert.equal(bridge.opens,2);
 assert.deepEqual(JSON.parse(await readFile(stateFile,'utf8')).workspaces,{root:{generation:'g2'},other:{generation:'g1'}});
 await assert.rejects(ws.call('b','other','list_pages',{}),/WORKSPACE_RESTORE_REQUIRED/);
 await assert.rejects(ws.call('a','root','take_snapshot',{pageId:old.pageId}),/PAGE_REFERENCE_EXPIRED/);
 const resumed=make();await resumed.load();
 assert.equal(unwrap(await resumed.call('a','root','list_pages',{})).pages[0].pageId,page.pageId);
 await assert.rejects(resumed.call('a','root','take_snapshot',{pageId:old.pageId}),/PAGE_REFERENCE_EXPIRED/);
 assert.equal(upstream.calls.length,0);
 await assert.rejects(resumed.call('a','root','close_page',{pageId:page.pageId}),/PAGE_CLOSE_PROTECTED/);
 assert.match((await resumed.call('a','root','take_snapshot',{pageId:page.pageId})).content[0].text,/uid=/);
});

test('open rechecks late restoration and adds a managed tab to the confirmed group',async t=>{
 const {ws,bridge}=await setup(t);
 await ws.call('c','a','open_page',{url:'about:blank'});
 bridge.generation='g2';
 await assert.rejects(ws.call('c','a','list_pages',{}),/WORKSPACE_RESTORE_REQUIRED/);
 const group=restoreGroup(bridge,'a');
 const opened=unwrap(await ws.call('c','a','open_page',{url:'about:blank'}));
 assert.equal(opened.reused,false);
 assert.match(opened.pageId,/^p:g2:t2:/);
 assert.deepEqual(bridge.rows.get('a').map(p=>[p.groupId,p.canClose]),[[group.id,false],[group.id,true]]);
 await assert.rejects(ws.call('c','a','reset_workspace',{acknowledgeLostPages:true}),/WORKSPACE_RESTORE_NOT_REQUIRED/);
});

test('only an explicit restoration with a valid group and protected members can cross generations',async t=>{
 const {ws,bridge,stateFile}=await setup(t);
 await ws.call('c','a','open_page',{url:'about:blank'});
 bridge.generation='g2';
 const group=bridge.groups.get('a'),id=group.id;
 for(const [restored,groupId] of [[undefined,id],['true',id],[true,null],[true,-1],[true,'101'],[true,id]]){
  Object.assign(group,{restored,id:groupId});
  await assert.rejects(ws.call('c','a','open_page',{url:'about:blank'}),/WORKSPACE_RESTORE_REQUIRED|WORKSPACE_RESTORE_CONFLICT/);
 }
 assert.equal(bridge.opens,1);
 assert.equal(JSON.parse(await readFile(stateFile,'utf8')).workspaces.a.generation,'g1');
});

test('reset rechecks late evidence and does not overwrite a conflict or a confirmed group',async t=>{
 const {ws,bridge,stateFile}=await setup(t);
 await ws.call('c','a','open_page',{url:'about:blank'});
 bridge.generation='g2';
 await assert.rejects(ws.call('c','a','list_pages',{}),/WORKSPACE_RESTORE_REQUIRED/);
 const request=bridge.request.bind(bridge);
 bridge.request=async(method,args)=>{if(method==='list')throw new Error('WORKSPACE_RESTORE_CONFLICT');return request(method,args);};
 const reset=()=>ws.call('c','a','reset_workspace',{acknowledgeLostPages:true});
 await assert.rejects(reset(),/WORKSPACE_RESTORE_CONFLICT/);
 assert.equal(JSON.parse(await readFile(stateFile,'utf8')).workspaces.a.generation,'g1');
 bridge.request=request;restoreGroup(bridge,'a');
 await assert.rejects(reset(),/WORKSPACE_RESTORE_NOT_REQUIRED/);
 assert.equal(unwrap(await ws.call('c','a','list_pages',{})).workspace.restored,true);
});

test('an old UNKNOWN stays on the original receipt across restoration, restart and active-tab import',async t=>{
 const {ws,bridge,clock,make,journal}=await timedOutPage(t);
 const before=structuredClone(ws.leases.snapshot()['g1/t1'].unknownCheck);
 bridge.generation='g2';restoreGroup(bridge,'root');bridge.activeTabId=1;
 const restored=make();await restored.load();
 const list=async caller=>unwrap(await restored.call(caller,caller,'list_pages',{})).pages;
 assert.deepEqual(await list('b'),[]);
 const [own]=await list('a');
 assert.equal(own.lease.status,'UNKNOWN');
 for(const name of ['take_snapshot','release_page'])await assert.rejects(restored.call('a','a',name,{pageId:own.pageId}),/PAGE_EXECUTION_UNKNOWN/);
 const candidate=unwrap(await restored.call('other','other','get_active_tab',{})).page;
 await assert.rejects(restored.call('other','other','move_tab_to_workspace',{pageId:candidate.pageId}),/PAGE_EXECUTION_UNKNOWN/);
 assert.equal(bridge.requests.some(r=>r.method==='move_tab_to_workspace'),false);
 assert.deepEqual(restored.leases.snapshot()['g1/t1'].unknownCheck,before);
 assert.equal(restored.leases.snapshot()['g2/t1'],undefined);
 for(let i=0;i<3;i++){clock.advance(UNKNOWN_LEASE_MS);await restored.checkUnknownExecutions(journal,clock.now());}
 assert.equal((await list('b'))[0].lease.status,'AVAILABLE');
 await journal.flush();
});

test('an executing target cannot be claimed through a new generation, even after idle expiry',async t=>{
 const {ws,bridge,clock,upstream}=await setup(t,{families:{a:'root',b:'root'}});
 const {pageId}=unwrap(await ws.call('a','a','open_page',{url:'about:blank'}));
 const gate=deferred(),started=deferred();
 upstream.call=async()=>{started.resolve();await gate.promise;throw new OperationError('UPSTREAM_TIMEOUT_OUTCOME_UNKNOWN',{outcome:'UNKNOWN'});};
 const pending=assert.rejects(ws.call('a','a','evaluate_script',{pageId,function:'()=>true'}),/OUTCOME_UNKNOWN/);
 await started.promise;
 bridge.generation='g2';restoreGroup(bridge,'root');clock.advance(LEASE_MS*2);
 const list=async()=>unwrap(await ws.call('b','b','list_pages',{})).pages;
 try{assert.deepEqual(await list(),[]);}finally{gate.resolve();await pending;}
 assert.deepEqual(await list(),[]);
 assert.equal(ws.leases.snapshot()['g1/t1'].unknown,true);
});

test('a late list from a replaced extension cannot roll back a newer binding',async t=>{
 const {ws,bridge,stateFile}=await setup(t,{families:{child:'root'}});
 await ws.call('r','root','open_page',{url:'about:blank'});
 const request=bridge.request.bind(bridge),started=deferred(),gate=deferred();
 bridge.request=async(method,args)=>{
  const result=await request(method,args);
  if(method==='title'&&bridge.generation==='g1'){started.resolve();await gate.promise;}
  return result;
 };
 const stale=assert.rejects(ws.call('r','root','list_pages',{}),/WORKSPACE_RESTORE_REQUIRED/);
 await started.promise;
 bridge.generation='g2';restoreGroup(bridge,'root');
 try{
  const [page]=unwrap(await ws.call('c','child','list_pages',{})).pages;
  assert.match(page.pageId,/^p:g2:/);
 }finally{gate.resolve();await stale;}
 assert.equal(JSON.parse(await readFile(stateFile,'utf8')).workspaces.root.generation,'g2');
});

test('exit cleanup leaves an UNKNOWN recovered target grouped while releasing an idle peer',async t=>{
 const {ws,bridge,clock}=await setup(t,{ttl:1000});
 const first=unwrap(await ws.call('c','root','open_page',{url:'about:blank'}));
 await ws.call('c','root','open_page',{url:'about:blank',slot:'second'});
 const token=ws.leases.begin('g1/t1','root',1);ws.leases.finish(token,true);
 bridge.generation='g2';restoreGroup(bridge,'root');
 const pages=unwrap(await ws.call('c','root','list_pages',{})).pages;
 assert.notEqual(pages[0].pageId,first.pageId);
 assert.deepEqual(pages.map(p=>p.lease.status),['UNKNOWN','AVAILABLE']);
 await ws.detach('c');clock.advance(LEASE_MS*2);await ws.collect(clock.now());
 assert.deepEqual(bridge.rows.get('root').map(p=>p.targetId),['t1']);
 assert.equal(bridge.tabs.size,2);
});

test('live disconnected and switched-away controllers survive reload; a changed generation requires reset',async t=>{
 const {ws,bridge,clock,make}=await setup(t,{ttl:1000});
 const first=unwrap(await ws.call('shared','a','open_page',{url:'about:blank'},liveOwner()));await ws.call('shared','b','open_page',{url:'about:blank'},liveOwner());await ws.detach('shared');clock.advance(LEASE_MS*2);
 const restored=make();await restored.load();await restored.collect(clock.now());assert.equal(bridge.rows.get('a').length,1);assert.equal(bridge.rows.get('b').length,1);
 assert.equal(unwrap(await restored.call('resume','a','list_pages',{},liveOwner())).pages[0].lease.status,'AVAILABLE');
 bridge.generation='g2';await assert.rejects(restored.call('resume','a','open_page',{url:'about:blank'}),/WORKSPACE_RESTORE_REQUIRED/);await restored.call('resume','a','reset_workspace',{acknowledgeLostPages:true});
 const fresh=unwrap(await restored.call('resume','a','list_pages',{})).pages[0];assert.notEqual(fresh.pageId,first.pageId);assert.match(fresh.pageId,/^p:g2:/);
});

test('captures serialize and restore on failure while unrelated page work remains concurrent',async t=>{
 const {ws,bridge,upstream,stateFile}=await setup(t);
 const journal=new Journal(stateFile+'.events');
 const a=unwrap(await ws.call('ca','a','open_page',{url:'about:blank'})),b=unwrap(await ws.call('cb','b','open_page',{url:'about:blank'}));
 const gate=deferred(),started=deferred(),events=[],original=bridge.request.bind(bridge);
 bridge.request=async(method,args)=>{
  if(method==='prepare_capture'||method==='finish_capture')events.push(method+':'+args.threadId);
  const result=await original(method,args);
  return method==='finish_capture'?{...result,restoration:args.threadId==='a'?'RESTORED':'ACTIVE_TAB_CHANGED'}:result;
 };
 upstream.call=async(name,args)=>{if(name==='take_screenshot'&&args.pageId===1){started.resolve();await gate.promise;throw new Error('SCREENSHOT_FAILED');}events.push(name+':'+args.pageId);return {content:[{type:'text',text:'ok'}]};};
 const capture=(caller,pageId)=>operations.run({id:'capture-'+caller,signal:new AbortController().signal,deadline:Date.now()+10000},()=>ws.call('c'+caller,caller,'take_screenshot',{pageId},undefined,undefined,journal));
 const first=capture('a',a.pageId),rejected=assert.rejects(first,/SCREENSHOT_FAILED/);await started.promise;
 const second=capture('b',b.pageId);const c=unwrap(await ws.call('cc','c','open_page',{url:'about:blank'}));await ws.call('cc','c','evaluate_script',{pageId:c.pageId,function:'()=>true'});
 assert.equal(events.includes('prepare_capture:b'),false);assert.ok(events.includes('evaluate_script:3'));gate.resolve();await rejected;await second;
 assert.deepEqual(events.filter(event=>event.includes('capture:')),['prepare_capture:a','finish_capture:a','prepare_capture:b','finish_capture:b']);
 await journal.flush();
 const diagnostics=JSON.parse(await readFile(stateFile+'.events','utf8'));
 assert.deepEqual(diagnostics.map(e=>[e.event,e.requestId,e.thread,e.code]),[
  ['capture_tab_restoration','capture-a','a','RESTORED'],
  ['capture_tab_restoration','capture-b','b','ACTIVE_TAB_CHANGED'],
 ]);
});

test('opens never clean ordinary outside blank tabs, including after navigation failure',async t=>{
 const {ws,bridge,upstream}=await setup(t);const ordinary=bridge.create(undefined,{source:'external'});
 await ws.call('c','a','open_page',{url:'https://example.org/'});assert.equal(bridge.tabs.has(ordinary.tabId),true);
 upstream.call=async()=>({isError:true,content:[{type:'text',text:'navigation failed'}]});
 assert.equal((await ws.call('c','a','open_page',{url:'https://example.org/fail',slot:'fail'})).isError,true);
 assert.equal(bridge.tabs.has(ordinary.tabId),true);assert.equal(bridge.requests.some(request=>request.method==='finalize_open'),false);
});

test('persistence failure precedes browser mutations and repairing the directory permits later writes',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'cbw-write-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const parent=join(dir,'parent');await writeFile(parent,'blocks directory');const bridge=new FakeBridge();
 const ws=new Workspaces(bridge,{},join(parent,'state.json'),8,null,()=> 'test');
 await assert.rejects(ws.call('c','a','list_pages',{}),/EEXIST/);assert.equal(bridge.requests.length,0);
 await rm(parent);await mkdir(parent);await ws.call('c','a','list_pages',{});
 const first=await stat(join(parent,'state.json'));await new Promise(resolve=>setTimeout(resolve,10));
 await ws.call('c','a','list_pages',{});assert.equal((await stat(join(parent,'state.json'))).mtimeMs,first.mtimeMs);
 assert.equal(JSON.parse(await readFile(join(parent,'state.json'),'utf8')).version,2);
});

test('a failed lease write cannot dispatch upstream work and can recover once persistence is repaired',async t=>{
 const {ws,upstream,stateFile,clock}=await setup(t);
 const page=unwrap(await ws.call('c','a','open_page',{url:'about:blank'}));await mkdir(stateFile+'.tmp');clock.advance(1);
 const before=upstream.calls.length;await assert.rejects(ws.call('c','a','take_snapshot',{pageId:page.pageId}),/EISDIR/);assert.equal(upstream.calls.length,before);
 await rm(stateFile+'.tmp',{recursive:true});await ws.call('c','a','take_snapshot',{pageId:page.pageId});assert.equal(upstream.calls.length,before+1);
});

test('a rejected foreign candidate never holds the original family available page',async t=>{
 const {ws,bridge}=await setup(t);await ws.call('a','a','open_page',{url:'about:blank'});
 const owned=unwrap(await ws.call('a','a','list_pages',{})).pages[0];await ws.call('a','a','release_page',{pageId:owned.pageId});
 const tab=bridge.rows.get('a')[0],candidate=`candidate:g1:${tab.targetId}:${tab.tabId}`;
 await assert.rejects(ws.call('b','b','move_tab_to_workspace',{pageId:candidate}),/PAGE_IN_ANOTHER_WORKSPACE/);
 assert.equal(unwrap(await ws.call('a','a','list_pages',{})).pages.length,1);
});

test('a child-first browser family without root lifetime evidence survives the child exit',async t=>{
 const {ws,bridge,clock}=await setup(t,{families:{child:'root'},ttl:1000});
 await ws.call('child-connection','child','open_page',{url:'about:blank'},exitedOwner());await ws.detach('child-connection');clock.advance(LEASE_MS*2);
 await ws.collect(clock.now());await ws.collect(clock.now()+LEASE_MS);assert.equal(bridge.rows.get('root').length,1);
});

test('current membership revokes an idle prior grant even when broker missed the departure or restarted',async t=>{
 const {ws,bridge,make}=await setup(t);const old=unwrap(await ws.call('a','a','open_page',{url:'about:blank'}));
 const tab=bridge.rows.get('a')[0];bridge.join('b',tab);
 const listed=unwrap(await ws.call('b','b','list_pages',{}));assert.equal(listed.pages.length,1);await ws.call('b','b','take_snapshot',{pageId:listed.pages[0].pageId});
 await assert.rejects(ws.call('a','a','take_snapshot',{pageId:old.pageId}),/PAGE_NOT_OWNED/);
 const restored=make();await restored.load();bridge.join('a',tab);
 const again=unwrap(await restored.call('new','a','list_pages',{}));assert.equal(again.pages.length,1);await restored.call('new','a','take_snapshot',{pageId:again.pages[0].pageId});
});

test('completed cleanup stops rescanning retained groups until their family reconnects',async t=>{
 const {ws,bridge,clock}=await setup(t,{ttl:1000});const page=unwrap(await ws.call('a','a','open_page',{url:'about:blank'}));
 await ws.call('a','a','set_page_retention',{pageId:page.pageId,retained:true});await ws.call('a','a','release_page',{pageId:page.pageId});
 bridge.create('a',{source:'external'});await ws.detach('a');clock.advance(LEASE_MS*2);await ws.collect(clock.now());
 const lists=bridge.requests.filter(request=>request.method==='list').length;
 await ws.collect(clock.now()+LEASE_MS);assert.equal(bridge.requests.filter(request=>request.method==='list').length,lists);
 await ws.call('resume','a','list_pages',{});await ws.detach('resume');clock.advance(LEASE_MS*2);await ws.collect(clock.now());
 assert.ok(bridge.requests.filter(request=>request.method==='list').length>lists);
});

test('terminal read failure keeps the lease usable; uncertain write still blocks after restart',async t=>{
 const {ws,upstream,make}=await setup(t);
 const {pageId}=unwrap(await ws.call('ca','a','open_page',{url:'about:blank'}));
 const original=upstream.call;
 upstream.call=async()=>{throw new OperationError('UPSTREAM_READ_FAILED',{outcome:'FAILED',terminalEvidence:'same_page_snapshot_completed'});};
 await assert.rejects(ws.call('ca','a','wait_for',{pageId,text:['absent']}),/UPSTREAM_READ_FAILED/);
 assert.equal(unwrap(await ws.call('ca','a','list_pages',{})).pages[0].lease.status,'OWNED');
 upstream.call=original;await ws.call('ca','a','take_snapshot',{pageId});
 upstream.call=async()=>{throw new OperationError('UPSTREAM_TIMEOUT_OUTCOME_UNKNOWN',{outcome:'UNKNOWN'});};
 await assert.rejects(ws.call('ca','a','navigate_page',{pageId,url:'https://example.test/'}));
 await assert.rejects(ws.call('ca','a','release_page',{pageId}),/PAGE_EXECUTION_UNKNOWN/);
 const restored=make();await restored.load();
 const fresh=unwrap(await restored.call('new','a','list_pages',{})).pages[0];
 assert.equal(fresh.lease.status,'UNKNOWN');
 await assert.rejects(restored.call('new','a','take_snapshot',{pageId:fresh.pageId}),/PAGE_EXECUTION_UNKNOWN/);
});

test('service reuse prioritizes exact URL, path, slot and oldest idle tab, without logging locations',async t=>{
 const {ws,clock,bridge,upstream,stateFile}=await setup(t,{maxTabs:6});
 const journal=new Journal(stateFile+'.events');
 const open=async (url,slot,separate=false)=>unwrap(await ws.call('c','a','open_page',{url,slot,separate},undefined,undefined,journal));
 const release=async page=>{await ws.call('c','a','release_page',{pageId:page.pageId});clock.advance(2000);};
 const one=await open('http://localhost:24320/gallery','old');
 const two=await open('http://127.0.0.1:24320/data','data',true);
 const three=await open('http://localhost:24320/replay?batch=1#start','replay',true);
 const target=p=>p.pageId.split(':')[2];
 assert.equal(one.reason,'new');assert.equal(three.reason,'separate');
 await release(one);await release(two);await release(three);
 const listed=unwrap(await ws.call('c','a','list_pages',{})).pages;
 const calls=upstream.calls.length;
 const exact=await open(three.url,'data');
 assert.equal(exact.reason,'exact_url');assert.equal(target(exact),target(three));
 assert.equal(upstream.calls.length,calls);
 await release(exact);
 const current=unwrap(await ws.call('c','a','list_pages',{})).pages[2];
 const next='http://[::1]:24320/replay?batch=2#finish';
 const path=await open(next,'data');
 assert.equal(path.reason,'same_path');assert.equal(target(path),target(three));
 assert.equal(path.url,next);assert.equal(upstream.calls.at(-1).args.url,next);
 for(const stale of [exact,current]){
  await assert.rejects(ws.call('c','a','take_snapshot',{pageId:stale.pageId}),/PAGE_LEASE_EXPIRED/);
 }
 await assert.rejects(ws.call('c','a','click',{pageId:path.pageId,uid:current.pageId+'@e1@uid@1_2'}),/PAGE_NOT_OWNED/);
 await release(path);
 const named=await open('http://localhost:24320/features','data');
 assert.equal(named.reason,'same_slot');assert.equal(target(named),target(two));
 const idle=await open('http://127.0.0.1:24320/other','fresh');
 assert.equal(idle.reason,'idle_same_service');assert.equal(target(idle),target(one));
 assert.notEqual(idle.pageId,listed[0].pageId);
 assert.equal(bridge.opens,3);
 await journal.flush();
 assert.equal(journal.recent('a').at(-1).code,'idle_same_service');
 assert.doesNotMatch(await readFile(stateFile+'.events','utf8'),/localhost|127\.0\.0\.1|batch=/);
});

test('service boundaries, occupied slots and explicit copies never redirect an unrelated tab',async t=>{
 const {ws,bridge,clock}=await setup(t,{maxTabs:8});
 const url='http://localhost:3000/';
 const open=async args=>unwrap(await ws.call('c','a','open_page',args));
 const first=await open({url});
 const second=await open({url,separate:true});
 const third=await open({url,separate:true,slot:'main'});
 assert.equal(new Set([first.slot,second.slot,third.slot]).size,3);
 clock.advance(LEASE_MS);
 for(const other of ['https://localhost:3000/','http://localhost:3001/','http://example.test:3000/']){
  assert.equal((await open({url:other,slot:'main'})).reason,'new');
 }
 assert.equal(bridge.tabs.get(1).url,url);
 assert.equal(bridge.opens,6);
});

test('only idle ordinary background pages participate in automatic navigation',async t=>{
 const {ws,bridge,clock}=await setup(t,{maxTabs:9,families:{b:'a'}});
 const base='http://localhost:3000/';
 const open=async (id,slot)=>unwrap(await ws.call(id,id,'open_page',{url:base+slot,slot,separate:true}));
 const active=await open('a','active'),keep=await open('a','keep'),unknown=await open('a','unknown');
 bridge.tabs.get(1).active=true;
 await ws.call('a','a','set_page_retention',{pageId:keep.pageId,retained:true});
 const token=ws.leases.begin('g1/t3','a',1);ws.leases.finish(token,true);
 clock.advance(LEASE_MS);
 await open('b','sibling');await open('a','working');
 bridge.create('a',{source:'external',url:base+'external'});
 bridge.create('a',{source:'popup',reusable:false,url:base+'popup'});
 const opened=unwrap(await ws.call('a','a','open_page',{url:base+'next',slot:'active'}));
 assert.equal(opened.reason,'new');
 assert.deepEqual(bridge.rows.get('a').slice(0,3).map(x=>x.url),[active.url,keep.url,unknown.url]);
 assert.equal(bridge.opens,6);
});

test('a matching slot cannot navigate a tab activated while mapping',async t=>{
 const {ws,bridge,upstream}=await setup(t);
 const first=unwrap(await ws.call('a','a','open_page',{url:'http://localhost:3000/a',slot:'edit'}));
 const mapping=upstream.mapping;
 upstream.mapping=async ids=>{bridge.tabs.get(1).active=true;return mapping(ids);};
 await assert.rejects(ws.call('a','a','open_page',{url:'http://localhost:3000/b',slot:'edit'}),/PAGE_URL_CHANGED/);
 assert.equal(bridge.tabs.get(1).url,first.url);
 assert.equal(upstream.calls.length,1);
});

test('an attached family trims idle services independently after ten minutes and keeps selected and recent tabs',async t=>{
 const {ws,bridge,clock}=await setup(t,{maxTabs:9});
 const urls=['localhost:3000/a','127.0.0.1:3000/b','[::1]:3000/c','localhost:3000/d','localhost:3000/e','localhost:4000/a','localhost:4000/b','localhost:4000/c'];
 for(const url of urls){
  clock.advance(1000);
  const page=unwrap(await ws.call('a','a','open_page',{url:'http://'+url,separate:true}));
  if(url.endsWith('/d'))await ws.call('a','a','set_page_retention',{pageId:page.pageId,retained:true});
 }
 bridge.tabs.get(1).active=true;
 bridge.create('a',{source:'external',url:'http://localhost:3000/manual'});
 const before=bridge.requests.length;
 clock.advance(600000-3001);await ws.collect(clock.now());
 assert.equal(bridge.requests.length,before);
 clock.advance(1);await ws.collect(clock.now());
 assert.deepEqual([...bridge.tabs.keys()],[1,4,5,6,7,8,9]);
 clock.advance(3000);await ws.collect(clock.now());
 assert.deepEqual([...bridge.tabs.keys()],[1,4,5,7,8,9]);
 assert.equal(ws.controllers.attached('a'),true);
 const count=bridge.requests.length;
 await ws.collect(clock.now());assert.equal(bridge.requests.length,count);
});

test('live trimming defers on execution, UNKNOWN and new work arriving during discovery',async t=>{
 const {ws,bridge,clock}=await setup(t,{maxTabs:4});
 for(const path of ['a','b','c'])await ws.call('c','a','open_page',{url:'http://localhost/'+path,separate:true});
 const token=ws.leases.begin('g1/t3','a',1);
 clock.advance(600000);await ws.collect(clock.now());
 assert.equal(bridge.tabs.size,3);
 ws.leases.finish(token,true);await ws.collect(clock.now());
 assert.equal(bridge.tabs.size,3);
 ws.leases.reconcile(token,ws.leases.lastUsed(token.key));clock.advance(600000);
 const gate=deferred(),started=deferred(),request=bridge.request.bind(bridge);
 bridge.request=async(method,args)=>{
   if(method==='list'){started.resolve();await gate.promise;}
   return request(method,args);
 };
 const collected=ws.collect(clock.now());await started.promise;
 const fresh=ws.leases.begin('g1/t2','other',ws.leases.view('g1/t2','other').version);
 ws.leases.finish(fresh);gate.resolve();await collected;
 assert.equal(bridge.tabs.size,3);
 assert.equal(bridge.requests.some(x=>x.method==='close_idle'),false);
});

test('routine query and fragment changes update the same target and invalidate prior page handles',async t=>{
 const {ws,bridge,upstream}=await setup(t);
 const open=async url=>unwrap(await ws.call('c','a','open_page',{url}));
 const first=await open('http://localhost/replay?batch=1');
 const second=await open('http://localhost/replay?batch=2');
 const third=await open('http://localhost/replay?batch=2#details');
 assert.equal(bridge.opens,1);
 assert.equal(second.reason,'same_path');assert.equal(third.reason,'same_path');
 assert.equal(upstream.calls.at(-1).args.url,third.url);
 await assert.rejects(ws.call('c','a','take_snapshot',{pageId:second.pageId}),/PAGE_LEASE_EXPIRED/);
 await assert.rejects(ws.call('c','a','release_page',{pageId:first.pageId}),/PAGE_LEASE_EXPIRED/);
});

test('a pending automatic close blocks a competing page operation and is never repeated',async t=>{
 const {ws,bridge,clock,make}=await setup(t,{maxTabs:4});
 for(const path of ['a','b','c']){
  await ws.call('c','a','open_page',{url:'http://localhost/'+path,separate:true});
  clock.advance(1000);
 }
 clock.advance(600000);
 const [old]=unwrap(await ws.call('c','a','list_pages',{})).pages;
 const gate=deferred(),started=deferred(),request=bridge.request.bind(bridge);
 let closes=0;
 bridge.request=async(method,args)=>{
   if(method==='close_idle'){
    closes++;started.resolve();await gate.promise;
    throw new OperationError('PAGE_CLOSE_PENDING',{outcome:'UNKNOWN'});
   }
   return request(method,args);
 };
 const collecting=ws.collect(clock.now());await started.promise;
 await assert.rejects(ws.call('c','a','take_snapshot',{pageId:old.pageId}),/PAGE_CLOSE_PENDING/);
 gate.resolve();await assert.rejects(collecting,/PAGE_CLOSE_PENDING/);
 await ws.collect(clock.now());
 const restored=make();await restored.load();await restored.call('d','a','list_pages',{});
 await restored.collect(clock.now());
 assert.equal(closes,1);
});
