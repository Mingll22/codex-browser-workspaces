import {readFile,writeFile,rename,mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';
import {Controllers,threadTitle} from './identity.js';
import {Bridge,type Page} from './bridge.js';
import {Upstream,PAGE_TOOLS,UpstreamExecutionError} from './upstream.js';
import {leasedPageHandle,inputReferences,outputReferences} from './references.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {checkpoint,operations,OperationError} from './operation.js';
import {VERSION} from './version.js';
import {controllerExited,type ControllerProcess} from './controller-process.js';
import {PageLeases,type ExecutionReceipt,type Lease} from './leases.js';
import type {Journal} from './journal.js';
export interface ExecutionRecovery {root:string;pageId:string;requestId:string;tool:string;lastUsed:number;closePage:boolean;upstreamPid:number}
interface Actor {root:string;detachedAt:number|null;owner?:ControllerProcess;closedAt?:number}
interface Workspace {generation:string;closePending?:string;cleanupDone?:true|'protected-released'}
interface WorkspaceListing {
  generation:string;
  pages:Page[];
  workspace?:{status:string;groupId:number|null;restored?:boolean};
  runtime?:Record<string,unknown>;
}
interface ThreadDirectory {resolveRoot(caller:string):string;displayTitle(root:string,cwd?:string):string}
export const textResult=(value:unknown):CallToolResult=>({content:[{type:'text',text:JSON.stringify(value)}]});
const IDLE_SERVICE_MS=10*60_000;
const KEEP_IDLE_TABS=2;
function address(value:string){
  const url=URL.parse(value);
  if(!url||!['http:','https:'].includes(url.protocol))return;
  const href=url.href;
  if(url.hostname==='127.0.0.1'||url.hostname==='[::1]')url.hostname='localhost';
  return {href,service:url.origin,path:url.pathname};
}
function ordinary(page:Page){
  return page.reusable&&page.canClose&&!page.retained&&page.source==='managed';
}
function freeSlot(pages:Page[],base:string){
  const used=new Set(pages.map(page=>page.slot));
  let slot=base;
  for(let n=2;used.has(slot);n++)slot=base.slice(0,76)+'-'+n;
  return slot;
}
function executionReceipt(error:unknown,root:string,page:Page|undefined,tool:string):ExecutionReceipt|undefined{
  const op=operations.getStore();
  if(error instanceof UpstreamExecutionError&&op&&page){
    return {requestId:op.id,tool,root,tabId:page.tabId,membershipId:page.membershipId,upstream:error.pageExecution};
  }
}
export class Workspaces {
  readonly controllers=new Controllers();
  readonly leases:PageLeases;
  diagnostics(){
    const connectionsByRoot=new Map<string,number>();
    for(const thread of this.controllers.attachedThreads()){
      const {root}=this.actors[thread];
      connectionsByRoot.set(root,(connectionsByRoot.get(root)??0)+1);
    }
    return {activeThreads:this.controllers.count,workspaceMcpConnections:Object.fromEntries(connectionsByRoot),leasedTargets:Object.entries(this.leases.snapshot()).filter(([key])=>this.leases.held(key)).map(([key,lease])=>({targetId:key.slice(key.indexOf('/')+1),expiresAt:lease.unknownCheck?.expiresAt??lease.expiresAt,executing:lease.executing,unknown:lease.unknown}))};
  }
  private records:Record<string,Workspace>={};
  private actors:Record<string,Actor>={};
  private pages=new Map<string,{root:string;generation:string;page:Page}>();
  private queues=new Map<string,Promise<unknown>>();
  private writes=Promise.resolve();private persisted='';private captures=Promise.resolve();
  private titles=new Map<string,{value:string;until:number}>();
  constructor(readonly bridge:Bridge,readonly upstream:Upstream,private stateFile:string,private maxTabs=8,private ttlMs:number|null=null,private title=(thread:string,cwd?:string)=>threadTitle(thread,undefined,cwd),private closedThreadGraceMs:number|null=30000,private threads?:ThreadDirectory,now=()=>Date.now()){this.leases=new PageLeases(now);}
  async load(){
    let initialized=false;
    try{const data=JSON.parse(await readFile(this.stateFile,'utf8'));this.records=data.workspaces??{};this.actors=data.actors??{};initialized=this.leases.load(data.leases);}
    catch(e:any){if(e.code!=='ENOENT')throw e;}
    for(const actor of Object.values(this.actors))actor.detachedAt??=Date.now();
    if(initialized)await this.persist();
  }
  private persist(){
    const data=JSON.stringify({version:2,workspaces:this.records,actors:this.actors,leases:this.leases.snapshot()});
    const write=this.writes.then(async()=>{if(data===this.persisted)return;await mkdir(dirname(this.stateFile),{recursive:true,mode:0o700});await writeFile(this.stateFile+'.tmp',data,{mode:0o600});await rename(this.stateFile+'.tmp',this.stateFile);this.persisted=data;});this.writes=write.catch(()=>{});return write;
  }
  private async lock<T>(key:string,fn:()=>Promise<T>):Promise<T>{const previous=this.queues.get(key)??Promise.resolve();const current=previous.catch(()=>{}).then(()=>{checkpoint();return fn();});this.queues.set(key,current);try{return await current;}finally{if(this.queues.get(key)===current)this.queues.delete(key);}}
  private displayTitle(root:string,cwd?:string){const old=this.titles.get(root);if(old&&old.until>Date.now())return old.value;const value=this.threads?this.threads.displayTitle(root,cwd):this.title(root,cwd);this.titles.set(root,{value,until:Date.now()+2000});return value;}
  private key(root:string,generation:string,page:Page){return `${generation}/${page.targetId}`;}
  private remember(root:string,generation:string,page:Page){const key=this.key(root,generation,page);this.leases.bind(key,`${root}/${page.membershipId}`);this.pages.set(key,{root,generation,page});return key;}
  private async listing(root:string,mode:'resume'|'reset'|'observe'='observe'){
    const result=await this.bridge.request<WorkspaceListing>('list',{threadId:root});
    const {generation,workspace,pages}=result,previous=this.records[root];
    // Only a fresh list from the connected extension can attest a binding.
    // Background cleanup and replies to mutations cannot advance a generation.
    if(generation!==this.bridge.generation)throw new Error('WORKSPACE_RESTORE_REQUIRED');
    const restored=workspace?.restored===true&&workspace.groupId!==null&&
      Number.isSafeInteger(workspace.groupId)&&workspace.groupId>=0;
    const changed=previous?.generation!==generation;
    if(mode==='reset'&&(!changed||restored))throw new Error('WORKSPACE_RESTORE_NOT_REQUIRED');
    if(changed){
      if(previous&&mode!=='reset'&&(mode!=='resume'||!restored))throw new Error('WORKSPACE_RESTORE_REQUIRED');
      if(restored&&pages.some(page=>page.groupId!==workspace.groupId||page.source!=='external'||
          page.protected!==true||page.canClose!==false||page.reusable!==false||page.slot!==null)){
        throw new Error('WORKSPACE_RESTORE_CONFLICT');
      }
      this.records[root]={generation,closePending:previous?.closePending};
    }
    const record=this.records[root];
    if(record.closePending&&!pages.some(p=>p.targetId===record.closePending))delete record.closePending;
    const current=new Set(pages.map(page=>this.remember(root,generation,page)));
    for(const [key,known] of this.pages)if(known.root===root&&!current.has(key)){
      this.pages.delete(key);
      if(known.generation===generation)this.leases.invalidate(key);
    }
    if(changed)await this.persist();
    return {...result,restored};
  }
  async detach(connection:string){const caller=this.controllers.detach(connection);if(caller&&this.actors[caller]){this.actors[caller].detachedAt=Date.now();await this.persist();}}
  private async known(root:string,caller:string,pageId:string){
    const currentGeneration=this.records[root]?.generation;
    const suppliedGeneration=/^p:([^:]+):/.exec(pageId)?.[1];
    if(currentGeneration&&suppliedGeneration&&suppliedGeneration!==currentGeneration){
      throw new OperationError('PAGE_REFERENCE_EXPIRED',{outcome:'NOT_STARTED',nextAction:'list_pages_then_read_fresh_state'});
    }
    for(const [key,known] of this.pages){
      if(known.root!==root)continue;
      if(known.generation!==this.bridge.generation)continue;
      const prefix=leasedPageHandle(known.generation,known.page.targetId,known.page.membershipId,0).slice(0,-1);
      if(!pageId.startsWith(prefix))continue;
      const version=Number(pageId.slice(prefix.length));if(!Number.isSafeInteger(version)||version<1)break;
      let checked;
      try{checked=await this.bridge.request('check',{threadId:root,tabId:known.page.tabId,targetId:known.page.targetId,membershipId:known.page.membershipId});}
      catch(error:any){if(['PAGE_NOT_OWNED','PAGE_REFERENCE_EXPIRED','PAGE_TARGET_CHANGED'].includes(error.message)){this.pages.delete(key);this.leases.invalidate(key);}throw error;}
      if(checked.generation!==known.generation)throw new Error('WORKSPACE_RESTORE_REQUIRED');
      if(checked.page.membershipId!==known.page.membershipId){this.pages.delete(key);this.leases.invalidate(key);throw new Error('PAGE_REFERENCE_EXPIRED');}
      known.page=checked.page;return {key,version,...known};
    }
    throw new OperationError('PAGE_NOT_OWNED',{reason:'PAGE_CLOSED_MOVED_OR_INVALID_REFERENCE',outcome:'NOT_STARTED',nextAction:'list_pages_then_read_fresh_state'});
  }
  private choosePage(root:string,generation:string,pages:Page[],caller:string,args:Record<string,any>){
    const target=address(args.url);
    if(!target&&args.url!=='about:blank')throw new Error('INVALID_TOOL_ARGUMENTS');
    if(args.separate)return;
    const candidates=pages.filter(page=>ordinary(page)&&page.targetId!==this.records[root].closePending);
    if(!target){
      const page=candidates.find(p=>p.slot===(args.slot??'main')&&p.url==='about:blank');
      return page&&{page,reason:'same_slot'};
    }
    const matches=candidates.flatMap(page=>{
      const current=address(page.url);
      if(current?.service!==target.service)return [];
      const key=this.key(root,generation,page),lease=this.leases.view(key,caller);
      const named=args.slot===page.slot;
      const exact=current.href===target.href;
      const samePath=current.path===target.path;
      // Same-caller continuity is limited to its named slot or a routine
      // same-path visit. An unrelated visit needs an idle lease.
      const continuing=named||(samePath&&args.slot===undefined);
      if(!exact&&(page.active||!lease.visible||lease.status==='UNKNOWN'||(!continuing&&lease.status!=='AVAILABLE')))return [];
      const reason=exact?'exact_url':samePath?'same_path':named?'same_slot':'idle_same_service';
      const rank=exact?0:samePath?1:named?2:3;
      return [{page,reason,rank,named,available:lease.visible&&lease.status!=='UNKNOWN',last:this.leases.lastUsed(key)??0}];
    });
    // Keep the existing busy error if every exact match is leased elsewhere.
    return matches.sort((a,b)=>a.rank-b.rank||Number(b.available)-Number(a.available)||
      Number(b.named)-Number(a.named)||a.last-b.last)[0];
  }
  async call(connection:string,caller:string,name:string,args:Record<string,any>,owner?:ControllerProcess,clientCwd?:string,journal?:Journal):Promise<CallToolResult>{
    const root=this.threads?.resolveRoot(caller)??caller;
    if(this.records[root])delete this.records[root].cleanupDone;
    const previous=this.controllers.attach(connection,caller);if(previous&&this.actors[previous])this.actors[previous].detachedAt=Date.now();
    this.actors[caller]={root,owner,detachedAt:null};await this.persist();
    return this.lock('caller:'+caller,async()=>{
      if(this.bridge.extensionVersion&&this.bridge.pageModelVersion!==2)throw new Error('EXTENSION_UPGRADE_REQUIRED');
      if(name==='reset_workspace'){
        if(args.acknowledgeLostPages!==true)throw new Error('RESTORE_ACKNOWLEDGEMENT_REQUIRED');
        return this.lock('family:'+root,async()=>{
          // Chrome may have finished restoring the group since the last list.
          await this.listing(root,'reset');
          return textResult({reset:true});
        });
      }
      if(name==='get_active_tab'){
        const result=await this.bridge.request('get_active_tab');const page=result.page;
        return textResult({page:page?{pageId:`candidate:${result.generation}:${page.targetId}:${page.tabId}`,title:page.title,url:page.url,active:page.active}:null});
      }
      if(name==='list_pages'){
        const {generation,pages,workspace,runtime,restored}=await this.listing(root,'resume');
        await this.bridge.request('title',{threadId:root,title:this.displayTitle(root,clientCwd)});
        if(generation!==this.bridge.generation)throw new Error('WORKSPACE_RESTORE_REQUIRED');
        return textResult({
          pages:pages.flatMap(page=>{
            const lease=this.leases.view(this.key(root,generation,page),caller);
            if(!lease.visible)return [];
            return [{pageId:leasedPageHandle(generation,page.targetId,page.membershipId,lease.version),
              position:page.position,title:page.title,url:page.url,active:page.active,slot:page.slot,
              retained:page.retained,canClose:page.canClose,reusable:ordinary(page),source:page.source,
              lease:{status:lease.status,...('expiresAt' in lease?{expiresAt:lease.expiresAt}:{})}}];
          }),
          workspace:workspace?{status:workspace.status,groupId:workspace.groupId,...(restored?{restored:true}:{})}:{status:pages.length?'READY':'EMPTY'},
          runtime:{adapter:VERSION,upstream:'1.11.0',...runtime,cleanup:{enabled:this.closedThreadGraceMs!==null,controllerRegistered:!!owner,graceMs:this.closedThreadGraceMs}},
        });
      }
      if(name==='open_page'||name==='move_tab_to_workspace')return this.lock('family:'+root,async()=>{
        const current=await this.listing(root,'resume');
        let token:ReturnType<PageLeases['begin']>|undefined;
        let result,unknown=false,reason:string|undefined;
        let receipt:ExecutionReceipt|undefined;
        try{
          if(name==='move_tab_to_workspace'){
            const match=/^candidate:([^:]+):([^:]+):(\d+)$/.exec(args.pageId);
            let tabId:number,targetId:string,version:number;
            if(match){if(match[1]!==current.generation)throw new Error('PAGE_REFERENCE_EXPIRED');targetId=match[2];tabId=Number(match[3]);version=this.leases.view(`${current.generation}/${targetId}`,caller).version;}
            else {const known=await this.known(root,caller,args.pageId);tabId=known.page.tabId;targetId=known.page.targetId;version=known.version;}
            token=this.leases.begin(`${current.generation}/${targetId}`,caller,version);await this.persist();
            result=await this.bridge.request('move_tab_to_workspace',{threadId:root,tabId,targetId,title:this.displayTitle(root,clientCwd)});
          }else{
            const choice=this.choosePage(root,current.generation,current.pages,caller,args);
            const existing=choice?.page;
            reason=choice?.reason??(args.separate?'separate':'new');
            if(existing){
              const key=this.key(root,current.generation,existing);
              const repurpose=reason!=='exact_url'&&args.url!=='about:blank';
              token=this.leases.begin(key,caller,this.leases.view(key,caller).version,repurpose);
              result={generation:current.generation,page:existing,reused:true};
            }else{
              const slot=freeSlot(current.pages,args.slot??'main');
              result=await this.bridge.request('open',{threadId:root,slot,title:this.displayTitle(root,clientCwd),
                maxTabs:this.maxTabs,allowedTargetIds:[]});
            }
          }
          if(result.generation!==current.generation||result.generation!==this.bridge.generation)throw new Error('WORKSPACE_RESTORE_REQUIRED');
          const page:Page=result.page,key=this.key(root,result.generation,page);
          if(name==='move_tab_to_workspace'){
            if(token!.key!==key)throw new OperationError('PAGE_REFERENCE_EXPIRED',{outcome:'UNKNOWN',nextAction:'list_pages_then_read_fresh_state'});
            this.leases.rebind(token!,`${root}/${page.membershipId}`);
          }
          this.remember(root,result.generation,page);
          token??=this.leases.begin(key,caller,this.leases.view(key,caller).version);await this.persist();
          const pageId=leasedPageHandle(result.generation,page.targetId,page.membershipId,token.version);
          const navigate=name==='open_page'&&reason!=='exact_url'&&page.url!==args.url;
          const map=navigate?await this.upstream.mapping([page.targetId]):undefined;
          let after=await this.check(root,result.generation,page);
          this.leases.validate(token);
          if(name==='open_page'&&(after.page.url!==page.url||!ordinary(after.page)||
              (result.reused&&navigate&&after.page.active))){
            throw new OperationError('PAGE_URL_CHANGED',{outcome:'NOT_STARTED',nextAction:'list_pages_then_read_fresh_state'});
          }
          if(map){
            const upstreamId=map.get(page.targetId)!;
            const response=await this.upstream.call('navigate_page',{pageId:upstreamId,url:args.url},[page.targetId]);
            if(response.isError)return outputReferences(response,pageId,this.upstream.epoch,upstreamId);
            after=await this.check(root,result.generation,page);
            this.leases.validate(token);
          }
          this.remember(root,result.generation,after.page);
          if(reason)journal?.record({event:'page_selected',requestId:operations.getStore()?.id,thread:caller,tool:name,code:reason});
          return textResult({pageId,url:after.page.url,slot:after.page.slot,reused:result.reused,reason,canClose:after.page.canClose});
        }catch(error:any){
          unknown=error.details?.outcome==='UNKNOWN'||/OUTCOME_UNKNOWN|PAGE_CLOSE_PENDING/.test(error.message);
          receipt=executionReceipt(error,root,result?.page,name);
          throw error;
        }
        finally{if(token){this.leases.finish(token,unknown,receipt);if(!result&&token.newGrant&&!unknown)this.leases.release(token.key,caller,token.version);await this.persist();}}
      });
      const known=await this.known(root,caller,args.pageId);
      if(name==='release_page'){this.leases.release(known.key,caller,known.version);await this.persist();return textResult({released:true,pageId:args.pageId});}
      return this.operate(root,caller,known,name,async()=>{
        const page=known.page;
        if(name==='close_page'||name==='set_page_retention'){
          if(name==='close_page'&&page.canClose===false)throw new Error('PAGE_CLOSE_PROTECTED');
          await this.bridge.request(name==='close_page'?'close':'retain',{threadId:root,tabId:page.tabId,targetId:page.targetId,membershipId:page.membershipId,retained:args.retained});
          if(name==='close_page'){this.leases.invalidate(known.key);this.pages.delete(known.key);}return textResult(name==='close_page'?{closed:true,pageId:args.pageId}:{pageId:args.pageId,retained:args.retained});
        }
        if(!(PAGE_TOOLS as readonly string[]).includes(name))throw new Error('TOOL_NOT_ALLOWED');
        const map=await this.upstream.mapping([page.targetId]),epoch=this.upstream.epoch;
        const translated=inputReferences(args,args.pageId,epoch);translated.pageId=map.get(page.targetId);
        const invoke=async()=>{await this.check(root,known.generation,page);checkpoint();return this.upstream.call(name,translated,[page.targetId]);};
        let result;
        if(name==='take_screenshot'){
          const capture=this.captures.catch(()=>{}).then(async()=>{
            checkpoint();
            await this.check(root,known.generation,page);
            const prepared=await this.bridge.request('prepare_capture',{threadId:root,tabId:page.tabId,targetId:page.targetId,membershipId:page.membershipId});
            try{return await invoke();}
            finally{
              const event={event:'capture_tab_restoration',requestId:operations.getStore()?.id,thread:caller,tool:name};
              try{
                const finished=await operations.exit(()=>this.bridge.request<{restoration?:string}>('finish_capture',{threadId:root,token:prepared.token}));
                journal?.record({...event,code:finished.restoration??'UNREPORTED'});
              }catch(error){
                journal?.record({...event,code:'RESTORE_UNCONFIRMED'});
                throw error;
              }
            }
          });
          this.captures=capture.then(()=>{},()=>{});
          result=await capture;
        }else result=await invoke();
        const after=await this.check(root,known.generation,page);
        this.remember(root,known.generation,after.page);
        return outputReferences(result,args.pageId,epoch,map.get(page.targetId)!);
      });
    });
  }
  private async check(root:string,generation:string,page:Pick<Page,'tabId'|'targetId'|'membershipId'>){const checked=await this.bridge.request('check',{threadId:root,tabId:page.tabId,targetId:page.targetId,membershipId:page.membershipId});if(checked.generation!==generation)throw new Error('WORKSPACE_RESTORE_REQUIRED');if(checked.page.membershipId!==page.membershipId)throw new OperationError('PAGE_REFERENCE_EXPIRED',{outcome:'UNKNOWN'});return checked;}
  private async operate(root:string,caller:string,known:{key:string;version:number;generation:string;page:Page},tool:string,fn:()=>Promise<CallToolResult>){
    if(this.records[root].closePending===known.page.targetId)throw new OperationError('PAGE_CLOSE_PENDING',{outcome:'UNKNOWN'});
    const token=this.leases.begin(known.key,caller,known.version);let unknown=false;
    let receipt:ExecutionReceipt|undefined;
    try{await this.persist();await this.check(root,known.generation,known.page);const result=await fn();if(this.pages.has(known.key))this.leases.validate(token);return result;}
    catch(error:any){
      unknown=error.details?.outcome==='UNKNOWN'||/OUTCOME_UNKNOWN|PAGE_CLOSE_PENDING/.test(error.message);
      receipt=executionReceipt(error,root,known.page,tool);
      throw error;
    }
    finally{this.leases.finish(token,unknown,receipt);await this.persist();}
  }
  private async confirmUnknownExecution(key:string,lease:Lease,receipt:ExecutionReceipt){
    const [generation,targetId]=key.split('/');
    const membership=`${receipt.root}/${receipt.membershipId}`;
    if(targetId!==receipt.upstream.targetId||lease.membership!==membership)return false;
    try{
      if(!await this.upstream.checkPageExecution(receipt.upstream))return false;
      await this.check(receipt.root,generation,{...receipt,targetId});
      return this.upstream.epoch===receipt.upstream.epoch&&lease.membership===membership;
    }catch{
      return false;
    }
  }
  async checkUnknownExecutions(journal:Journal,now=Date.now()){
    const checks=Object.entries(this.leases.snapshot()).flatMap(([key,lease])=>{
      const check=lease.unknownCheck;
      if(!check||lease.executing||check.expiresAt>now)return [];
      return [{key,lease,check}];
    });
    const results=await Promise.allSettled(checks.map(async ({key,lease,check})=>{
      const receipt=check.receipt;
      const terminated=receipt!==undefined&&await this.confirmUnknownExecution(key,lease,receipt);
      const event=this.leases.completeUnknownCheck(key,check,terminated);
      if(!event)return false;
      await this.persist();
      journal.record({event,requestId:receipt?.requestId,thread:lease.owner,tool:receipt?.tool,outcome:'UNKNOWN'});
      return true;
    }));
    const error=results.find(result=>result.status==='rejected');
    if(error)throw error.reason;
    return results.some(result=>result.status==='fulfilled'&&result.value);
  }
  // Local admin entry only, while the broker maintenance socket is held. It
  // does not attach a controller or impersonate the original lease owner.
  async reconcileExecution(plan:ExecutionRecovery,journal:Journal){
    if((plan.tool!=='open_page'&&!(PAGE_TOOLS as readonly string[]).includes(plan.tool))||plan.tool==='handle_dialog'||typeof plan.closePage!=='boolean')throw new Error('EXECUTION_RECONCILE_INVALID_PLAN');
    return this.lock('family:'+plan.root,async()=>{
      await this.listing(plan.root);
      const known=await this.known(plan.root,plan.root,plan.pageId),row=this.leases.snapshot()[known.key];
      if(!row)throw new Error('EXECUTION_RECONCILE_STATE_CHANGED');
      const token={key:known.key,version:known.version,owner:row.owner},membership=row.membership;
      const validate=()=>{
        this.leases.validate(token);const current=this.leases.snapshot()[known.key];
        if(!current.unknown||current.executing||current.lastUsed!==plan.lastUsed||current.membership!==membership||membership!==`${plan.root}/${known.page.membershipId}`)throw new Error('EXECUTION_RECONCILE_STATE_CHANGED');
      };
      validate();
      const receipt=row.unknownCheck?.receipt;
      if(plan.tool==='open_page'&&!receipt)throw new Error('EXECUTION_RECONCILE_REQUEST_MISMATCH');
      if(receipt&&(receipt.requestId!==plan.requestId||receipt.tool!==plan.tool||receipt.root!==plan.root||receipt.membershipId!==known.page.membershipId||receipt.upstream.targetId!==known.page.targetId))throw new Error('EXECUTION_RECONCILE_REQUEST_MISMATCH');
      if(receipt&&receipt.upstream.epoch!==this.upstream.epoch)throw new Error('EXECUTION_RECONCILE_TRANSPORT_CHANGED');
      const startedAt=receipt?row.lastUsed:journal.unknownRequest(plan.requestId,token.owner,plan.tool,plan.lastUsed).startedAt;
      if(plan.closePage&&known.page.canClose===false)throw new Error('PAGE_CLOSE_PROTECTED');
      const proof=await this.upstream.drainExecution(known.page.targetId,plan.upstreamPid,startedAt);
      await this.check(plan.root,known.generation,known.page);validate();
      this.leases.reconcile(token,plan.lastUsed);await this.persist();
      journal.record({event:'execution_reconciled',requestId:plan.requestId,thread:token.owner,tool:plan.tool,outcome:'UNKNOWN'});await journal.flush();
      let closed=false;
      if(plan.closePage){
        const operation=this.leases.begin(known.key,token.owner,token.version);let unknown=false;
        try{
          await this.persist();await this.check(plan.root,known.generation,known.page);
          await this.bridge.request('close',{threadId:plan.root,tabId:known.page.tabId,targetId:known.page.targetId,membershipId:known.page.membershipId});
          closed=true;this.leases.invalidate(known.key);this.pages.delete(known.key);
        }catch(error:any){unknown=error.details?.outcome==='UNKNOWN'||/OUTCOME_UNKNOWN|PAGE_CLOSE_PENDING/.test(error.message);throw error;}
        finally{this.leases.finish(operation,unknown);await this.persist();}
        this.leases.release(known.key,token.owner,token.version);await this.persist();
      }
      const nativeListPages=await proof.readPages();
      const after=await this.listing(plan.root);
      if(closed&&after.pages.some(page=>page.targetId===known.page.targetId))throw new Error('PAGE_CLOSE_PENDING');
      return {requestId:plan.requestId,originalOutcome:'UNKNOWN',execution:'TERMINATED',terminalEvidence:proof.terminalEvidence,upstreamEpoch:proof.epoch,upstreamPageId:proof.upstreamPageId,pageId:plan.pageId,pageBefore:known.page,closed,released:closed,lease:{...this.leases.snapshot()[known.key]},workspace:after.workspace,nativeListPages};
    });
  }
  private idleSurplus(root:string,generation:string,pages:Page[],now:number){
    const groups=new Map<string,{page:Page;last:number}[]>();
    for(const page of pages){
      const service=page.reusable&&address(page.url)?.service;
      if(!service)continue;
      const key=this.key(root,generation,page);
      const last=this.leases.held(key)?now:this.leases.lastUsed(key);
      if(last===undefined)continue;
      const group=groups.get(service)??[];
      group.push({page,last});
      groups.set(service,group);
    }
    return [...groups.values()].flatMap(group=>{
      if(group.length<=KEEP_IDLE_TABS||group.some(row=>now-row.last<IDLE_SERVICE_MS))return [];
      return group.filter(row=>ordinary(row.page))
        .sort((a,b)=>Number(b.page.active)-Number(a.page.active)||b.last-a.last)
        .slice(KEEP_IDLE_TABS).filter(row=>!row.page.active).map(row=>row.page);
    });
  }
  private async trimIdle(root:string,record:Workspace,now:number){
    // The cached set only gates a Chrome read. Re-evaluate real membership and
    // leases before each removal, including after a sibling used another page.
    const cached=[...this.pages.values()].filter(p=>p.root===root&&p.generation===record.generation).map(p=>p.page);
    if(cached.length<=KEEP_IDLE_TABS||!this.idleSurplus(root,record.generation,cached,now).length)return;
    const {generation,pages}=await this.listing(root);
    if(record.closePending)return;
    while(pages.length>KEEP_IDLE_TABS){
      const [page]=this.idleSurplus(root,generation,pages,now);
      if(!page)break;
      const key=this.key(root,generation,page);
      record.closePending=page.targetId;
      try{
        const {closed}=await this.bridge.request('close_idle',{threadId:root,generation,tabId:page.tabId,
          targetId:page.targetId,membershipId:page.membershipId,url:page.url});
        delete record.closePending;
        if(!closed)break;
        this.leases.invalidate(key);
        this.pages.delete(key);
        pages.splice(pages.indexOf(page),1);
      }catch(error:any){
        if(error.details?.outcome==='NOT_STARTED')delete record.closePending;
        await this.persist();
        throw error;
      }
    }
    await this.persist();
  }
  async collect(now=Date.now()){
    const errors:unknown[]=[];
    for(const root of Object.keys(this.records))try{await this.lock('family:'+root,async()=>{
      const record=this.records[root];
      // An earlier session grants no cleanup authority until a caller resumes.
      if(record.generation!==this.bridge.generation||record.cleanupDone==='protected-released')return;
      const actors=new Map(Object.entries(this.actors).filter(([,actor])=>actor.root===root));
      if([...actors.keys()].some(caller=>this.controllers.attached(caller))){
        await this.trimIdle(root,record,now);
        return;
      }
      if(this.ttlMs===null&&this.closedThreadGraceMs===null)return;
      // A child may be the family's first browser caller. Its exit cannot prove
      // an unregistered root controller has ended; preserve that family.
      if(!this.actors[root])return;
      for(const actor of actors.values()){
        if(actor.detachedAt===null)return;
        if(actor.owner){if(!controllerExited(actor.owner))return;if(actor.closedAt===undefined){actor.closedAt=now;await this.persist();return;}if(this.closedThreadGraceMs!==null&&now-actor.closedAt<this.closedThreadGraceMs)return;}
        else if(this.ttlMs===null||now-actor.detachedAt<this.ttlMs)return;
      }
      // Calls can register a new or replacement actor while a Chrome read is pending.
      const reattached=()=>Object.entries(this.actors).some(([caller,actor])=>actor.root===root&&(actor!==actors.get(caller)||this.controllers.attached(caller)));
      const {generation,pages}=await this.listing(root);
      if(record.closePending)return;
      for(const page of pages){
        if(reattached())return;
        const key=this.key(root,generation,page);
        if(page.retained||this.leases.held(key))continue;
        const args={threadId:root,generation,tabId:page.tabId,targetId:page.targetId,membershipId:page.membershipId};
        if(page.canClose===false){
          await this.bridge.request('ungroup',args);
          this.leases.invalidate(key);
          continue;
        }
        try{await this.bridge.request('close',args);this.leases.invalidate(key);}
        catch(error:any){if(error.message!=='BRIDGE_DISCONNECTED')record.closePending=page.targetId;await this.persist();throw error;}
      }
      const remaining=(await this.listing(root)).pages;
      if(!reattached()&&remaining.every(page=>page.retained))record.cleanupDone='protected-released';
      await this.persist();
    });}catch(error){errors.push(error);}
    if(errors.length)throw errors[0];
  }
}
