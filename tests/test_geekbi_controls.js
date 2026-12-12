const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {createDocument} = require('./dom_fixture');
const source = fs.readFileSync(path.join(__dirname,'..','collection-sync.js'),'utf8').split('/* Geekbi batch collection controls.')[1];
const code = '/* Geekbi batch collection controls.' + source;
const settle = () => new Promise(resolve => setImmediate(resolve));
function setup(storage=new Map()) {
  const document=createDocument();document.readyState='complete';
  for (const id of ['geekbiCollection','collectionAutomation','geekbiConnection','geekbiInstall','geekbiSource','geekbiRefreshTabs','geekbiTemplate','geekbiRefreshTemplates','geekbiRead','geekbiReadCurrent','geekbiQuantity','geekbiInterval','geekbiIntervalRange','geekbiStart','geekbiStop','geekbiResumeVerification','geekbiSelectAll','geekbiSelection','geekbiQuantityHint','geekbiMessage','geekbiRows','geekbiSummary','geekbiProgress','geekbiFocus']) document.createNode(id);
  document.getElementById('geekbiQuantity').value='100';document.getElementById('geekbiInterval').value='5';
  const callbacks={}, requests=[], timers=new Map();let serial=0, state={status:'idle',jobId:'',results:[]}, send;
  const location={origin:'http://127.0.0.1:8787'};
  const listing={items:[{id:'1:48',goodsId:'1',siteId:'48',title:'<img onerror=bad>'},{id:'2:48',title:'第二件'}],page:2,fingerprint:'rows-2'};
  const window={localStorage:{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)},addEventListener:(name,fn)=>callbacks[name]=fn,postMessage:message=>{
    requests.push(message);
    queueMicrotask(()=>{
      if(send)return send(message,reply);
      let data;
      if(message.action==='hello')data={version:'1.0.13',capabilities:{collectionInterval:true,randomCollectionInterval:true,collectionIntervalSpreadSeconds:3,stallRecoverySeconds:30}};
      else if(message.action==='tabs')data=[{id:2,title:'极鲸云商品',url:'https://www.geekbi.com/data/goods/hot-sale'}];
      else if(message.action==='templates')data=[{name:'通用',common:true}];
      else if(message.action==='applyTemplate')data={...listing,state,templateName:message.templateName};
      else if(message.action==='inspect')data={...listing,state};
      else if(message.action==='status')data=state;
      else if(message.action==='start'){state={status:'running',jobId:'job-1',results:[],message:'正在采集'};data=state;}
      else if(message.action==='stop'){state={...state,message:'正在停止'};data=state;}
      else if(message.action==='resumeVerification'){state={...state,status:'running',message:'核对结果'};data=state;}
      reply(message,{ok:true,data});
    });
  }};
  function reply(message,result){callbacks.message({source:window,origin:location.origin,data:{source:'temu-geekbi-extension',requestId:message.requestId,...result}});}
  vm.runInNewContext(code,{window,document,location,crypto:require('node:crypto').webcrypto,console,setTimeout:(fn,ms)=>{timers.set(++serial,{fn,ms});return serial;},clearTimeout:id=>timers.delete(id)});
  const $=id=>document.getElementById(id);
  return {$,window,requests,callbacks,timers,reply,listing,setSend:fn=>send=fn,setState:value=>state=value};
}
test('controls connect, list sources and require a fresh read before starting', async()=>{
  const h=setup();await h.window.geekbiCollection.open();
  assert.equal(h.$('geekbiSource').value,'2');assert.equal(h.$('geekbiStart').disabled,true);
  await h.$('geekbiRead').dispatch('click');assert.equal(h.$('geekbiStart').disabled,false);
  assert.match(h.$('geekbiSelection').textContent,/2 \/ 2/);
  assert.equal(h.$('geekbiRows').children[0].children[1].children[0].textContent,'<img onerror=bad>');
  assert.equal(h.$('geekbiInstall').hidden,true);
});
test('controls send only checked identities and lock selection during a running job', async()=>{
  const h=setup();await h.window.geekbiCollection.open();await h.$('geekbiRead').dispatch('click');
  const check=h.$('geekbiRows').children[0].children[0].children[0];check.checked=false;await check.dispatch('change');
  await h.$('geekbiStart').dispatch('click');await settle();
  const request=h.requests.find(row=>row.action==='start');assert.deepEqual(Array.from(request.options.ids),['2:48']);
  assert.equal(request.options.fingerprint,'rows-2');assert.equal(request.options.quantity,100);
  assert.equal(h.$('geekbiSource').disabled,true);assert.equal(h.$('geekbiStop').disabled,false);
  await h.$('geekbiStop').dispatch('click');assert.equal(h.requests.at(-1).action,'stop');
});
test('custom quantity preserves selection and rejects invalid counts',async()=>{
  const h=setup();await h.window.geekbiCollection.open();await h.$('geekbiRead').dispatch('click');
  h.$('geekbiSelectAll').checked=false;await h.$('geekbiSelectAll').dispatch('change');
  h.$('geekbiQuantity').value='30';await h.$('geekbiQuantity').dispatch('change');
  assert.match(h.$('geekbiSelection').textContent,/0 \/ 2/);assert.equal(h.$('geekbiSelectAll').disabled,false);
  h.$('geekbiQuantity').value='1.5';await h.$('geekbiStart').dispatch('click');assert.equal(h.requests.some(row=>row.action==='start'),false);
});
test('late read response cannot populate another source tab',async()=>{
  const h=setup();await h.window.geekbiCollection.open();let delayed;
  h.setSend((request,reply)=>{if(request.action==='applyTemplate')delayed=()=>reply(request,{ok:true,data:{...h.listing,state:{status:'idle'}}});else if(request.action==='templates')reply(request,{ok:true,data:[]});else reply(request,{ok:true,data:{status:'idle',results:[]}});});
  const read=h.$('geekbiRead').dispatch('click');await settle();h.$('geekbiSource').value='3';await h.$('geekbiSource').dispatch('change');delayed();await read;
  assert.equal(h.$('geekbiStart').disabled,true);assert.equal(h.$('geekbiRows').children[0].children[0].colSpan,3);
});
test('messages from another origin cannot impersonate an extension response',async()=>{
  const h=setup();h.setSend(()=>{});const open=h.window.geekbiCollection.open();await settle();
  const hello=h.requests[0];h.callbacks.message({source:h.window,origin:'https://evil.test',data:{source:'temu-geekbi-extension',requestId:hello.requestId,ok:true,data:{version:'fake'}}});
  assert.equal(h.$('geekbiInstall').hidden,false);
  [...h.timers.values()].find(row=>row.ms===2000).fn();await open;assert.match(h.$('geekbiMessage').textContent,/未连接/);
});
test('leaving the module prevents new progress polling',async()=>{
  const h=setup();h.$('collectionAutomation').classList.add('active');await h.window.geekbiCollection.open();
  assert.ok([...h.timers.values()].some(row=>row.ms===5000));h.window.geekbiCollection.close();assert.equal(h.timers.size,0);
});
test('an old idle poll cannot unlock controls after a newer start',async()=>{
  const h=setup();await h.window.geekbiCollection.open();await h.$('geekbiRead').dispatch('click');
  let delayed, polls=0;
  const running={status:'running',jobId:'new-job',message:'正在采集',results:[]};
  h.setSend((request,reply)=>{
    if(request.action==='status' && polls++===0) delayed=()=>reply(request,{ok:true,data:{status:'idle',results:[]}});
    else reply(request,{ok:true,data:running});
  });
  const previous=h.$('geekbiProgress').dispatch('click');await settle();
  await h.$('geekbiStart').dispatch('click');await settle();delayed();await previous;
  assert.equal(h.$('geekbiSource').disabled,true);assert.equal(h.$('geekbiStart').disabled,true);
});
test('template change discards old items and start requires applying the selected template',async()=>{
  const h=setup();await h.window.geekbiCollection.open();assert.equal(h.$('geekbiTemplate').value,'通用');
  await h.$('geekbiRead').dispatch('click');assert.equal(h.$('geekbiStart').disabled,false);
  const apply=h.requests.find(row=>row.action==='applyTemplate');assert.equal(apply.templateName,'通用');
  h.$('geekbiTemplate').value='家居';await h.$('geekbiTemplate').dispatch('change');
  assert.equal(h.$('geekbiStart').disabled,true);assert.match(h.$('geekbiMessage').textContent,/重新应用/);
});
test('polling an unchanged old completed job cannot erase a new read error',async()=>{
  const h=setup(),completed={status:'completed',jobId:'old',total:2,results:[],message:'旧任务结束'};h.setState(completed);await h.window.geekbiCollection.open();
  h.setSend((request,reply)=>request.action==='applyTemplate'?reply(request,{ok:false,error:'模板应用失败'}):reply(request,{ok:true,data:completed}));
  await h.$('geekbiRead').dispatch('click');await h.$('geekbiProgress').dispatch('click');assert.match(h.$('geekbiMessage').textContent,/模板应用失败/);
});
test('current-state read works without a template and starts in current mode',async()=>{
  const h=setup();await h.window.geekbiCollection.open();h.$('geekbiTemplate').value='';await h.$('geekbiTemplate').dispatch('change');
  assert.equal(h.$('geekbiRead').disabled,true);assert.equal(h.$('geekbiReadCurrent').disabled,false);
  await h.$('geekbiReadCurrent').dispatch('click');await h.$('geekbiStart').dispatch('click');await settle();
  assert.equal(h.requests.filter(row=>row.action==='applyTemplate').length,0);
  const start=h.requests.find(row=>row.action==='start');assert.equal(start.options.mode,'current');assert.equal(start.options.fingerprint,'rows-2');
});

