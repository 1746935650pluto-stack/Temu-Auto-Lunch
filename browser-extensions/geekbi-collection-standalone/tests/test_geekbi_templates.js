const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'..','extension','templates.js'),'utf8');
function setup(pages=[['通用']],{delay=0}={}) {
  let page=0,shown=true,now=0,ticks=0,applies=[],selected='搜索模板',loadingUntil=0;
  const el=value=>({textContent:value,getClientRects:()=>[{}],getAttribute:()=>null,classList:{contains:()=>false}});
  const bookmark=el('搜索模板');bookmark.querySelector=()=>({});bookmark.click=()=>{shown=true;};
  const rows=()=>now<delay?[]:pages[page].map(name=>{
    const button=el('应用');button.click=()=>{applies.push(name);bookmark.textContent=name;selected=name;shown=false;loadingUntil=now+1400;};
    return {...el(name),querySelector:selector=>selector==='.template-name'?el(name):selector==='[role="switch"]'?{getAttribute:()=>name==='通用'?'true':'false'}:null,querySelectorAll:()=>[button]};
  });
  const root=el('暂无搜索模板');
  root.querySelector=selector=>{
    if(selector==='.arco-modal-title')return el('搜索模板设置');
    if(selector==='.arco-pagination-item-active')return el(String(page+1));
    if(selector==='.arco-modal-close-btn'){const x=el('Close');x.click=()=>{shown=false;};return x;}
    if(selector.includes('.arco-pagination-item-')){
      const next=selector.endsWith('next'),disabled=next?page===pages.length-1:page===0;
      return {classList:{contains:()=>disabled},getAttribute:()=>null,click:()=>{page+=next?1:-1;}};
    }
    return null;
  };
  root.querySelectorAll=selector=>selector==='tbody tr'?rows():[];
  const document={querySelectorAll:selector=>{
    if(selector==='.arco-modal')return shown?[root]:[];
    if(selector==='button')return[bookmark];
    if(selector==='.arco-spin-loading')return now<loadingUntil?[el('loading')]:[];
    return[];
  }};
  const context={document,Date:{now:()=>now}};vm.runInNewContext(source,context);
  const tools=context.GeekbiSearchTemplates.createTools({visible:()=>true,text:x=>x?.textContent||'',wait:async ms=>{now+=ms;ticks++;},blockers:()=>{},readListing:()=>({fingerprint:'filtered-'+selected,items:[{id:'1:48'}],page:1})});
  return {tools,stats:()=>({page,shown,now,ticks,applies,selected,loadingUntil})};
}
test('template reader waits for delayed rows and reads actual names without applying them',async()=>{
  const h=setup([['通用','家居']],{delay:1200});const rows=await h.tools.list();
  assert.deepEqual(Array.from(rows,row=>row.name),['通用','家居']);assert.equal(rows[0].common,true);
  assert.ok(h.stats().now>=1200);assert.equal(h.stats().shown,false);assert.equal(h.stats().applies.length,0);
});
test('template reader walks all pages and rejects duplicate names',async()=>{
  const h=setup([['通用'],['夏季']]);const rows=await h.tools.list();assert.deepEqual(Array.from(rows,row=>row.name),['通用','夏季']);
  await assert.rejects(setup([['通用'],['通用']]).tools.list(),/重名/);
});
test('applying a template finds the exact row on a later page and waits for new results',async()=>{
  const h=setup([['通用'],['家居']]);const result=await h.tools.apply('家居');
  assert.equal(result.templateName,'家居');assert.deepEqual(h.stats().applies,['家居']);
  assert.equal(result.fingerprint,'filtered-家居');assert.ok(h.stats().now>=h.stats().loadingUntil);assert.equal(h.stats().shown,false);
});
test('a missing template never applies another row as fallback',async()=>{
  const h=setup();await assert.rejects(h.tools.apply('不存在'),/已不存在/);assert.deepEqual(h.stats().applies,[]);assert.equal(h.stats().shown,false);
});
test('an empty template list remains empty and does not invent a default',async()=>{
  const h=setup([[]]);assert.equal((await h.tools.list()).length,0);assert.ok(h.stats().now>3000);
});

