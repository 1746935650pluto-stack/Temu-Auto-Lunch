const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const helper = path.join(__dirname, '..', 'extension');
const {createRunner,indexHistory,productKey} = require(path.join(helper, 'runner.js'));
const item = id => ({id: id + ':48', goodsId: String(id), siteId: '48', title: '商品 ' + id});
function harness(options = {}) {
  let page = 0, stopped = false;
  const pages = options.pages || [[item(1), item(2), item(3)]];
  const history = structuredClone(options.history || {}), clicks = [], snapshots = [], saves = [];
  const listing = () => ({items:pages[page], page:page + 1, fingerprint:'page-' + page});
  const adapter = {
    recover:options.recover,
    random:options.random || (()=>0),
    wait:async ms=>{await options.wait?.(ms);},
    history: async () => history,
    save: async (id, row) => { saves.push(row.status); if (options.saveError === row.status) throw Error('storage unavailable'); history[id] = row; },
    changed: async state => { snapshots.push(state); options.changed?.(state); },
    inspect: async () => listing(),
    guard: async () => { if (stopped) throw Error('筛选已变化');await options.guard?.(); },
    collect: async (row, beforeClick,control) => { await beforeClick(); clicks.push(row.id); if (options.collect) return options.collect(row,control); return {status:'success', message:'采集完成'}; },
    closeResult: async () => { if (options.closeError) throw Error('采集窗口未关闭'); if (options.changeAfterClose) stopped = true; },
    nextPage: async () => { if (page + 1 === pages.length) return null; page++; return listing(); },
  };
  const runner = createRunner(adapter);
  const start = (extra = {}) => runner.start({ids:pages[0].map(row => row.id), quantity:pages[0].length, fingerprint:'page-0', jobId:'test-job', ...extra});
  return {runner, start, clicks, history, snapshots, saves};
}
test('queue records a durable pending receipt before each click, then confirms in order', async () => {
  const h = harness(); await h.start().task;
  assert.deepEqual(h.clicks, ['1:48','2:48','3:48']);
  assert.deepEqual(h.saves, ['processing','success','processing','success','processing','success']);
  assert.equal(h.runner.snapshot().counts.success, 3);
  assert.equal(h.runner.snapshot().status, 'completed');
});
test('known success is skipped across jobs and repeated pages', async () => {
  const h = harness({pages:[[item(1),item(2)],[item(2),item(3)]], history:{'1:48':{status:'success'}}});
  await h.start({quantity:2}).task;
  assert.deepEqual(h.clicks, ['2:48','3:48']);
  assert.equal(h.runner.snapshot().counts.skipped, 2);
});
test('unresolved receipt is quarantined without replaying it or blocking other goods', async () => {
  for (const status of ['unknown','processing']) {
    const h = harness({history:{'1:48':{status}}}); await h.start().task;
    assert.deepEqual(h.clicks, ['2:48','3:48']); assert.equal(h.runner.snapshot().status, 'exhausted');assert.equal(h.history['1:48'].status,status);assert.equal(h.runner.snapshot().counts.unknown,1);
  }
});
test('uncertain result stops without closing or repeating the write', async () => {
  const h = harness({collect:async () => ({status:'unknown', message:'timeout'})}); await h.start().task;
  assert.deepEqual(h.clicks, ['1:48']); assert.equal(h.history['1:48'].status, 'unknown');
  assert.equal(h.runner.snapshot().status, 'needsReview');
});
test('explicit failure can continue and is never counted as success', async () => {
  const h = harness({collect:async row => ({status:row.id==='1:48'?'failed':'success', message:'response'})}); await h.start().task;
  assert.equal(h.runner.snapshot().counts.failed, 1); assert.equal(h.runner.snapshot().counts.success, 2);
});
test('stop during an in-flight item waits for its receipt then stops the next item', async () => {
  let release;
  const h = harness({collect:() => new Promise(resolve => {release=resolve;})});
  const {task} = h.start(); while (!release) await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => h.start(), /尚未结束/);
  h.runner.stop(); assert.equal(h.runner.snapshot().status, 'running');
  release({status:'success',message:'done'}); await task;
  assert.deepEqual(h.clicks, ['1:48']); assert.equal(h.runner.snapshot().status, 'stopped');
  assert.equal(h.history['1:48'].status, 'success');
});
test('changed fingerprint and changed selection stop before any click', async () => {
  for (const extra of [{fingerprint:'stale'}, {ids:['999:48']}, {ids:['1:48','1:48']}]) {
    const h = harness(); await h.start(extra).task; assert.deepEqual(h.clicks, []); assert.equal(h.runner.snapshot().status, 'needsReview');
  }
});
test('a filter change between products stops subsequent clicks', async () => {
  const h = harness({changeAfterClose:true}); await h.start().task;
  assert.deepEqual(h.clicks, ['1:48']); assert.equal(h.runner.snapshot().status, 'needsReview');
});
test('storage failure before dispatch prevents any website write', async () => {
  const h = harness({saveError:'processing'}); await h.start().task;
  assert.deepEqual(h.clicks, []); assert.equal(h.runner.snapshot().status, 'needsReview');
});
test('storage failure after dispatch leaves a pending receipt and stops', async () => {
  const h = harness({saveError:'success'}); await h.start().task;
  assert.deepEqual(h.clicks, ['1:48']); assert.equal(h.history['1:48'].status, 'processing');
  assert.equal(h.runner.snapshot().status, 'needsReview');
});
test('invalid range is rejected without starting a worker', () => {
  const h = harness(); for (const quantity of [0,100001,1.5,NaN]) assert.throws(() => h.start({quantity}), /1～100000/);
  assert.equal(h.runner.busy(), false);
});
test('large jobs preserve totals and limit browser state to recent 500 rows', async () => {
  const h = harness({pages:[Array.from({length:505}, (_,i)=>item(i+1))]}); await h.start().task;
  const state=h.runner.snapshot(); assert.equal(state.counts.success,505); assert.equal(state.total,505); assert.equal(state.results.length,500);
});
test('custom quantity stops exactly at the requested successful count mid-page',async()=>{
  const h=harness();await h.start({quantity:2}).task;assert.deepEqual(h.clicks,['1:48','2:48']);assert.equal(h.runner.snapshot().target,2);
});
test('historical skips do not consume quantity and the worker turns pages automatically',async()=>{
  const h=harness({pages:[[item(1),item(2)],[item(3),item(4)],[item(5)]],history:{'1:48':{status:'success'},'2:48':{status:'success'}}});
  await h.start({quantity:2}).task;assert.deepEqual(h.clicks,['3:48','4:48']);assert.equal(h.runner.snapshot().counts.skipped,2);assert.equal(h.runner.snapshot().page,2);
});
test('explicit failures do not consume the requested successful count',async()=>{
  const h=harness({pages:[[item(1),item(2)],[item(3),item(4)]],collect:async row=>({status:row.id==='1:48'?'failed':'success',message:'result'})});
  await h.start({quantity:2}).task;assert.deepEqual(h.clicks,['1:48','2:48','3:48']);assert.equal(h.runner.snapshot().counts.success,2);assert.equal(h.runner.snapshot().counts.failed,1);
});
test('reaching the final page reports a shortfall instead of claiming the target was met',async()=>{
  const h=harness();await h.start({quantity:10}).task;assert.equal(h.runner.snapshot().status,'exhausted');assert.match(h.runner.snapshot().message,/3\/10/);
});
test('old site-specific receipts skip the same product on another site',async()=>{
  const h=harness({pages:[[item(1)],[item(2)]],history:{'1:211':{status:'success',updatedAt:0}}});
  await h.start({quantity:1}).task;assert.deepEqual(h.clicks,['2:48']);assert.equal(h.runner.snapshot().counts.skipped,1);
});
test('the same product on two sites is clicked at most once within a job',async()=>{
  const h=harness({pages:[[item(1),{...item(1),id:'1:211',siteId:'211'},item(2)]]});
  await h.start({quantity:2}).task;assert.deepEqual(h.clicks,['1:48','2:48']);assert.equal(h.runner.snapshot().counts.skipped,1);
});
test('an unresolved receipt from another site still blocks a second write',async()=>{
  const h=harness({history:{'1:211':{status:'unknown'}}});await h.start({quantity:1}).task;assert.deepEqual(h.clicks,['2:48']);assert.equal(h.runner.snapshot().status,'completed');assert.equal(h.history['1:211'].status,'unknown');
});
test('quantity search can pass 100 already-collected pages without a page-count cap',async()=>{
  const pages=Array.from({length:105},(_,i)=>[item(i+1)]),history=Object.fromEntries(pages.slice(0,-1).map(([row])=>[row.id,{status:'success'}]));
  const h=harness({pages,history});await h.start({quantity:1}).task;assert.deepEqual(h.clicks,['105:48']);assert.equal(h.runner.snapshot().counts.skipped,104);
});

