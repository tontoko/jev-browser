import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { JevBrowser, JevDecisionEngine } from '../dist/index.js';
import { wireDecisionRequest } from '../dist/decision.js';
import { fixtureBrowser, engine, apiResult, extractionCandidates, extractionContext } from './helpers.mjs';
let browser;
before(async()=>{browser=await fixtureBrowser();});
after(async()=>{await browser?.close();});

// A deterministic 40-row table with a link per row and a 60-option select: the #37 measurement page.
const rows=Array.from({length:40},(_,i)=>`<tr><td>Customer ${i} Example Holdings</td><td>c${i}@example.com</td><td>${i%3?'Active':'Suspended'}</td><td><a href="/customers/${i}/details?tab=overview">Details</a></td><td><button type="button">Edit</button></td></tr>`).join('');
const options=Array.from({length:60},(_,i)=>`<option value="c${i}">Country number ${i}</option>`).join('');
const html=`<main><h1>Customers</h1><form aria-label="Filters"><label>Country <select name="country">${options}</select></label><button type="button">Apply</button></form>
<table><thead><tr><th>Name</th><th>Email</th><th>Status</th><th>Link</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table></main>`;
const limits={maxElements:400,maxTexts:400,maxCandidates:400};
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
async function page(t){
  const page=await browser.newPage();t.after(()=>page.close());
  await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:html}));
  await page.goto('http://fixture.test/customers');
  return page;
}
/** The real engine with a capturing fetch: the bytes that would be sent to Jev. */
function wire(){
  const requests=[];
  const fetch=async(_url,init)=>{const body=JSON.parse(init.body);requests.push(body);
    return Response.json(apiResult(body,q=>Object.hasOwn(q.criteria,'__none__')?'__none__':Object.keys(q.criteria)[0]));};
  return {requests,engine:new JevDecisionEngine({baseURL:'http://127.0.0.1:9/',fetch})};
}
// Element refs carry a per-snapshot nonce; everything else must match byte for byte, in the same key order.
const text=value=>JSON.stringify(value).replace(/"(id|sourceId)":"r[0-9a-f]+_/g,'"$1":"');
const withoutMainFrame=value=>JSON.parse(JSON.stringify(value,(key,child)=>key==='frame'&&child===0?undefined:child));

test('act/observe leave link URLs out and send the built request with only frame 0 omitted',async t=>{
  const seam=engine(()=> '__none__');
  const built=new JevBrowser({page:await page(t),engine:seam,...limits});
  const sent=wire();
  const onWire=new JevBrowser({page:await page(t),engine:sent.engine,...limits});
  t.after(async()=>{await built.close();await onWire.close();});
  await built.observe('Edit Customer 7');
  await onWire.observe('Edit Customer 7');
  const [request]=seam.requests,[body]=sent.requests;
  const small={state:body.state,questions:body.questions};
  t.diagnostic(`observe request: ${bytes(request)} bytes as built, ${bytes(small)} bytes on the wire`);
  // 0.13.0 sent ~99.5 KB for this page: 40 link URL entries plus frame 0 on every element and text.
  assert.ok(bytes(small)<90_000,`${bytes(small)} bytes`);
  assert.ok(!JSON.stringify(body).includes('/customers/7/details'));
  assert.ok(!request.state.page.texts.some(source=>source.attribute==='href'));
  assert.ok(request.state.page.texts.some(source=>source.frame===0));
  assert.ok(!/"frame":0\b/.test(JSON.stringify(small)));
  // Row contexts, default-valued flags and key order are untouched.
  assert.match(JSON.stringify(small),/"context":"Customer 7 Example Holdings/);
  assert.match(JSON.stringify(small),/"disabled":false/);
  assert.equal(text(small.state),text(withoutMainFrame(request.state)));
  assert.equal(text(small.questions),text(withoutMainFrame(request.questions)));
});

test('extract keeps link URLs on the wire',async t=>{
  const sent=wire();
  const core=new JevBrowser({page:await page(t),engine:sent.engine,...limits});t.after(()=>core.close());
  await core.extract('Details link of Customer 7',z.object({url:z.string()})).catch(error=>assert.equal(error.code,'EXTRACTION_MISSING'));
  const [request]=sent.requests;
  t.diagnostic(`extract request: ${bytes({state:request.state,questions:request.questions})} bytes on the wire`);
  assert.ok(JSON.stringify(request).includes('http://fixture.test/customers/7/details'));
});

test('the wire form only omits frame 0 and keeps every other field in order',()=>{
  const request={state:{page:{texts:[{id:'a',frame:0,text:'One',context:'Row',role:'cell'},{id:'b',frame:1,text:'Two',context:'Row',role:'cell'}]}},
    questions:{action:{type:'choice',instructions:'Choose',criteria:{a:{kind:'click',target:{id:'e',role:'button',name:'Save',context:'Row',frame:0,disabled:false}},__none__:'No match'}}}};
  const sent=wireDecisionRequest(request);
  assert.equal(JSON.stringify(sent),'{"state":{"page":{"texts":[{"id":"a","text":"One","context":"Row","role":"cell"},{"id":"b","frame":1,"text":"Two","context":"Row","role":"cell"}]}},"questions":{"action":{"type":"choice","instructions":"Choose","criteria":{"a":{"kind":"click","target":{"id":"e","role":"button","name":"Save","context":"Row","disabled":false}},"__none__":"No match"}}}}');
  // The caller's request is not mutated.
  assert.equal(request.state.page.texts[0].frame,0);
  const plain={state:{screen:'synthetic'},questions:{q:{type:'choice',instructions:'x',criteria:{a:'A'}}}};
  assert.equal(JSON.stringify(wireDecisionRequest(plain)),JSON.stringify(plain));
});

test('link URLs have their own budget and no longer crowd displayed text out of maxTexts',async t=>{
  const page=await browser.newPage();t.after(()=>page.close());
  await page.setContent(`<main>${Array.from({length:30},(_,i)=>`<p>Note ${i}</p>`).join('')}${Array.from({length:20},(_,i)=>`<a href="/n/${i}">Link ${i}</a>`).join('')}</main>`);
  const core=new JevBrowser({page,engine:engine(()=> '__none__')});t.after(()=>core.close());
  const snapshot=await core.snapshot({maxTexts:50});
  assert.equal(snapshot.truncatedTexts,false);
  assert.equal(snapshot.texts.filter(source=>source.attribute==='href').length,20);
  assert.equal(snapshot.texts.filter(source=>source.attribute!=='href').length,50);
  const tight=await core.snapshot({maxTexts:10});
  assert.equal(tight.truncatedTexts,true);
  assert.equal(tight.texts.filter(source=>source.attribute==='href').length,10);
  assert.equal(tight.texts.filter(source=>source.attribute!=='href').length,10);
});

test('act and observe fail with OBSERVATION_LIMIT before any provider call when the request exceeds 128 KiB',async t=>{
  const page=await browser.newPage();t.after(()=>page.close());
  await page.setContent(`<ul>${Array.from({length:400},(_,i)=>`<li>Item ${i} ${'unique words '.repeat(35)}${i}<button>Open ${i}</button></li>`).join('')}</ul>`);
  const seam=engine(()=> '__none__');
  const core=new JevBrowser({page,engine:seam,maxElements:1000,maxTexts:2000,maxCandidates:1000});t.after(()=>core.close());
  await assert.rejects(core.act('Open item 7'),error=>error.code==='OBSERVATION_LIMIT'&&/128 KiB/.test(error.message));
  await assert.rejects(core.observe('Open item 7'),error=>error.code==='OBSERVATION_LIMIT');
  assert.equal(seam.requests.length,0);
});

test('a hosted input token rejection surfaces as OBSERVATION_LIMIT on every decision path',async t=>{
  // The #37 page is ~86 KB on the wire: under the 128 KiB pre-check, but hosted Jev rejects it by token count.
  let calls=0;
  const decisions=new JevDecisionEngine({baseURL:'http://127.0.0.1:9/',fetch:async()=>{calls++;return Response.json({detail:{error_type:'max_tokens_exceeded'}},{status:400});}});
  const core=new JevBrowser({page:await page(t),engine:decisions,...limits});
  t.after(()=>core.close());
  const paths={
    observe:()=>core.observe('Edit Customer 7'),
    act:()=>core.act('Edit Customer 7'),
    run:()=>core.run('Edit Customer 7'),
    extract:()=>core.extract('Customer names',z.object({names:z.array(z.string())})),
    locateSemantic:()=>core.locateSemantic('The edit button of Customer 7'),
    compareSemantic:()=>core.compareSemantic({actual:{description:'The status of Customer 7'},expected:'Active'},{maxCandidates:1000}),
  };
  for(const [name,call] of Object.entries(paths)){
    const before=calls;
    const error=await call().then(()=>undefined,e=>e);
    assert.equal(error?.code,'OBSERVATION_LIMIT',`${name}: ${error?.code} ${error?.message}`);
    assert.equal(error.retryable,false,name);
    assert.match(error.message,/Narrow scope or exclude, or lower maxElements\/maxTexts\/maxCandidates/,name);
    assert.ok(calls>before,`${name} reached the provider`);
  }
});

test('4-field flat extraction on the #37 40-row table fits in 1 request under 128 KiB with sourceId references',async t=>{
  const sent=wire();
  const core=new JevBrowser({page:await page(t),engine:sent.engine,...limits});t.after(()=>core.close());
  await core.extract('Read Customer 7 details',z.object({name:z.string(),email:z.string(),status:z.string(),detailsUrl:z.string()})).catch(error=>assert.equal(error.code,'EXTRACTION_MISSING'));
  assert.equal(sent.requests.length,1);
  const [body]=sent.requests;
  const wireRequest={state:body.state,questions:body.questions};
  const totalBytes=bytes(wireRequest);
  t.diagnostic(`4-field flat extract: ${totalBytes} bytes in ${sent.requests.length} request`);
  assert.ok(totalBytes<=128*1024,`${totalBytes} bytes exceeds 128 KiB`);
  const rowSource=body.state.sources.find(source=>source.text==='Customer 7 Example Holdings');
  assert.ok(rowSource,'expected Customer 7 source in state.sources');
  assert.equal(JSON.stringify(wireRequest).split(rowSource.context).length-1,JSON.stringify(body.state.sources).split(rowSource.context).length-1,'source context must appear only in state.sources');
  assert.equal(JSON.stringify(body.questions).includes(rowSource.context),false,'questions must not repeat source context');
  const sourceById=new Map(body.state.sources.map(source=>[source.id,source]));
  for(const question of Object.values(body.questions)){
    assert.match(question.instructions,/state\.sources/);
    for(const [id,candidate] of Object.entries(question.criteria)){
      if(id==='__none__')continue;
      const source=sourceById.get(candidate.sourceId);
      assert.ok(source,'candidate must reference state.sources by sourceId');
      assert.equal('text' in candidate,false,'criteria must not repeat source.text');
      assert.equal('context' in candidate,false,'criteria must not repeat source.context');
      if(Object.hasOwn(candidate,'value'))assert.notEqual(candidate.value,source.text,'value is only sent when distinct from source.text');
      else assert.deepEqual(candidate,{sourceId:source.id});
    }
  }
});

test('sibling nested-object extraction shares one state.sources table and lifts shared metadata',async t=>{
  const seam=engine((question,request)=>{
    const wanted=question.instructions.includes('shipping.')?'c8@example.com':'c7@example.com';
    const field=question.instructions.includes('.name')?(question.instructions.includes('shipping.')?'Customer 8 Example Holdings':'Customer 7 Example Holdings'):wanted;
    return extractionCandidates(question,request).find(([,candidate])=>candidate?.value===field)?.[0]??'__none__';
  });
  const core=new JevBrowser({page:await page(t),engine:seam,...limits});t.after(()=>core.close());
  const result=await core.extract('Read billing and shipping contacts',z.object({
    billing:z.object({name:z.string(),email:z.string()}),
    shipping:z.object({name:z.string(),email:z.string()}),
  }));
  assert.deepEqual(result.data,{
    billing:{name:'Customer 7 Example Holdings',email:'c7@example.com'},
    shipping:{name:'Customer 8 Example Holdings',email:'c8@example.com'},
  });
  assert.equal(seam.requests.length,1);
  const [request]=seam.requests;
  assert.ok(bytes(request)<=128*1024,`${bytes(request)} bytes exceeds 128 KiB`);
  assert.equal(request.state.contexts,undefined,'identical sibling source tables should not duplicate under state.contexts');
  assert.equal(request.state.url,'http://fixture.test/customers');
  assert.equal(request.state.task,'Read billing and shipping contacts');
  const rowSource=request.state.sources.find(source=>source.text==='Customer 7 Example Holdings');
  assert.equal(JSON.stringify(request).split(rowSource.context).length-1,JSON.stringify(request.state.sources).split(rowSource.context).length-1,'source context must appear only once in shared state.sources');
  assert.equal(JSON.stringify(request.questions).includes(rowSource.context),false,'sibling object questions must not repeat source context');
});

test('array record inclusion sends each record.context once and row reads keep strict isolation without repeating metadata',async t=>{
  const seam=engine((question,request)=>{
    const candidates=extractionCandidates(question,request);
    if('include' in question.criteria){
      const include=candidates.find(([id])=>id==='include')?.[1];
      return include?.record?.includes('Customer 7 Example Holdings')||include?.record?.includes('Customer 8 Example Holdings')?'include':'exclude';
    }
    const target=question.instructions.includes('"email"')?'@example.com':'Example Holdings';
    return candidates.find(([,candidate])=>typeof candidate?.value==='string'&&candidate.value.includes(target))?.[0]??'__none__';
  });
  const core=new JevBrowser({page:await page(t),engine:seam,...limits});t.after(()=>core.close());
  const result=await core.extract('Read Customer 7 and Customer 8',z.array(z.object({name:z.string(),email:z.string()})),{recordsScope:'tbody tr'});
  assert.deepEqual(result.data,[
    {name:'Customer 7 Example Holdings',email:'c7@example.com'},
    {name:'Customer 8 Example Holdings',email:'c8@example.com'},
  ]);
  assert.equal(seam.requests.length,2);
  const [inclusionRequest,rowRequest]=seam.requests;
  const serializedInclusion=JSON.stringify(inclusionRequest);
  for(const record of inclusionRequest.state.records){
    assert.equal(serializedInclusion.split(record.context).length-1,1,'each record.context must appear once in record inclusion');
  }
  for(const question of Object.values(inclusionRequest.questions)){
    assert.deepEqual(Object.keys(question.criteria.include),['recordId']);
  }
  assert.equal(rowRequest.state.url,'http://fixture.test/customers');
  assert.equal(rowRequest.state.task,'Read Customer 7 and Customer 8');
  assert.equal(Object.keys(rowRequest.state.contexts).length,2);
  for(const ctx of Object.values(rowRequest.state.contexts)){
    assert.equal('url' in ctx,false,'row context must not repeat url');
    assert.equal('title' in ctx,false,'row context must not repeat title');
    assert.equal('task' in ctx,false,'row context must not repeat task');
  }
  for(const question of Object.values(rowRequest.questions)){
    const ctx=extractionContext(question,rowRequest);
    const ids=new Set(ctx.sources.map(source=>source.id));
    for(const [id,candidate] of Object.entries(question.criteria)){
      if(id==='__none__')continue;
      assert.ok(ids.has(candidate.sourceId),'row question must only reference its own row sources');
    }
  }
});
