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
    const random=adapter.random || Math.random;
    const emptyCounts=()=>({success:0,failed:0,skipped:0,unknown:0,processing:0,blocked:0});
    let state = {status:'idle',jobId:'',results:[],counts:emptyCounts(),total:0,page:0,message:'等待读取极鲸云商品'}, active = false, stopping = false, verificationWaiter=null;
    const snapshot = () => JSON.parse(JSON.stringify(state));
    const add = row => {state.results.push(row);state.total++;state.counts[row.status]++;if(state.results.length>500)state.results.shift();return row;};
    const change = (row,result) => {state.counts[row.status]--;Object.assign(row,result);state.counts[row.status]++;};
    const emit = async patch => { Object.assign(state, patch); await adapter.changed(snapshot()); };
    const controls={isStopping:()=>stopping,async pauseForVerification(ready) {
      if(stopping)return false;
      let resolve;const answered=new Promise(r=>{resolve=r;});verificationWaiter=resolve;
      try {
        await emit({status:'waitingVerification',message:'出现安全验证，已暂停；请在极鲸云完成人工验证，验证提示消失后自动核对原结果。也可点击“验证处理后继续”；未确认结果的商品不会重复提交。'});
        if(stopping)resolve(false);
        let proceed;
        if(typeof ready==='function') {
          for (;;) {
            proceed=await Promise.race([answered,adapter.wait(500).then(()=>null)]);
            if(proceed!==null)break;
            if(stopping){proceed=false;break;}
            if(ready()){proceed=true;break;}
          }
        } else proceed=await answered;
        if(!proceed || stopping)return false;
        await emit({status:'running',message:'继续核对当前商品结果，未重复点击采集'});return true;
      } finally {if(verificationWaiter===resolve)verificationWaiter=null;}
    }};
    async function run(options) {
      let handled=new Set(options.handledIds || []);
      async function recover(error) {
        if(!error?.recoverable || !adapter.recover || stopping)return false;
        if(state.counts.success>=options.quantity){await emit({status:'completed',message:'新增目标已完成，采集记录已保存；结果窗口未关闭'});return true;}
        const current=state.results.findLast(row=>row.status==='processing');
        if(current) {
          await adapter.save(current.id,{...current,status:'unknown',updatedAt:Date.now()});
          change(current,{status:'unknown',message:'刷新前结果未确认，已隔离，未重复采集'});
        }
        await emit({status:'recovering',message:'30 秒未能继续采集，正在刷新并恢复本次模板；未确认商品已隔离'});
        await adapter.recover({...snapshot(),handledIds:[...handled]},controls);
        return true;
      }
      try {
        const history = indexHistory(await adapter.history());
        let listing = await adapter.inspect();
        if (listing.fingerprint !== options.fingerprint) throw Error('商品列表已变化，请重新读取后再开始');
        const selected = new Set(options.ids);
        if (!selected.size || options.ids.length !== selected.size || options.ids.some(id => !listing.items.some(item => item.id === id))) throw Error('所选商品已变化，请重新读取');
        const seen = handled, excluded=new Set((options.excludeIds || []).map(productKey)),visited = new Set();let hasDispatched=seen.size>0;
        for (let page = 1; ; page++) {
          if(visited.has(listing.fingerprint))throw Error('翻页返回了重复列表，已停止');
          visited.add(listing.fingerprint);
          await emit({page,sourcePage:listing.page || page,message:`正在处理第 ${listing.page || page} 页 · 新增 ${state.counts.success}/${options.quantity} 件`});
          const items = page === 1 ? listing.items.filter(item => selected.has(item.id)) : listing.items;
          for (const item of items) {
            if (stopping) break;
            await adapter.guard(listing.fingerprint,controls);
            if(stopping)break;
            const key=productKey(item.id), previous = history.get(key);
            if(excluded.has(key)){add({...item,status:'skipped',message:'原来未勾选，跳过'});await emit({});continue;}
            if (seen.has(key) || previous?.status === 'success') {
              add({...item,status:'skipped',message:previous?.status==='success'?'已采集，跳过':'本次已处理，跳过'});
              await emit({}); continue;
            }
            if (['processing', 'unknown'].includes(previous?.status)) {
              seen.add(key);
              add({...item, status:'unknown',message:'历史结果未确认，已隔离并跳过；请在妙手采集箱人工核对，未重复采集'});
              await emit({});continue;
            }
            if(hasDispatched) {
              const delaySeconds=options.intervalSeconds+Math.floor(random()*4);
              for(let remaining=delaySeconds*1000;remaining>0 && !stopping;) {
                await emit({intervalDelaySeconds:delaySeconds,intervalRemainingSeconds:Math.ceil(remaining/1000),message:`随机间隔 ${delaySeconds} 秒：${Math.ceil(remaining/1000)} 秒后处理下一件 · 新增 ${state.counts.success}/${options.quantity} 件`});
                if(stopping)break;
                const duration=Math.min(1000,remaining);await adapter.wait(duration);remaining-=duration;
              }
              await emit({intervalDelaySeconds:delaySeconds,intervalRemainingSeconds:0});
              if(stopping)break;
              await adapter.guard(listing.fingerprint,controls);
              if(stopping)break;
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
                hasDispatched = true;
              },controls);
            } catch (error) { result = {status: dispatched ? 'unknown' : 'blocked', message: error.message,recoverable:!!error.recoverable}; }
            if (!['success', 'failed', 'unknown', 'blocked'].includes(result?.status)) result = {status: 'unknown', message: '网站未返回可确认的采集结果'};
            if (dispatched) {
              const record = {...item, status: result.status === 'blocked' ? 'unknown' : result.status, updatedAt: Date.now()};
              await adapter.save(item.id, record);
              history.set(key,record);
            }
            change(row,result);
            await emit({});
            if (!['success', 'failed'].includes(result.status)) {
              if(await recover(result))return;
              if(result.status==='unknown' && result.continueSafe===true && !stopping)continue;
              await emit({status: stopping?'stopped':'needsReview', message: result.message + '；已停止，请检查极鲸云页面'}); return;
            }
            await adapter.closeResult(controls);
            if(state.counts.success>=options.quantity)break;
          }
          if (stopping || state.counts.success>=options.quantity) break;
          await adapter.guard(listing.fingerprint,controls);
          if(stopping)break;
          const next = await adapter.nextPage(listing,controls);
          if (!next) break;
          listing = next;
        }
        const reached=state.counts.success>=options.quantity;
        await emit({status:stopping?'stopped':reached?'completed':'exhausted',current:'',message:(stopping?'已停止，当前商品已等待结果，未继续点击':reached?`采集完成：新增成功 ${state.counts.success}/${options.quantity} 件`:`已到列表末页，新增成功 ${state.counts.success}/${options.quantity} 件，跳过 ${state.counts.skipped} 件`)+(state.counts.unknown?`；待核对 ${state.counts.unknown} 件已隔离，未重复采集`:'')});
      } catch (error) {
        try {if(await recover(error))return;}catch(recoveryError){error=recoveryError;}
        const current = state.results.findLast(item => item.status === 'processing');
        if (current) change(current,{status:'unknown',message:'结果记录或页面状态未能确认，请手动核对'});
        await emit({status: stopping?'stopped':'needsReview', message: error.message});
      } finally { active = false; }
    }
    return {
      snapshot, busy: () => active,
      start(options) {
        if (active) throw Error('当前任务尚未结束');
        if (!Number.isInteger(options?.quantity) || options.quantity < 1 || options.quantity > 100000 || !Array.isArray(options.ids) || !options.ids.length || typeof options.fingerprint !== 'string') throw Error('请先读取并勾选商品，采集数量为 1～100000');
        options={...options,intervalSeconds:options.intervalSeconds??0};
        if(!Number.isInteger(options.intervalSeconds) || options.intervalSeconds<0 || options.intervalSeconds>3600)throw Error('采集间隔须为 0～3600 秒的整数');
        active = true; stopping = false;
        state = {...options.resumeState,status:'running',jobId:options.jobId,target:options.quantity,intervalSeconds:options.intervalSeconds,intervalMaxSeconds:options.intervalSeconds+3,intervalDelaySeconds:0,intervalRemainingSeconds:0,results:options.resumeState?.results || [],counts:options.resumeState?.counts || emptyCounts(),total:options.resumeState?.total || 0,page:0,message:'正在核对商品列表'};
        const task = run(options);
        return {state: snapshot(), task};
      },
      resumeVerification() { if(!active || !verificationWaiter)throw Error('当前没有等待验证的任务'); verificationWaiter(true);return snapshot(); },
      stop() { if (active) { stopping = true; verificationWaiter?.(false);state.message = '正在停止：等待当前商品结果后结束'; } return snapshot(); },
    };
  }
  if (typeof module === 'object' && module.exports) module.exports = {createRunner,indexHistory,productKey};
  else root.GeekbiCollectionRunner = {createRunner,indexHistory,productKey};
})(globalThis);
