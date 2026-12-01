/* Pure queue logic shared by the extension and isolated tests. */
(function (root) {
  'use strict';
  const productKey = id => String(id).split(':')[0];
  function indexHistory(history) {
    const result = new Map(), priority = {failed:1,success:2,processing:3,unknown:3};
    for(const [id,row] of Object.entries(history || {})) {
      const key=productKey(id), previous=result.get(key);
      if(!previous || (priority[row.status] || 0) > (priority[previous.status] || 0)) result.set(key,row);
    }
    return result;
  }
  function createRunner(adapter) {
    const emptyCounts=()=>({success:0,failed:0,skipped:0,unknown:0,processing:0,blocked:0});
    let state = {status:'idle',jobId:'',results:[],counts:emptyCounts(),total:0,page:0,message:'等待读取极鲸云商品'}, active = false, stopping = false;
    const snapshot = () => JSON.parse(JSON.stringify(state));
    const add = row => {state.results.push(row);state.total++;state.counts[row.status]++;if(state.results.length>500)state.results.shift();return row;};
    const change = (row,result) => {state.counts[row.status]--;Object.assign(row,result);state.counts[row.status]++;};
    const emit = async patch => { Object.assign(state, patch); await adapter.changed(snapshot()); };
    async function run(options) {
      try {
        const history = indexHistory(await adapter.history());
        let listing = await adapter.inspect();
        if (listing.fingerprint !== options.fingerprint) throw Error('商品列表已变化，请重新读取后再开始');
        const selected = new Set(options.ids);
        if (!selected.size || options.ids.length !== selected.size || options.ids.some(id => !listing.items.some(item => item.id === id))) throw Error('所选商品已变化，请重新读取');
        const seen = new Set(), visited = new Set();
        for (let page = 1; ; page++) {
          if(visited.has(listing.fingerprint))throw Error('翻页返回了重复列表，已停止');
          visited.add(listing.fingerprint);
          await emit({page, message:`正在处理第 ${listing.page || page} 页 · 新增 ${state.counts.success}/${options.quantity} 件`});
          const items = page === 1 ? listing.items.filter(item => selected.has(item.id)) : listing.items;
          for (const item of items) {
            if (stopping) break;
            await adapter.guard(listing.fingerprint);
            const key=productKey(item.id), previous = history.get(key);
            if (seen.has(key) || previous?.status === 'success') {
              add({...item,status:'skipped',message:previous?.status==='success'?'已采集，跳过':'本次已处理，跳过'});
              await emit({}); continue;
            }
            if (['processing', 'unknown'].includes(previous?.status)) {
              add({...item, status: 'unknown', message: '上次结果未确认，请在妙手采集箱核对后手动处理此商品'});
              await emit({status: 'needsReview', message: '存在未确认的采集结果，已停止；可取消勾选该商品后处理其他商品'}); return;
            }
            seen.add(key);
            const row = add({...item, status:'processing', message:'正在采集'});
            await emit({current: item.id});
            let dispatched = false, result;
            try {
              result = await adapter.collect(item, async () => {
                if (stopping) throw Error('已停止');
                await adapter.save(item.id, {...item, status: 'processing', updatedAt: Date.now()});
                dispatched = true;
              });
            } catch (error) { result = {status: dispatched ? 'unknown' : 'blocked', message: error.message}; }
            if (!['success', 'failed', 'unknown', 'blocked'].includes(result?.status)) result = {status: 'unknown', message: '网站未返回可确认的采集结果'};
            if (dispatched) {
              const record = {...item, status: result.status === 'blocked' ? 'unknown' : result.status, updatedAt: Date.now()};
              await adapter.save(item.id, record);
              history.set(key,record);
            }
            change(row,result);
            await emit({});
            if (!['success', 'failed'].includes(result.status)) {
              await emit({status: 'needsReview', message: result.message + '；已停止，请检查极鲸云页面'}); return;
            }
            await adapter.closeResult();
            if(state.counts.success>=options.quantity)break;
          }
          if (stopping || state.counts.success>=options.quantity) break;
          await adapter.guard(listing.fingerprint);
          const next = await adapter.nextPage(listing);
          if (!next) break;
          listing = next;
        }
        const reached=state.counts.success>=options.quantity;
        await emit({status:stopping?'stopped':reached?'completed':'exhausted',current:'',message:stopping?'已停止，当前商品已等待结果，未继续点击':reached?`采集完成：新增成功 ${state.counts.success}/${options.quantity} 件`:`已到列表末页，新增成功 ${state.counts.success}/${options.quantity} 件，跳过 ${state.counts.skipped} 件`});
      } catch (error) {
        const current = state.results.findLast(item => item.status === 'processing');
        if (current) change(current,{status:'unknown',message:'结果记录或页面状态未能确认，请手动核对'});
        await emit({status: 'needsReview', message: error.message});
      } finally { active = false; }
    }
    return {
      snapshot, busy: () => active,
      start(options) {
        if (active) throw Error('当前任务尚未结束');
        if (!Number.isInteger(options?.quantity) || options.quantity < 1 || options.quantity > 100000 || !Array.isArray(options.ids) || !options.ids.length || typeof options.fingerprint !== 'string') throw Error('请先读取并勾选商品，采集数量为 1～100000');
        active = true; stopping = false;
        state = {status:'running',jobId:options.jobId,target:options.quantity,results:[],counts:emptyCounts(),total:0,page:0,message:'正在核对商品列表'};
        const task = run(options);
        return {state: snapshot(), task};
      },
      stop() { if (active) { stopping = true; state.message = '正在停止：等待当前商品结果后结束'; } return snapshot(); },
    };
  }
  if (typeof module === 'object' && module.exports) module.exports = {createRunner,indexHistory,productKey};
  else root.GeekbiCollectionRunner = {createRunner,indexHistory,productKey};
})(globalThis);
