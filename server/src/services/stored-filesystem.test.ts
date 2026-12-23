import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fixture } from '../storage/storage-fixture.test-support.js';
import { StorageWorkerClient } from '../storage/worker-client.js';
import { FileAccessGrants } from '../file-access.js';
import { StoredFilesystem } from './stored-filesystem.js';
import { hashSessionToken } from '../auth/session.js';
import { Hono } from 'hono';
import { PDFDocument } from 'pdf-lib';
import { createStoredFilesystemRouter } from '../routes/stored-filesystem.js';

test('Native filesystem Worker preserves previews and host grants with current account/project fences',async()=>{
  const f=fixture(),project=path.join(f.directory,'project'),host=path.join(f.directory,'host.txt');await fs.mkdir(project);await fs.writeFile(path.join(project,'inside.txt'),'synthetic text');await fs.writeFile(host,'host text');
  f.mutate(`UPDATE projects SET path='${project.replaceAll("'","''")}' WHERE id='project'`);
  const port=await StorageWorkerClient.open({filename:f.filename,storeId:'store',generation:1,initialize:true}),grants=new FileAccessGrants();
  let revokeBeforeDispatch=false;
  let editBeforeDispatch: (() => Promise<void>) | undefined;
  const revealedFiles: string[] = [];
  const service=new StoredFilesystem({port,grants,assertExclusiveWriter:async()=>{
    if(revokeBeforeDispatch)f.mutate("UPDATE users SET disabled_at=1 WHERE id='owner'");
    await editBeforeDispatch?.();
  },revealFile:async file=>{revealedFiles.push(file);}});
  const owner={kind:'user' as const,userId:'owner',authSessionHash:hashSessionToken('synthetic-files-owner')},other={...owner,userId:'other',authSessionHash:hashSessionToken('synthetic-files-other')};
  f.mutate(`UPDATE auth_sessions SET token_hash='${owner.authSessionHash}' WHERE user_id='owner';UPDATE auth_sessions SET token_hash='${other.authSessionHash}' WHERE user_id='other';UPDATE auth_sessions SET token_hash='${hashSessionToken('synthetic-files-admin')}' WHERE user_id='admin'`);
  const read=(file:string,token?:string)=>'/read?'+new URLSearchParams({path:file,...(token?{accessToken:token}:{})});
  try{
    assert.ok((await port.readFrontendAccess({principal:owner,resource:null}))?.allowed);
    assert.ok((await port.listProjects({principal:owner,scope:'mine'})).some(value=>value.path===project));
    const text=await service.request(owner,read(path.join(project,'inside.txt')),'GET');assert.equal(text.status,200);assert.equal((await text.json() as any).content,'synthetic text');
    const missing=path.join(project,'ChatView-old.js');
    await assert.rejects(service.request(owner,read(missing),'GET'),{code:'NOT_FOUND'});
    await assert.rejects(service.request(owner,'/metadata?'+new URLSearchParams({path:missing}),'GET'),{code:'NOT_FOUND'});
    await assert.rejects(service.request(owner,read(path.join(project,'inside.txt','nested.js')),'GET'),{code:'NOT_FOUND'});
    const app=new Hono().route('/api/filesystem',createStoredFilesystemRouter({port,service}));
    const notFound=await app.request('/api/filesystem'+read(missing),{headers:{cookie:'relay_session=synthetic-files-owner'}});
    assert.equal(notFound.status,404);
    assert.equal(notFound.headers.get('Cache-Control'),'private, no-store');
    const errorText=JSON.stringify(await notFound.json());
    assert.match(errorText,/文件不存在或已被移动/);
    assert.match(errorText,/NOT_FOUND/);
    assert.equal(errorText.includes(f.directory),false);
    assert.equal(errorText.includes('ChatView-old.js'),false);
    const currentJs=path.join(project,'ChatView-current.js'),jsContent='const payload="'+'x'.repeat(300*1024)+'";';
    await fs.writeFile(currentJs,jsContent);
    const jsResult=await service.request(owner,read(currentJs),'GET');
    assert.equal(jsResult.status,200);
    assert.equal((await jsResult.json() as any).content,jsContent);
    const largeText = path.join(project, 'large.txt');
    const largeContent = 'a'.repeat(3 * 1024 * 1024 + 1);
    await fs.writeFile(largeText, largeContent);
    const preview = async (host: string, peer?: string, clientAddress?: string) => {
      const response = await app.request(`http://${host}/api/filesystem${read(largeText)}`, {
        headers: {
          cookie: 'relay_session=synthetic-files-owner',
          'x-forwarded-for': '192.168.1.10',
          ...(clientAddress ? { 'x-relay-client-address': clientAddress } : {}),
        },
      }, { incoming: { socket: { remoteAddress: peer } } });
      assert.equal(response.status, 200);
      return await response.json() as { content: string; truncated?: boolean };
    };
    assert.equal((await preview('localhost', '::1', '::ffff:127.0.0.1')).content, largeContent);
    assert.equal((await preview('192.168.1.2:9081', '127.0.0.1', '192.168.1.10')).content, largeContent);
    assert.equal((await preview('[fd12::2]:9081', '::1', 'fd12::10')).content, largeContent);
    assert.equal((await preview('relay.example', '127.0.0.1', '192.168.1.10')).truncated, true);
    assert.equal((await preview('192.168.1.2:9081', '127.0.0.1', '203.0.113.10')).truncated, true);
    assert.equal((await preview('192.168.1.2:9081', '203.0.113.10', '192.168.1.10')).truncated, true);
    assert.equal((await preview('localhost', '::1')).truncated, true);
    assert.equal((await preview('localhost', '::1', 'invalid-ip')).truncated, true);
    assert.equal((await preview('localhost')).truncated, true);
    if (process.platform === 'win32') {
      const inside = path.join(project, '文件 名, 示例.txt');
      await fs.writeFile(inside, 'preview');
      const localEnv = { incoming: { socket: { remoteAddress: '127.0.0.1' } } };
      const adminHeaders = { cookie: 'relay_session=synthetic-files-admin', 'x-relay-client-address': '127.0.0.1' };
      const metadata = (origin: string, headers = adminHeaders) =>
        app.request(origin + '/api/filesystem/metadata?' + new URLSearchParams({path:inside}), {headers}, localEnv);
      const reveal = (origin: string, file = inside, headers: Record<string, string> = {}, accessToken?: string) =>
        app.request(origin + '/api/filesystem/reveal-in-explorer', {
          method: 'POST', headers: { ...adminHeaders, origin, 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ path: file, accessToken }),
        }, localEnv);
      for (const origin of ['http://localhost:9081', 'http://127.0.0.1:9081']) {
        assert.equal((await (await metadata(origin)).json() as {canRevealInExplorer?: boolean}).canRevealInExplorer, true);
        assert.equal((await reveal(origin, inside.replaceAll('\\', '/'))).status, 200);
      }
      const localOrigin = 'http://localhost:9081';
      const lanHeaders = { ...adminHeaders, 'x-relay-client-address': '192.168.1.10' };
      assert.equal((await (await metadata(localOrigin, lanHeaders)).json() as {canRevealInExplorer?: boolean}).canRevealInExplorer, undefined);
      assert.equal((await reveal(localOrigin, inside, lanHeaders)).status, 403);
      assert.equal((await reveal('http://192.168.1.2:9081')).status, 403);
      assert.equal((await reveal(localOrigin, inside, {'x-forwarded-host': 'relay.example'})).status, 403);
      assert.equal((await reveal(localOrigin, inside, {origin: 'http://localhost:9000'})).status, 403);
      assert.equal((await reveal(localOrigin, inside, {cookie: 'relay_session=synthetic-files-owner'})).status, 403);
      assert.equal((await reveal(localOrigin, missing)).status, 404);
      assert.equal((await reveal(localOrigin, host)).status, 403);
      const token = grants.grant(await fs.realpath(host), 'admin');
      assert.equal((await reveal(localOrigin, host, {}, token)).status, 200);
      grants.revoke(token, 'admin');
      assert.equal((await reveal(localOrigin, host, {}, token)).status, 403);
      assert.deepEqual(revealedFiles, [await fs.realpath(inside), await fs.realpath(inside), await fs.realpath(host)]);
    }
    const cacheHeaders = { cookie: 'relay_session=synthetic-files-owner' };
    const readCached = (version: string, file = largeText) => app.request(
      'https://relay.example/api/filesystem' + read(file) + '&previewVersion=' + encodeURIComponent(version),
      { headers: cacheHeaders },
    );
    const initialTime = new Date('2026-01-01T00:00:00Z');
    await fs.utimes(largeText, initialTime, initialTime);
    const cacheable = await readCached('');
    assert.equal(cacheable.headers.get('Cache-Control'), 'private, no-store');
    const initial = await cacheable.json() as { content: string; truncated: boolean; previewVersion: string };
    assert.equal(initial.truncated, true);
    assert.ok(initial.previewVersion);
    const unchanged = await readCached(initial.previewVersion);
    assert.deepEqual(await unchanged.json(), { type: 'preview-not-modified', previewVersion: initial.previewVersion });
    editBeforeDispatch = async () => {
      await fs.writeFile(largeText, 'b' + largeContent.slice(1));
      await fs.utimes(largeText, initialTime, initialTime);
    };
    try {
      await assert.rejects(service.request(owner, read(largeText) + '&previewVersion=' + initial.previewVersion, 'GET'), { code: 'CONFLICT' });
    } finally {
      editBeforeDispatch = undefined;
    }
    const changed = await (await readCached(initial.previewVersion)).json() as typeof initial;
    assert.notEqual(changed.previewVersion, initial.previewVersion);
    assert.equal(changed.truncated, true);
    assert.ok(changed.content.startsWith('b'));
    await fs.unlink(largeText);
    assert.equal((await readCached(changed.previewVersion)).status, 404);
    const pdfPath = path.join(project, 'large.pdf');
    const pdf = await PDFDocument.create();
    const page = pdf.addPage();
    const comments = Buffer.from('% preview fixture\n'.repeat(200_000));
    page.node.addContentStream(pdf.context.register(pdf.context.stream(comments)));
    await fs.writeFile(pdfPath, await pdf.save());
    const pdfSource = '?'+new URLSearchParams({ path: pdfPath });
    const pdfHeaders = { cookie: 'relay_session=synthetic-files-owner', 'x-relay-client-address': '192.168.1.10' };
    const env = { incoming: { socket: { remoteAddress: '127.0.0.1' } } };
    const publicPdf = await app.request('https://relay.example/api/filesystem/preview-pdf-source'+pdfSource, { headers: pdfHeaders }, env);
    assert.equal(publicPdf.status, 400);
    const localPdf = await app.request('http://192.168.1.2/api/filesystem/preview-pdf-source'+pdfSource, { headers: pdfHeaders }, env);
    assert.equal(localPdf.status, 200);
    assert.equal(localPdf.headers.get('Content-Type'), 'application/pdf');
    assert.ok((await localPdf.arrayBuffer()).byteLength > 3 * 1024 * 1024);
    const denied=await service.request(owner,read(host),'GET');assert.equal(denied.status,403);
    const journal=path.join(project,'.relay_upload','.promotions','intent.json');await fs.mkdir(path.dirname(journal),{recursive:true});await fs.writeFile(journal,'private');
    const journalToken=grants.grant(journal,'owner');await assert.rejects(service.request(owner,read(journal,journalToken),'GET'),{code:'FORBIDDEN'});
    const authorized=await service.request(owner,'/authorize-host-files','POST',JSON.stringify({paths:[host]}));assert.equal(authorized.status,200);
    const attachment=(await authorized.json() as any).attachments[0];assert.equal(grants.allows(host,attachment.accessToken,'owner'),true);
    assert.equal((await service.request(owner,read(host,attachment.accessToken),'GET')).status,200);
    assert.equal((await service.request(other,read(host,attachment.accessToken),'GET')).status,403);
    await service.request(owner,'/revoke-file','POST',JSON.stringify({accessToken:attachment.accessToken}));assert.equal(grants.allows(host,attachment.accessToken,'owner'),false);
    const created=await service.request(owner,'/directories','POST',JSON.stringify({parentPath:project,name:'child'}));assert.equal(created.status,200);assert.equal((await fs.stat(path.join(project,'child'))).isDirectory(),true);
    revokeBeforeDispatch=true;await assert.rejects(service.request(owner,read(path.join(project,'inside.txt')),'GET'),/FORBIDDEN/);
  }finally{await service.close();await port.close();f.cleanup();}
});
