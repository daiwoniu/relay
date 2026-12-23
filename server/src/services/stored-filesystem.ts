import { effectivePreviewPreferences } from '../contracts/preview-preferences.js';
import {randomUUID} from 'node:crypto';
import {recordCommittedOperation} from '../analytics/command-collector.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { FileAccessGrants } from '../file-access.js';
import type { CoreStoragePort,StoragePrincipal } from '../storage/contracts.js';
import { parseStoragePrincipal,StorageContractError,canonicalJson } from '../storage/command-boundary.js';
import { isPathInsideRoots } from '../routes/filesystem-core.js';
import { assertOutsidePrivateUploadPaths, sameFileSnapshot, verifyLocalFileLinks, type FileSnapshot } from './file-preview-policy.js';
import { canRevealInExplorer, revealInExplorer } from './windows-explorer.js';

type Principal=Extract<StoragePrincipal,{kind:'user'}>;
const reads=new Set(['/metadata','/git-diff','/read','/preview-pdf-source','/preview-spreadsheet-sheet','/preview-image-source']);
const gets=new Set([...reads,'/browse','/browse-files']),posts=new Set(['/directories','/authorize-file','/authorize-host-files','/revoke-file','/reveal-in-explorer']);
type Proof=FileSnapshot & {path:string;realPath:string};
/** Bounded physical IO ownership: an HTTP timeout never releases a still-running file operation's slot. */
export class StoredFilesystem{
  private closed=false;private readonly active=new Set<Promise<unknown>>();
  constructor(private readonly options:{port:CoreStoragePort;grants:Pick<FileAccessGrants,'allows'|'grant'|'revoke'>;assertExclusiveWriter:()=>Promise<void>;timeoutMs?:number;revealFile?:typeof revealInExplorer}){
    this.options=Object.freeze({...options});
    if(options.timeoutMs!==undefined&&(!Number.isSafeInteger(options.timeoutMs)||options.timeoutMs<1||options.timeoutMs>300000))throw new StorageContractError('INVALID_ARGUMENT');
  }
  request(raw:Principal,url:string,method:string,body?:string,localPreview=false){
    if(this.closed)return Promise.reject(new StorageContractError('NOT_SUBMITTED'));
    if(this.active.size>=4)return Promise.reject(new StorageContractError('OVERLOADED'));
    let timedOut=false,timer:ReturnType<typeof setTimeout>;
    const work=this.run(raw,url,method,body,localPreview,()=>!timedOut&&!this.closed).catch(error=>{
      // Native preflight/postflight IO must retain a missing-file outcome instead
      // of turning a stale path into a generic service outage. Never expose raw paths.
      if(['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code??''))throw new StorageContractError('NOT_FOUND');
      throw error;
    });this.active.add(work);
    const deadline=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{timedOut=true;reject(new StorageContractError('STORAGE_UNAVAILABLE'));},this.options.timeoutMs??30000);timer.unref();});
    void work.finally(()=>{clearTimeout(timer);this.active.delete(work);}).catch(()=>undefined);
    return Promise.race([work,deadline]);
  }
  private async run(raw:Principal,rawUrl:string,method:string,body:string|undefined,localPreview:boolean,current:()=>boolean){
    const parsed=parseStoragePrincipal(raw);if(parsed.kind!=='user')throw new StorageContractError('FORBIDDEN');const principal=parsed;
    const url=new URL(rawUrl,'http://native-files');
    if(rawUrl.length>65536||!rawUrl.startsWith('/')||url.origin!=='http://native-files'||!(method==='GET'?gets:method==='POST'?posts:new Set()).has(url.pathname)||Buffer.byteLength(body??'')>128*1024)throw new StorageContractError('INVALID_ARGUMENT');
    const reveal = url.pathname === '/reveal-in-explorer';
    const access=async()=>{const value=await this.options.port.readFrontendAccess({principal,resource:null});if(!value?.allowed)throw new StorageContractError('FORBIDDEN');return value.user;};
    const roots=async()=>{const user=await access(),projects=await this.options.port.listProjects({principal,scope:user.role==='admin'?'all':'mine'});
      return projects.filter(project=>user.role==='admin'||project.owner?.id===principal.userId).map(project=>({id:project.id,path:project.path})).sort((a,b)=>a.id.localeCompare(b.id));};
    const user=await access(),beforeRoots=await roots();let proof:Proof|null=null,allowedPath:string|null=null;
    if (reveal && user.role !== 'admin') throw new StorageContractError('FORBIDDEN');
    if(reads.has(url.pathname)||reveal){
      const supplied=url.searchParams.get('path');if(!supplied||!path.isAbsolute(supplied))throw new StorageContractError('INVALID_ARGUMENT');
      if (reveal && !canRevealInExplorer(supplied)) throw new StorageContractError('INVALID_ARGUMENT');
      const realPath=await fs.realpath(supplied),stat=await fs.lstat(realPath,{bigint:true});
      if (reveal && !canRevealInExplorer(realPath)) throw new StorageContractError('INVALID_ARGUMENT');
      if(!stat.isFile()||stat.isSymbolicLink())throw new StorageContractError('CONFLICT');
      assertOutsidePrivateUploadPaths(supplied, realPath);
      if(this.options.grants.allows(realPath,url.searchParams.get('accessToken')??undefined,principal.userId))allowedPath=realPath;
      await verifyLocalFileLinks(realPath, stat, async directory => {
        const resolvedRoots = await Promise.all(beforeRoots.map(root => fs.realpath(root.path).catch(() => null)));
        const projectRoots = resolvedRoots.filter(root => root !== null);
        if (isPathInsideRoots(directory, projectRoots)) return true;
        if (!allowedPath && !isPathInsideRoots(realPath, projectRoots)) throw new StorageContractError('FORBIDDEN');
        return false;
      });
      const {dev,ino,size,mtimeNs,ctimeNs,nlink}=stat;
      proof={path:supplied,realPath,dev,ino,size,mtimeNs,ctimeNs,nlink};
    }
    await this.options.assertExclusiveWriter();if(!current())throw new StorageContractError('NOT_SUBMITTED');
    const preferences=['/read','/preview-pdf-source','/preview-spreadsheet-sheet'].includes(url.pathname)?effectivePreviewPreferences(await this.options.port.readPreviewPreferences({principal}),user.role==='admin'):undefined;
    if(!current())throw new StorageContractError('NOT_SUBMITTED');
    // Use the same Worker authorization as metadata before asking the desktop to reveal the file.
    const worker=new Worker(new URL('./filesystem-worker-bootstrap.mjs',import.meta.url),{workerData:{previewPreferences:preferences,localPreview,actor:{userId:principal.userId,role:user.role},roots:beforeRoots.map(root=>root.path),allowedPath,url:(reveal?'/metadata':url.pathname)+url.search,method:reveal?'GET':method,body,proof}});
    let result:any;
    try{result=await new Promise<any>((resolve,reject)=>{worker.once('message',resolve);worker.once('error',()=>reject(new StorageContractError('STORAGE_UNAVAILABLE')));worker.once('exit',()=>reject(new StorageContractError('STORAGE_UNAVAILABLE')));});}
    finally{await worker.terminate();}
    const localPdf = localPreview && url.pathname === '/preview-pdf-source' && new Headers(result?.headers).get('Content-Type') === 'application/pdf';
    if(!result?.ok||!(result.body instanceof ArrayBuffer)||(!localPdf&&result.body.byteLength>32*1024*1024))throw new StorageContractError('CONFLICT');
    const currentUser = await access();
    if (reveal && currentUser.role !== 'admin') throw new StorageContractError('FORBIDDEN');
    if(canonicalJson(await roots())!==canonicalJson(beforeRoots))throw new StorageContractError('CONFLICT');
    if(proof){const realPath=await fs.realpath(proof.path),stat=await fs.lstat(realPath,{bigint:true});if(realPath!==proof.realPath||!stat.isFile()||!sameFileSnapshot(proof,stat))throw new StorageContractError('CONFLICT');}
    if(allowedPath&&!this.options.grants.allows(allowedPath,url.searchParams.get('accessToken')??undefined,principal.userId))throw new StorageContractError('FORBIDDEN');
    if(!current())throw new StorageContractError('NOT_SUBMITTED');
    if (reveal && proof && result.status === 200) {
      await (this.options.revealFile ?? revealInExplorer)(proof.realPath);
      recordCommittedOperation('file_preview', 'reveal_in_explorer', randomUUID());
      return Response.json({ ok: true });
    }
    let output:BodyInit=new Uint8Array(result.body);
    if(result.grants?.length){
      if(result.grants.length>10||!['/authorize-file','/authorize-host-files'].includes(url.pathname)||result.status!==200)throw new StorageContractError('CONFLICT');
      const replacements=new Map<string,string>(),parsed=JSON.parse(Buffer.from(result.body).toString('utf8'));
      for(const grant of result.grants){const realPath=await fs.realpath(grant.path),stat=await fs.lstat(realPath);if(realPath!==grant.path||!stat.isFile()||stat.isSymbolicLink())throw new StorageContractError('CONFLICT');}
      await access();if(!current())throw new StorageContractError('NOT_SUBMITTED');
      for(const grant of result.grants)replacements.set(grant.token,this.options.grants.grant(grant.path,principal.userId));
      if(parsed.accessToken)parsed.accessToken=replacements.get(parsed.accessToken);
      for(const file of parsed.attachments??[])file.accessToken=replacements.get(file.accessToken);
      output=JSON.stringify(parsed);
      recordCommittedOperation(url.pathname==='/authorize-file'?'file_preview':'attachments','authorize',randomUUID());
    }
    if(result.revoked?.length){if(result.revoked.length!==1||url.pathname!=='/revoke-file')throw new StorageContractError('CONFLICT');this.options.grants.revoke(result.revoked[0],principal.userId);}
    // This route returns 200 only after the filesystem worker's mkdir has completed.
    if(url.pathname==='/directories'&&result.status===200)recordCommittedOperation('attachments','create_directory',randomUUID());
    return new Response(output,{status:result.status,headers:result.headers});
  }
  async close(){this.closed=true;await Promise.allSettled([...this.active]);}
}