function background(initialData) {
  const data = initialData || {local:{},session:{}}, messages = [], handlers = {};
  let sending; const updates=[], waits=[],created=[],reloads=[];
  const storage = area => ({get:async key=>({[key]:structuredClone(data[area][key])}),set:async value=>Object.assign(data[area],structuredClone(value))});
  const chrome = {storage:{local:storage('local'),session:storage('session')}, runtime:{id:'helper',getURL:value=>'chrome-extension://helper/'+value,getManifest:()=>({version:'1.0.0'}),onMessage:{addListener:fn=>handlers.message=fn}},
    windows:{update:async()=>{}},tabs:{reload:async id=>reloads.push(id),get:async id=>({id,autoDiscardable:true,url:id===9?'https://evil.test/':'https://www.geekbi.com/data/goods/hot-sale'}),query:async()=>[],update:async(id,value)=>{updates.push({id,...value});},create:async value=>{created.push(value);return{id:10,...value};},onRemoved:{addListener:fn=>handlers.removed=fn},sendMessage:async (id,msg)=>{messages.push(msg);if(sending)return sending(id,msg);return {ok:true,data:{status:'running',jobId:msg.options?.jobId}};}}};
  vm.runInNewContext(fs.readFileSync(path.join(helper,'background.js'),'utf8'),{chrome,URL,setTimeout:(fn,ms)=>{waits.push(ms);queueMicrotask(fn);},crypto:require('node:crypto').webcrypto,console});
  const host = {id:'helper',url:'chrome-extension://helper/console.html',tab:{id:1,url:'chrome-extension://helper/console.html'}}, source = {id:'helper',tab:{id:2,url:'https://www.geekbi.com/data/goods/hot-sale'}};
  const call = (action,extra={},sender=host) => new Promise(resolve=>handlers.message({scope:'geekbi-collection-v1',action,...extra},sender,resolve));
  return {call,host,source,data,messages,handlers,updates,waits,created,reloads,setSending:fn=>sending=fn};
}
test('background accepts only its extension console and popup', async () => {
  const h=background(); assert.equal((await h.call('hello')).ok,true);
  assert.equal((await h.call('hello',{}, {id:'helper',tab:{id:3,url:'https://evil.test/'}})).ok,false);
  assert.equal((await h.call('hello',{}, {id:'helper',tab:{id:3,url:'http://127.0.0.1.evil.test:8787/'}})).ok,false);
  assert.equal(h.handlers.message({scope:'geekbi-collection-v1',action:'hello'},{id:'foreign'},()=>{}),undefined);
});

