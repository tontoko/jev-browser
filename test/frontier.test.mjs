import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DECISION_REQUEST_BYTES,decisionRequestBytes} from '../dist/decision.js';
import {decideFrontier,emptyDecisionUsage} from '../dist/frontier.js';
import {sliceActionState} from '../dist/runner/prompts.js';

const questions=count=>Object.fromEntries(Array.from({length:count},(_,i)=>[`q${i}`,{type:'choice',instructions:`Question ${i}`,criteria:{yes:'Yes'}}]));

test('frontier: transport chunks share one serial dependency depth',async()=>{
 let active=0,peak=0;
 const engine={async decide(request){
   active++;peak=Math.max(peak,active);await new Promise(resolve=>setTimeout(resolve,20));active--;
   return {answers:Object.fromEntries(Object.keys(request.questions).map(id=>[id,{choice:'yes',confidence:1}])),model:'fixture',usage:{input_tokens:3,output_tokens:2}};
 }};
 const usage=emptyDecisionUsage();
 const result=await decideFrontier(engine,{state:{task:'fixture'},questions:questions(130)},{signal:new AbortController().signal,usage});
 assert.equal(Object.keys(result.answers).length,130);
 assert.equal(usage.requests,3);
 assert.equal(usage.questions,130);
 assert.equal(usage.serialDecisionDepth,1);
 assert.equal(usage.inputTokens,9);
 assert.equal(usage.outputTokens,6);
 assert.ok(usage.providerMs>=15);
 assert.ok(peak>1,'independent transport chunks should overlap');
});

test('frontier: missing or unknown answers are rejected',async()=>{
 const usage=emptyDecisionUsage();
 const engine={async decide(){return {answers:{q0:{choice:'unknown',confidence:1}}};}};
 await assert.rejects(decideFrontier(engine,{state:{},questions:{q0:{type:'choice',instructions:'Pick',criteria:{yes:'Yes'}}}},{signal:new AbortController().signal,usage}),{code:'INVALID_DECISION'});
});

test('frontier: invalid confidence is rejected',async()=>{
 const usage=emptyDecisionUsage();
 const engine={async decide(){return {answers:{q0:{choice:'yes',confidence:2}}};}};
 await assert.rejects(decideFrontier(engine,{state:{},questions:{q0:{type:'choice',instructions:'Pick',criteria:{yes:'Yes'}}}},{signal:new AbortController().signal,usage}),{code:'INVALID_DECISION'});
});

test('frontier: abort before launch performs no provider work',async()=>{
 let calls=0;const abort=new AbortController();abort.abort();
 const usage=emptyDecisionUsage();
 const engine={async decide(){calls++;return {answers:{}};}};
 await assert.rejects(decideFrontier(engine,{state:{},questions:questions(1)},{signal:abort.signal,usage}),error=>error?.name==='AbortError'||error?.code==='ABORT_ERR');
 assert.equal(calls,0);assert.equal(usage.requests,0);assert.equal(usage.serialDecisionDepth,0);
});

test('frontier: provider request budget is checked before any chunk launches',async()=>{
 let calls=0;const usage=emptyDecisionUsage();
 const engine={async decide(){calls++;return {answers:{}};}};
 await assert.rejects(decideFrontier(engine,{state:{},questions:questions(130)},{signal:new AbortController().signal,usage,maxRequests:2}),{code:'DECISION_LIMIT'});
 assert.equal(calls,0);assert.equal(usage.requests,0);assert.equal(usage.serialDecisionDepth,0);
});

test('frontier: prepareRequest compacts before chunking and maxRequests, then finalize expands answers',async()=>{
 const seenChunks=[];
 const engine={
   prepareRequest(req){
     const effectKeys=Object.keys(req.questions).filter(k=>k.startsWith('effect_'));
     return {
       request:{
         state:{task:req.state.task},
         questions:{
           action:req.questions.action,
           action_effect:{type:'choice',instructions:'classify chosen',criteria:{advance:'adv',commit:'com'}},
         },
       },
       finalize(res){
         const answers={action:res.answers.action};
         for(const key of effectKeys){
           answers[key]=key===`effect_${res.answers.action.choice}`?res.answers.action_effect:{choice:'advance',confidence:1};
         }
         return {...res,answers};
       },
     };
   },
   async decide(req){
     seenChunks.push(Object.keys(req.questions));
     return {
       answers:{
         action:{choice:'a42',confidence:0.95},
         action_effect:{choice:'commit',confidence:0.92},
       },
       model:'compact-engine',
       usage:{input_tokens:50,output_tokens:10},
     };
   },
 };
 const criteria=Object.fromEntries(Array.from({length:80},(_,i)=>[`a${i}`,`Action ${i}`]));
 const reqQuestions={action:{type:'choice',instructions:'pick',criteria}};
 for(let i=0;i<80;i++){
   reqQuestions[`effect_a${i}`]={type:'choice',instructions:`Effect ${i}`,criteria:{advance:'adv',commit:'com'}};
 }
 const usage=emptyDecisionUsage();
 const result=await decideFrontier(engine,{state:{task:'compact',actions:criteria},questions:reqQuestions},{signal:new AbortController().signal,usage,maxRequests:1});
 assert.equal(seenChunks.length,1);
 assert.deepEqual(seenChunks[0],['action','action_effect']);
 assert.equal(usage.requests,1);
 assert.equal(usage.serialDecisionDepth,1);
 assert.equal(result.answers.action.choice,'a42');
 assert.equal(result.answers.effect_a42.choice,'commit');
 assert.equal(result.answers.effect_a0.choice,'advance');
 assert.equal(Object.keys(result.answers).length,81);
});

