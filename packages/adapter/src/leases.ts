import {LeaseStatus} from '../../protocol/src/contracts.js';
import {OperationError} from './operation.js';
import type {PageExecution} from './upstream.js';

export const LEASE_MS=5*60_000;
export const UNKNOWN_LEASE_MS=60_000;
const UNKNOWN_CHECK_LIMIT=3;
export type ExecutionReceipt={requestId:string;tool:string;root:string;tabId:number;membershipId:string;upstream:PageExecution};
type UnknownCheck={expiresAt:number;attempts:number;receipt?:ExecutionReceipt};
export type Lease={version:number;owner:string;lastUsed:number;expiresAt:number;executing:number;unknown:boolean;membership?:string;unknownCheck?:UnknownCheck};
export class PageLeases {
  private rows=new Map<string,Lease>();
  private memberships=new Map<string,string>();
  // A session loss changes handles, but an in-flight CDP target may survive.
  // Keep its original lease and receipt in place for finish/reconciliation.
  private executions=new Map<string,Set<Lease>>();
  private trackExecution(key:string,row:Lease){
    const target=key.slice(key.indexOf('/')+1);
    const rows=this.executions.get(target);
    if(row.executing||row.unknown){
      if(rows)rows.add(row);
      else this.executions.set(target,new Set([row]));
    }else if(rows){
      rows.delete(row);
      if(!rows.size)this.executions.delete(target);
    }
  }
  private otherExecution(key:string){
    const rows=this.executions.get(key.slice(key.indexOf('/')+1));
    if(rows)for(const row of rows)if(row!==this.rows.get(key))return row;
  }
  constructor(private now=()=>Date.now()){}
  load(rows:Record<string,Lease>={}){
    let initialized=false;
    for(const [key,row] of Object.entries(rows)){
      const unknown=row.unknown||row.executing>0;
      const unknownCheck=unknown?(row.unknownCheck??{expiresAt:this.now()+UNKNOWN_LEASE_MS,attempts:0}):undefined;
      if(unknown&&!row.unknownCheck)initialized=true;
      const loaded={...row,unknown,executing:0,unknownCheck};
      this.rows.set(key,loaded);
      if(unknown)this.trackExecution(key,loaded);
    }
    return initialized;
  }
  snapshot(){return Object.fromEntries(this.rows);}
  bind(key:string,membership:string){
    const row=this.rows.get(key),previous=row?.membership??this.memberships.get(key);
    if(previous&&previous!==membership)this.invalidate(key);
    this.memberships.set(key,membership);if(row)row.membership=membership;
  }
  rebind(token:{key:string;version:number;owner:string},membership:string){
    this.validate(token);const row=this.rows.get(token.key)!;
    if(row.unknown)throw new OperationError('PAGE_EXECUTION_UNKNOWN',{outcome:'UNKNOWN',nextAction:'wait_3_minutes_then_list_pages'});
    if(row.executing!==1)throw new OperationError('PAGE_REFERENCE_EXPIRED',{outcome:'UNKNOWN',nextAction:'list_pages_then_read_fresh_state'});
    // A successful explicit move transfers its still-held target grant. A list
    // may already have observed the new membership and invalidated the old one.
    this.memberships.set(token.key,membership);row.membership=membership;
    row.lastUsed=this.now();row.expiresAt=row.lastUsed+LEASE_MS;
  }
  private available(row:Lease){return !row.unknown&&!row.executing&&this.now()>=row.expiresAt;}
  view(key:string,caller:string){
    const row=this.otherExecution(key)??this.rows.get(key);
    if(!row)return {visible:true,version:1,status:LeaseStatus.AVAILABLE};
    if(this.available(row))return {visible:true,version:row.version+1,status:LeaseStatus.AVAILABLE};
    return {visible:row.owner===caller,version:row.version,status:row.unknown?LeaseStatus.UNKNOWN:LeaseStatus.OWNED,expiresAt:row.unknownCheck?.expiresAt??row.expiresAt};
  }
  lastUsed(key:string){return this.rows.get(key)?.lastUsed;}
  begin(key:string,caller:string,version:number,repurpose=false){
    this.checkOtherExecution(key);
    const old=this.rows.get(key),view=this.view(key,caller);
    if(old?.executing&&(repurpose||old.expiresAt===0))throw new OperationError('PAGE_OPERATION_IN_PROGRESS',{outcome:'NOT_STARTED'});
    if(old?.unknown)throw new OperationError('PAGE_EXECUTION_UNKNOWN',{outcome:'UNKNOWN',nextAction:'wait_3_minutes_then_list_pages'});
    if(!view.visible)throw new OperationError('PAGE_LEASE_BUSY',{outcome:'NOT_STARTED',nextAction:'list_pages'});
    if(view.version!==version)throw new OperationError('PAGE_LEASE_EXPIRED',{outcome:'NOT_STARTED',nextAction:'list_pages_then_read_fresh_state'});
    // An AVAILABLE handle already advertises the next grant. Skip that
    // version as well when a tab changes purpose, even for the same caller.
    if(repurpose)version++;
    const now=this.now();
    const row=old&&old.version===version?old:{version,owner:caller,lastUsed:now,expiresAt:now+LEASE_MS,executing:0,unknown:false,membership:this.memberships.get(key)};
    row.owner=caller;row.lastUsed=now;row.expiresAt=now+LEASE_MS;row.executing++;this.rows.set(key,row);
    this.trackExecution(key,row);
    return {key,version,owner:caller,newGrant:!old||old.version!==version};
  }
  validate(token:{key:string;version:number;owner:string}){
    const row=this.rows.get(token.key);
    if(!row||row.version!==token.version||row.owner!==token.owner)throw new OperationError('PAGE_REFERENCE_EXPIRED',{outcome:'UNKNOWN',nextAction:'list_pages_then_read_fresh_state'});
  }
  finish(token:{key:string;version:number;owner:string},unknown=false,receipt?:ExecutionReceipt){
    const row=this.rows.get(token.key);if(!row||row.version!==token.version||row.owner!==token.owner)return;
    row.executing=Math.max(0,row.executing-1);
    if(unknown&&!row.unknown){
      row.unknown=true;
      row.unknownCheck={expiresAt:this.now()+UNKNOWN_LEASE_MS,attempts:0,receipt};
    }
    this.trackExecution(token.key,row);
  }
  completeUnknownCheck(key:string,check:UnknownCheck,terminated:boolean){
    const row=this.rows.get(key);
    if(!row?.unknown||row.executing||row.unknownCheck!==check)return;
    const attempts=check.attempts+1;
    if(!terminated&&attempts<UNKNOWN_CHECK_LIMIT){
      row.unknownCheck={...check,attempts,expiresAt:this.now()+UNKNOWN_LEASE_MS};
      return 'execution_check_unknown';
    }
    row.unknown=false;
    delete row.unknownCheck;
    this.trackExecution(key,row);
    return terminated?'execution_reconciled':'execution_protection_expired';
  }
  reconcile(token:{key:string;version:number;owner:string},lastUsed:number){
    this.validate(token);const row=this.rows.get(token.key)!;
    if(!row.unknown||row.executing||row.lastUsed!==lastUsed)throw new Error('EXECUTION_RECONCILE_STATE_CHANGED');
    row.unknown=false;delete row.unknownCheck;row.expiresAt=this.now()+LEASE_MS;
    this.trackExecution(token.key,row);
  }
  private checkOtherExecution(key:string){
    const row=this.otherExecution(key);
    if(row?.unknown)throw new OperationError('PAGE_EXECUTION_UNKNOWN',{outcome:'UNKNOWN',nextAction:'wait_3_minutes_then_list_pages'});
    if(row)throw new OperationError('PAGE_OPERATION_IN_PROGRESS',{outcome:'NOT_STARTED'});
  }
  release(key:string,caller:string,version:number){
    this.checkOtherExecution(key);
    const row=this.rows.get(key);if(!row)return;
    if(row.owner!==caller)throw new Error('PAGE_LEASE_BUSY');
    if(row.version!==version)throw new Error('PAGE_LEASE_EXPIRED');
    if(row.executing||row.unknown)throw new Error(row.unknown?'PAGE_EXECUTION_UNKNOWN':'PAGE_OPERATION_IN_PROGRESS');
    row.expiresAt=0;
  }
  invalidate(key:string){const row=this.rows.get(key);if(row)row.expiresAt=0;}
  held(key:string){const row=this.otherExecution(key)??this.rows.get(key);return !!row&&!this.available(row);}
}