test('verification pause locks the source and exposes resume without a second start',async()=>{
  const h=setup();await h.window.geekbiCollection.open();
  h.setState({status:'waitingVerification',jobId:'pending-job',results:[],message:'人工验证'});
  await h.$('geekbiProgress').dispatch('click');
  assert.equal(h.$('geekbiResumeVerification').hidden,false);assert.equal(h.$('geekbiSource').disabled,true);assert.equal(h.$('geekbiStop').disabled,false);
  await h.$('geekbiResumeVerification').dispatch('click');assert.equal(h.requests.at(-1).action,'resumeVerification');assert.equal(h.requests.filter(x=>x.action==='start').length,0);
});

test('interval defaults to five seconds and is sent with the frozen start options',async()=>{
  const h=setup();await h.window.geekbiCollection.open();await h.$('geekbiReadCurrent').dispatch('click');await h.$('geekbiStart').dispatch('click');
  assert.equal(h.requests.find(x=>x.action==='start').options.intervalSeconds,5);assert.equal(h.$('geekbiInterval').disabled,true);
});

test('custom interval survives reopening and zero remains valid',async()=>{
  const storage=new Map(),h=setup(storage);h.$('geekbiInterval').value='12';await h.$('geekbiInterval').dispatch('change');assert.equal(setup(storage).$('geekbiInterval').value,'12');
  h.$('geekbiInterval').value='0';await h.$('geekbiInterval').dispatch('change');assert.equal(setup(storage).$('geekbiInterval').value,'0');
});

