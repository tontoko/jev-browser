import {test} from 'node:test';
import assert from 'node:assert/strict';
import {verifyReadback} from '../dist/completion.js';
import {flattenInputs} from '../dist/bindings.js';
const inputs=()=>flattenInputs({email:'fixture@example.invalid',name:'Fixture Name'}).map(i=>({...i,applied:true}));
const snapshot={id:'snapshot',url:'https://example.invalid/new',title:'Contacts',elements:[],scroll:{y:0,maxY:0,height:720},truncated:false,truncatedTexts:false,truncatedElements:false,
 texts:[{id:'label',frame:0,text:'Email',context:'Email fixture@example.invalid',role:'term'}, {id:'email',frame:0,text:'fixture@example.invalid',context:'Email fixture@example.invalid',role:'definition'},{id:'name',frame:0,text:'Fixture Name',context:'Name Fixture Name',role:'definition'},{id:'status',frame:0,text:'Created',context:'Created',role:'status'}],
 records:[{id:'record',frame:0,textIds:['label','email','name'],context:'Email fixture@example.invalid Name Fixture Name',readOnly:true}]};
test('readback: each field sees value evidence and causal context, not label-only sources',async()=>{
 const result=await verifyReadback(new Map(),snapshot,'Create the contact',inputs(),async request=>{
   assert.deepEqual(Object.keys(request.questions.read_0.criteria).sort(),['__none__','email','name']);
   assert.deepEqual(Object.keys(request.questions.read_1.criteria).sort(),['__none__','email','name']);
   assert.equal(request.state.commit.attempted,true);
   assert.ok(request.state.inputs.every(input=>input.applied===true));
   assert.ok(request.state.page.texts.some(text=>text.id==='status'));
   return {answers:{completion:{choice:'complete',confidence:1},read_0:{choice:'email',confidence:1},read_1:{choice:'name',confidence:1}}};
 });
 assert.equal(result.stage,'final');assert.deepEqual(result.verification.readback,['/email','/name']);
});
test('readback: locally verified evidence permits an explicit continue classification',async()=>{
 const result=await verifyReadback(new Map(),snapshot,'Create then continue',inputs(),async()=>({answers:{completion:{choice:'continue',confidence:1},read_0:{choice:'email',confidence:1},read_1:{choice:'name',confidence:1}}}));
 assert.equal(result.stage,'continue');assert.deepEqual(result.verification.readback,['/email','/name']);
});
test('readback: invented or mismatched evidence cannot verify completion',async()=>{
 for(const choice of ['label','invented'])assert.equal(await verifyReadback(new Map(),snapshot,'Create',inputs(),async()=>({answers:{completion:{choice:'complete'},read_0:{choice},read_1:{choice:'name'}}})),undefined);
});
test('readback: an unchanged preexisting record never becomes evidence of this commit',async()=>{
 let calls=0;const before=new Map([[snapshot.records[0].context,1]]);
 assert.equal(await verifyReadback(before,snapshot,'Create',inputs(),async()=>{calls++;throw Error('must not call');}),undefined);assert.equal(calls,0);
});
test('readback: a model opinion with no selected identity remains unverified',async()=>{
 assert.equal(await verifyReadback(new Map(),snapshot,'Create',inputs(),async()=>({answers:{completion:{choice:'complete'},read_0:{choice:'__none__'},read_1:{choice:'__none__'}}})),undefined);
});
test('readback: two new matching records are ambiguous rather than arbitrarily selecting one',async()=>{
 const duplicate={...snapshot,records:[...snapshot.records,{...snapshot.records[0],id:'duplicate'}]};let calls=0;
 assert.equal(await verifyReadback(new Map(),duplicate,'Create',inputs(),async()=>{calls++;}),undefined);assert.equal(calls,0);
});

test('readback: a visibly wrong saved field cannot be hidden by filtering its candidate out',async()=>{
 const changed={...snapshot,texts:snapshot.texts.map(source=>source.id==='name'?{...source,text:'Wrong Name',context:'Name Wrong Name'}:source),records:[{...snapshot.records[0],context:'Email fixture@example.invalid Name Wrong Name'}]};
 const result=await verifyReadback(new Map(),changed,'Create the contact',inputs(),async request=>({answers:{completion:{choice:'complete'},read_0:{choice:'email'},read_1:{choice:request.questions.read_1.criteria.name?'name':'__none__'}}}));
 assert.equal(result,undefined);
});
test('readback: genuinely undisplayed fields retain explicit unobserved coverage',async()=>{
 const changed={...snapshot,texts:snapshot.texts.filter(source=>source.id!=='name'),records:[{...snapshot.records[0],textIds:['email'],context:'Email fixture@example.invalid'}]};
 const result=await verifyReadback(new Map(),changed,'Create the contact',inputs(),async()=>({answers:{completion:{choice:'complete'},read_0:{choice:'email'},read_1:{choice:'__none__'}}}));
 assert.equal(result.stage,'final');assert.deepEqual(result.verification.unobserved,['/name']);assert.deepEqual(result.verification.readback,['/email']);
});

