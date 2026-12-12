import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/client';
import {httpServer} from './helpers.mjs';

const cli=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
const DEFAULT_TIMEOUT_MS=15_000;
const FAILED_STARTUP_TIMEOUT_MS=2_000;

function createChildStdioTransport(args) {
  let child, buffer='', closed=false;
  const transport={
    child:null,
    onmessage:undefined,
    onerror:undefined,
    onclose:undefined,
    async start() {
      child=spawn(process.execPath,args,{
        env:{...process.env,JEV_API_KEY:'',TYPESAFE_API_KEY:''},
        stdio:['pipe','pipe','pipe'],
      });
      transport.child=child;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data',chunk=>{
        buffer+=chunk;
        let index=buffer.indexOf('\n');
        while(index!==-1) {
          const line=buffer.slice(0,index).replace(/\r$/,'');
          buffer=buffer.slice(index+1);
          if(line) {
            try { transport.onmessage?.(JSON.parse(line)); }
            catch(error) { transport.onerror?.(error); }
          }
          index=buffer.indexOf('\n');
        }
      });
      child.once('error',error=>transport.onerror?.(error));
      child.once('close',()=>{
        if(!closed) { closed=true; transport.onclose?.(); }
      });
    },
    async send(message) {
      if(!child?.stdin?.writable) throw new Error('MCP child stdin is not writable');
      await new Promise((resolve,reject)=>{
        child.stdin.write(`${JSON.stringify(message)}\n`,error=>error?reject(error):resolve());
      });
    },
    async close() {
      if(!child) return;
      if(child.exitCode===null&&child.signalCode===null) {
        const exited=new Promise(resolve=>child.once('exit',resolve));
        try { child.stdin.end(); } catch {}
        const done=await Promise.race([exited.then(()=>true),delay(2000).then(()=>false)]);
        if(!done&&child.exitCode===null&&child.signalCode===null) {
          try { child.kill('SIGTERM'); } catch {}
          const terminated=await Promise.race([exited.then(()=>true),delay(2000).then(()=>false)]);
          if(!terminated&&child.exitCode===null&&child.signalCode===null) {
            try { child.kill('SIGKILL'); } catch {}
          }
        }
      }
      if(!closed) { closed=true; transport.onclose?.(); }
    },
  };
  return transport;
}

async function connect(t,site,{screenOnly=true,timeoutMs=DEFAULT_TIMEOUT_MS}={}) {
  const transport=createChildStdioTransport([
    cli,'mcp',...(screenOnly?['--screen-only']:[]),'--url',site.url+'/journey','--timeout-ms',String(timeoutMs),
  ]);
  const client=new Client({name:'screen-lifecycle',version:'1'});
  t.after(async()=>{await client.close();await site.close();});
  await client.connect(transport);
  return {client,child:transport.child};
}
const look=client=>client.callTool({name:'browser_screen',arguments:{action:'look'}});

// The held navigation would only end by timing out after NAVIGATION_TIMEOUT_MS. EOF cancels it at once, but
// the process then waits for Chromium's own graceful exit (Browser.close until the process is gone), which
// took up to 5.7 s on Windows CI runners (and 1.4-2.2 s on a loaded Linux host) while the cancellation itself
// took under 10 ms. EXIT_BUDGET_MS absorbs that platform shutdown time and stays far below the timeout, so
// an exit inside it still proves EOF cancelled the navigation instead of waiting for it.
const NAVIGATION_TIMEOUT_MS=60_000, EXIT_BUDGET_MS=20_000;
test('MCP stdin shutdown cancels a held trusted startup navigation promptly',{timeout:NAVIGATION_TIMEOUT_MS},async t=>{
  let requested;
  const navigationRequested=new Promise(resolve=>{requested=resolve;});
  const site=await httpServer(()=>{requested();});
  const {client,child}=await connect(t,site,{timeoutMs:NAVIGATION_TIMEOUT_MS});
  const pending=look(client).catch(error=>error);
  await navigationRequested;
  // End only stdin, without the client's later forced process termination masking a leaked browser.
  const exited=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
  child.stdin.end();
  const result=await Promise.race([exited,delay(EXIT_BUDGET_MS).then(()=>null)]);
  assert.deepEqual(result,{code:0,signal:null},'EOF must close the owned browser while initial navigation is pending');
  // The server may exit before its reply is flushed; a delivered reply must report the cancellation, not a timeout.
  const reply=await pending, text=reply?.content?.find(item=>item.type==='text')?.text;
  if(text)assert.match(JSON.parse(text).error.code,/^(CANCELLED|CLOSED)$/);
});

for(const screenOnly of [true,false]) {
  test(`MCP close ${screenOnly?'is final in screen-only mode':'preserves ordinary lazy restart'}`,async t=>{
    let visits=0;
    const site=await httpServer((req,res)=>{
      if(req.url==='/journey')visits++;
      res.setHeader('content-type','text/html');res.end('<p>Visible journey</p>');
    });
    const {client}=await connect(t,site,{screenOnly});
    assert.notEqual((await look(client)).isError,true);
    const closed=await client.callTool({name:'browser_close',arguments:{}});
    assert.equal(closed.structuredContent.status,'closed');
    const next=await look(client);
    if(screenOnly){
      assert.equal(next.isError,true);
      assert.equal(JSON.parse(next.content.find(item=>item.type==='text').text).error.code,'CLOSED');
      assert.equal(visits,1,'a closed visual journey must not be silently replayed');
    } else {
      assert.notEqual(next.isError,true);assert.equal(visits,2);
    }
  });
}

test('a failed MCP startup is not automatically launched or navigated again',async t=>{
  let requests=0;
  const site=await httpServer(()=>{requests++;});
  const {client}=await connect(t,site,{timeoutMs:FAILED_STARTUP_TIMEOUT_MS});
  assert.equal((await look(client)).isError,true);
  const afterFailure=requests;assert.ok(afterFailure>0);
  assert.equal((await look(client)).isError,true);
  assert.equal(requests,afterFailure);
});
