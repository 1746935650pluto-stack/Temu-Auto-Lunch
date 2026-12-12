const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {createDocument}=require('./dom_fixture');
const html=fs.readFileSync(path.join(__dirname,'../extension/console.html'),'utf8');
const code=fs.readFileSync(path.join(__dirname,'../extension/console.js'),'utf8');
function setup({storage=new Map(),tabs=[{id:2,title:'极鲸云测试列表'}],activeTabId=null,initialState={status:'idle',results:[]}}={}) {
  const document=createDocument(),events={};document.readyState='loading';document.addEventListener=(name,fn)=>events[name]=fn;
  for(const match of html.matchAll(/<(\w+)[^>]*\bid="([^"]+)"/g))document.createNode(match[2],match[1]);
  document.getElementById('geekbiQuantity').value='100';document.getElementById('geekbiInterval').value='5';
  const requests=[],timers=new Map();let serial=0,state=initialState,send;
  const listing={items:[{id:'1:48',title:'<img onerror=bad>',goodsId:'1',siteId:'48'},{id:'2:48',title:'第二件',goodsId:'2',siteId:'48'}],page:1,fingerprint:'test-list'};
  const chrome={runtime:{sendMessage:async message=>{
    requests.push(message);if(send)return send(message);
    let data;
    switch(message.action){
      case 'hello':data={version:'1.0.0',activeTabId,capabilities:{randomCollectionInterval:true,collectionIntervalSpreadSeconds:3}};break;
      case 'tabs':data=tabs;break;
      case 'status':data=state;break;
      case 'templates':data=[{name:'通用',common:true}];break;
      case 'applyTemplate':case 'inspect':data={...listing,state,templateName:message.templateName};break;
      case 'start':state={status:'running',jobId:'job',results:[],message:'开始采集'};data=state;break;
      case 'stop':state={...state,status:'stopped',message:'已停止'};data=state;break;
      case 'resumeVerification':state={...state,status:'running',message:'核对原结果'};data=state;break;
      default:data=true;
    }
    return {ok:true,data};
  }}};
  const window={localStorage:{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)},postMessage:()=>{throw Error('Workbench bridge must not be used');}};
  vm.runInNewContext(code,{document,window,chrome,console,setTimeout:(fn,ms)=>{timers.set(++serial,{fn,ms});return serial;},clearTimeout:id=>timers.delete(id),fetch:()=>{throw Error('No network service is allowed');}});
  return {$:id=>document.getElementById(id),window,requests,timers,listing,setSend:fn=>send=fn,setState:value=>state=value};
}
test('standalone connects directly to extension runtime with no workbench or network',async()=>{
  const h=setup();await h.window.geekbiCollection.open();assert.equal(h.$('geekbiSource').value,'2');assert.equal(h.$('geekbiConnection').textContent,'扩展已连接 v1.0.0');
  await h.$('geekbiRead').dispatch('click');assert.equal(h.$('geekbiStart').disabled,false);
  assert.equal(h.$('geekbiRows').children[0].children[1].children[0].textContent,'<img onerror=bad>');
  assert.ok(h.requests.every(x=>x.scope==='geekbi-collection-v1'));assert.equal(h.$('geekbiSelection').textContent,'第 1 页 · 已选 2 / 2 件');
});
test('current-state mode freezes checked identities, target and X for the worker',async()=>{
  const h=setup();await h.window.geekbiCollection.open();await h.$('geekbiReadCurrent').dispatch('click');
  const check=h.$('geekbiRows').children[0].children[0].children[0];check.checked=false;await check.dispatch('change');
  h.$('geekbiQuantity').value='37';h.$('geekbiInterval').value='4';await h.$('geekbiStart').dispatch('click');
  const start=h.requests.find(x=>x.action==='start');assert.deepEqual(Array.from(start.options.ids),['2:48']);assert.equal(start.options.quantity,37);assert.equal(start.options.intervalSeconds,4);assert.equal(start.options.mode,'current');
  assert.equal(h.$('geekbiSource').disabled,true);assert.equal(h.$('geekbiInterval').disabled,true);assert.equal(h.$('geekbiStop').disabled,false);
});
test('new control page reconnects to the active source even when a different source was saved',async()=>{
  const h=setup({tabs:[{id:2,title:'列表2'},{id:3,title:'列表3'}],activeTabId:3,storage:new Map([['geekbi-console-source','2']]),initialState:{status:'running',jobId:'live',message:'处理中',target:600,intervalSeconds:4,results:[]}});
  await h.window.geekbiCollection.open();assert.equal(h.$('geekbiSource').value,'3');assert.equal(h.$('geekbiSource').disabled,true);assert.equal(h.requests.some(x=>x.action==='templates'),false);
  assert.equal(h.$('geekbiQuantity').value,'600');assert.equal(h.$('geekbiIntervalRange').textContent,'随机间隔 4～7 秒');
  assert.ok([...h.timers.values()].some(x=>x.ms===1000));h.window.geekbiCollection.close();assert.equal(h.timers.size,0);assert.equal(h.requests.some(x=>x.action==='stop'),false);
});
test('waiting verification offers resume, never sends another start, and allows stopping',async()=>{
  const h=setup({initialState:{status:'waitingVerification',jobId:'wait',message:'等待验证',results:[]}});await h.window.geekbiCollection.open();
  assert.equal(h.$('geekbiResumeVerification').hidden,false);await h.$('geekbiResumeVerification').dispatch('click');assert.equal(h.requests.some(x=>x.action==='resumeVerification'),true);assert.equal(h.requests.some(x=>x.action==='start'),false);
  await h.$('geekbiStop').dispatch('click');assert.equal(h.requests.at(-1).action,'stop');
});