test('console launch opens its own packaged page and never a local workbench',async()=>{
  const h=background(),popup={id:'helper',url:'chrome-extension://helper/popup.html'};
  assert.equal((await h.call('openConsole',{},popup)).ok,true);assert.deepEqual(JSON.parse(JSON.stringify(h.created)),[{url:'chrome-extension://helper/console.html'}]);
  const local={id:'helper',tab:{id:1,url:'http://127.0.0.1:8787/?page=collectionAutomation'}};
  assert.equal((await h.call('hello',{},local)).ok,false);assert.equal((await h.call('start',{tabId:2,options:{}},local)).ok,false);
});

test('hello exposes the persisted active source for another standalone console',async()=>{
  const h=background();await h.call('start',{tabId:2,options:{}});assert.equal((await h.call('hello')).data.activeTabId,2);
});
test('background rejects simultaneous starts and source tabs outside Geekbi', async () => {
  const h=background(); const replies=await Promise.all([h.call('start',{tabId:2,options:{}}),h.call('start',{tabId:3,options:{}})]);
  assert.equal(replies.filter(row=>row.ok).length,1); assert.equal(h.messages.length,1);
  const b=background(); assert.equal((await b.call('start',{tabId:9,options:{}})).ok,false); assert.equal(b.data.session.lease,null);
});

test('removed workbench query and template-save commands are rejected without forwarding',async()=>{
  const h=background();
  for(const action of ['queryRead','queryApply','saveTemplate']){
    const reply=await h.call(action,{tabId:2,values:{},templateName:'unused'});
    assert.equal(reply.ok,false);assert.match(reply.error,/不支持/);
  }
  assert.equal(h.messages.length,0);
});
test('terminal progress releases only its matching lease', async () => {
  const h=background(); const first=await h.call('start',{tabId:2,options:{}});
  assert.equal((await h.call('progress',{state:{jobId:'wrong',status:'completed'}},h.source)).ok,false);
  assert.ok(h.data.session.lease);
  assert.equal((await h.call('progress',{state:{jobId:first.data.jobId,status:'completed'}},h.source)).ok,true);
  assert.equal(h.data.session.lease,null);
});
test('only a leased source tab can change receipts; unrelated writes are preserved', async () => {
  const h=background(); await h.call('start',{tabId:2,options:{}});
  const rows=await Promise.all([1,2].map(id=>h.call('historyPut',{id:id+':48',row:{id:id+':48',status:'success',updatedAt:id}},h.source)));
  assert.ok(rows.every(row=>row.ok)); assert.equal(Object.keys(h.data.local['geekbi-collection-history-v1']).length,2);
  assert.equal((await h.call('historyPut',{id:'3:48',row:{id:'3:48',status:'success'}},h.host)).ok,false);
});
test('reloading a source reports interruption and never restarts the job', async () => {
  const h=background(); await h.call('start',{tabId:2,options:{}});
  h.data.session['state:2']={jobId:h.data.session.lease.jobId,status:'running',results:[]};
  h.setSending(async ()=>({ok:true,data:{status:'idle',jobId:''}}));
  const state=await h.call('status',{tabId:2}); assert.equal(state.data.status,'needsReview'); assert.equal(h.data.session.lease,null);
  assert.equal(h.messages.filter(row=>row.action==='start').length,1);
});
test('successful receipts are not evicted when history exceeds 10000 products',async()=>{
  const h=background();h.data.local['geekbi-collection-history-v1']=Object.fromEntries(Array.from({length:10001},(_,i)=>[`${i+1}:48`,{id:`${i+1}:48`,status:'success',updatedAt:i}]));
  await h.call('start',{tabId:2,options:{}});await h.call('historyPut',{id:'20000:48',row:{id:'20000:48',status:'success',updatedAt:99999}},h.source);
  assert.equal(Object.keys(h.data.local['geekbi-collection-history-v1']).length,10002);assert.equal(h.data.local['geekbi-collection-history-v1']['1:48'].status,'success');
});
test('a source exhausted before its target releases the worker lease',async()=>{
  const h=background();const first=await h.call('start',{tabId:2,options:{}});
  await h.call('progress',{state:{jobId:first.data.jobId,status:'exhausted'}},h.source);assert.equal(h.data.session.lease,null);
});

