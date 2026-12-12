import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {JevBrowser} from '../dist/index.js';
import {fixtureBrowser,httpServer} from './helpers.mjs';
let browser,server,root;
before(async()=>{
 browser=await fixtureBrowser();root=await mkdtemp(join(tmpdir(),'jev-native-'));
 server=await httpServer((req,res)=>{
  if(req.url==='/download'){res.setHeader('Content-Type','application/octet-stream');res.setHeader('Content-Disposition','attachment; filename="sample.txt"');res.end('downloaded');return;}
  res.setHeader('Content-Type','text/html');res.end('<h1>'+req.url+'</h1><a href="/two">Next</a><label>Email<input></label><button onclick="document.body.dataset.saved=1">Save</button>');
 });
});
after(async()=>{await server?.close();await browser?.close();await rm(root,{recursive:true,force:true});});
async function fixture(t,html,options={}){
 const context=await browser.newContext({acceptDownloads:true});const page=await context.newPage();
 const core=new JevBrowser({page,fileRoots:[root],outputDir:root,...options});
 t.after(async()=>{await core.close();await context.close();});
 if(html!==undefined)await page.setContent(html);return {core,page,context};
}
test('snapshot references drive native actions without a Jev key',async t=>{
 const {core,page}=await fixture(t,'<label>Email<input></label><button onclick="this.dataset.hit=1">Save</button>');
 const s=await core.snapshot();const field=s.elements.find(e=>e.name==='Email');
 await core.native({command:'type',target:field.id,text:'local@example.invalid'});
 assert.equal(await page.locator('input').inputValue(),'local@example.invalid');
 await core.native({command:'click',target:'button'});assert.equal(await page.locator('button').getAttribute('data-hit'),'1');
});
test('old snapshot refs cannot accidentally resolve to a new node',async t=>{
 const {core}=await fixture(t,'<button>Old</button>');const a=await core.snapshot();await core.page.setContent('<button>New</button>');await core.snapshot();
 await assert.rejects(core.native({command:'click',target:a.elements[0].id}),{code:'STALE_TARGET'});
});
test('history navigation and reload use the same Page',async t=>{
 const {core}=await fixture(t);await core.goto(server.url+'/one');await core.native({command:'navigate',url:server.url+'/two'});
 await core.native({command:'navigate_back'});assert.ok(core.page.url().endsWith('/one'));
 await core.native({command:'navigate_forward'});assert.ok(core.page.url().endsWith('/two'));await core.native({command:'reload'});
});
test('tabs are listed selected and closed while borrowed context survives',async t=>{
 const {core,page,context}=await fixture(t,'<p>First</p>');await core.native({command:'tabs',action:'new',url:server.url+'/new'});
 const list=await core.native({command:'tabs',action:'list'});assert.equal(list.tabs.length,2);assert.notEqual(core.page,page);
 await core.native({command:'tabs',action:'select',index:0});assert.equal(core.page,page);
 await core.native({command:'tabs',action:'close',index:1});assert.equal(context.pages().length,1);
 await core.close();assert.equal(page.isClosed(),false);
});
test('native form filling select check and assertions preserve values',async t=>{
 const {core,page}=await fixture(t,'<label>Name<input id=name></label><select id=plan><option value=a>A</option><option value=b>B</option></select><input id=agree type=checkbox>');
 await core.native({command:'fill_form',fields:[{target:'#name',type:'textbox',value:'Teacher'},{target:'#plan',type:'combobox',value:'b'},{target:'#agree',type:'checkbox',value:true}]});
 await core.native({command:'assert',target:'#name',property:'value',expected:'Teacher'});assert.equal(await page.locator('#plan').inputValue(),'b');assert.equal(await page.locator('#agree').isChecked(),true);
 await assert.rejects(core.native({command:'assert',target:'#name',property:'value',expected:'Wrong'}),{code:'ASSERTION_FAILED'});
});
test('native assertions raise target errors instead of reporting a mismatch',async t=>{
 const {core}=await fixture(t,'<button>A</button><button>B</button>');
 // Two matches are a caller error, not evidence that the element is hidden.
 await assert.rejects(core.native({command:'assert',target:'button',property:'visible'}),error=>error.code==='AMBIGUOUS_TARGET'&&/strict mode violation/.test(error.message));
 await core.native({command:'assert',target:'button >> nth=1',property:'text',expected:'B'});
});
test('a Playwright wait that times out inside the assertion window keeps polling as an unmet expectation',async t=>{
 const {core,page}=await fixture(t,'<p>Start</p>');page.setDefaultTimeout(100);
 await assert.rejects(core.native({command:'assert',target:'#missing',property:'text',expected:'Later'},{timeoutMs:1000}),{code:'ASSERTION_FAILED'});
 await page.evaluate(()=>setTimeout(()=>document.body.insertAdjacentHTML('beforeend','<span id=later>Later</span>'),300));
 await core.native({command:'assert',target:'#later',property:'text',expected:'Later'});
});
test('pending native dialogs can be answered after a click',async t=>{
 const {core,page}=await fixture(t,'<button onclick="document.body.dataset.answer=prompt(\'Name?\')">Prompt</button>');
 const result=await core.native({command:'click',target:'button'});assert.equal(result.status,'dialog');assert.equal(result.dialog.type,'prompt');
 await core.native({command:'handle_dialog',accept:true,promptText:'Accepted'});assert.equal(await page.locator('body').getAttribute('data-answer'),'Accepted');
});
test('uploads are bounded to configured roots',async t=>{
 const {core,page}=await fixture(t,'<input type=file>');const path=join(root,'upload.txt');await writeFile(path,'upload content');
 await core.native({command:'file_upload',target:'input',paths:[path]});assert.equal(await page.locator('input').evaluate(e=>e.files[0].name),'upload.txt');
 const outside=await mkdtemp(join(tmpdir(),'jev-outside-'));t.after(()=>rm(outside,{recursive:true,force:true}));
 const unshared=join(outside,'unshared.txt');await writeFile(unshared,'not granted');
 await assert.rejects(core.native({command:'file_upload',target:'input',paths:[unshared]}),{code:'FILE_ACCESS_DENIED'});
 assert.equal(await page.locator('input').evaluate(e=>e.files[0].name),'upload.txt');
});
test('output paths cannot escape the artifact directory',async t=>{
 const {core}=await fixture(t,'<p>Screenshot</p>');await assert.rejects(core.native({command:'take_screenshot',filename:'../escape.png'}),{code:'FILE_ACCESS_DENIED'});
 const r=await core.native({command:'take_screenshot',filename:'screen.png'});assert.equal((await readFile(r.path)).subarray(1,4).toString(),'PNG');
});
test('downloads use explicitly selected artifact paths',async t=>{
 const {core,page}=await fixture(t);await core.goto(server.url);await page.evaluate(()=>{const a=document.createElement('a');a.href='/download';a.textContent='Download';document.body.append(a);});
 // A click completing is not the download event. Register before the action.
 const downloaded=page.waitForEvent('download');
 await core.native({command:'click',target:'text=Download'});await downloaded;
 const list=await core.native({command:'downloads',action:'list'});assert.equal(list.downloads.length,1);
 const saved=await core.native({command:'downloads',action:'save',index:0,filename:'received.txt'});assert.equal(await readFile(saved.path,'utf8'),'downloaded');
});
test('console and network metadata are collected without a model call',async t=>{
 const {core,page}=await fixture(t);await core.goto(server.url+'/logs');await page.evaluate(()=>console.warn('synthetic warning'));
 const logs=await core.native({command:'console_messages'});assert.ok(logs.messages.some(m=>m.text==='synthetic warning'));
 const network=await core.native({command:'network_requests'});assert.ok(network.requests.some(r=>r.url.endsWith('/logs')));
});
test('page evaluation is opt-in and is never a hidden fallback',async t=>{
 const {core}=await fixture(t,'<h1>Title</h1>');await assert.rejects(core.native({command:'evaluate',function:'() => document.title'}),{code:'CAPABILITY_DISABLED'});
 const enabled=new JevBrowser({page:core.page,allowEvaluate:true});t.after(()=>enabled.close());
 assert.equal((await enabled.native({command:'evaluate',function:'() => document.querySelector("h1").textContent'})).value,'Title');
});
test('native local and session storage operations stay in the selected page',async t=>{
 const {core}=await fixture(t);await core.goto(server.url);
 await core.native({command:'storage',area:'local',action:'set',name:'lesson',value:'gamba'});
 assert.equal((await core.native({command:'storage',area:'local',action:'get',name:'lesson'})).value,'gamba');
 await core.native({command:'storage',area:'local',action:'delete',name:'lesson'});assert.equal((await core.native({command:'storage',area:'local',action:'get',name:'lesson'})).value,null);
});
test('trace recording and deterministic routing use Playwright primitives',async t=>{
 const {core,page}=await fixture(t);await core.native({command:'trace',action:'start'});
 await core.native({command:'route',action:'fulfill',pattern:'**/mock',body:'<h1>Mocked</h1>',contentType:'text/html'});
 await core.goto(server.url+'/mock');assert.equal(await page.locator('h1').textContent(),'Mocked');
 const trace=await core.native({command:'trace',action:'stop',filename:'native-trace.zip'});assert.ok((await readFile(trace.path)).length>0);
});
test('native operation authorization cannot be bypassed through raw selectors',async t=>{
 const {core,page}=await fixture(t,'<button onclick="this.dataset.hit=1">Denied</button>',{allowCommand:()=>false});
 await assert.rejects(core.native({command:'click',target:'button'}),{code:'ACTION_DENIED'});assert.equal(await page.locator('button').getAttribute('data-hit'),null);
});
test('ASSERTION_FAILED includes sanitized property, expected, actual, and timeout metadata',async t=>{
 const secret='sk-proj-abc123DEF456ghi789JKL012';
 const longText=`${'x'.repeat(240)} ${secret}`;
 const {core,page}=await fixture(t,`<input id=name value="Teacher"><input id=pw type=password value="top-secret-pw"><p id=leak>${longText}</p>`);
 page.setDefaultTimeout(100);
 const valErr=await core.native({command:'assert',target:'#name',property:'value',expected:'Wrong'},{timeoutMs:600}).then(()=>assert.fail('value assert resolved'),e=>e);
 assert.equal(valErr.code,'ASSERTION_FAILED');
 assert.deepEqual(valErr.details,{property:'value',expected:'Wrong',actual:'Teacher'});

 const timeoutErr=await core.native({command:'assert',target:'#missing',property:'text',expected:'Later'},{timeoutMs:600}).then(()=>assert.fail('missing assert resolved'),e=>e);
 assert.equal(timeoutErr.code,'ASSERTION_FAILED');
 assert.deepEqual(timeoutErr.details,{property:'text',expected:'Later',actual:null,timedOut:true});

 const leakErr=await core.native({command:'assert',target:'#leak',property:'text',expected:'expected'},{timeoutMs:600}).then(()=>assert.fail('leak assert resolved'),e=>e);
 assert.equal(leakErr.code,'ASSERTION_FAILED');
 assert.equal(leakErr.details.property,'text');
 assert.equal(leakErr.details.expected,'expected');
 assert.equal(leakErr.details.actual.includes(secret),false);
 assert.equal(leakErr.details.actual.length,200);
 assert.ok(leakErr.details.actual.endsWith('…'));

 const pwErr=await core.native({command:'assert',target:'#pw',property:'value',expected:'guessed-pw'},{timeoutMs:600}).then(()=>assert.fail('pw assert resolved'),e=>e);
 assert.equal(pwErr.code,'ASSERTION_FAILED');
 assert.deepEqual(pwErr.details,{property:'value',expected:'[REDACTED]',actual:'[REDACTED]'});

 await core.goto(`${server.url}/secret-path?token=PRIVATE_QUERY#PRIVATE_FRAG`);
 const urlErr=await core.native({command:'assert',property:'url',expected:`${server.url}/other?api_key=abc#hash`},{timeoutMs:600}).then(()=>assert.fail('url assert resolved'),e=>e);
 assert.equal(urlErr.code,'ASSERTION_FAILED');
 assert.deepEqual(urlErr.details,{property:'url',expected:`${server.url}/other`,actual:`${server.url}/secret-path`});
});
test('fill_form distinguishes NOT_FOUND, AMBIGUOUS_TARGET, and STALE_TARGET with fieldIndex',async t=>{
 const {core,page}=await fixture(t,'<input id=first value="keep"><input class=dup><input class=dup>');
 const notFound=await core.native({command:'fill_form',fields:[
  {target:'#first',type:'textbox',value:'changed'},
  {target:'#missing',type:'textbox',value:'x'},
  {target:'.dup',type:'textbox',value:'y'},
 ]}).then(()=>assert.fail('fill_form missing resolved'),e=>e);
 assert.equal(notFound.code,'NOT_FOUND');
 assert.deepEqual(notFound.details,{fieldIndex:1,matchCount:0});
 assert.equal(await page.locator('#first').inputValue(),'keep');

 const ambiguous=await core.native({command:'fill_form',fields:[
  {target:'#first',type:'textbox',value:'changed'},
  {target:'.dup',type:'textbox',value:'y'},
 ]}).then(()=>assert.fail('fill_form ambiguous resolved'),e=>e);
 assert.equal(ambiguous.code,'AMBIGUOUS_TARGET');
 assert.deepEqual(ambiguous.details,{fieldIndex:1,matchCount:2});
 assert.equal(await page.locator('#first').inputValue(),'keep');

 const snap=await core.snapshot();
 const staleRef=snap.elements[0].id;
 await page.setContent('<input id=first value="fresh">');
 await core.snapshot();
 const stale=await core.native({command:'fill_form',fields:[
  {target:'#first',type:'textbox',value:'changed'},
  {ref:staleRef,type:'textbox',value:'y'},
 ]}).then(()=>assert.fail('fill_form stale resolved'),e=>e);
 assert.equal(stale.code,'STALE_TARGET');
 assert.deepEqual(stale.details,{ref:staleRef,reason:'expired',fieldIndex:1});
 assert.equal(await page.locator('#first').inputValue(),'fresh');
});
test('CAPABILITY_DISABLED and STALE_TARGET include structured recovery details',async t=>{
 const {core}=await fixture(t,'<button>One</button>');
 const evalErr=await core.native({command:'evaluate',function:'() => 1'}).then(()=>assert.fail('evaluate resolved'),e=>e);
 assert.equal(evalErr.code,'CAPABILITY_DISABLED');
 assert.deepEqual(evalErr.details,{capability:'evaluate'});

 const initErr=await core.native({command:'init_script',script:'window.__x=1'}).then(()=>assert.fail('init_script resolved'),e=>e);
 assert.equal(initErr.code,'CAPABILITY_DISABLED');
 assert.deepEqual(initErr.details,{capability:'evaluate'});

 const snap1=await core.snapshot();
 const expiredId=snap1.elements[0].id;
 await core.page.setContent('<button>Two</button>');
 await core.snapshot();
 const expiredErr=await core.native({command:'click',target:expiredId}).then(()=>assert.fail('expired ref resolved'),e=>e);
 assert.equal(expiredErr.code,'STALE_TARGET');
 assert.deepEqual(expiredErr.details,{ref:expiredId,reason:'expired'});

 await core.goto(`${server.url}/page-a`);
 const snap2=await core.snapshot();
 const navId=snap2.elements[0].id;
 await core.page.goto(`${server.url}/page-b`);
 const navErr=await core.native({command:'click',target:navId}).then(()=>assert.fail('url_changed ref resolved'),e=>e);
 assert.equal(navErr.code,'STALE_TARGET');
 assert.deepEqual(navErr.details,{ref:navId,reason:'url_changed'});

 const scopeErr=await core.snapshot({scope:navId}).then(()=>assert.fail('stale scope ref resolved'),e=>e);
 assert.equal(scopeErr.code,'STALE_TARGET');
 assert.deepEqual(scopeErr.details,{ref:navId,scope:true,reason:'url_changed'});
});