test('invalid interval is rejected without a start and corrupt preferences use the default',async()=>{
  const h=setup(new Map([['geekbi-collection-interval-seconds','-5']]));assert.equal(h.$('geekbiInterval').value,'5');
  await h.window.geekbiCollection.open();await h.$('geekbiReadCurrent').dispatch('click');
  for(const value of ['', '-1','3601','1.5','no']){h.$('geekbiInterval').value=value;await h.$('geekbiStart').dispatch('click');assert.match(h.$('geekbiMessage').textContent,/采集间隔/);}
  assert.equal(h.requests.some(x=>x.action==='start'),false);
});

test('a wider-range helper cannot silently run the old X+5 interval',async()=>{
  const h=setup();h.setSend((request,reply)=>{const data=request.action==='hello'?{version:'1.0.12',capabilities:{collectionInterval:true,randomCollectionInterval:true,collectionIntervalSpreadSeconds:5}}:request.action==='tabs'?[{id:2}]:request.action==='templates'?[]:request.action==='inspect'?{...h.listing,state:{status:'idle'}}:{status:'idle'};reply(request,{ok:true,data});});
  await h.window.geekbiCollection.open();await h.$('geekbiReadCurrent').dispatch('click');await h.$('geekbiStart').dispatch('click');
  assert.equal(h.$('geekbiStart').disabled,true);assert.equal(h.requests.some(x=>x.action==='start'),false);assert.match(h.$('geekbiConnection').textContent,/重新加载/);
});

test('random range reflects saved X and updates while typing without changing X or selection',async()=>{
  const h=setup(new Map([['geekbi-collection-interval-seconds','2']]));assert.equal(h.$('geekbiIntervalRange').textContent,'随机间隔 2～5 秒');
  await h.window.geekbiCollection.open();await h.$('geekbiReadCurrent').dispatch('click');
  h.$('geekbiInterval').value='0';await h.$('geekbiInterval').dispatch('input');assert.equal(h.$('geekbiIntervalRange').textContent,'随机间隔 0～3 秒');
  h.$('geekbiInterval').value='3600';await h.$('geekbiInterval').dispatch('input');assert.equal(h.$('geekbiIntervalRange').textContent,'随机间隔 3600～3603 秒');
  await h.$('geekbiStart').dispatch('click');const request=h.requests.find(x=>x.action==='start');assert.equal(request.options.intervalSeconds,3600);assert.deepEqual(Array.from(request.options.ids),['1:48','2:48']);
});
