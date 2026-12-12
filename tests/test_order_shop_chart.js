const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createDocument}=require('./dom_fixture');
const source=fs.readFileSync(path.join(__dirname,'..','order-shop-chart.js'),'utf8');
function setup(now=null){
  const document=createDocument(),events={},requests=[],selected=[],loaded=[];
  for(const id of ['orderShopPlot','orderShopSummary','orderShopStatus','orderShopHint','orderShopStart','orderShopEnd','orderShopToday','orderShopYesterday','orderShopWeek','orderShopTitle','orderShopCaption','orderShopMetric','orderShopForm','orderShopBarView','orderShopPieView'])document.createNode(id);
  for (const id of ['orderShopMonth', 'orderShopTrendView', 'orderShopHistoryStart', 'orderShopHistoryRange',
    'orderShopHistoryReset', 'orderShopHistoryLegend', 'orderShopPlotFrame', 'orderShopTrendTooltip']) document.createNode(id);
  const frame = document.getElementById('orderShopPlotFrame');
  frame.getBoundingClientRect = () => ({left:20, top:100, width:500, height:270});
  const tooltip = document.getElementById('orderShopTrendTooltip');
  tooltip.offsetWidth = 238; tooltip.offsetHeight = 125;
  document.createElementNS=(ns,tag)=>{
    const node = document.createElement(tag);
    node.getBoundingClientRect = () => ({left:50, top:130, width:40, height:180});
    return node;
  };
  document.addEventListener=(name,fn)=>events[name]=fn;
  const ClockDate=now===null?Date:class extends Date {static now(){return now;}};
  const context={document,window:{},URLSearchParams,AbortController,Date:ClockDate,fetch:(url,options)=>new Promise(resolve=>requests.push({url,options,resolve}))};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..','proportion-chart.js'),'utf8'),context);
  vm.runInNewContext(source,context);events.DOMContentLoaded();
  context.window.orderShopCharts.configure({onSelect:shop=>selected.push(shop),onLoaded:id=>loaded.push(id)});
  return {...context,requests,selected,loaded,chart:context.window.orderShopCharts,el:id=>document.getElementById(id)};
}
const report=(accountId,name)=>({accountId,accountName:`account-${accountId}`,start:'2026-11-10',end:'2026-11-10',warnings:[],
  shops:[{accountId,shopId:'1',shopKey:'1',shopName:name,displayName:name,orders:3,packages:4,quantity:2,quantityMissing:0},
    {accountId,shopId:'2',shopKey:'2',shopName:'Beta',displayName:'Beta',orders:1,packages:1,quantity:9,quantityMissing:0}],
  totals:{orders:4,packages:5,quantity:11,quantityMissing:0}});
function respond(request,data){request.resolve({ok:true,json:async()=>({data})});}

test('yesterday queries only the preceding Beijing day and updates shortcut states',async()=>{
  const s=setup(Date.parse('2026-11-15T16:05:00Z'));
  const pending=s.chart.open(5);respond(s.requests[0],report(5,'initial'));await pending;
  assert.equal(s.el('orderShopToday').attrs['aria-pressed'],'true');
  await s.el('orderShopYesterday').dispatch('click');
  const params=new URL(s.requests[1].url,'http://localhost').searchParams;
  assert.equal(params.get('accountId'),'5');assert.equal(params.get('start'),'2026-11-15');assert.equal(params.get('end'),'2026-11-15');
  assert.equal(s.el('orderShopYesterday').attrs['aria-pressed'],'true');
  assert.equal(s.el('orderShopToday').attrs['aria-pressed'],'false');assert.equal(s.el('orderShopWeek').attrs['aria-pressed'],'false');
  respond(s.requests[1],report(5,'yesterday'));
  await new Promise(resolve=>setImmediate(resolve));
  await s.el('orderShopWeek').dispatch('click');
  const week=new URL(s.requests[2].url,'http://localhost').searchParams;
  assert.equal(week.get('start'),'2026-11-10');assert.equal(week.get('end'),'2026-11-16');
  assert.equal(s.el('orderShopYesterday').attrs['aria-pressed'],'false');assert.equal(s.el('orderShopWeek').attrs['aria-pressed'],'true');
  respond(s.requests[2],report(5,'week'));await new Promise(resolve=>setImmediate(resolve));
  s.el('orderShopStart').value='2026-11-14';await s.el('orderShopStart').dispatch('change');
  assert.equal(s.el('orderShopYesterday').attrs['aria-pressed'],'false');
});