test('modal mutation confirms closure even if the fallback clock has not fired',async()=>{
  let notify, disconnected=0, shown=true, clicked=0;
  const root={querySelector:()=>({click:()=>{clicked++;queueMicrotask(()=>{shown=false;notify();});}})};
  const context={document:{documentElement:{}},Date,MutationObserver:class{constructor(fn){notify=fn;}observe(){}disconnect(){disconnected++;}}};
  vm.runInNewContext(source,context);
  await context.GeekbiModalTools.closeModal({expected:root,current:()=>shown?root:null,visible:()=>true,wait:()=>new Promise(()=>{}),blockers:()=>{},label:'采集窗口'});
  assert.equal(clicked,1);assert.equal(disconnected,1);
});

function frameClock(hidden=true) {
  let serial=0, handler, visibility;
  const frames=new Map(), messages=[], canceled=[];
  const window={requestAnimationFrame:fn=>{frames.set(++serial,fn);return serial;},cancelAnimationFrame:id=>canceled.push(id),addEventListener:(_,fn)=>handler=fn,postMessage:message=>messages.push(message)};
  const document={hidden,addEventListener:(_,fn)=>visibility=fn};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..','extension','page-clock.js'),'utf8'),{window,document,location:{origin:'https://www.geekbi.com'},performance:{now:()=>42},queueMicrotask});
  const send=(data,origin='https://www.geekbi.com')=>handler({source:window,origin,data});
  const control=(active,token='test')=>send({source:'geekbi-standalone-animation-control',active,token});
  const pulse=()=>send({...messages.at(-1),source:'geekbi-standalone-animation-tick'});
  return {window,document,frames,messages,canceled,send,control,pulse,visibility:()=>visibility()};
}
test('hidden site animation runs from background pulses exactly once, preserving nested frames',()=>{
  const h=frameClock();let calls=0;h.control(true);
  const id=h.window.requestAnimationFrame(()=>{calls++;h.window.requestAnimationFrame(()=>calls++);});
  assert.equal(calls,0);h.pulse();assert.equal(calls,1);h.frames.get(id)(90);assert.equal(calls,1);
  h.pulse();assert.equal(calls,2);assert.equal(h.messages.filter(x=>x.source==='geekbi-standalone-animation-clock').length,2);
});
test('inactive and visible pages keep native frames; cancel and foreign messages cannot invoke callbacks',()=>{
  const h=frameClock(false);let calls=0;
  h.control(true);const id=h.window.requestAnimationFrame(()=>calls++);assert.equal(h.messages.filter(x=>x.source==='geekbi-standalone-animation-clock').length,0);h.frames.get(id)(3);assert.equal(calls,1);
  h.document.hidden=true;const cancel=h.window.requestAnimationFrame(()=>calls++);h.window.cancelAnimationFrame(cancel);h.pulse();assert.equal(calls,1);
  h.window.requestAnimationFrame(()=>calls++);h.send({...h.messages.at(-1),source:'geekbi-standalone-animation-tick'},'https://evil.test');assert.equal(calls,1);
  h.control(false);h.pulse();assert.equal(calls,1);
});
test('a frame queued while visible is serviced when the running tab becomes hidden',()=>{
  const h=frameClock(false);let calls=0;h.control(true);h.window.requestAnimationFrame(()=>calls++);
  h.document.hidden=true;h.visibility();h.pulse();assert.equal(calls,1);
});

test('original extension animation messages cannot enable the standalone clock',()=>{
  const h=frameClock();let calls=0;h.send({source:'temu-geekbi-animation-control',active:true,token:'original'});h.window.requestAnimationFrame(()=>calls++);
  assert.equal(h.messages.length,0);h.send({source:'temu-geekbi-animation-tick',token:'original',tick:'1'});assert.equal(calls,0);
});

