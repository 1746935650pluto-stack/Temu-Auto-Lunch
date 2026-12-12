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
  const intervalKey='geekbi-collection-interval-seconds';
  const validInterval=value=>value.trim()!=='' && Number.isInteger(Number(value)) && Number(value)>=0 && Number(value)<=3600;
  try {const saved=window.localStorage?.getItem(intervalKey);if(saved!==null && saved!==undefined && validInterval(saved))$('geekbiInterval').value=saved;}catch{}
  let connected = false, supportsInterval=false, listing = null, state = null, revision = 0, stateSequence = 0, timer = null, working = false, opening = false;
  const labels = {success:'采集完成', failed:'采集失败', skipped:'已采集，跳过', unknown:'待核对', blocked:'已停止', processing:'正在采集'};
  const tabId = () => Number($('geekbiSource').value) || null;
  const active = () => document.getElementById('collectionAutomation')?.classList.contains('active');
  const busy = () => working || ['running','waitingVerification','recovering'].includes(state?.status);
  function request(action, extra = {}) {
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const timeout = setTimeout(() => { pending.delete(requestId); reject(Error(action === 'hello' ? '未连接采集扩展' : '扩展未响应，请刷新进度并检查极鲸云页面')); }, action === 'hello' ? 2000 : ['templates','applyTemplate'].includes(action) ? 90000 : 15000);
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
    $('geekbiInterval').disabled = running;
    $('geekbiStart').disabled = running || !connected || !supportsInterval || !listing || !selected.size;
    $('geekbiStop').disabled = !connected || !['running','waitingVerification','recovering'].includes(state?.status) || working;
    $('geekbiResumeVerification').hidden=state?.status!=='waitingVerification';
    $('geekbiResumeVerification').disabled=!connected || working;
    $('geekbiSelectAll').disabled = running || !listing;
    $('geekbiSelection').textContent = listing ? `第 ${listing.page} 页 · 已选 ${selected.size} / ${listing.items.length} 件` : '等待读取商品';
    const intervalValue=$('geekbiInterval').value;
    $('geekbiIntervalRange').textContent=validInterval(intervalValue)?`随机间隔 ${Number(intervalValue)}～${Number(intervalValue)+3} 秒`:'间隔 X（秒）';
    $('geekbiQuantityHint').textContent = '读取前自动设置 100 条/页；按新增成功件数计，已采集商品自动跳过，不足时自动翻页。填写间隔 X，每件处理结束后从 X～X+3 秒随机等待；填 0 为 0～3 秒。卡住 30 秒后刷新，并按本次选中模板恢复。';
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
      const status = byId.get(item.id); result.textContent = status ? (status.status==='skipped'?status.message:status.status==='unknown'?'待核对（已隔离）':labels[status.status] || status.status) : item.pendingReview?'待核对，自动隔离':item.alreadyCollected?'已采集，自动跳过':'待采集'; result.title = status?.message || ''; result.dataset.status = status?.status || (item.pendingReview?'unknown':item.alreadyCollected?'skipped':'pending');
      row.append(select, title, result); rows.append(row);
    }
    if (!items.length) { const row = document.createElement('tr'), cell = document.createElement('td'); cell.colSpan = 3; cell.textContent = '在极鲸云筛选商品后，选择标签页并点击“读取商品”。'; row.append(cell); rows.append(row); }
    const counts = state?.counts || {};
    $('geekbiSummary').textContent = `新增 ${counts.success || 0}${state?.target?' / '+state.target:''} · 失败 ${counts.failed || 0} · 跳过 ${counts.skipped || 0} · 待核对 ${(counts.unknown || 0) + (counts.blocked || 0)}` + (state?.total > 500 ? ' · 显示最近 500 条结果' : '');
    controls();
  }
  function schedule() { clearTimeout(timer); if (active() && connected && tabId()) timer = setTimeout(refreshState, ['running','waitingVerification','recovering'].includes(state?.status) ? 1000 : 5000); }
  async function refreshState() {
    if (working) { schedule(); return; }
    const current = revision, query = ++stateSequence, id = tabId(); if (!id || !connected) return;
    try {
      const result = await request('status', {tabId:id});
      if (current !== revision || query !== stateSequence || id !== tabId()) return;
      const changed=result.jobId!==state?.jobId || result.status!==state?.status || result.total!==state?.total;
      state = result; if (result.jobId && (changed || ['running','waitingVerification','recovering'].includes(result.status))) message(result.message); render();
    } catch (error) { if (current === revision && query === stateSequence) { message(error.message); if (['running','waitingVerification','recovering'].includes(state?.status)) state = {...state, status:'needsReview'}; controls(); } }
    finally { if (current === revision && query === stateSequence) schedule(); }
  }
  async function open() {
    if (opening || busy()) { schedule(); return; }
    opening = true; controls();
    const current = ++revision, previous = tabId(); clearTimeout(timer);
    try {
      const hello = await request('hello');
      if (current !== revision) return;
      if (/^1\.0\.[0123]$/.test(hello.version)) throw Error('请重新加载新版采集助手，再刷新极鲸云和控制台，以启用当前状态采集');
      supportsInterval=hello.capabilities?.randomCollectionInterval===true && hello.capabilities?.collectionIntervalSpreadSeconds===3 && hello.capabilities?.stallRecoverySeconds===30;
      connected = true; $('geekbiConnection').textContent = `扩展已连接 v${hello.version}`+(supportsInterval?'':' · 请重新加载采集助手并刷新极鲸云，以启用随机间隔'); $('geekbiInstall').hidden = true;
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
      message(templates.length?'请选择搜索模板，再点击“按模板采集”。':'请先在极鲸云保存搜索模板，再刷新模板。');
    } catch(error){if(current===revision)message(error.message);}
    finally{working=false;render();schedule();}
  }
  $('geekbiRefreshTemplates').addEventListener('click',readTemplates);
  $('geekbiTemplate').addEventListener('change',()=>{++revision;++stateSequence;listing=null;selected.clear();render();message('搜索模板已改变，请重新应用并读取商品。');});
  $('geekbiSource').addEventListener('change', () => { ++revision; listing = state = null; selected.clear(); $('geekbiTemplate').value=''; render(); void refreshState().then(readTemplates); });
  async function readSource(mode) {
    const current = ++revision, id = tabId(); ++stateSequence; clearTimeout(timer); working = true; controls();
    try {
      const templateName=$('geekbiTemplate').value;
      if(mode==='template' && !templateName)throw Error('请选择搜索模板');
      message(mode==='current'?'正在设置 100 条/页，保留现有筛选和排序并读取列表…':`正在应用“${templateName}”并等待商品列表…`);
      const result = await request(mode==='current'?'inspect':'applyTemplate', {tabId:id,templateName}); if (current !== revision || id !== tabId()) return;
      listing = {...result,mode}; state = result.state; selected.clear(); for (const item of result.items) selected.add(item.id); $('geekbiSelectAll').checked = true;
      message(mode==='current'?`已按当前状态读取第 ${result.page} 页，共 ${result.items.length} 件；沿用现有筛选和排序。`:`已选用“${templateName}”模板，读取第 ${result.page} 页，共 ${result.items.length} 件。确认范围后开始批量采集。`);
    } catch (error) { if (current === revision && id === tabId()) { message(error.message); listing = null; selected.clear(); } }
    finally { working = false; render(); schedule(); }
  }
  $('geekbiRead').addEventListener('click',()=>readSource('template'));
  $('geekbiReadCurrent').addEventListener('click',()=>readSource('current'));
  $('geekbiQuantity').addEventListener('change', controls);
  $('geekbiInterval').addEventListener('input',controls);
  $('geekbiInterval').addEventListener('change',()=>{
    controls();
    const value=$('geekbiInterval').value;
    if(!validInterval(value)){message('采集间隔须为 0～3600 秒的整数');return;}
    try{window.localStorage?.setItem(intervalKey,String(Number(value)));}catch{}
  });
  $('geekbiSelectAll').addEventListener('change', event => { selected.clear(); if (event.target.checked && listing) for (const item of listing.items) selected.add(item.id); render(); });
  $('geekbiStart').addEventListener('click', async () => {
    if (busy() || !listing) return;
    if(!supportsInterval){message('请重新加载采集助手并刷新极鲸云及控制台，以启用随机间隔');return;}
    const quantity = Number($('geekbiQuantity').value);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100000) { message('采集数量须为 1～100000 的整数'); return; }
    const intervalValue=$('geekbiInterval').value;
    if(!validInterval(intervalValue)){message('采集间隔须为 0～3600 秒的整数');return;}
    const intervalSeconds=Number(intervalValue);
    try{window.localStorage?.setItem(intervalKey,String(intervalSeconds));}catch{}
    ++revision; ++stateSequence; clearTimeout(timer); working = true; controls();
    try { state = await request('start', {tabId:tabId(), options:{ids:[...selected], quantity, intervalSeconds, fingerprint:listing.fingerprint,templateName:listing.templateName,recoveryTemplateName:$('geekbiTemplate').value,mode:listing.mode}}); message(state.message); }
    catch (error) { message(error.message + '；请刷新进度确认是否已启动'); }
    finally { working = false; render(); void refreshState(); }
  });
  $('geekbiStop').addEventListener('click', async () => {
    ++revision; ++stateSequence; clearTimeout(timer); working = true; controls();
    try { state = await request('stop', {tabId:tabId()}); message(state.message); }
    catch (error) { message(error.message); }
    finally { working = false; render(); schedule(); }
  });
  $('geekbiResumeVerification').addEventListener('click',async()=>{
    if(state?.status!=='waitingVerification' || working)return;
    ++revision;++stateSequence;clearTimeout(timer);working=true;controls();
    try {state=await request('resumeVerification',{tabId:tabId()});message('正在重新核对当前商品结果，不会重复点击采集。');}
    catch(error){message(error.message);}
    finally{working=false;render();schedule();}
  });
  $('geekbiProgress').addEventListener('click', refreshState);
  $('geekbiFocus').addEventListener('click', async () => { try { await request('focus', {tabId:tabId()}); } catch (error) { message(error.message); } });
  window.geekbiCollection = {open, close() { clearTimeout(timer); }};
  render();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { if (active()) void open(); });
  else if (active()) void open();
})();
