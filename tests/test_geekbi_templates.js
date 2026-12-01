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

test('query ranges reject reversed, invalid numeric, count and rating values',()=>{
  const context={};vm.runInNewContext(source,context);const validate=context.GeekbiQueryControls.validate;
  const range=(id,label)=>[{id,label,type:'range'}];
  assert.throws(()=>validate(range('price','价格'),{price:['10','5']}),/下限/);
  assert.throws(()=>validate(range('price','价格'),{price:['NaN','']}),/非负数字/);
  assert.throws(()=>validate(range('sold','总销量'),{sold:['1.2','']}),/整数/);
  assert.throws(()=>validate(range('goodsScore','评分'),{goodsScore:['','6']}),/0～5/);
  assert.equal(validate(range('price','价格'),{price:['5.50','']}).price[0],'5.50');
});

test('query dates and live choice options fail closed before any website mutations',()=>{
  const context={};vm.runInNewContext(source,context);const validate=context.GeekbiQueryControls.validate;
  const fields=[{id:'date',label:'上架时间',type:'date'}];
  assert.throws(()=>validate(fields,{date:['2026-02-30','2026-03-01']}),/不存在/);
  assert.throws(()=>validate(fields,{date:['2026-01-01','']}),/完整/);
  assert.throws(()=>validate([{id:'siteId',label:'站点',type:'choice',options:['美国']}],{siteId:'未知'}),/选项已变化/);
  assert.equal(validate(fields,{date:['2026-01-01','2026-03-01']}).date[1],'2026-03-01');
});

test('query dropdowns receive an outside mousedown and never reuse another field options',async()=>{
  let opened='',clock=0,outsideEvents=0;
  const names={match:['严格匹配','模糊匹配'],catIds:['办公用品','宠物用品'],siteId:['美国','全部'],hostingMode:['不限','全托管'],productTag:['广告','预售'],productMode:['不限','JIT','Y2']};
  const nodes={};
  const header={dispatchEvent:event=>{if(event.type==='mousedown'){opened='';outsideEvents++;}},click:()=>{}};
  for(const id of Object.keys(names)){
    const control={matches:()=>true,click:()=>{opened=id;}};
    nodes[id]={matches:()=>false,querySelector:selector=>selector==='.arco-select-view'?control:selector==='.arco-select-view-value'?{textContent:id==='match'?'模糊匹配':id==='siteId'?'全部':''}:null,querySelectorAll:selector=>selector==='input'?[{value:''}]:[]};
    if(id==='match')nodes[id]=Object.assign(control,{querySelector:selector=>selector==='.arco-select-view-value'?{textContent:'模糊匹配'}:null});
  }
  const popups=Object.keys(names).map(id=>({id,querySelector:()=>opened===id?{}:null,querySelectorAll:()=>names[id].map(name=>({querySelector:()=>({textContent:name})}))}));
  const document={querySelector:selector=>selector==='#keyword .arco-select'?nodes.match:selector==='#keyword'?{querySelectorAll:()=>[{value:'袜子'},{value:'磁'}]}:nodes[selector.slice(1)]||{querySelectorAll:()=>[{value:''},{value:''}]},querySelectorAll:selector=>selector==='.arco-card-header-title'?[{...header,textContent:'商品查询'}]:selector==='.arco-trigger-popup-wrapper'?popups.filter(el=>el.id===opened):[]};
  const context={document,Date:{now:()=>clock},MouseEvent:class{constructor(type){this.type=type;}}};vm.runInNewContext(source,context);
  const tools=context.GeekbiQueryControls.createTools({visible:el=>!!el,text:el=>el?.textContent||'',wait:async ms=>{clock+=ms;},blockers:()=>{},readListing:()=>({})});
  const result=await tools.read();
  assert.deepEqual(Array.from(result.fields.find(x=>x.id==='siteId').options),['美国','全部']);
  assert.deepEqual(Array.from(result.fields.find(x=>x.id==='productMode').options),['不限','JIT','Y2']);
  assert.ok(outsideEvents>=6);assert.equal(opened,'');
});
