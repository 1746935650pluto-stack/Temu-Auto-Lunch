const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'..','browser-extensions','geekbi-collection','templates.js'),'utf8');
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
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..','browser-extensions','geekbi-collection','page-clock.js'),'utf8'),{window,document,location:{origin:'https://www.geekbi.com'},performance:{now:()=>42},queueMicrotask});
  const send=(data,origin='https://www.geekbi.com')=>handler({source:window,origin,data});
  const control=(active,token='test')=>send({source:'temu-geekbi-animation-control',active,token});
  const pulse=()=>send({...messages.at(-1),source:'temu-geekbi-animation-tick'});
  return {window,document,frames,messages,canceled,send,control,pulse,visibility:()=>visibility()};
}
test('hidden site animation runs from background pulses exactly once, preserving nested frames',()=>{
  const h=frameClock();let calls=0;h.control(true);
  const id=h.window.requestAnimationFrame(()=>{calls++;h.window.requestAnimationFrame(()=>calls++);});
  assert.equal(calls,0);h.pulse();assert.equal(calls,1);h.frames.get(id)(90);assert.equal(calls,1);
  h.pulse();assert.equal(calls,2);assert.equal(h.messages.filter(x=>x.source==='temu-geekbi-animation-clock').length,2);
});
test('inactive and visible pages keep native frames; cancel and foreign messages cannot invoke callbacks',()=>{
  const h=frameClock(false);let calls=0;
  h.control(true);const id=h.window.requestAnimationFrame(()=>calls++);assert.equal(h.messages.filter(x=>x.source==='temu-geekbi-animation-clock').length,0);h.frames.get(id)(3);assert.equal(calls,1);
  h.document.hidden=true;const cancel=h.window.requestAnimationFrame(()=>calls++);h.window.cancelAnimationFrame(cancel);h.pulse();assert.equal(calls,1);
  h.window.requestAnimationFrame(()=>calls++);h.send({...h.messages.at(-1),source:'temu-geekbi-animation-tick'},'https://evil.test');assert.equal(calls,1);
  h.control(false);h.pulse();assert.equal(calls,1);
});
test('a frame queued while visible is serviced when the running tab becomes hidden',()=>{
  const h=frameClock(false);let calls=0;h.control(true);h.window.requestAnimationFrame(()=>calls++);
  h.document.hidden=true;h.visibility();h.pulse();assert.equal(calls,1);
});