test('yesterday ignores late earlier responses and computes year boundary',async()=>{
  const s=setup(Date.parse('2025-12-31T16:01:00Z'));
  const pending=s.chart.open(1);await s.el('orderShopYesterday').dispatch('click');
  const q=new URL(s.requests[1].url,'http://localhost').searchParams;
  assert.equal(q.get('start'),'2025-12-31');assert.equal(q.get('end'),'2025-12-31');
  assert.equal(s.requests[0].options.signal.aborted,true);
  respond(s.requests[1],report(1,'new'));await new Promise(resolve=>setImmediate(resolve));
  respond(s.requests[0],report(1,'old'));await pending;
  assert.match(s.el('orderShopPlot').textContent,/new/);assert.doesNotMatch(s.el('orderShopPlot').textContent,/old/);
});

test('shop pie displays current account proportions and legend/keyboard keeps exact store identity',async()=>{
  const s=setup(),pending=s.chart.open(5);respond(s.requests[0],report(5,'Alpha'));await pending;
  await s.el('orderShopPieView').dispatch('click');const rows=s.el('orderShopPlot').querySelectorAll('button');
  assert.match(rows[0].attrs['aria-label'],/Alpha.*75.00%/);assert.match(rows[1].attrs['aria-label'],/Beta.*25.00%/);
  await rows[1].dispatch('click');await s.el('orderShopPlot').querySelectorAll('g')[0].dispatch('keydown',{key:'Enter'});
  assert.equal(s.selected[0].accountId,5);assert.equal(s.selected[0].shopKey,'2');assert.equal(s.selected[1].shopKey,'1');
  s.chart.selectionChanged('2');assert.equal(s.requests.length,1);assert.equal(s.el('orderShopPieView').attrs['aria-pressed'],'true');
});

test('changing shop pie metric reuses data and late previous accounts cannot replace it',async()=>{
  const s=setup(),first=s.chart.open(1);respond(s.requests[0],report(1,'Old'));await first;await s.el('orderShopPieView').dispatch('click');
  s.el('orderShopMetric').value='quantity';await s.el('orderShopMetric').dispatch('change');
  assert.match(s.el('orderShopPlot').querySelectorAll('button')[0].attrs['aria-label'],/Beta.*81.82%/);assert.equal(s.requests.length,1);
  const stale=s.chart.open(1),current=s.chart.open(2);respond(s.requests[2],report(2,'New'));await current;respond(s.requests[1],report(1,'Old'));await stale;
  assert.equal(s.el('orderShopPieView').attrs['aria-pressed'],'true');assert.match(s.el('orderShopPlot').textContent,/New/);assert.doesNotMatch(s.el('orderShopPlot').textContent,/Old/);
});

