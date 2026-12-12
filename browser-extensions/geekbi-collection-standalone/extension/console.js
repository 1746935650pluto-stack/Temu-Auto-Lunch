/* Standalone extension collection controls. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id), panel = $('geekbiCollection');
  if (!panel) return;
  const selected = new Set();
  const intervalKey='geekbi-collection-interval-seconds';
  const quantityKey='geekbi-console-quantity';
  const validInterval=value=>value.trim()!=='' && Number.isInteger(Number(value)) && Number(value)>=0 && Number(value)<=3600;
  try {const saved=window.localStorage?.getItem(intervalKey);if(saved!==null && saved!==undefined && validInterval(saved))$('geekbiInterval').value=saved;}catch{}
  try {const saved=Number(window.localStorage?.getItem(quantityKey));if(Number.isInteger(saved) && saved>=1 && saved<=100000)$('geekbiQuantity').value=String(saved);}catch{}
  let connected = false, supportsInterval=false, listing = null, state = null, revision = 0, stateSequence = 0, timer = null, working = false, opening = false;
  const labels = {success:'采集完成', failed:'采集失败', skipped:'已采集，跳过', unknown:'待核对', blocked:'已停止', processing:'正在采集'};
  const tabId = () => Number($('geekbiSource').value) || null;
  const active = () => true;
  const busy = () => working || ['running','waitingVerification','recovering'].includes(state?.status);
  function request(action, extra = {}) {
    let timeout;
    return Promise.race([
      chrome.runtime.sendMessage({scope:'geekbi-collection-v1',action,...extra}).then(reply=>{
        if(!reply?.ok)throw Error(reply?.error || '扩展未响应');return reply.data;
      }),
      new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('扩展未响应，请刷新进度并检查极鲸云页面')),['templates','applyTemplate','inspect'].includes(action)?90000:15000);})
    ]).finally(()=>clearTimeout(timeout));
  }
  function message(value) { $('geekbiMessage').textContent = value; }
  function controls() {
    const running = busy();
    if(['running','waitingVerification','recovering'].includes(state?.status)) {
      if(Number.isInteger(state.target))$('geekbiQuantity').value=String(state.target);
      if(Number.isInteger(state.intervalSeconds))$('geekbiInterval').value=String(state.intervalSeconds);
    }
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
    if (!items.length) { const row = document.createElement('tr'), cell = document.createElement('td'); cell.colSpan = 3; cell.textContent = '选择极鲸云标签页，点击“按模板采集”或“按当前状态采集”读取商品。'; row.append(cell); rows.append(row); }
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
    const current = ++revision, previous = tabId() || Number(window.localStorage?.getItem('geekbi-console-source')) || null; clearTimeout(timer);
    try {
      const hello = await request('hello');
      if (current !== revision) return;
      supportsInterval=hello.capabilities?.randomCollectionInterval===true && hello.capabilities?.collectionIntervalSpreadSeconds===3;
      connected = true; $('geekbiConnection').textContent = `扩展已连接 v${hello.version}`+(supportsInterval?'':' · 请重新加载采集助手并刷新极鲸云，以启用随机间隔'); $('geekbiInstall').hidden = true;
      const tabs = await request('tabs'); if (current !== revision) return;
      const select = $('geekbiSource'); select.replaceChildren();
      const empty = document.createElement('option'); empty.value = ''; empty.textContent = tabs.length ? '请选择极鲸云标签页' : '请先在 Chrome 打开极鲸云商品列表'; select.append(empty);
      for (const tab of tabs) { const option = document.createElement('option'); option.value = String(tab.id); option.textContent = `${tab.title}（标签 ${tab.id}）`; select.append(option); }
      const preferred=hello.activeTabId || previous;
      select.value = tabs.some(tab => tab.id === preferred) ? String(preferred) : tabs.length === 1 ? String(tabs[0].id) : '';
      if (tabId() !== previous) { listing = state = null; selected.clear(); }
      if (tabId()) { await refreshState(); if (!busy()) await readTemplates(); }
      else message(tabs.length ? '请选择极鲸云标签页，再读取搜索模板。' : '请先打开极鲸云并筛选商品。');
    } catch (error) {
      if (current === revision) { connected = false; $('geekbiConnection').textContent = '扩展暂未连接'; $('geekbiInstall').hidden = false; message(error.message); }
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
  $('geekbiSource').addEventListener('change', () => { try{window.localStorage?.setItem('geekbi-console-source',$('geekbiSource').value);}catch{} ++revision; listing = state = null; selected.clear(); $('geekbiTemplate').value=''; render(); void refreshState().then(readTemplates); });
  async function readSource(mode) {
    if(busy() || opening || !connected || !tabId())return;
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
  $('geekbiQuantity').addEventListener('change',()=>{
    const quantity=Number($('geekbiQuantity').value);
    if(Number.isInteger(quantity) && quantity>=1 && quantity<=100000)try{window.localStorage?.setItem(quantityKey,String(quantity));}catch{}
    controls();
  });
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
    try{window.localStorage?.setItem(quantityKey,String(quantity));}catch{}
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
