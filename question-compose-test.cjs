'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const html=fs.readFileSync(require('node:path').join(__dirname,'index.html'),'utf8');
function part(a,b){
 const i=html.indexOf(a),j=html.indexOf(b,i);
 assert(i>=0&&j>i,a);return html.slice(i,j);
}
for(const m of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g))new vm.Script(m[1]);
const merge=new Function('next','snapshot','roomOlderHistory','roomHasMoreOlder','byId',
 "const targetRoom='r',selected='r';"+part('// Scrolled up while','cacheRoomSnapshot(targetRoom,next);')+'return next');
const data=seq=>({messages:[{room:'r',seq}],deliveries:[{seq,member:'a'},{seq,member:'b'}],replyPlans:[{seq}]});
let snapshot=data(1);const history=new Map(),more=new Map();
for(let i=0;i<200;i++){
 snapshot=merge(data(2),snapshot,history,more,()=>({scrollHeight:900,clientHeight:200,scrollTop:10}));
 assert.equal(snapshot.messages.length,2);assert.equal(snapshot.deliveries.length,4);assert.equal(snapshot.replyPlans.length,2);
}
function el(tag,text){
 return {tag,textContent:text,children:[],dataset:{},classList:{toggle(){}},setAttribute(){},focus(){},before(){},after(){},addEventListener(){},
 append(...nodes){this.children.push(...nodes)},replaceChildren(...nodes){this.children=nodes},
 querySelectorAll(){return []}};
}
async function test(){
 const nodes={},byId=id=>nodes[id]??=el(id),saved={},sent=[];
 const ctx=vm.createContext({el,byId,selected:'r',composeRoom:'r',snapshot:{rooms:[{id:'r2',name:'Other'}],questions:[{room:'r2',id:5,question:'Pick',options:'["A","B"]'}]},
  saveRoomDraft:(id,v)=>saved[id]=v,readRoomDraft:id=>saved[id],fitDraft(){},renderComposeMenu(){},refresh(){},
  control:async body=>{sent.push(body);return true},setTimeout(){},setInterval(){},document:{addEventListener(){}},isLocalScreen:true,
  localStorage:{getItem:k=>saved[k],setItem:(k,v)=>saved[k]=v},AbortSignal});
 const run=s=>vm.runInContext(s,ctx);
 run(part('const questionInbox=','function renderApprovals()')+part("byId('compose').onsubmit=",'let suggestedReplies=')+part('const updateOffer=','const projectForm='));
 byId('draft').value='ordinary';run('renderQuestionInbox();questionInbox.open=false;renderQuestionInbox()');
 assert.equal(run('questionInbox.open'),false);
 run('questionList.children[0].children[2].children[0].onclick()');
 assert.equal(byId('draft').value,'A');assert.equal(sent.length,0);
 run('answerCancel.onclick()');assert.equal(byId('draft').value,'ordinary');
 run('startAnswer(snapshot.questions[0])');assert.equal(byId('draft').value,'A');
 byId('draft').value='/test';await byId('compose').onsubmit({preventDefault(){},submitter:{}});
 assert.equal(sent.length,1);assert.equal(sent[0].room,'r2');assert.equal(sent[0].answer,'/test');
 assert.equal(sent[0].action,'answer_question');assert.equal(byId('draft').value,'ordinary');
 let checks=0;ctx.fetch=async()=>{checks++;return {ok:true,json:async()=>({latest:'v2',available:true})}};
 await run('silentUpdateCheck()');await run('silentUpdateCheck()');assert.equal(checks,1);
 assert.equal(run('updateOffer.hidden'),false);
 assert.equal(run("offerLater.onclick();showUpdateOffer({latest:'v2',available:true});updateOffer.hidden"),true);
 assert.equal(run("showUpdateOffer({latest:'v3',available:true});updateOffer.hidden"),false);
 assert.equal(run("showUpdateOffer({available:false});updateOffer.hidden"),true);
 console.log('Passed: 200 scrolled refreshes, question collapse, draft isolation, answer routing, update checks and reminder dismissal.');
}
test().catch(e=>{console.error(e);process.exitCode=1});