test('zero shop pie has no slices and returning to bars requires no new request',async()=>{
  const s=setup(),data=report(1,'Zero');data.shops.forEach(row=>row.orders=0);const pending=s.chart.open(1);respond(s.requests[0],data);await pending;
  await s.el('orderShopPieView').dispatch('click');assert.match(s.el('orderShopPlot').textContent,/暂无占比/);assert.equal(s.el('orderShopPlot').querySelectorAll('g').length,0);
  await s.el('orderShopBarView').dispatch('click');assert.equal(s.el('orderShopPlot').children[0].tagName,'SVG');assert.equal(s.requests.length,1);
});
test('late account results cannot replace another account chart or catalog',async()=>{
  const s=setup(),first=s.chart.open(1),second=s.chart.open(2);respond(s.requests[1],report(2,'New'));await second;
  respond(s.requests[0],report(1,'Old'));await first;
  assert.match(s.el('orderShopPlot').textContent,/New/);assert.doesNotMatch(s.el('orderShopPlot').textContent,/Old/);
  assert.equal(s.chart.shopsFor(1).length,0);assert.deepEqual(s.loaded,[2]);
});
test('metrics reuse data and store clicks and keyboard actions keep account identity',async()=>{
  const s=setup(),pending=s.chart.open(1);respond(s.requests[0],report(1,'Alpha'));await pending;
  s.el('orderShopMetric').value='quantity';await s.el('orderShopMetric').dispatch('change');
  const bar=s.el('orderShopPlot').children[0].children.find(node=>node.attrs['data-shop-key']);
  assert.match(bar.attrs['aria-label'],/Beta.*已知件数 9/);await bar.dispatch('keydown',{key:'Enter'});
  assert.equal(s.selected[0].accountId,1);assert.equal(s.selected[0].shopKey,'2');assert.equal(s.requests.length,1);
  s.chart.selectionChanged('2');assert.equal(s.requests.length,1);
});
test('sync refreshes only the displayed account and date edits invalidate pending results',async()=>{
  const s=setup(),pending=s.chart.open(1);respond(s.requests[0],report(1,'Alpha'));await pending;
  s.chart.ordersSynced(2);assert.equal(s.requests.length,1);
  const refresh=s.chart.ordersSynced(1);assert.equal(s.requests.length,2);
  await s.el('orderShopStart').dispatch('change');respond(s.requests[1],report(1,'stale'));await refresh;
  assert.equal(s.el('orderShopPlot').children.length,0);assert.match(s.el('orderShopStatus').textContent,/日期已修改/);
});
test('leaving page cancels reads and mismatched account payloads fail closed',async()=>{
  const s=setup(),pending=s.chart.open(1);s.chart.close();respond(s.requests[0],report(1,'hidden'));await pending;
  assert.equal(s.el('orderShopPlot').children.length,0);
  const next=s.chart.open(2);respond(s.requests[1],report(1,'wrong'));await next;
  assert.match(s.el('orderShopStatus').textContent,/账号不匹配/);assert.equal(s.chart.shopsFor(2).length,0);
});
test('zero stores and unsafe-looking names remain readable text without fabricated bars',async()=>{
  const s=setup(),pending=s.chart.open(1),data=report(1,'<script>shop</script>');data.shops[0].orders=0;
  respond(s.requests[0],data);await pending;
  const bar=s.el('orderShopPlot').children[0].children.find(node=>node.attrs['data-shop-key']==='1');
  assert.equal(bar.children[0].children.length,0);assert.match(bar.children[0].textContent,/<script>shop<\/script>/);
  const next=s.chart.open(1);respond(s.requests[1],{...data,shops:[]});await next;
  assert.equal(s.el('orderShopPlot').children.length,0);assert.match(s.el('orderShopHint').textContent,/暂无已保存订单/);
});

function comparisonReport() {
  const data = report(1, 'Alpha');
  data.start = data.end = '2026-12-12';
  data.shops[0].history = {orders: 2, packages: 2, quantity: 8};
  data.shops[0].currentBuckets = {0: {orders: 3, packages: 4, quantity: 2}};
  data.shops[0].historyBuckets = {0: data.shops[0].history};
  data.shops[1].history = {orders: 0, packages: 0, quantity: 0};
  data.shops[1].currentBuckets = {0: {orders: 1, packages: 1, quantity: 9}};
  data.comparison = {start: '2026-12-11', end: '2026-12-11', hourly: true, historyHasOrders: true,
    totals: data.shops[0].history, cutoff: '2026-12-12T00:49:00+08:00',
    buckets: [{currentStart: '2026-12-12T00:00:00+08:00', currentEnd: '2026-12-12T00:49:00+08:00',
      historyStart: '2026-12-11T00:00:00+08:00', historyEnd: '2026-12-11T00:49:00+08:00'},
    {currentStart: '2026-12-12T01:00:00+08:00', currentEnd: null,
      historyStart: '2026-12-11T01:00:00+08:00', historyEnd: null}]};
  return data;
}