test('recovering locks source and start, keeps the original target, and still permits stop',async()=>{
  const h=setup({initialState:{status:'recovering',jobId:'refresh',target:600,intervalSeconds:4,message:'正在恢复原模板',results:[]}});await h.window.geekbiCollection.open();
  assert.equal(h.$('geekbiSource').disabled,true);assert.equal(h.$('geekbiStart').disabled,true);assert.equal(h.$('geekbiStop').disabled,false);assert.equal(h.$('geekbiQuantity').value,'600');assert.equal(h.$('geekbiResumeVerification').hidden,true);
  await h.$('geekbiStop').dispatch('click');assert.equal(h.requests.at(-1).action,'stop');assert.equal(h.requests.some(x=>x.action==='start'),false);
});
test('independent X persists and displays X through X+3, invalid inputs never start',async()=>{
  const storage=new Map([['geekbi-collection-interval-seconds','4']]),h=setup({storage});await h.window.geekbiCollection.open();assert.equal(h.$('geekbiIntervalRange').textContent,'随机间隔 4～7 秒');
  await h.$('geekbiReadCurrent').dispatch('click');
  for(const value of ['', '-1','3601','1.5']){h.$('geekbiInterval').value=value;await h.$('geekbiStart').dispatch('click');assert.match(h.$('geekbiMessage').textContent,/采集间隔/);}
  assert.equal(h.requests.some(x=>x.action==='start'),false);
  h.$('geekbiInterval').value='0';await h.$('geekbiInterval').dispatch('change');assert.equal(h.$('geekbiIntervalRange').textContent,'随机间隔 0～3 秒');assert.equal(setup({storage}).$('geekbiInterval').value,'0');
});
test('no source tab leaves collection disabled and explains how to begin',async()=>{
  const h=setup({tabs:[]});await h.window.geekbiCollection.open();assert.equal(h.$('geekbiStart').disabled,true);assert.equal(h.$('geekbiReadCurrent').disabled,true);assert.match(h.$('geekbiMessage').textContent,/打开极鲸云/);
});
test('historical successes and unknown receipts are shown distinctly without extra writes',async()=>{
  const h=setup();await h.window.geekbiCollection.open();h.setSend(async request=>({ok:true,data:request.action==='inspect'?{...h.listing,state:{status:'idle'},items:h.listing.items.map((row,i)=>({...row,alreadyCollected:i===0,pendingReview:i===1}))}:{status:'idle'}}));
  await h.$('geekbiReadCurrent').dispatch('click');const rows=h.$('geekbiRows').children;assert.equal(rows[0].children[2].textContent,'已采集，自动跳过');assert.equal(rows[1].children[2].textContent,'待核对，自动隔离');assert.equal(h.requests.some(x=>x.action==='start'),false);
});
