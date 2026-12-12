'use strict';
const SCOPE = 'geekbi-collection-v1', HISTORY = 'geekbi-collection-history-v1';
let lease = null, writes = Promise.resolve(), releasing=null;
const ready = chrome.storage.session.get('lease').then(data => { lease = data.lease || null; });
const sourceUrl = value => { try { const url = new URL(value); return url.protocol === 'https:' && ['www.geekbi.com', 'geekbi.com'].includes(url.hostname); } catch { return false; } };

const hostUrl = value => { try { const url = new URL(value); return url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname) && url.port === '8787'; } catch { return false; } };
const saveLease = async value => { lease = value; await chrome.storage.session.set({lease}); };
async function releaseLease() {
  if (releasing) return releasing;
  const previous=lease;
  releasing=(async () => {
    // Keep the lease until restoration finishes so another start cannot race it.
    if (typeof previous?.originalAutoDiscardable === 'boolean') {
      try { await chrome.tabs.update(previous.tabId, {autoDiscardable:previous.originalAutoDiscardable}); }
      catch { /* The user may have closed the source tab. */ }
    }
    await saveLease(null);
  })();
  try { await releasing; } finally { releasing=null; }
}
async function sourceTab(id) {
  if (!Number.isInteger(id)) throw Error('请选择极鲸云标签页');
  const tab = await chrome.tabs.get(id);
  if (!sourceUrl(tab.url)) throw Error('源标签页已离开极鲸云');
  return tab;
}
async function send(tabId, action, extra = {}) {
  await sourceTab(tabId);
  let reply;
  try { reply = await chrome.tabs.sendMessage(tabId, {scope: SCOPE, action, ...extra}); }
  catch { throw Error('请刷新极鲸云标签页，使新扩展生效后重新读取'); }
  if (!reply?.ok) throw Error(reply?.error || '极鲸云未响应');
  return reply.data;
}
async function recoveryFailed(message) {
  const pending=lease?.recovery;if(!pending)return;
  await chrome.storage.session.set({['state:'+lease.tabId]:{...pending.state,status:'needsReview',message}});
  await releaseLease();
}
async function reloadRecovery(jobId) {
  if(lease?.jobId!==jobId || !lease.recovery)return;
  try {
    const tab=await sourceTab(lease.tabId);
    if(tab.url!==lease.recovery.url)throw Error('源页面地址已变化，停止刷新恢复');
    await chrome.tabs.reload(lease.tabId);
  }catch(error){await recoveryFailed('刷新恢复失败：'+error.message);}
}
async function handle(message, sender) {
  await ready;
  const isSource = sender.tab && sourceUrl(sender.tab.url), isHost = sender.tab && hostUrl(sender.tab.url);
  const isPopup = sender.url === chrome.runtime.getURL('popup.html');
  if (message.action === 'openConsole' && (isSource || isPopup)) {
    const tabs = await chrome.tabs.query({url: ['http://127.0.0.1:8787/*', 'http://localhost:8787/*']});
    const found = tabs.find(tab => new URL(tab.url).searchParams.get('page') === 'collectionAutomation');
    if (found) { await chrome.tabs.update(found.id, {active: true}); await chrome.windows.update(found.windowId, {focused: true}); }
    else await chrome.tabs.create({url: 'http://127.0.0.1:8787/?page=collectionAutomation'});
    return true;
  }
  // A short service-worker timer is independent of the hidden page's timer budget.
  // Only our top-level Geekbi content script can request it; never activate a tab.
  if (message.action === 'wait' && isSource && (!sender.frameId || sender.frameId === 0)) {
    if (!Number.isInteger(message.ms) || message.ms < 10 || message.ms > 1000) throw Error('无效的后台等待时间');
    await new Promise(resolve => setTimeout(resolve, message.ms));
    return true;
  }
  if(isSource && message.action==='sourceReady') {
    const pending=lease?.tabId===sender.tab.id && lease.recovery;
    if(!pending)return null;
    if(sender.tab.url!==pending.url){await recoveryFailed('源页面地址变化，未恢复采集');return null;}
    if(Date.now()>pending.expiresAt){await recoveryFailed('刷新后恢复超时，请检查模板与登录状态');return null;}
    return {options:{...pending.options,jobId:lease.jobId},state:pending.state,page:pending.state.sourcePage || 1};
  }
  if(isSource && message.action==='resumeFailed') {
    if(lease?.tabId===sender.tab.id && lease.jobId===message.jobId)await recoveryFailed('刷新后未恢复：'+message.error);
    return true;
  }
  if(isSource && message.action==='recover') {
    if(!lease || lease.tabId!==sender.tab.id || lease.jobId!==message.state?.jobId)throw Error('刷新恢复任务不一致');
    if(lease.recovery)return true;
    if(message.url!==sender.tab.url || !sourceUrl(message.url) || !message.options?.recoveryTemplateName)throw Error('缺少本次选中模板或源页已变化，未刷新');
    if(message.options.quantity!==lease.options?.quantity)throw Error('恢复目标不一致');
    await writes;
    const success=message.state.counts.success;
    const streak=success>(lease.lastRecoverySuccess ?? -1)?1:(lease.recoveryStreak || 0)+1;
    if(streak>3)throw Error('连续 3 次刷新仍无新增成功，已停止，请手动检查弹窗');
    const state={...message.state,status:'recovering',recoveryCount:(message.state.recoveryCount || 0)+1,current:'',message:'已刷新，正在恢复原模板和剩余目标；未确认商品已隔离'};
    const options={...message.options,handledIds:message.state.handledIds || [],resumeState:state};
    delete state.handledIds;
    await saveLease({...lease,lastRecoverySuccess:success,recoveryStreak:streak,recovery:{url:message.url,options,state,expiresAt:Date.now()+120000}});
    await chrome.storage.session.set({['state:'+lease.tabId]:state});
    const jobId=lease.jobId;setTimeout(()=>{void reloadRecovery(jobId);},0);
    return true;
  }
  if (isSource && ['historyGet', 'historyPut', 'progress'].includes(message.action)) {
    if (message.action === 'historyGet') { await writes; return (await chrome.storage.local.get(HISTORY))[HISTORY] || {}; }
    if (!lease || lease.tabId !== sender.tab.id) throw Error('当前标签页未持有采集任务');
    if (message.action === 'progress') {
      const state = message.state;
      if (state?.jobId !== lease.jobId) throw Error('任务标识不一致');
      await chrome.storage.session.set({['state:' + sender.tab.id]: state});
      if(lease.recovery && state.status==='running')await saveLease({...lease,recovery:null});
      if (['completed', 'stopped', 'needsReview', 'exhausted'].includes(state.status)) await releaseLease();
      return true;
    }
    if (!/^\d+:\d*$/.test(message.id || '') || message.row?.id !== message.id || !['processing', 'success', 'failed', 'unknown'].includes(message.row.status)) throw Error('无效的采集记录');
    const write = writes.catch(() => {}).then(async () => {
      const history = (await chrome.storage.local.get(HISTORY))[HISTORY] || {};
      history[message.id] = {id: message.id, status: message.row.status, updatedAt: message.row.updatedAt};
      // Successful and unresolved receipts are never automatically evicted.
      await chrome.storage.local.set({[HISTORY]: history}); return true;
    });
    writes = write; return write;
  }
  if (!isHost && !isPopup) throw Error('该页面不能控制采集');
  if (message.action === 'hello') return {version: chrome.runtime.getManifest().version,activeTabId:lease?.tabId || null,capabilities:{collectionInterval:true,randomCollectionInterval:true,collectionIntervalSpreadSeconds:3,stallRecoverySeconds:30,automaticVerificationResume:true}};
  if (message.action === 'tabs') return (await chrome.tabs.query({url: ['https://www.geekbi.com/data/*', 'https://geekbi.com/data/*']})).map(({id, title, url}) => ({id, title, url}));
  if (message.action === 'inspect') return send(message.tabId, 'inspect');
  if (['templates','applyTemplate'].includes(message.action)) {
    if (lease) throw Error('采集期间不能切换搜索模板');
    return send(message.tabId,message.action,{templateName:message.templateName});
  }
  if (message.action === 'focus') { const tab = await sourceTab(message.tabId); await chrome.tabs.update(tab.id, {active:true}); await chrome.windows.update(tab.windowId, {focused:true}); return true; }
  if (message.action === 'status') {
    if(lease?.tabId===message.tabId && lease.recovery) {
      if(Date.now()>lease.recovery.expiresAt)await recoveryFailed('刷新后恢复超时，请检查模板与登录状态');
      else return lease.recovery.state;
    }
    try {
      const live = await send(message.tabId, 'status');
      const stored = (await chrome.storage.session.get('state:' + message.tabId))['state:' + message.tabId];
      if (!live.jobId && stored?.jobId) {
        if (lease?.tabId === message.tabId) await releaseLease();
        return ['running','waitingVerification'].includes(stored.status) ? {...stored, status: 'needsReview', message:'极鲸云页面已刷新，任务停止；未确认的商品请手动核对'} : stored;
      }
      return live;
    } catch (error) { if (lease?.tabId === message.tabId) await releaseLease(); throw error; }
  }
  if (message.action === 'stop') {
    if(lease?.tabId===message.tabId && lease.recovery) {
      const state={...lease.recovery.state,status:'stopped',message:'已停止刷新恢复，未继续采集'};
      await chrome.storage.session.set({['state:'+message.tabId]:state});await releaseLease();return state;
    }
    return send(message.tabId, 'stop');
  }
  if (message.action === 'resumeVerification') {
    if(lease?.tabId!==message.tabId)throw Error('当前标签页没有等待中的采集任务');
    return send(message.tabId,'resumeVerification');
  }
  if (message.action === 'start') {
    if (lease) throw Error('已有采集任务正在运行，请先等待结束或停止原任务');
    const jobId = crypto.randomUUID();
    await saveLease({tabId: message.tabId, jobId,options:message.options});
    try {
      const tab = await sourceTab(message.tabId);
      await saveLease({...lease, originalAutoDiscardable:tab.autoDiscardable !== false});
      await chrome.tabs.update(tab.id, {autoDiscardable:false});
      return await send(message.tabId, 'start', {options: {...message.options, jobId}});
    } catch (error) { if (lease?.jobId === jobId) await releaseLease(); throw error; }
  }
  throw Error('不支持的操作');
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || message?.scope !== SCOPE) return;
  handle(message, sender).then(data => respond({ok:true, data}), error => respond({ok:false, error:error.message}));
  return true;
});
chrome.tabs.onRemoved.addListener(id => { void ready.then(async () => { if (lease?.tabId === id) await releaseLease(); }); });