function domAdapter({completeAfter=2, hiddenCaptcha=true, offscreenCaptcha=false, duplicates=false, closeAfter=0, closeOn=1, neverClose=false, clockFails=false, noClockAck=false, captchaAt=Infinity,captchaClearAt=Infinity,verificationAt=Infinity,verificationClearAt=Infinity,hideAt=Infinity,bootPlan=null,templateFailure=false,otherPopupAt=Infinity}={}) {
  let now=0, ticks=0, clicked=0, saved=0, show=false, adapter, listener, starts=0, closeClicks=0, closeAt=Infinity, pageTimers=0, challenge=false;let ordinary=false;const bootCalls=[],startOptions=[],applied=[];
  const element=(value='')=>({textContent:value,getClientRects:()=>[{}],getBoundingClientRect:()=>({width:100,height:100,left:10,right:110,top:10,bottom:110}),getAttribute:()=>null});
  const open=element('打开采集箱'), loading=element('正在读取商品数据，请稍后'), close=element();
  const modal=element('正在采集 采集完成');
  close.click=()=>{closeClicks++;if(!neverClose && closeClicks>=closeOn && closeAt===Infinity)closeAt=now+closeAfter;if(closeAt<=now)show=false;};
  modal.querySelector=selector=>({'.arco-modal-title':element('一键上架'),'.loading-text':loading,'.open-collect-box-btn':ticks>=completeAfter?open:null,'.arco-modal-close-btn':close}[selector]||null);
  const button=element('一键上架');button.isConnected=true;button.click=()=>{clicked++;show=true;};
  const link={href:'https://www.geekbi.com/data/goods/detail?goodsId=100&siteId=48',textContent:'测试商品'};
  const card=element();card.querySelector=()=>link;card.querySelectorAll=()=>[button];
  let size=100;
  const sizeControl=element();sizeControl.querySelector=()=>element(size+' 条/页');
  const pager=element();pager.querySelector=selector=>selector==='.arco-pagination-item-active'?element('1'):selector==='.arco-pagination-options .arco-select'?sizeControl:null;
  const captcha=element();if(hiddenCaptcha)captcha.getClientRects=()=>challenge?[{}]:[];
  if(offscreenCaptcha)captcha.getBoundingClientRect=()=>({width:218,height:276,left:0,right:218,top:-1000000,bottom:-999724});
  const extraModal={...element(),querySelector:()=>element('营销弹窗')};
  const document={title:'极鲸云',querySelectorAll:selector=>{
    if(selector==='button' && bootPlan)return[{...element('原模板'),querySelector:()=>({})}];
    if(selector==='.goods-card')return duplicates?[card,card]:[card];if(selector==='.arco-pagination' || selector==='.arco-table-pagination .arco-pagination')return[pager];
    if(selector==='.arco-select-dropdown' || selector==='.arco-spin-loading')return[];
    if(selector==='.arco-modal')return [...(show?[modal]:[]),...(ordinary?[extraModal]:[])];return[captcha];
  }};
  const chrome={runtime:{id:'helper',onMessage:{addListener:fn=>listener=fn},sendMessage:async message=>{
    bootCalls.push(message);if(message.action==='wait'){if(clockFails)throw Error('clock disconnected');now+=message.ms;ticks++;if(ticks>=otherPopupAt)ordinary=true;if(ticks===captchaAt)challenge=true;if(ticks>=captchaClearAt)challenge=false;if(ticks>=verificationAt && ticks<verificationClearAt)loading.textContent='操作较频繁，请完成安全验证后继续';if(ticks>=verificationClearAt && ticks<completeAfter)loading.textContent='正在读取商品数据，请稍后';if(ticks>=hideAt)show=false;if(ticks>=completeAfter)loading.textContent='采集完成';if(now>=closeAt)show=false;}
    return {ok:true,data:message.action==='sourceReady'?bootPlan:message.action==='historyGet'?{'100:211':{status:'success'}}:true};
  }}};
  const FakeDate={now:()=>now};
  const pageListeners=[];
  const window={addEventListener:(_,fn)=>pageListeners.push(fn),postMessage:message=>{if(message.active && !noClockAck)queueMicrotask(()=>pageListeners.forEach(fn=>fn({source:window,origin:'https://www.geekbi.com',data:{...message,source:'geekbi-standalone-animation-ready'}})));}};
  const context={chrome,document,window,crypto:require('node:crypto').webcrypto,innerWidth:1920,innerHeight:1080,location:{origin:'https://www.geekbi.com',href:'https://www.geekbi.com/data/goods/hot-sale',pathname:'/data/goods/hot-sale',hash:''},URL,Date:FakeDate,getComputedStyle:()=>({visibility:'visible'}),setTimeout:()=>{pageTimers++;throw Error('hidden page timer must not be used');},console,GeekbiCollectionRunner:{indexHistory,productKey,createRunner:a=>{adapter=a;return{busy:()=>false,snapshot:()=>({status:'idle',results:[]}),start:options=>{startOptions.push(options);starts++;return{state:{status:'running'},task:Promise.resolve()};}};}}};
  vm.runInNewContext(fs.readFileSync(path.join(helper,'templates.js'),'utf8'),context);
  if(bootPlan)context.GeekbiSearchTemplates={createTools:()=>({selected:()=>bootPlan.options.recoveryTemplateName,apply:async name=>{if(templateFailure)throw Error('原模板不存在');applied.push(name);}})};
  vm.runInNewContext(fs.readFileSync(path.join(helper,'collector.js'),'utf8'),context);
  return {showOtherPopup:()=>{ordinary=true;},adapter,bootCalls,startOptions,applied,wait:ms=>chrome.runtime.sendMessage({action:'wait',ms}),dismissCaptcha:()=>{challenge=false;},setSize:value=>size=value,stats:()=>({clicked,ticks,saved,starts,closeClicks,pageTimers,now}),hide:()=>{show=false;},replace:()=>{document.querySelectorAll=selector=>selector==='.arco-modal'?[{...modal}]:[];},beforeClick:async()=>{saved++;},call:(action,extra={})=>new Promise(resolve=>listener({scope:'geekbi-collection-v1',action,...extra},{id:'helper'},resolve))};
}
test('DOM adapter ignores static completion step and waits for actual receipt/button', async () => {
  const h=domAdapter({completeAfter:4});const listing=await h.adapter.inspect();
  const result=await h.adapter.collect(listing.items[0],h.beforeClick);
  assert.equal(result.status,'success'); assert.equal(h.stats().ticks,4);assert.equal(h.stats().saved,1);assert.equal(h.stats().clicked,1);
});
test('DOM adapter timeout reports unknown after a single click', async () => {
  const h=domAdapter({completeAfter:1000});const listing=await h.adapter.inspect();
  const result=await h.adapter.collect(listing.items[0],h.beforeClick);assert.equal(result.status,'unknown');assert.equal(h.stats().clicked,1);
});
test('DOM adapter accepts a hidden captcha but blocks a visible captcha', async () => {
  assert.equal((await domAdapter().adapter.inspect()).items.length,1);
  await assert.rejects(domAdapter({hiddenCaptcha:false}).adapter.inspect(), /安全验证/);
});
test('DOM adapter rejects duplicated product identities before queueing', async () => {
  await assert.rejects(domAdapter({duplicates:true}).adapter.inspect(), /重复商品/);
});
test('the pre-rendered captcha at top -1000000 does not block ordinary pages',async()=>{
  assert.equal((await domAdapter({hiddenCaptcha:false,offscreenCaptcha:true}).adapter.inspect()).items.length,1);
});
test('current-state inspection has no page clicks and recognizes an old success on another site',async()=>{
  const h=domAdapter();const reply=await h.call('inspect');assert.equal(reply.ok,true);assert.equal(reply.data.mode,'current');assert.equal(reply.data.items[0].alreadyCollected,true);assert.equal(h.stats().clicked,0);
  const start=await h.call('start',{options:{mode:'current',quantity:1,ids:['100:48'],fingerprint:reply.data.fingerprint}});assert.equal(start.ok,true);assert.equal(h.stats().starts,1);
});
test('source refuses a start before reading and refuses a mismatched source mode',async()=>{
  const h=domAdapter();assert.equal((await h.call('start',{options:{mode:'current'}})).ok,false);
  const read=await h.call('inspect');assert.equal((await h.call('start',{options:{mode:'template',fingerprint:read.data.fingerprint}})).ok,false);assert.equal(h.stats().starts,0);
});