test('readback: one explicitly supplied field can identify a unique new result',async()=>{
 const supplied=flattenInputs({name:'One-field contact'}).map(input=>({...input,applied:true}));
 const current={...snapshot,texts:[{id:'name',frame:0,text:'One-field contact',context:'Name One-field contact',role:'definition'}],records:[{id:'new',frame:0,textIds:['name'],context:'Name One-field contact',readOnly:true}]};
 const result=await verifyReadback(new Map(),current,'Create this contact',supplied,async()=>({answers:{completion:{choice:'complete',confidence:1},read_0:{choice:'name',confidence:1}}}));
 assert.equal(result.stage,'final');assert.equal(result.verification.basis,'ui-readback');assert.deepEqual(result.verification.readback,['/name']);
});

for (const [expected,shown] of [[true,'on'],[true,'true'],[false,'off'],[false,'false']]) test(`readback: canonical boolean ${shown} verifies the supplied ${expected}`,async()=>{
  const supplied=flattenInputs({email:'fixture@example.invalid',subscribed:expected}).map(input=>({...input,applied:true}));
  const current={...snapshot,texts:[snapshot.texts[1],{id:'subscribed',frame:0,text:shown,context:`Subscribed ${shown}`,role:'definition'}],records:[{id:'new',frame:0,textIds:['email','subscribed'],context:`Email fixture@example.invalid Subscribed ${shown}`,readOnly:true}]};
  const result=await verifyReadback(new Map(),current,'Save the supplied contact',supplied,async()=>({answers:{completion:{choice:'complete'},read_0:{choice:'email'},read_1:{choice:'subscribed'}}}));
  assert.deepEqual(result?.verification.readback,['/email','/subscribed']);
});
test('readback: a mismatched visible boolean cannot verify the requested state',async()=>{
  const supplied=flattenInputs({email:'fixture@example.invalid',subscribed:true}).map(input=>({...input,applied:true}));
  const current={...snapshot,texts:[snapshot.texts[1],{id:'subscribed',frame:0,text:'off',context:'Subscribed off',role:'definition'}],records:[{id:'new',frame:0,textIds:['email','subscribed'],context:'Email fixture@example.invalid Subscribed off',readOnly:true}]};
  assert.equal(await verifyReadback(new Map(),current,'Save',supplied,async()=>({answers:{completion:{choice:'complete'},read_0:{choice:'email'},read_1:{choice:'subscribed'}}})),undefined);
});

test('readback: a non-result marked incomplete cannot authorize another commit',async()=>{
 const actual=inputs();
 const result=await verifyReadback(new Map(),snapshot,'Create and continue',actual,async()=>({answers:{completion:{choice:'incomplete',confidence:1},read_0:{choice:'email',confidence:1},read_1:{choice:'name',confidence:1}}}));
 assert.equal(result,undefined);assert.ok(actual.every(input=>input.readback===false));
});

test('readback: answering __none__ cannot hide a displayed conflicting field matched by context',async()=>{
 const changed={...snapshot,texts:snapshot.texts.map(source=>source.id==='name'?{...source,text:'Wrong Name',context:'Name Wrong Name'}:source),records:[{...snapshot.records[0],context:'Email fixture@example.invalid Name Wrong Name'}]};
 const result=await verifyReadback(new Map(),changed,'Create the contact',inputs(),async()=>({answers:{completion:{choice:'complete',confidence:1},read_0:{choice:'email',confidence:1},read_1:{choice:'__none__',confidence:1}}}));
 assert.equal(result,undefined);
});

test('readback: answering __none__ cannot hide a displayed conflicting field matched by sibling term',async()=>{
 const supplied=flattenInputs({customer:{email:'fixture@example.invalid',fullName:'Alice Example'}}).map(i=>({...i,applied:true}));
 const current={...snapshot,
  texts:[
   {id:'email_term',frame:0,text:'Email',context:'Record',role:'term'},
   {id:'email_val',frame:0,text:'fixture@example.invalid',context:'Record',role:'definition'},
   {id:'name_term',frame:0,text:'Full Name',context:'Record',role:'term'},
   {id:'name_val',frame:0,text:'Bob Wrong',context:'Record',role:'definition'},
  ],
  records:[{id:'rec',frame:0,textIds:['email_term','email_val','name_term','name_val'],context:'Email fixture@example.invalid Full Name Bob Wrong',readOnly:true}],
 };
 const result=await verifyReadback(new Map(),current,'Create the customer',supplied,async()=>({answers:{completion:{choice:'complete',confidence:1},read_0:{choice:'email_val',confidence:1},read_1:{choice:'__none__',confidence:1}}}));
 assert.equal(result,undefined);
});

