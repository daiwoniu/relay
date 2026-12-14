import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserContext } from 'playwright-core';
import { InteractivePage } from './interactive.js';
import type { withEdgeContext } from './edge.js';

test('one isolated page, same-origin GET only, title and stable references checked after approval', async t => {
  let opened = 0, clicks = 0, label = 'INPUT text Search', url = 'https://example.org/', value = '';
  let allow = false;
  let route!: (r: unknown) => Promise<void>;
  const handle = { evaluate: async () => label, dispose() {}, click: async () => { clicks++; }, fill: async (s:string) => {value=s;} };
  const page = {
    goto: async () => ({ok:()=>true}), title:async ()=>'Example Domain', url:()=>url,
    setDefaultTimeout(){}, once(){}, screenshot:async()=>Buffer.from('test'),
    locator:()=>({evaluate:async()=>'body',count:async()=>1,nth:()=>({elementHandle:async()=>({...handle,dispose:async()=>{}})})}),
  };
  const edge:typeof withEdgeContext = async (visible,_signal,profile,work,_busy,host) => {
    assert.equal(visible,false); assert.equal(profile,undefined); assert.equal(host,'example.org');
    opened++;
    return work({ newPage:async()=>page,on(){},routeWebSocket(){},route:(_s:string,fn:typeof route)=>{route=fn;} } as unknown as BrowserContext);
  };
  const session = new InteractivePage(new URL(url),async()=>allow,edge);
  t.after(()=>session.close());
  assert.match((await session.run('snapshot')).text,/Example Domain.*\nbody\n\[1\]/);
  async function permitted(dest:string, method='GET'){
    let ok=false;
    await route({ request:()=>({url:()=>dest,method:()=>method}), continue:()=>{ok=true;},abort(){} });
    return ok;
  }
  assert.equal(await permitted(url),true);
  assert.equal(await permitted(url,'POST'),false);
  assert.equal(await permitted('https://other.org'),false);
  assert.equal(await permitted('http://127.0.0.1'),false);
  await session.run('click',1);
  assert.equal(clicks,0);
  allow=true;
  await session.run('fill',1,'test');
  assert.equal(value,'test');
  await session.run('click',1);
  assert.equal(clicks,0);
  await session.run('click',2);
  assert.equal(clicks,1);
  label='BUTTON Delete';
  await session.run('click',3);
  assert.equal(clicks,1);
  assert.ok((await session.run('screenshot')).jpeg);
  url='https://other.org';
  assert.equal((await session.run('screenshot')).jpeg,undefined);
  assert.equal(opened,1);
  session.close();
  await assert.rejects(session.run('snapshot'));
});
