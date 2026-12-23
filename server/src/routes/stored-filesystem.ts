import { Hono } from 'hono';
import type { RelayEnv } from '../auth/authorization.js';
import { createRequireStoredUserSession } from '../auth/stored-session.js';
import type { CoreStoragePort } from '../storage/contracts.js';
import { StorageContractError } from '../storage/command-boundary.js';
import type { StoredFilesystem } from '../services/stored-filesystem.js';
import { presentApiError } from '../contracts/index.js';
import { isHostBrowserRequest, isLocalFilePreviewRequest } from '../http-client-ip.js';
import { UnverifiedFileLinksError, unverifiedFileLinksMessage } from '../services/file-preview-policy.js';
import { canRevealInExplorer } from '../services/windows-explorer.js';
export function createStoredFilesystemRouter(options:{port:CoreStoragePort;service:Pick<StoredFilesystem,'request'>}){
  const router=new Hono<RelayEnv>();router.use('*',createRequireStoredUserSession(options.port));
  for(const [method,paths] of [['GET',['/browse','/browse-files','/metadata','/git-diff','/read','/preview-pdf-source','/preview-spreadsheet-sheet','/preview-image-source']],['POST',['/directories','/authorize-file','/authorize-host-files','/revoke-file','/reveal-in-explorer']]] as const){
    for(const route of paths)router.on(method,route,async c=>{
      try{
        let body:string|undefined;
        const requestUrl = new URL(c.req.url);
        let search = requestUrl.search;
        const allowExplorer = (route === '/metadata' || route === '/reveal-in-explorer')
          && process.platform === 'win32'
          && c.get('relayActor')?.role === 'admin'
          && isHostBrowserRequest(c);
        if (route === '/reveal-in-explorer' && (!allowExplorer || c.req.header('origin') !== requestUrl.origin)) {
          throw new StorageContractError('FORBIDDEN');
        }
        if(method==='POST'){
          const reader=c.req.raw.body?.getReader(),chunks:Uint8Array[]=[];let size=0;
          if(reader)try{while(true){const next=await reader.read();if(next.done)break;size+=next.value.byteLength;if(size>128*1024){await reader.cancel();throw new StorageContractError('PAYLOAD_TOO_LARGE');}chunks.push(next.value);}}finally{reader.releaseLock();}
          body=Buffer.concat(chunks).toString('utf8');
        }
        if (route === '/reveal-in-explorer') {
          let input;
          try { input = JSON.parse(body ?? ''); } catch { throw new StorageContractError('INVALID_ARGUMENT'); }
          if (typeof input?.path !== 'string' || (input.accessToken !== undefined && typeof input.accessToken !== 'string')) {
            throw new StorageContractError('INVALID_ARGUMENT');
          }
          const query = new URLSearchParams({ path: input.path });
          if (input.accessToken) query.set('accessToken', input.accessToken);
          search = '?' + query.toString();
          body = undefined;
        }
        const result=await options.service.request(c.get('relayStoragePrincipal')!,route+search,method,body,method==='GET'&&isLocalFilePreviewRequest(c));
        if (route === '/metadata' && result.ok && allowExplorer) {
          const metadata = await result.json();
          return c.json({
            ...metadata,
            ...(typeof metadata.path === 'string' && canRevealInExplorer(metadata.path) ? { canRevealInExplorer: true } : {}),
          }, 200, { 'Cache-Control': 'private, no-store' });
        }
        result.headers.set('Cache-Control','private, no-store');return result;
      }catch(error){
        const code=error instanceof StorageContractError?error.code:'STORAGE_UNAVAILABLE';
        const message=error instanceof UnverifiedFileLinksError?unverifiedFileLinksMessage
          :code==='NOT_FOUND'?'文件不存在或已被移动，请确认路径并重新选择文件。':'文件操作暂时不可用，请刷新状态核对';
        c.header('Cache-Control','private, no-store');
        return c.json(presentApiError(message,{code}),code==='FORBIDDEN'?403:code==='NOT_FOUND'?404:code==='CONFLICT'?409:code==='INVALID_ARGUMENT'?400:code==='PAYLOAD_TOO_LARGE'?413:503);
      }
    });
  }return router;
}