test('hidden-page timers can be fully suspended while receipts and close still finish',async()=>{
  const h=domAdapter({closeAfter:8000});const listing=await h.adapter.inspect();
  assert.equal((await h.adapter.collect(listing.items[0],h.beforeClick)).status,'success');
  await h.adapter.closeResult();assert.equal(h.stats().pageTimers,0);assert.equal(h.stats().clicked,1);
  assert.ok(h.stats().now>=8000);assert.ok(h.stats().closeClicks<=3);
});
test('close retries only the same settled window, never the product button',async()=>{
  const h=domAdapter({closeOn:2});const listing=await h.adapter.inspect();
  await h.adapter.collect(listing.items[0],h.beforeClick);await h.adapter.closeResult();
  assert.equal(h.stats().closeClicks,2);assert.equal(h.stats().clicked,1);
});
test('an already closed result needs no extra close click',async()=>{
  const h=domAdapter();const listing=await h.adapter.inspect();await h.adapter.collect(listing.items[0],h.beforeClick);h.hide();
  await h.adapter.closeResult();assert.equal(h.stats().closeClicks,0);assert.equal(h.stats().clicked,1);
});
test('a replacement collection window is never closed as the previous receipt',async()=>{
  const h=domAdapter();const listing=await h.adapter.inspect();await h.adapter.collect(listing.items[0],h.beforeClick);h.replace();
  await assert.rejects(h.adapter.closeResult(),/已变化/);assert.equal(h.stats().closeClicks,0);
});
test('unclosed window stops with bounded close retries and no extra collection',async()=>{
  const h=domAdapter({neverClose:true});const listing=await h.adapter.inspect();await h.adapter.collect(listing.items[0],h.beforeClick);
  await assert.rejects(h.adapter.closeResult(),/已保留采集记录/);assert.equal(h.stats().closeClicks,3);assert.equal(h.stats().clicked,1);
});
test('background clock failure after dispatch stays unknown and is never replayed',async()=>{
  const h=domAdapter({clockFails:true});const listing=await h.adapter.inspect();
  const result=await h.adapter.collect(listing.items[0],h.beforeClick);assert.equal(result.status,'unknown');assert.equal(h.stats().clicked,1);assert.equal(h.stats().pageTimers,0);
});
test('missing hidden-animation component refuses start before any product dispatch',async()=>{
  const h=domAdapter({noClockAck:true});const read=await h.call('inspect');
  assert.equal(read.ok,false);assert.match(read.error,/后台采集组件未连接/);assert.equal(h.stats().starts,0);assert.equal(h.stats().clicked,0);
});
test('a manual page-size change after preparation invalidates the selection fingerprint',async()=>{
  const h=domAdapter();const listing=await h.adapter.inspect();assert.equal(listing.pageSize,100);
  h.setSize(20);await assert.rejects(h.adapter.guard(listing.fingerprint),/已变化/);assert.equal(h.stats().clicked,0);
});
test('confirmed success survives a close failure and is skipped by the next job',async()=>{
  const h=harness({closeError:true});await h.start().task;
  assert.equal(h.runner.snapshot().counts.success,1);assert.equal(h.runner.snapshot().counts.unknown,0);assert.equal(h.history['1:48'].status,'success');
  const next=harness({history:h.history});await next.start({quantity:2}).task;
  assert.deepEqual(next.clicks,['2:48','3:48']);assert.equal(next.runner.snapshot().counts.success,2);
});
test('background clock is source-only and bounds each short wait',async()=>{
  const h=background();assert.equal((await h.call('wait',{ms:350},h.source)).ok,true);assert.deepEqual(h.waits,[350]);
  for(const ms of [0,-1,1001,NaN,20.5])assert.equal((await h.call('wait',{ms},h.source)).ok,false);
  assert.equal((await h.call('wait',{ms:350})).ok,false);assert.equal((await h.call('wait',{ms:350},{...h.source,frameId:2})).ok,false);
});
test('source discard protection never activates a tab and is restored after termination',async()=>{
  const h=background();const first=await h.call('start',{tabId:2,options:{}});
  assert.deepEqual(h.updates,[{id:2,autoDiscardable:false}]);
  await h.call('progress',{state:{jobId:first.data.jobId,status:'completed'}},h.source);
  assert.deepEqual(h.updates,[{id:2,autoDiscardable:false},{id:2,autoDiscardable:true}]);
  assert.equal(h.data.session.lease,null);
});
test('96 successes plus one unconfirmed item no longer block the rest of the batch',async()=>{
  const history=Object.fromEntries(Array.from({length:96},(_,i)=>[`${i+1}:48`,{status:'success'}]));history['97:48']={status:'unknown'};
  const h=harness({pages:[Array.from({length:100},(_,i)=>item(i+1))],history});await h.start({quantity:2}).task;
  assert.deepEqual(h.clicks,['98:48','99:48']);assert.equal(h.runner.snapshot().status,'completed');assert.equal(h.runner.snapshot().counts.skipped,96);assert.equal(h.runner.snapshot().counts.unknown,1);assert.equal(h.history['97:48'].status,'unknown');
});
test('manual verification resume observes the pending product without dispatching it twice',async()=>{
  let control;
  const h=harness({collect:async(row,c)=>{if(row.id==='1:48'){control=c;assert.equal(await c.pauseForVerification(),true);}return {status:'success'};}});
  const {task}=h.start({quantity:1});while(h.runner.snapshot().status!=='waitingVerification')await new Promise(r=>setImmediate(r));
  assert.deepEqual(h.clicks,['1:48']);assert.equal(h.runner.busy(),true);h.runner.resumeVerification();await task;
  assert.equal(h.runner.snapshot().counts.success,1);assert.deepEqual(h.clicks,['1:48']);assert.ok(control);
});
test('stop while waiting for verification settles the pending write as unknown and does not continue',async()=>{
  const h=harness({collect:async(row,c)=>({status:await c.pauseForVerification()?'success':'unknown',message:'verification stopped'})});
  const {task}=h.start();while(h.runner.snapshot().status!=='waitingVerification')await new Promise(r=>setImmediate(r));h.runner.stop();await task;
  assert.deepEqual(h.clicks,['1:48']);assert.equal(h.history['1:48'].status,'unknown');assert.equal(h.runner.snapshot().status,'stopped');
});
test('live captcha pauses result observation and accepts a later receipt without another click',async()=>{
  const h=domAdapter({captchaAt:2,completeAfter:4});const listing=await h.adapter.inspect();let resolve,paused=false;
  const task=h.adapter.collect(listing.items[0],h.beforeClick,{pauseForVerification:()=>{paused=true;return new Promise(r=>resolve=r);}});
  while(!paused)await new Promise(r=>setImmediate(r));assert.equal(h.stats().clicked,1);h.dismissCaptcha();resolve(true);
  assert.equal((await task).status,'success');assert.equal(h.stats().clicked,1);
});
test('dismissed verification with no result window quarantines that product without a retry',async()=>{
  const h=domAdapter({captchaAt:2,completeAfter:1000});const listing=await h.adapter.inspect();
  const result=await h.adapter.collect(listing.items[0],h.beforeClick,{pauseForVerification:async()=>{h.dismissCaptcha();h.hide();return true;}});
  assert.equal(result.status,'unknown');assert.equal(result.continueSafe,true);assert.equal(h.stats().clicked,1);
});
test('a verification pause retains the lease and only the leased tab can resume',async()=>{
  const h=background();const first=await h.call('start',{tabId:2,options:{}});
  await h.call('progress',{state:{jobId:first.data.jobId,status:'waitingVerification'}},h.source);
  assert.ok(h.data.session.lease);assert.equal((await h.call('resumeVerification',{tabId:3})).ok,false);assert.equal((await h.call('resumeVerification',{tabId:2})).ok,true);
});

