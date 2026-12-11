'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const html=fs.readFileSync(require('node:path').join(__dirname,'page.html'),'utf8');
const start=html.indexOf('const rjobStatusLabels='),end=html.indexOf('function rjobTaskModel(',start);
assert(start>=0&&end>start);
const context=vm.createContext({lastSnap:{members:[{id:'a',name:'Alice'},{id:'b',name:'Bob'}]},document:{createElement:()=>({style:{}})}});
vm.runInContext(html.slice(start,end),context);
for(const status of ['running','blocked','done']){
 const result=vm.runInContext(`rjobJobModel({id:1,room:'r',title:'test',status:${JSON.stringify(status)},summarySeq:42,tasks:[{owner:'a',status:'reassigned',reassignedTo:'b',reason:'quota'}]})`,context);
 assert.equal(result.state,status);assert.equal(result.summarySeq,42);
 assert.equal(result.tasks[0].owner,'Alice');assert.equal(result.tasks[0].reassignedTo,'Bob');
}
assert(html.includes("history.dataset.messageSeq=String(event.seq)"));
assert(html.includes("item.dataset.messageSeq===String(model.summarySeq)"));
const begin=html.indexOf('function rjobFillSheet('),finish=html.indexOf('function openRjobSheet(',begin);
assert(begin>=0&&finish>begin);
class Element{constructor(){this.children=[];this.dataset={};this.style={};}replaceChildren(...v){this.children=v;}append(...v){this.children.push(...v);}setAttribute(){}}
let scrolled=0,closed=0;const message={dataset:{messageSeq:'42'},scrollIntoView(){scrolled++;}};
const sheet=new Element(),statusLine={textContent:''};
const screen=vm.createContext({rjobSheet:sheet,document:{createElement:()=>new Element()},rjobNode:(tag,cls,text)=>Object.assign(new Element(),{textContent:text}),rjobStatusLabels:{},rjobKindLabels:{},rjobItemMarks:{},rjobSection:()=>new Element(),closeRjobSheet:()=>closed++,historyView:{querySelectorAll:()=>[message]},mobileView:()=>false,openMobilePane(){},statusLine});
vm.runInContext(html.slice(begin,finish),screen);
const model={source:'job',state:'done',kind:'group',title:'X',statusLabel:'done',total:0,warnings:[],people:[],items:[],tasks:[],architecture:[],summarySeq:42};
screen.model=model;vm.runInContext('rjobFillSheet(model)',screen);
const button=sheet.children.find(item=>item.textContent==='정리 메시지로 이동');assert(button);button.onclick();assert.equal(scrolled,1);assert.equal(closed,1);
screen.historyView.querySelectorAll=()=>[];button.onclick();assert(statusLine.textContent.includes('이전 대화'));
console.log('Passed: remote job states, reassignment, and summary navigation wiring.');