function pageSizing({initial=20,delay=2400,single=false,missing=false,disabledOption=false,neverLoads=false,unrelatedMenu=false}={}) {
  let now=0,size=initial,shown=unrelatedMenu,switchedAt=Infinity,opens=0,choices=0,dismissals=0;
  const el=(value='')=>({textContent:value,getClientRects:()=>[{}],getAttribute:()=>null,classList:{contains:()=>false}});
  const oldItems=Array.from({length:single?12:initial},(_,i)=>({id:String(i+1)}));
  const currentItems=()=>now<switchedAt+delay || neverLoads?oldItems:Array.from({length:single?12:100},(_,i)=>({id:String(i+1)}));
  const control=el();control.querySelector=()=>el(size+' 条/页');control.click=()=>{shown=true;opens++;};
  const page=el();page.querySelector=selector=>selector==='.arco-pagination-options .arco-select'?control:selector==='.arco-pagination-item-active'?el('6'):{...el(),classList:{contains:()=>single}};
  const option=el('100 条/页');option.classList.contains=()=>disabledOption;option.click=()=>{choices++;size=100;shown=false;switchedAt=now;};
  const menu=el();menu.querySelectorAll=()=>missing?[]:[option];
  const document={body:{dispatchEvent:()=>{shown=false;dismissals++;}},querySelectorAll:selector=>selector==='.arco-table-pagination .arco-pagination'?[page]:selector==='.arco-select-dropdown'?(shown?[menu]:[]):[]};
  const context={document,Date:{now:()=>now},MouseEvent:class{}};vm.runInNewContext(source,context);
  const listing=()=>({items:currentItems(),page:6,pageSize:size,fingerprint:JSON.stringify([size,currentItems().map(x=>x.id)]),filters:'unchanged'});
  const tools=context.GeekbiListingTools.createTools({visible:()=>true,text:e=>e?.textContent||'',wait:async ms=>{now+=ms;},blockers:()=>{},readListing:listing});
  return {tools,stats:()=>({now,size,opens,choices,dismissals})};
}
test('20 and 50 rows change to 100 and wait for the actual replacement list',async()=>{
  for(const initial of [20,50]){
    const h=pageSizing({initial,delay:5000});const result=await h.tools.ensureHundred();
    assert.equal(result.items.length,100);assert.equal(result.pageSize,100);assert.ok(h.stats().now>=5800);assert.equal(h.stats().choices,1);
  }
});
test('an existing 100-row setting preserves its page and filters without another selection',async()=>{
  const h=pageSizing({initial:100});const result=await h.tools.ensureHundred();
  assert.equal(result.page,6);assert.equal(result.filters,'unchanged');assert.equal(h.stats().opens,0);assert.equal(h.stats().choices,0);
});
test('a single page with fewer than 100 products is valid with a 100-row setting',async()=>{
  const h=pageSizing({single:true});const result=await h.tools.ensureHundred();assert.equal(result.items.length,12);assert.equal(result.pageSize,100);
});
test('missing or disabled 100-row option stops before returning a collectable listing',async()=>{
  for(const options of [{missing:true},{disabledOption:true}]){
    const h=pageSizing(options);await assert.rejects(h.tools.ensureHundred(),/100 条/);assert.equal(h.stats().choices,0);
  }
});
test('a changed label with the old data still present times out without collecting it',async()=>{
  const h=pageSizing({neverLoads:true});await assert.rejects(h.tools.ensureHundred(),/商品列表未稳定/);assert.equal(h.stats().choices,1);
});
test('an old dropdown is dismissed before opening the product page-size menu',async()=>{
  const h=pageSizing({unrelatedMenu:true});await h.tools.ensureHundred();assert.equal(h.stats().dismissals,1);assert.equal(h.stats().choices,1);
});