test('custom interval waits only between actual writes, including across pages and after failures',async()=>{
  const waits=[],h=harness({pages:[[item(1),item(2)],[item(3),item(4),item(5)]],history:{'2:48':{status:'success'}},wait:async ms=>waits.push(ms),collect:async row=>({status:row.id==='1:48'?'failed':'success'})});
  await h.start({quantity:2,intervalSeconds:3}).task;
  assert.deepEqual(h.clicks,['1:48','3:48','4:48']);assert.deepEqual(waits,[1000,1000,1000,1000,1000,1000]);
  assert.equal(h.runner.snapshot().intervalSeconds,3);assert.equal(h.runner.snapshot().counts.skipped,1);assert.equal(h.runner.snapshot().status,'completed');
});

test('zero base with a zero sample and a one-product target never create an extra wait',async()=>{
  for(const options of [{quantity:3,intervalSeconds:0},{quantity:1,intervalSeconds:3600}]) {
    const waits=[],h=harness({wait:async ms=>waits.push(ms)});await h.start(options).task;assert.deepEqual(waits,[]);
  }
});

test('each interval samples a fresh integer between X and X+3 inclusive',async()=>{
  const samples=[0,0.25,0.5,0.999999],waits=[];let draws=0;
  const h=harness({pages:[Array.from({length:5},(_,i)=>item(i+1))],random:()=>samples[draws++],wait:async ms=>waits.push(ms)});
  await h.start({quantity:5,intervalSeconds:2}).task;
  const intervals=h.snapshots.filter(x=>x.intervalRemainingSeconds>0 && x.intervalRemainingSeconds===x.intervalDelaySeconds).map(x=>x.intervalDelaySeconds);
  assert.deepEqual(intervals,[2,3,4,5]);assert.equal(draws,4);assert.equal(waits.reduce((a,b)=>a+b,0),14000);
  assert.equal(h.runner.snapshot().intervalMaxSeconds,5);assert.equal(h.runner.snapshot().counts.success,5);
});

test('zero base still randomizes up to three seconds and maximum base allows X+3',async()=>{
  for(const intervalSeconds of [0,3600]) {
    const waits=[],h=harness({random:()=>0.999999,wait:async ms=>waits.push(ms)});
    await h.start({quantity:2,intervalSeconds}).task;
    assert.equal(waits.reduce((a,b)=>a+b,0),(intervalSeconds+3)*1000);assert.equal(h.runner.snapshot().intervalDelaySeconds,intervalSeconds+3);
  }
});