test('near 30 days calculates the preceding equal period, supports a custom history start and resets', async () => {
  const s = setup(Date.parse('2026-12-12T02:00:00Z'));
  const initial = s.chart.open(1);
  respond(s.requests[0], comparisonReport());
  await initial;
  await s.el('orderShopMonth').dispatch('click');
  const params = () => new URL(s.requests.at(-1).url, 'http://localhost').searchParams;
  assert.equal(params().get('start'), '2026-11-13');
  assert.equal(params().get('end'), '2026-12-12');
  assert.equal(params().get('compare'), '1');
  assert.equal(s.el('orderShopHistoryStart').value, '2026-10-14');
  assert.equal(s.el('orderShopHistoryRange').textContent, '至 2026-11-12');
  s.el('orderShopHistoryStart').value = '2026-10-01';
  await s.el('orderShopHistoryStart').dispatch('change');
  assert.equal(s.requests[1].options.signal.aborted, true);
  assert.equal(s.el('orderShopHistoryRange').textContent, '至 2026-10-30');
  assert.equal(s.chart.ordersSynced(1), undefined);
  await s.el('orderShopForm').dispatch('submit');
  assert.equal(params().get('historyStart'), '2026-10-01');
  await s.el('orderShopHistoryReset').dispatch('click');
  assert.equal(params().has('historyStart'), false);
  assert.equal(s.el('orderShopHistoryStart').value, '2026-10-14');
});

test('paired bars and hourly trend share the shop and metric, and future bins have no markers', async () => {
  const s = setup(), pending = s.chart.open(1);
  respond(s.requests[0], comparisonReport()); await pending;
  const groups = () => s.el('orderShopPlot').querySelectorAll('g');
  assert.equal(groups()[0].querySelectorAll('rect').length, 2);
  assert.match(groups()[0].attrs['aria-label'], /本期 3 · 历史 2.*\+1（\+50.00%）/);
  assert.match(groups()[1].attrs['aria-label'], /涨跌幅 —/);
  await groups()[0].dispatch('keydown', {key: 'Enter'});
  assert.equal(s.selected[0].shopKey, '1');
  s.chart.selectionChanged('1');
  assert.equal(groups().length, 1);
  await s.el('orderShopTrendView').dispatch('click');
  assert.equal(groups().length, 1);
  assert.equal(s.el('orderShopPlot').querySelectorAll('circle').length, 2);
  assert.match(groups()[0].attrs['aria-label'], /00:00–00:49 3.*00:00–00:49 2/);
  s.el('orderShopMetric').value = 'quantity';
  await s.el('orderShopMetric').dispatch('change');
  assert.match(groups()[0].attrs['aria-label'], /00:00–00:49 2.*00:00–00:49 8/);
  assert.equal(s.requests.length, 1);
});

test('missing historical period excludes the historical series and percentage', async () => {
  const s = setup(), pending = s.chart.open(1);
  const data = comparisonReport();
  data.comparison.historyHasOrders = false;
  respond(s.requests[0], data); await pending;
  assert.match(s.el('orderShopStatus').textContent, /暂无本地订单/);
  assert.doesNotMatch(s.el('orderShopSummary').textContent, /%/);
  await s.el('orderShopTrendView').dispatch('click');
  assert.equal(s.el('orderShopPlot').querySelectorAll('circle').length, 1);
});

test('trend tooltip exposes both order counts, repositions, and closes without a focus rectangle', async () => {
  const s = setup(), pending = s.chart.open(1);
  respond(s.requests[0], comparisonReport()); await pending;
  await s.el('orderShopTrendView').dispatch('click');
  const [point] = s.el('orderShopPlot').querySelectorAll('g');
  const tip = s.el('orderShopTrendTooltip');
  assert.equal(point.attrs.class, 'order-trend-point');
  assert.equal(point.querySelectorAll('title').length, 0);
  await point.dispatch('mouseenter', {clientX:500, clientY:340});
  assert.equal(tip.hidden, false);
  assert.match(tip.textContent, /订单数本期2026-12-12.*4 单历史同期2026-12-11.*2 单.*\+100.00%/);
  assert.ok(parseFloat(tip.style.left) + tip.offsetWidth < 500);
  assert.ok(parseFloat(tip.style.top) + tip.offsetHeight < 270);
  await point.dispatch('mouseleave');
  assert.equal(tip.hidden, true);
  await point.dispatch('focus');
  assert.equal(tip.hidden, false);
  await point.dispatch('keydown', {key:'Escape'});
  assert.equal(tip.hidden, true);
  await point.dispatch('focus');
  await s.el('orderShopBarView').dispatch('click');
  assert.equal(tip.hidden, true);
});