test('readback: genuinely undisplayed field stays unobserved even when unrelated unclaimed sources exist',async()=>{
 const supplied=flattenInputs({email:'fixture@example.invalid',nickname:'Ally'}).map(i=>({...i,applied:true}));
 const current={...snapshot,
  texts:[
   {id:'email',frame:0,text:'fixture@example.invalid',context:'Email fixture@example.invalid',role:'definition'},
   {id:'created',frame:0,text:'2026-01-01',context:'Created At 2026-01-01',role:'definition'},
  ],
  records:[{id:'rec',frame:0,textIds:['email','created'],context:'Email fixture@example.invalid Created At 2026-01-01',readOnly:true}],
 };
 const result=await verifyReadback(new Map(),current,'Create the contact',supplied,async()=>({answers:{completion:{choice:'complete',confidence:1},read_0:{choice:'email',confidence:1},read_1:{choice:'__none__',confidence:1}}}));
 assert.equal(result?.stage,'final');
 assert.deepEqual(result?.verification.readback,['/email']);
 assert.deepEqual(result?.verification.unobserved,['/nickname']);
});

test('readback: duplicate source claim across equal-valued inputs cannot hide a conflicting field',async()=>{
 const supplied=flattenInputs({name:'Alice',reviewer:'Alice'}).map(i=>({...i,applied:true}));
 const current={...snapshot,
  texts:[
   {id:'t1',frame:0,text:'Name',context:'Name Alice',role:'term'},
   {id:'t2',frame:0,text:'Alice',context:'Name Alice',role:'definition'},
   {id:'t3',frame:0,text:'Reviewer',context:'Reviewer Bob',role:'term'},
   {id:'t4',frame:0,text:'Bob',context:'Reviewer Bob',role:'definition'},
  ],
  records:[{id:'rec',frame:0,textIds:['t1','t2','t3','t4'],context:'Name Alice Reviewer Bob',readOnly:true}],
 };
 const result=await verifyReadback(new Map(),current,'Create the record',supplied,async()=>({answers:{completion:{choice:'complete',confidence:1},read_0:{choice:'t2',confidence:1},read_1:{choice:'t2',confidence:1}}}));
 assert.equal(result,undefined);
});

test('readback: two equal-valued inputs claiming two distinct matching nodes certify final',async()=>{
 const supplied=flattenInputs({name:'Alice',reviewer:'Alice'}).map(i=>({...i,applied:true}));
 const current={...snapshot,
  texts:[
   {id:'t1',frame:0,text:'Name',context:'Name Alice',role:'term'},
   {id:'t2',frame:0,text:'Alice',context:'Name Alice',role:'definition'},
   {id:'t3',frame:0,text:'Reviewer',context:'Reviewer Alice',role:'term'},
   {id:'t4',frame:0,text:'Alice',context:'Reviewer Alice',role:'definition'},
  ],
  records:[{id:'rec',frame:0,textIds:['t1','t2','t3','t4'],context:'Name Alice Reviewer Alice',readOnly:true}],
 };
 const result=await verifyReadback(new Map(),current,'Create the record',supplied,async()=>({answers:{completion:{choice:'complete',confidence:1},read_0:{choice:'t2',confidence:1},read_1:{choice:'t4',confidence:1}}}));
 assert.equal(result?.stage,'final');
 assert.deepEqual(result?.verification.readback,['/name','/reviewer']);
 assert.deepEqual(result?.verification.unobserved,[]);
});

test('readback: equal-valued undisplayed second input selects __none__ and stays unobserved',async()=>{
 const supplied=flattenInputs({name:'Alice',reviewer:'Alice'}).map(i=>({...i,applied:true}));
 const current={...snapshot,
  texts:[
   {id:'t1',frame:0,text:'Name',context:'Name Alice',role:'term'},
   {id:'t2',frame:0,text:'Alice',context:'Name Alice',role:'definition'},
  ],
  records:[{id:'rec',frame:0,textIds:['t1','t2'],context:'Name Alice',readOnly:true}],
 };
 const result=await verifyReadback(new Map(),current,'Create the record',supplied,async()=>({answers:{completion:{choice:'complete',confidence:1},read_0:{choice:'t2',confidence:1},read_1:{choice:'__none__',confidence:1}}}));
 assert.equal(result?.stage,'final');
 assert.deepEqual(result?.verification.readback,['/name']);
 assert.deepEqual(result?.verification.unobserved,['/reviewer']);
});