test('history skips do not draw a random interval and the next new page draws only once',async()=>{
  let draws=0;const waits=[],h=harness({pages:[[item(1),item(2)],[item(3),item(4)]],history:{'2:48':{status:'success'},'3:48':{status:'unknown'}},random:()=>{draws++;return 0.5;},wait:async ms=>waits.push(ms)});
  await h.start({quantity:2,intervalSeconds:2}).task;
  assert.deepEqual(h.clicks,['1:48','4:48']);assert.equal(draws,1);assert.equal(waits.reduce((a,b)=>a+b,0),4000);
});

test('stopping during the interval does not dispatch or record the next product',async()=>{
  let h;h=harness({wait:async()=>h.runner.stop()});await h.start({intervalSeconds:30}).task;
  assert.deepEqual(h.clicks,['1:48']);assert.equal(h.history['2:48'],undefined);assert.equal(h.runner.snapshot().status,'stopped');
});

test('page changes during a collection interval are guarded before another write',async()=>{
  let changed=false;const h=harness({wait:async()=>{changed=true;},guard:async()=>{if(changed)throw Error('列表已变化');}});await h.start({intervalSeconds:2}).task;
  assert.deepEqual(h.clicks,['1:48']);assert.equal(h.runner.snapshot().status,'needsReview');
});

test('invalid interval cannot acquire a runner or dispatch a product',()=>{
  const h=harness();for(const intervalSeconds of [-1,3601,1.5,NaN,Infinity,'5'])assert.throws(()=>h.start({intervalSeconds}),/采集间隔/);
  assert.equal(h.runner.busy(),false);assert.deepEqual(h.clicks,[]);
});

async function autoVerification(options,onChange,onWait) {
  const h=domAdapter(options),listing=await h.adapter.inspect(),snapshots=[],receipts=[];let runner;
  runner=createRunner({...h.adapter,history:async()=>({}),save:async(id,row)=>receipts.push(row.status),changed:async state=>{snapshots.push(state);onChange?.(state,runner);},wait:async ms=>{await h.adapter.wait(ms);onWait?.(h,runner);}});
  await runner.start({ids:listing.items.map(x=>x.id),quantity:1,fingerprint:listing.fingerprint}).task;
  return {h,runner,snapshots,receipts};
}

test('completed manual captcha automatically resumes the original receipt without a resume command',async()=>{
  const {h,runner,snapshots}=await autoVerification({captchaAt:2,captchaClearAt:6,completeAfter:8});
  assert.ok(snapshots.some(x=>x.status==='waitingVerification'));assert.equal(runner.snapshot().status,'completed');assert.equal(h.stats().clicked,1);
  assert.equal(h.stats().pageTimers,0);
});

test('a verification-required result pauses even before the captcha iframe is visible',async()=>{
  const {h,runner,snapshots}=await autoVerification({verificationAt:2,verificationClearAt:6,completeAfter:8});
  assert.ok(snapshots.some(x=>x.status==='waitingVerification'));assert.equal(runner.snapshot().counts.success,1);assert.equal(h.stats().clicked,1);
});

test('disappearing verification without a receipt never becomes success or replays the product',async()=>{
  const {h,runner,receipts}=await autoVerification({captchaAt:2,captchaClearAt:4,hideAt:5,completeAfter:1000});
  assert.equal(h.stats().clicked,1);assert.equal(runner.snapshot().counts.success,0);assert.equal(runner.snapshot().counts.unknown,1);assert.deepEqual(receipts,['processing','unknown']);
});

test('closing only the captcha does not resume while the result still requests verification',async()=>{
  const {h,runner,snapshots}=await autoVerification({captchaAt:2,captchaClearAt:4,verificationAt:2,completeAfter:1000},null,(h,runner)=>{if(h.stats().ticks>=12)runner.stop();});
  assert.equal(runner.snapshot().status,'stopped');assert.equal(runner.snapshot().counts.success,0);assert.equal(h.stats().clicked,1);
  assert.equal(snapshots.some(x=>x.message==='继续核对当前商品结果，未重复点击采集'),false);
});

test('stop during automatic verification monitoring preserves the unknown receipt and cancels continuation',async()=>{
  const {h,runner,receipts}=await autoVerification({captchaAt:2,completeAfter:1000},(state,runner)=>{if(state.status==='waitingVerification')runner.stop();});
  assert.equal(runner.snapshot().status,'stopped');assert.equal(h.stats().clicked,1);assert.deepEqual(receipts,['processing','unknown']);
});

test('30 second pending receipt is recoverable and the original click is never repeated',async()=>{
  const h=domAdapter({completeAfter:1000}),listing=await h.adapter.inspect();const result=await h.adapter.collect(listing.items[0],h.beforeClick);
  assert.equal(result.status,'unknown');assert.equal(result.recoverable,true);assert.ok(h.stats().now>=30000 && h.stats().now<31000);assert.equal(h.stats().clicked,1);
});

test('an ordinary popup blocking the queue waits thirty seconds before requesting recovery',async()=>{
  const h=domAdapter(),listing=await h.adapter.inspect();h.showOtherPopup();
  await assert.rejects(h.adapter.guard(listing.fingerprint),error=>error.recoverable===true && /30/.test(error.message));assert.ok(h.stats().now>=30000);assert.equal(h.stats().clicked,0);
});

test('a popup arriving after dispatch cannot cause a second click before refresh',async()=>{
  const h=domAdapter({otherPopupAt:2,completeAfter:1000}),listing=await h.adapter.inspect();const result=await h.adapter.collect(listing.items[0],h.beforeClick);
  assert.equal(result.status,'unknown');assert.equal(result.recoverable,true);assert.equal(h.stats().clicked,1);assert.ok(h.stats().now>=30000);
});

