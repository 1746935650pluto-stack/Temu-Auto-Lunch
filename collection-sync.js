/* Full-box import runs on the backend; page filters never limit its scope. */
(() => {
  const accountId = window.collectionAccountContext.id;
  const button = document.getElementById('syncCollectionPool');
  const toggle = document.getElementById('hourlyCollectionSync');
  const status = document.getElementById('collectionPoolSyncStatus');
  const next = document.getElementById('collectionSyncNext');
  const details = document.getElementById('collectionPoolSyncFailures');
  let revision = 0, busy = false, timer, latest = null, lastFinish = null;
  const date = value => new Date(value * 1000).toLocaleString('zh-CN', {timeZone: 'Asia/Shanghai', hour12: false});
  async function request(path = '', body) {
    const response = await fetch('/api/collection-sync' + path, body === undefined ? {cache: 'no-store'} : {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
    const result = await response.json();
    if (!response.ok) throw Error(response.status === 404 ? '后台尚未启用新版同步，请等待安全升级完成后刷新' : result.error || '同步请求失败');
    if (result.data?.accountId !== accountId) throw Error('同步账号不一致，请刷新页面');
    return result.data;
  }
  function render(data) {
    latest = data;
    toggle.checked = data.enabled; toggle.disabled = busy;
    button.disabled = busy || data.running;
    button.textContent = data.running ? '后台正在同步…' : '全箱一键同步到自动化池';
    next.textContent = data.enabled ? (data.nextRunAt <= Date.now() / 1000
      ? '已到同步时间，等待当前任务空闲' : `下次自动同步：${date(data.nextRunAt)}`) : '自动同步已关闭';
    const row = data.result;
    if (!row) {
      status.textContent = data.running ? '其他采集箱正在同步，请稍候。' : '一键读取当前采集箱全部商品并增量入池；已有商品自动跳过。';
      details.hidden = true; return;
    }
    const stages = {queued: '等待同步', orders: '正在同步订单', scanning: `正在读取全箱商品，已读取 ${row.total} 件`,
      importing: `正在入池：${row.processed}/${row.total} 件`, finished: row.status === 'completed' ? '同步完成' : '同步结束，部分内容需重试', interrupted: '同步已中断'};
    status.textContent = `${stages[row.stage] || '正在同步'} · 新增 ${row.added} 件 · 已有 ${row.skipped} 件 · 副本跳过 ${row.replicas} 件 · 失败 ${row.failed} 件`
      + (row.orders === null ? '' : ` · 订单 ${row.orders} 条`)
      + (row.finishedAt ? ` · ${date(row.finishedAt)}` : '')
      + (data.running && !['queued', 'running'].includes(row.status) ? '；其他采集箱仍在同步' : '');
    const errors = [row.error, row.orderError && `订单：${row.orderError}`,
      ...(row.failures || []).map(item => `商品 ${item.detailId}：${item.error}`)].filter(Boolean);
    if (row.failed > (row.failures || []).length) errors.push(`另有 ${row.failed - row.failures.length} 件失败，可再次点击全箱同步重试。`);
    const list = details.querySelector('ul'); list.replaceChildren();
    for (const error of errors) { const item = document.createElement('li'); item.textContent = error; list.append(item); }
    details.hidden = !errors.length;
    if (lastFinish !== null && row.finishedAt && row.finishedAt !== lastFinish) {
      window.sharedAutomation?.refresh('pool');
      if (typeof loadLiveProducts === 'function') loadLiveProducts(true);
      if (typeof loadOrders === 'function' && document.getElementById('orders')?.classList.contains('active')) loadOrders();
    }
    lastFinish = row.finishedAt || 0;
  }
  function schedule() {
    window.clearTimeout(timer);
    timer = window.setTimeout(refresh, latest?.running ? 3000 : 15000);
  }
  async function refresh() {
    if (busy) return;
    const current = ++revision;
    try { const data = await request(); if (current === revision) render(data); }
    catch (error) { if (current === revision) { status.textContent = `同步状态读取失败：${error.message}`; button.disabled = true; toggle.disabled = true; } }
    finally { if (current === revision) schedule(); }
  }
  async function mutate(path, body) {
    if (busy) return;
    busy = true; ++revision; window.clearTimeout(timer);
    button.disabled = toggle.disabled = true;
    try { const data = await request(path, body); busy = false; render(data); }
    catch (error) {
      busy = false;
      if (latest) render(latest);
      status.textContent = error.message;
    } finally { busy = false; schedule(); }
  }
  button.addEventListener('click', () => mutate('', {}));
  toggle.addEventListener('change', () => mutate('/settings', {enabled: toggle.checked}));
  refresh();
})();

/* Geekbi batch collection controls. The companion extension owns source-page work. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id), panel = $('geekbiCollection');
  if (!panel) return;
  const pending = new Map(), selected = new Set();
  let queryFields=[], queryInputs=new Map(), queryExtras=[], multiPickers=[], localTemplates=[], localStoreReadable=true;
  const localKey='temu-geekbi-query-templates-v1';
  const defaultExclusions='磁 电动 電動 手表 手机壳 充电器 充电灯 刀 刀具 玩具 定制 DIY 沐浴露 洗发水 家清 日化 洗衣液 洗洁精 消毒液 酒精 洁厕灵 喷雾 气雾剂 空气清新剂 发胶 防晒喷雾 爽肤水 乳液 香水 精油 爆炸盐 彩漂粉 洗衣粉 皂粉 爽身粉 充电宝 移动电源 锂电池 智能手表 带电池手表 无线充电器 磁吸充电器 蓝牙耳机 强磁玩具 磁力片 磁吸手机壳 带电池手机壳 折叠刀 弹簧刀 蝴蝶刀 匕首 甩棍 电击棍 防狼喷雾 弹弓 仿真枪 玩具枪 飞镖 打火机 打火机油 火柴 烟花 自喷罐 高压罐 护发素 身体乳 手工皂 牙膏 漱口水 护肤品 化妆品 洗手液 驱蚊液 防晒霜 唇膏 儿童玩具 益智玩具 毛绒玩具 塑料玩具 童车 儿童餐具 婴儿用品 母婴用品 牙胶 安抚奶嘴 充电头 数据线 无线充 台灯 夜灯 插座 插排 小家电 智能手环 户外刀 厨房刀 水果刀 美工刀 定制图案 IP定制 明星周边 动漫定制 管道疏通剂 烧碱 强酸洁厕剂 水平仪';
  let connected = false, listing = null, state = null, revision = 0, stateSequence = 0, timer = null, working = false, opening = false;
  const labels = {success:'采集完成', failed:'采集失败', skipped:'已采集，跳过', unknown:'待核对', blocked:'已停止', processing:'正在采集'};
  const tabId = () => Number($('geekbiSource').value) || null;
  const active = () => document.getElementById('collectionAutomation')?.classList.contains('active');
  const busy = () => working || state?.status === 'running';
  function request(action, extra = {}) {
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const timeout = setTimeout(() => { pending.delete(requestId); reject(Error(action === 'hello' ? '未连接采集扩展' : '扩展未响应，请刷新进度并检查极鲸云页面')); }, action === 'hello' ? 2000 : ['templates','applyTemplate','queryRead','queryApply','saveTemplate'].includes(action) ? 120000 : 15000);
      pending.set(requestId, {resolve, reject, timeout});
      window.postMessage({source:'temu-geekbi-control', requestId, action, ...extra}, location.origin);
    });
  }
  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin || event.data?.source !== 'temu-geekbi-extension') return;
    const row = pending.get(event.data.requestId); if (!row) return;
    clearTimeout(row.timeout); pending.delete(event.data.requestId);
    if (event.data.ok) row.resolve(event.data.data); else row.reject(Error(event.data.error || '采集扩展未响应'));
  });
  function message(value) { $('geekbiMessage').textContent = value; }
  function controls() {
    const running = busy();
    $('geekbiSource').disabled = running || !connected;
    $('geekbiRefreshTabs').disabled = running || opening;
    $('geekbiRead').disabled = running || !connected || !tabId() || !$('geekbiTemplate').value;
    $('geekbiReadCurrent').disabled = running || !connected || !tabId();
    $('geekbiTemplate').disabled = running || !connected || !tabId();
    $('geekbiRefreshTemplates').disabled = running || !connected || !tabId();
    $('geekbiQuantity').disabled = running;
    $('geekbiStart').disabled = running || !connected || !listing || !selected.size;
    $('geekbiStop').disabled = !connected || state?.status !== 'running' || working;
    $('geekbiSelectAll').disabled = running || !listing;
    if($('geekbiQueryRead')){
      $('geekbiQueryRead').disabled=running||!connected||!tabId();
      for(const id of ['geekbiQueryApply','geekbiSaveRemote'])$(id).disabled=running||!connected||!tabId()||!queryFields.length;
      if($('geekbiDefaultExclusions'))$('geekbiDefaultExclusions').disabled=running||!queryInputs.has('exclude');
      $('geekbiSaveLocal').disabled=running||!queryFields.length;
      $('geekbiUpdateLocal').disabled=running||!queryFields.length||!$('geekbiLocalTemplate').value;
      $('geekbiLocalTemplate').disabled=$('geekbiTemplateName').disabled=running||opening;
      for(const elements of queryInputs.values())for(const input of elements)input.disabled=running;
      for(const input of queryExtras)input.disabled=running;
      for(const picker of multiPickers){picker.clear.disabled=running||!picker.inputs.some(input=>input.checked);if(running)picker.details.open=false;picker.summary.setAttribute('aria-disabled',String(running));}
    }
    $('geekbiSelection').textContent = listing ? `第 ${listing.page} 页 · 已选 ${selected.size} / ${listing.items.length} 件` : '等待读取商品';
    $('geekbiQuantityHint').textContent = '按新增成功件数计，已采集商品自动跳过；不足时在后台继续翻页。';
  }
  function render() {
    const rows = $('geekbiRows'); rows.replaceChildren();
    const records = state?.results || [], byId = new Map(records.map(row => [row.id, row]));
    const items = listing ? [...listing.items, ...records.filter(row => !listing.items.some(item => item.id === row.id))] : records;
    for (const item of items) {
      const row = document.createElement('tr'), select = document.createElement('td'), title = document.createElement('td'), result = document.createElement('td');
      const check = document.createElement('input'); check.type = 'checkbox'; check.checked = selected.has(item.id);
      check.setAttribute('aria-label', '选择 ' + item.title);
      check.disabled = busy() || !listing?.items.some(entry => entry.id === item.id);
      check.addEventListener('change', () => { if (check.checked) selected.add(item.id); else selected.delete(item.id); $('geekbiSelectAll').checked = selected.size === listing.items.length; controls(); });
      select.append(check);
      const name = document.createElement('span'), code = document.createElement('small');
      name.textContent = item.title; code.textContent = `商品 ${item.goodsId || item.id.split(':')[0]}${item.siteId ? ' · 站点 ' + item.siteId : ''}`;
      title.append(name, code);
      const status = byId.get(item.id); result.textContent = status ? (status.status==='skipped'?status.message:labels[status.status] || status.status) : item.alreadyCollected?'已采集，自动跳过':'待采集'; result.title = status?.message || ''; result.dataset.status = status?.status || (item.alreadyCollected?'skipped':'pending');
      row.append(select, title, result); rows.append(row);
    }
    if (!items.length) { const row = document.createElement('tr'), cell = document.createElement('td'); cell.colSpan = 3; cell.textContent = '在极鲸云筛选商品后，选择标签页并点击“读取商品”。'; row.append(cell); rows.append(row); }
    const counts = state?.counts || {};
    $('geekbiSummary').textContent = `新增 ${counts.success || 0}${state?.target?' / '+state.target:''} · 失败 ${counts.failed || 0} · 跳过 ${counts.skipped || 0} · 待核对 ${(counts.unknown || 0) + (counts.blocked || 0)}` + (state?.total > 500 ? ' · 显示最近 500 条结果' : '');
    controls();
  }
  function schedule() { clearTimeout(timer); if (active() && connected && tabId()) timer = setTimeout(refreshState, state?.status === 'running' ? 1000 : 5000); }
  async function refreshState() {
    if (working) { schedule(); return; }
    const current = revision, query = ++stateSequence, id = tabId(); if (!id || !connected) return;
    try {
      const result = await request('status', {tabId:id});
      if (current !== revision || query !== stateSequence || id !== tabId()) return;
      const changed=result.jobId!==state?.jobId || result.status!==state?.status || result.total!==state?.total;
      state = result; if (result.jobId && (changed || result.status==='running')) message(result.message); render();
    } catch (error) { if (current === revision && query === stateSequence) { message(error.message); if (state?.status === 'running') state = {...state, status:'needsReview'}; controls(); } }
    finally { if (current === revision && query === stateSequence) schedule(); }
  }
  async function open() {
    if (opening || busy()) { schedule(); return; }
    opening = true; controls();
    const current = ++revision, previous = tabId(); clearTimeout(timer);
    try {
      const hello = await request('hello');
      if (current !== revision) return;
      if (/^1\.0\.[012345]$/.test(hello.version)) throw Error('请重新加载新版采集助手，再刷新极鲸云和控制台，以启用查询和模板保存');
      connected = true; $('geekbiConnection').textContent = `扩展已连接 v${hello.version}`; $('geekbiInstall').hidden = true;
      const tabs = await request('tabs'); if (current !== revision) return;
      const select = $('geekbiSource'); select.replaceChildren();
      const empty = document.createElement('option'); empty.value = ''; empty.textContent = tabs.length ? '请选择极鲸云标签页' : '请先在 Chrome 打开极鲸云商品列表'; select.append(empty);
      for (const tab of tabs) { const option = document.createElement('option'); option.value = String(tab.id); option.textContent = `${tab.title}（标签 ${tab.id}）`; select.append(option); }
      select.value = tabs.some(tab => tab.id === previous) ? String(previous) : tabs.length === 1 ? String(tabs[0].id) : '';
      if (tabId() !== previous) { listing = state = null; selected.clear(); }
      if (tabId()) { await refreshState(); if (!busy()) await readTemplates(); }
      else message(tabs.length ? '请选择极鲸云标签页，再读取搜索模板。' : '请先打开极鲸云并筛选商品。');
    } catch (error) {
      if (current === revision) { connected = false; $('geekbiConnection').textContent = '等待 Chrome 采集扩展'; $('geekbiInstall').hidden = false; message(error.message); }
    } finally { opening = false; render(); schedule(); }
  }
  $('geekbiRefreshTabs').addEventListener('click', open);
  async function readTemplates() {
    if (busy() || !connected || !tabId()) return;
    const current = ++revision, id = tabId(), previousName = $('geekbiTemplate').value;
    ++stateSequence; clearTimeout(timer); working = true; listing = null; selected.clear(); controls(); message('正在读取极鲸云已保存的搜索模板…');
    try {
      const templates = await request('templates',{tabId:id});
      if (current !== revision || id !== tabId()) return;
      const select=$('geekbiTemplate'); select.replaceChildren();
      const empty=document.createElement('option');empty.value='';empty.textContent=templates.length?'请选择搜索模板':'网站暂无搜索模板';select.append(empty);
      for(const row of templates){const option=document.createElement('option');option.value=row.name;option.textContent=row.name+(row.common?'（常用）':'');select.append(option);}
      const common=templates.filter(row=>row.common);
      select.value=templates.some(row=>row.name===previousName)?previousName:common.length===1?common[0].name:templates.length===1?templates[0].name:'';
      message(templates.length?'请选择搜索模板，再点击“应用模板并读取商品”。':'请先在极鲸云保存搜索模板，再刷新模板。');
    } catch(error){if(current===revision)message(error.message);}
    finally{working=false;render();schedule();}
  }
  $('geekbiRefreshTemplates').addEventListener('click',readTemplates);
  $('geekbiTemplate').addEventListener('change',()=>{++revision;++stateSequence;listing=null;selected.clear();render();message('搜索模板已改变，请重新应用并读取商品。');});
  $('geekbiSource').addEventListener('change', () => { ++revision; listing = state = null; selected.clear(); $('geekbiTemplate').value=''; queryFields=[];queryInputs.clear();$('geekbiQueryFields')?.replaceChildren();render(); void refreshState().then(readTemplates); });
  async function readSource(mode) {
    const current = ++revision, id = tabId(); ++stateSequence; clearTimeout(timer); working = true; controls();
    try {
      const templateName=$('geekbiTemplate').value;
      if(mode==='template' && !templateName)throw Error('请选择搜索模板');
      message(mode==='current'?'正在读取当前页面，保留现有筛选、排序和页码…':`正在应用“${templateName}”并等待商品列表…`);
      const result = await request(mode==='current'?'inspect':'applyTemplate', {tabId:id,templateName}); if (current !== revision || id !== tabId()) return;
      listing = {...result,mode}; state = result.state; selected.clear(); for (const item of result.items) selected.add(item.id); $('geekbiSelectAll').checked = true;
      message(mode==='current'?`已按当前状态读取第 ${result.page} 页，共 ${result.items.length} 件；沿用现有筛选和排序。`:`已选用“${templateName}”模板，读取第 ${result.page} 页，共 ${result.items.length} 件。确认范围后开始批量采集。`);
    } catch (error) { if (current === revision && id === tabId()) { message(error.message); listing = null; selected.clear(); } }
    finally { working = false; render(); schedule(); }
  }
  $('geekbiRead').addEventListener('click',()=>readSource('template'));
  $('geekbiReadCurrent').addEventListener('click',()=>readSource('current'));
  $('geekbiQuantity').addEventListener('change', controls);
  $('geekbiSelectAll').addEventListener('change', event => { selected.clear(); if (event.target.checked && listing) for (const item of listing.items) selected.add(item.id); render(); });
  $('geekbiStart').addEventListener('click', async () => {
    if (busy() || !listing) return;
    const quantity = Number($('geekbiQuantity').value);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100000) { message('采集数量须为 1～100000 的整数'); return; }
    ++revision; ++stateSequence; clearTimeout(timer); working = true; controls();
    try { state = await request('start', {tabId:tabId(), options:{ids:[...selected], quantity, fingerprint:listing.fingerprint,templateName:listing.templateName,mode:listing.mode}}); message(state.message); }
    catch (error) { message(error.message + '；请刷新进度确认是否已启动'); }
    finally { working = false; render(); void refreshState(); }
  });
  $('geekbiStop').addEventListener('click', async () => {
    ++revision; ++stateSequence; clearTimeout(timer); working = true; controls();
    try { state = await request('stop', {tabId:tabId()}); message(state.message); }
    catch (error) { message(error.message); }
    finally { working = false; render(); schedule(); }
  });
  $('geekbiProgress').addEventListener('click', refreshState);
  $('geekbiFocus').addEventListener('click', async () => { try { await request('focus', {tabId:tabId()}); } catch (error) { message(error.message); } });
  function invalidateQuery(){++revision;++stateSequence;listing=null;selected.clear();render();message('查询条件已修改，请点击“查询并读取商品”。');}
  function values(){
    return Object.fromEntries(queryFields.map(field=>{
      const elements=queryInputs.get(field.id);
      return [field.id,field.type==='range'||field.type==='date'?elements.map(el=>el.value):field.multiple?elements.filter(el=>el.checked).map(el=>el.value):elements[0].value];
    }));
  }
  function showQuery(fields){
    queryFields=fields;queryInputs=new Map();queryExtras=[];multiPickers=[];const wrappers=new Map(),wrap=$('geekbiQueryFields');wrap.replaceChildren();
    for(const field of fields){
      const label=document.createElement('div'),caption=document.createElement('span');caption.textContent=field.id==='keyword'?'关键词':field.id==='price'?'价格':field.label;caption.className='geekbi-field-caption';label.append(caption);label.className='geekbi-query-field';label.dataset.field=field.id;
      const elements=[];
      if(field.type==='choice'&&field.multiple){
        label.classList.add('geekbi-multi');label.setAttribute('role','group');label.setAttribute('aria-label',field.label);
        const details=document.createElement('details'),summary=document.createElement('summary'),chips=document.createElement('span'),menu=document.createElement('div'),tools=document.createElement('div'),search=document.createElement('input'),count=document.createElement('span'),clear=document.createElement('button'),cards=document.createElement('div');
        details.className='geekbi-select-multiple';summary.className='geekbi-select-trigger';chips.className='geekbi-selected-tags';menu.className='geekbi-select-menu';summary.append(chips);details.append(summary,menu);menu.append(tools,cards);label.append(details);
        summary.addEventListener('click',event=>{if(busy())event.preventDefault();});
        tools.className='geekbi-multi-tools';cards.className='geekbi-multi-cards';
        search.type='search';search.placeholder='搜索'+field.label;search.setAttribute('aria-label','搜索'+field.label);clear.type='button';clear.textContent='清空已选';clear.className='button ghost';
        const update=()=>{
          const checked=elements.filter(input=>input.checked);count.textContent=`已选 ${checked.length} 项`;chips.replaceChildren();
          if(!checked.length){const placeholder=document.createElement('span');placeholder.className='geekbi-select-placeholder';placeholder.textContent=field.id==='productTag'?'广告 / 定制 / 预售':'请选择品类';chips.append(placeholder);}
          for(const input of checked){const tag=document.createElement('span'),remove=document.createElement('button');tag.className='geekbi-selected-tag';tag.textContent=input.value;remove.type='button';remove.textContent='×';remove.setAttribute('aria-label','取消选择 '+input.value);remove.addEventListener('click',event=>{event.preventDefault();if(busy())return;input.checked=false;update();invalidateQuery();});tag.append(remove);chips.append(tag);}
          for(const input of elements)input.parentNode.classList.toggle('is-selected',input.checked);
        };
        for(const name of field.options){const card=document.createElement('label'),input=document.createElement('input'),title=document.createElement('span');input.type='checkbox';input.value=name;input.checked=field.value.includes(name);title.textContent=name;card.className='geekbi-multi-card';card.append(input,title);cards.append(card);elements.push(input);input.addEventListener('change',update);}
        search.addEventListener('input',()=>{const term=search.value.trim().toLocaleLowerCase();for(const input of elements)input.parentNode.hidden=!!term&&!input.value.toLocaleLowerCase().includes(term);});
        clear.addEventListener('click',()=>{if(busy())return;for(const input of elements)input.checked=false;update();invalidateQuery();});
        queryExtras.push(clear);if(field.id!=='productTag'){queryExtras.push(search);tools.append(search);}multiPickers.push({clear,inputs:elements,details,summary});update();tools.append(count,clear);
      }else if(field.type==='choice'){
        const input=document.createElement('select');const option=document.createElement('option');option.value='';option.textContent='不限';input.append(option);
        for(const name of field.options){const option=document.createElement('option');option.value=name;option.textContent=name;input.append(option);}
        input.value=field.value;elements.push(input);label.append(input);
      }else if(field.type==='range'||field.type==='date'){
        const pair=document.createElement('span');pair.className='geekbi-query-range';
        for(let i=0;i<2;i++){const input=document.createElement('input');input.type=field.type==='date'?'date':'number';input.min='0';input.step=field.id==='goodsScore'||field.id==='price'?'any':'1';input.placeholder=i?'最高':'最低';input.value=field.value[i];input.setAttribute('aria-label',field.label+(i?'上限':'下限'));elements.push(input);pair.append(input);}label.append(pair);
      }else{const input=document.createElement('input');input.type='text';input.value=field.value;input.placeholder=field.id==='keyword'?'请输入关键词或商品ID':'排除关键词';elements.push(input);label.append(input);}
      if(elements.length===1&&!field.multiple)elements[0].setAttribute('aria-label',field.label);
      for(const input of elements)input.addEventListener('change',invalidateQuery);
      queryInputs.set(field.id,elements);wrappers.set(field.id,label);wrap.append(label);
    }
    if(wrappers.has('keyword')&&wrappers.has('exclude')&&wrappers.has('match')){
      const group=wrappers.get('keyword'),inputs=document.createElement('span');inputs.className='geekbi-keyword-controls';
      inputs.append(queryInputs.get('keyword')[0],queryInputs.get('exclude')[0],queryInputs.get('match')[0]);group.append(inputs);group.classList.add('geekbi-keyword-group');wrappers.get('exclude').remove();wrappers.get('match').remove();
    }
    if(wrappers.has('keyword'))for(const id of ['keyword','catIds','siteId','price','hostingMode','onSaleTime','mallOpenTime','sold','daySold','weekSold','monthSold','goodsScore','reviewNum','productTag','productMode'])if(wrappers.has(id))wrap.append(wrappers.get(id));
    controls();
  }
  function localOptions(selectedName=''){
    const select=$('geekbiLocalTemplate');select.replaceChildren();const empty=document.createElement('option');empty.value='';empty.textContent='选择已保存模板';select.append(empty);
    for(const row of localTemplates){const option=document.createElement('option');option.value=row.name;option.textContent=row.name;select.append(option);}select.value=selectedName;
  }
  function saveLocal(update){
    if(busy()||!queryFields.length)return;
    if(!localStoreReadable){message('原模板记录无法读取，已停止保存以保留原数据');return;}
    const name=$('geekbiTemplateName').value.trim(),selectedName=$('geekbiLocalTemplate').value;
    if(!name||name.length>40){message('模板名称须为 1～40 个字符');return;}
    if(localTemplates.some(row=>row.name===name&&(!update||row.name!==selectedName))){message('工作台已有同名模板，请使用“更新选中模板”或换一个名称');return;}
    if(update&&!localTemplates.some(row=>row.name===selectedName)){message('请先选择要更新的工作台模板');return;}
    const current=values(),row={name,fields:queryFields.map(field=>({...field,value:current[field.id]})),updatedAt:Date.now()};
    const next=update?localTemplates.map(old=>old.name===selectedName?row:old):[...localTemplates,row];
    try{localStorage.setItem(localKey,JSON.stringify(next));localTemplates=next;localOptions(name);controls();message(`已保存工作台模板“${name}”，刷新后可再次选用。`);}catch{message('工作台模板保存失败：浏览器存储不可用或空间不足；原模板未覆盖');}
  }
  async function queryAction(action){
    if(busy()||!connected||!tabId())return;
    const current=++revision,id=tabId();++stateSequence;clearTimeout(timer);working=true;controls();
    try{
      message(action==='queryRead'?'正在读取网站查询条件和可选项…':action==='saveTemplate'?'正在应用查询条件并保存极鲸云模板…':'正在应用查询条件并等待商品列表…');
      const result=await request(action,{tabId:id,values:action==='queryRead'?undefined:values(),templateName:$('geekbiTemplateName').value.trim()});
      if(current!==revision||id!==tabId())return;
      if(action==='queryRead'){
        const useDefault=result.fields.some(field=>field.id==='exclude'&&!String(field.value||'').trim());
        showQuery(result.fields.map(field=>field.id==='exclude'&&useDefault?{...field,value:defaultExclusions}:field));
        message('已读取网站查询条件，'+(useDefault?'空排除词已填入默认值；查询后生效。':'可修改后查询，或命名保存为模板。'));
      }
      else if(action==='saveTemplate'){listing=null;selected.clear();message('已保存到极鲸云，可在上方搜索模板中选用。');await refreshTemplateOptions(result.templates);}
      else{listing={...result,mode:'query'};state=result.state;selected.clear();for(const item of result.items)selected.add(item.id);$('geekbiSelectAll').checked=!!result.items.length;message(result.empty?'查询完成，没有匹配商品。':`查询完成，已读取第 ${result.page} 页 ${result.items.length} 件，可开始批量采集。`);}
    }catch(error){if(current===revision){message(error.message);if(action!=='queryRead'){listing=null;selected.clear();}}}
    finally{working=false;render();schedule();}
  }
  function refreshTemplateOptions(templates){const select=$('geekbiTemplate');select.replaceChildren();const empty=document.createElement('option');empty.value='';empty.textContent='请选择搜索模板';select.append(empty);for(const row of templates){const option=document.createElement('option');option.value=row.name;option.textContent=row.name+(row.common?'（常用）':'');select.append(option);}}
  if($('geekbiQueryRead')){
    try{const stored=JSON.parse(localStorage.getItem(localKey)||'[]');if(!Array.isArray(stored)||stored.some(row=>typeof row.name!=='string'||!Array.isArray(row.fields)||row.fields.some(f=>!f||typeof f.id!=='string'||typeof f.label!=='string'||!['text','choice','range','date'].includes(f.type)||f.type==='choice'&&(!Array.isArray(f.options)||f.multiple&&!Array.isArray(f.value))||['range','date'].includes(f.type)&&(!Array.isArray(f.value)||f.value.length!==2))))throw Error('Invalid stored template');localTemplates=stored;localOptions();}catch{localStoreReadable=false;message('工作台模板记录无法读取；原记录仍保留。');}
    $('geekbiQueryRead').addEventListener('click',()=>queryAction('queryRead'));
    $('geekbiDefaultExclusions')?.addEventListener('click',()=>{if(busy()||!queryInputs.has('exclude'))return;queryInputs.get('exclude')[0].value=defaultExclusions;invalidateQuery();});
    $('geekbiQueryApply').addEventListener('click',()=>queryAction('queryApply'));
    $('geekbiSaveRemote').addEventListener('click',()=>{if(!$('geekbiTemplateName').value.trim()){message('请先填写模板名称');return;}return queryAction('saveTemplate');});
    $('geekbiSaveLocal').addEventListener('click',()=>saveLocal(false));$('geekbiUpdateLocal').addEventListener('click',()=>saveLocal(true));
    $('geekbiLocalTemplate').addEventListener('change',()=>{const row=localTemplates.find(x=>x.name===$('geekbiLocalTemplate').value);if(row){showQuery(row.fields);$('geekbiTemplateName').value=row.name;invalidateQuery();}else controls();});
  }
  window.geekbiCollection = {open, close() { clearTimeout(timer); }};
  render();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { if (active()) void open(); });
  else if (active()) void open();
})();