test('frontier: binary-search packing maximizes questions per chunk within DECISION_REQUEST_BYTES',async()=>{
 const pad='x'.repeat(2700);
 const bigQuestions=Object.fromEntries(Array.from({length:60},(_,i)=>[`q${i}`,{type:'choice',instructions:`Q${i}:${pad}`,criteria:{yes:'Yes'}}]));
 const state={task:'binary-pack'};
 const chunkSizes=[];
 const engine={
   async decide(req){
     chunkSizes.push(Object.keys(req.questions).length);
     assert.ok(decisionRequestBytes(req)<=DECISION_REQUEST_BYTES);
     return {answers:Object.fromEntries(Object.keys(req.questions).map(id=>[id,{choice:'yes',confidence:1}]))};
   },
 };
 const usage=emptyDecisionUsage();
 const result=await decideFrontier(engine,{state,questions:bigQuestions},{signal:new AbortController().signal,usage});
 assert.equal(Object.keys(result.answers).length,60);
 assert.equal(chunkSizes.length,2);
 const firstCount=chunkSizes[0];
 // Halving from 60 would yield 30; binary search must find the exact maximum > 30.
 assert.ok(firstCount>30,`expected binary search to pack >30 questions, got ${firstCount}`);
 const entries=Object.entries(bigQuestions);
 const withOneMore={state,questions:Object.fromEntries(entries.slice(0,firstCount+1))};
 assert.ok(decisionRequestBytes(withOneMore)>DECISION_REQUEST_BYTES,'first chunk must be strictly maximal');
});

test('frontier: stateForQuestions slices state.actions per chunk and drops it on non-effect chunks',async()=>{
 const pad='y'.repeat(1800);
 const actions=Object.fromEntries(Array.from({length:40},(_,i)=>[`a${i}`,{kind:'click',target:{id:`e0_${i}`,name:`Btn ${i}`,context:pad}}]));
 const reqQuestions={
   action:{type:'choice',instructions:'pick',criteria:actions},
   bind_0:{type:'choice',instructions:'bind 0',criteria:{e0_0:'Field 0'}},
 };
 for(let i=0;i<40;i++){
   reqQuestions[`effect_a${i}`]={type:'choice',instructions:`Classify a${i}: ${pad}`,criteria:{advance:'adv',commit:'com'}};
 }
 const seenStates=[];
 const engine={
   async decide(req){
     seenStates.push({keys:Object.keys(req.questions),hasActions:Object.hasOwn(req.state,'actions'),actionKeys:req.state.actions?Object.keys(req.state.actions):[]});
     return {answers:Object.fromEntries(Object.entries(req.questions).map(([id,q])=>[id,{choice:Object.keys(q.criteria)[0],confidence:1}]))};
   },
 };
 const usage=emptyDecisionUsage();
 await decideFrontier(engine,{state:{task:'slice',actions},questions:reqQuestions},{signal:new AbortController().signal,usage,stateForQuestions:sliceActionState});
 assert.ok(seenStates.length>=2,'large action+effect request should chunk for non-compacting engine');
 for(const chunk of seenStates){
   const effectIds=chunk.keys.filter(k=>k.startsWith('effect_')).map(k=>k.slice('effect_'.length));
   if(!effectIds.length){
     assert.equal(chunk.hasActions,false,'non-effect chunk must drop state.actions');
   }else{
     assert.equal(chunk.hasActions,true,'effect chunk must retain chunk-local state.actions');
     assert.deepEqual(chunk.actionKeys,effectIds,'effect chunk must include only referenced action IDs');
   }
 }
 // Direct unit check on non-effect chunk and already-compacted state
 const noEffect=sliceActionState({action:reqQuestions.action,bind_0:reqQuestions.bind_0},{task:'t',actions});
 assert.equal(Object.hasOwn(noEffect,'actions'),false);
 const alreadyStripped={task:'t'};
 assert.equal(sliceActionState({action:reqQuestions.action},alreadyStripped),alreadyStripped);
});