test('runner checkpoints unknowns, counts and handled identities instead of starting another write',async()=>{
  let checkpoint;const h=harness({collect:async()=>({status:'unknown',recoverable:true,message:'30秒超时'}),recover:async state=>checkpoint=state});
  await h.start().task;assert.deepEqual(h.clicks,['1:48']);assert.equal(h.history['1:48'].status,'unknown');assert.equal(checkpoint.counts.unknown,1);assert.deepEqual(checkpoint.handledIds,['1']);assert.equal(h.runner.snapshot().status,'recovering');
  const next=harness({history:h.history});await next.start({resumeState:checkpoint,handledIds:checkpoint.handledIds,quantity:2}).task;
  assert.deepEqual(next.clicks,['2:48','3:48']);assert.equal(next.runner.snapshot().counts.success,2);assert.equal(next.runner.snapshot().counts.unknown,1);
});

test('recovery keeps the original target, previous successes, failed exclusions and unchecked identities',async()=>{
  const h=harness({pages:[[item(1),item(2),item(3)],[item(4)]]});
  await h.start({quantity:3,resumeState:{counts:{success:2,failed:1,skipped:0,unknown:0,processing:0,blocked:0},results:[],total:3},handledIds:['1'],excludeIds:['2:48']}).task;
  assert.deepEqual(h.clicks,['3:48']);assert.equal(h.runner.snapshot().counts.success,3);assert.equal(h.runner.snapshot().target,3);
});

async function pendingRecovery(h,success=2) {
  const first=await h.call('start',{tabId:2,options:{quantity:5}});
  const state={jobId:first.data.jobId,status:'recovering',target:5,counts:{success,unknown:1,failed:0,skipped:3,processing:0,blocked:0},sourcePage:4,results:[],handledIds:['1','2','3']};
  const options={quantity:5,intervalSeconds:4,recoveryTemplateName:'原模板',excludeIds:['9:48']};
  const payload={state,options,url:h.source.tab.url};return {payload,first};
}

test('refresh plan persists original template and page and survives a worker restart',async()=>{
  const h=background(),{payload}=await pendingRecovery(h);assert.equal((await h.call('recover',payload,h.source)).ok,true);
  await new Promise(r=>setImmediate(r));assert.deepEqual(h.reloads,[2]);
  const restarted=background(h.data),reply=await restarted.call('sourceReady',{},restarted.source);
  assert.equal(reply.data.options.recoveryTemplateName,'原模板');assert.equal(reply.data.options.intervalSeconds,4);assert.equal(reply.data.page,4);assert.equal(reply.data.state.counts.success,2);assert.deepEqual(Array.from(reply.data.options.excludeIds),['9:48']);
  assert.equal((await restarted.call('status',{tabId:2})).data.status,'recovering');assert.ok(restarted.data.session.lease);
});

test('stop cancels a pending refresh plan and source readiness cannot restart collection',async()=>{
  const h=background(),{payload}=await pendingRecovery(h);await h.call('recover',payload,h.source);await new Promise(r=>setImmediate(r));
  const stopped=await h.call('stop',{tabId:2});assert.equal(stopped.data.status,'stopped');assert.equal((await h.call('sourceReady',{},h.source)).data,null);assert.equal(h.data.session.lease,null);
  assert.equal(h.messages.filter(x=>x.action==='start').length,1);
});

test('recovery rejects missing templates and wrong target or tab without refreshing',async()=>{
  const h=background(),{payload}=await pendingRecovery(h);
  assert.equal((await h.call('recover',{...payload,options:{quantity:5}},h.source)).ok,false);
  assert.equal((await h.call('recover',{...payload,options:{...payload.options,quantity:6}},h.source)).ok,false);
  assert.equal((await h.call('recover',payload,{...h.source,tab:{...h.source.tab,id:3}})).ok,false);assert.deepEqual(h.reloads,[]);
});

test('only three consecutive reloads without a new success are allowed',async()=>{
  const h=background(),{payload}=await pendingRecovery(h);
  for(let i=0;i<3;i++){
    assert.equal((await h.call('recover',payload,h.source)).ok,true);await new Promise(r=>setImmediate(r));
    await h.call('progress',{state:{...payload.state,status:'running'}},h.source);
  }
  assert.equal((await h.call('recover',payload,h.source)).ok,false);assert.deepEqual(h.reloads,[2,2,2]);
  payload.state.counts.success=3;assert.equal((await h.call('recover',payload,h.source)).ok,true);
});

test('new source document applies the saved template before starting the restored job',async()=>{
  const state={status:'recovering',counts:{success:2,unknown:1},results:[]};
  const h=domAdapter({bootPlan:{options:{jobId:'original-job',quantity:5,intervalSeconds:4,recoveryTemplateName:'原模板',handledIds:['1'],excludeIds:['9:48']},state,page:1}});
  for(let i=0;i<10 && !h.startOptions.length;i++)await new Promise(r=>setImmediate(r));
  assert.deepEqual(h.applied,['原模板']);assert.equal(h.startOptions.length,1);assert.equal(h.startOptions[0].jobId,'original-job');assert.equal(h.startOptions[0].quantity,5);assert.equal(h.startOptions[0].intervalSeconds,4);assert.equal(h.startOptions[0].resumeState.counts.success,2);assert.equal(h.stats().clicked,0);
});

test('a missing original template fails restoration without selecting a fallback or collecting',async()=>{
  const h=domAdapter({bootPlan:{options:{jobId:'original-job',recoveryTemplateName:'不存在'},state:{},page:1},templateFailure:true});
  for(let i=0;i<10 && !h.bootCalls.some(x=>x.action==='resumeFailed');i++)await new Promise(r=>setImmediate(r));
  assert.equal(h.bootCalls.some(x=>x.action==='resumeFailed'),true);assert.equal(h.startOptions.length,0);assert.equal(h.stats().clicked,0);
});
