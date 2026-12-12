(() => {
  'use strict';
  if (globalThis.__geekbiCollectionHelper) return;
  globalThis.__geekbiCollectionHelper = true;
  const scope = 'geekbi-collection-v1';
  const visible = el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const onScreen = el => {
    if (!visible(el)) return false;
    const rect=el.getBoundingClientRect();
    return rect.width>0 && rect.height>0 && rect.right>0 && rect.bottom>0 && rect.left<innerWidth && rect.top<innerHeight;
  };
  const text = el => String(el?.textContent || '').replace(/\s+/g, ' ').trim();
  const rpc = async (action, extra = {}) => {
    const reply = await chrome.runtime.sendMessage({scope, action, ...extra});
    if (!reply?.ok) throw Error(reply?.error || '扩展后台未响应');
    return reply.data;
  };
  const wait = ms => rpc('wait', {ms});
  const modalTools = globalThis.GeekbiModalTools;
  let settledModal = null;
  let clockUsers=0, clockToken='', clockWaiting='', clockReady, clockAcknowledge;
  async function retainPageClock() {
    if (clockUsers++ === 0) {
      clockToken=crypto.randomUUID();
      const acknowledged=new Promise(resolve => {clockAcknowledge=resolve;});
      clockReady=Promise.race([acknowledged,wait(1000).then(() => {throw Error('后台采集组件未连接，请刷新极鲸云页面后重新读取');})]);
      window.postMessage({source:'geekbi-standalone-animation-control',token:clockToken,active:true},location.origin);
    }
    let released=false;
    const release=() => {
      if (released) return; released=true;
      if (--clockUsers === 0) window.postMessage({source:'geekbi-standalone-animation-control',token:clockToken,active:false},location.origin);
    };
    try { await clockReady;return release; } catch(error) { release();throw error; }
  }
  window.addEventListener('message',event => {
    const data=event.data;
    if (event.source===window && event.origin===location.origin && data?.source==='geekbi-standalone-animation-ready' && data.active===true && clockUsers && data.token===clockToken) {clockAcknowledge?.();return;}
    if (event.source!==window || event.origin!==location.origin || data?.source!=='geekbi-standalone-animation-clock' || !clockUsers || data.token!==clockToken || typeof data.tick!=='string' || data.tick.length>32 || clockWaiting===clockToken) return;
    const token=clockToken; clockWaiting=token;
    void wait(100).then(() => {
      if (clockUsers && token===clockToken) window.postMessage({source:'geekbi-standalone-animation-tick',token,tick:data.tick},location.origin);
    }).catch(() => {}).finally(() => {if(clockWaiting===token)clockWaiting='';});
  });
  const modals = () => [...document.querySelectorAll('.arco-modal')].filter(visible);
  const collectionModal = () => modals().find(el => text(el.querySelector('.arco-modal-title')) === '一键上架');
  const captchaVisible=()=>[...document.querySelectorAll('#tCaptchaDyMainWrap, iframe[src*="captcha"], [class*="captcha-mask"]')].some(onScreen);
  const stalled=message=>Object.assign(Error(message),{recoverable:true});
  const otherPopup=()=>modals().some(el=>text(el.querySelector('.arco-modal-title'))!=='一键上架');
  async function popupGate(control, includeCollection=false) {
    let deadline=Date.now()+30000;
    while(otherPopup() || (includeCollection && collectionModal())) {
      if(control?.isStopping())return false;
      if(captchaVisible()) {if(!await verificationGate(control))return false;deadline=Date.now()+30000;}
      if(Date.now()>=deadline)throw stalled('弹窗阻塞超过 30 秒');
      await wait(500);
    }
    return true;
  }
  function blockers(allowedModal = '') {
    if (captchaVisible()) throw Error('出现安全验证，请手动完成验证后继续');
    const otherModal = modals().find(el => !['一键上架', allowedModal].includes(text(el.querySelector('.arco-modal-title'))));
    if (otherModal) throw Error('网站出现其他弹窗，请手动处理后重新读取');
    if (/\/login(?:\/|$)/.test(location.pathname)) throw Error('登录已失效，请先登录极鲸云');
  }
  function readListing() {
    blockers();
    const found = new Map();
    for (const card of document.querySelectorAll('.goods-card')) {
      if (!visible(card)) continue;
      const link = card.querySelector('a.goods-name[href]');
      if (!link) continue;
      const url = new URL(link.href, location.href), goodsId = url.searchParams.get('goodsId'), siteId = url.searchParams.get('siteId') || '';
      const buttons = [...card.querySelectorAll('.put-goods-action > button')].filter(el => text(el) === '一键上架');
      if (!/^\d+$/.test(goodsId || '') || !buttons.length) continue;
      if (buttons.length !== 1) throw Error('同一商品存在多个上架入口，请检查页面');
      const id = `${goodsId}:${siteId}`;
      if (found.has(id)) throw Error('当前页存在重复商品标识，请调整列表后重试');
      found.set(id, {id, goodsId, siteId, title: text(link), url: url.href});
    }
    const items = [...found.values()];
    if (!items.length) throw Error('当前页面没有可采集商品，请先在极鲸云完成筛选并等待列表加载');
    const pager = listingTools.pager();
    const page = Number(text(pager?.querySelector('.arco-pagination-item-active'))) || 1;
    const pageSize=listingTools.pageSize();
    const templateName = text([...document.querySelectorAll('button')].find(el => el.querySelector?.('.arco-icon-bookmark')));
    const fingerprint = JSON.stringify([location.href, page, pageSize, templateName, items.map(item => item.id)]);
    return {items, page, pageSize, fingerprint, url: location.href, title: document.title};
  }
  const verificationMessage=modal=> {
    const error=text(modal?.querySelector('.error-message, .error-text, .arco-alert-content')) || text(modal?.querySelector('.loading-text'));
    return /验证/.test(error) && !/登录|授权/.test(error);
  };
  async function verificationGate(control, force=false) {
    if(!force && !captchaVisible())return true;
    if(!control?.pauseForVerification) {blockers();return false;}
    let clearSince=null;
    const proceed=await control.pauseForVerification(()=>{
      if(captchaVisible() || verificationMessage(collectionModal())){clearSince=null;return false;}
      if(clearSince===null)clearSince=Date.now();
      return Date.now()-clearSince>=1000;
    });
    if(!proceed)return false;
    blockers();return true;
  }
  async function collect(item, beforeClick, control) {
    if(!await verificationGate(control))throw Error('已在验证期间停止，未点击采集');
    if(!await popupGate(control,true))throw Error('已停止，未点击采集');
    blockers();
    settledModal = null;
    if (collectionModal()) throw Error('请先关闭当前“一键上架”窗口，再重新开始');
    const listing = readListing();
    const entry = listing.items.find(row => row.id === item.id);
    if (!entry) throw Error('待采集商品已离开列表');
    const card = [...document.querySelectorAll('.goods-card')].find(el => {
      const link = el.querySelector('a.goods-name[href]');
      if (!link) return false;
      const url = new URL(link.href, location.href);
      return `${url.searchParams.get('goodsId')}:${url.searchParams.get('siteId') || ''}` === item.id;
    });
    const button = [...(card?.querySelectorAll('.put-goods-action > button') || [])].find(el => text(el) === '一键上架');
    if (!visible(button) || button.disabled) throw Error('一键上架按钮不可用');
    await beforeClick();
    if (!button.isConnected || readListing().fingerprint !== listing.fingerprint) throw Error('点击前列表发生变化，已停止');
    button.click();
    try {
      for (;;) {
      const outcome=await modalTools.until(() => {
        if(captchaVisible())return {verification:true};
        if(otherPopup())return false;
        blockers();
        if (location.href !== listing.url) return {status:'unknown',message:'采集期间页面地址变化，结果未确认'};
        const modal = collectionModal();
        if (!modal) return false;
        const status = text(modal.querySelector('.loading-text'));
        const open = modal.querySelector('.open-collect-box-btn');
        // Static step headings are not receipts. Capture the exact settled window.
        if (status === '采集完成' && visible(open) && !open.disabled) {
          settledModal=modal; return {status:'success',message:'采集完成'};
        }
        const error = text(modal.querySelector('.error-message, .error-text, .arco-alert-content')) || status;
        if (verificationMessage(modal)) return {verification:true};
        if (/登录|授权|限流|频繁|次数.*(?:上限|不足)/.test(error)) return {status:'unknown',message:error};
        if (/采集失败|采集出错|商品不存在|商品已下架/.test(error)) {
          settledModal=modal; return {status:'failed',message:error};
        }
        return false;
      }, {wait,timeout:30000,interval:350,error:'30 秒内未确认结果，准备刷新恢复；未重复点击'});
      if(!outcome.verification)return outcome;
      if(!await verificationGate(control,true))return {status:'unknown',message:'验证期间已停止，当前商品结果未确认'};
      if(!collectionModal()) {
        const unchanged=location.href===listing.url && readListing().fingerprint===listing.fingerprint;
        return {status:'unknown',continueSafe:unchanged,message:'验证处理后采集窗口已消失，当前商品已隔离，未重复提交'};
      }
      // Resume observes the same pending write; it never presses the collection button again.
      }
    } catch (error) { return {status:'unknown',message:error.message,recoverable:!!error.recoverable || /30 秒内未确认结果/.test(error.message)}; }
  }
  let recoveryOptions=null;
  const adapter = {
    wait,
    history: () => rpc('historyGet'),
    save: (id, row) => rpc('historyPut', {id, row}),
    changed: state => rpc('progress', {state}),
    recover: async (state,control) => {
      if(!recoveryOptions?.recoveryTemplateName)throw Error('30 秒未确认结果；请选用搜索模板后重新开始，以便刷新恢复');
      if(captchaVisible() || verificationMessage(collectionModal()))if(!await verificationGate(control,true))throw Error('验证期间已停止');
      if(control?.isStopping())throw Error('已停止刷新恢复');
      if(/\/login(?:\/|$)/.test(location.pathname))throw Error('登录已失效，请先登录极鲸云');
      await rpc('recover',{state,options:recoveryOptions,url:location.href});
    },
    inspect: async () => { if (collectionModal()) throw Error('请先关闭当前“一键上架”窗口'); return readListing(); },
    guard: async (fingerprint,control) => {
      if(!await verificationGate(control))return;
      if(!await popupGate(control,true))return;
      if (readListing().fingerprint !== fingerprint) throw Error('筛选、排序或商品列表已变化，请重新读取');
    },
    collect,
    closeResult: async control => {
      if(!await verificationGate(control))throw Error('验证期间已停止；成功回执已保留');
      if(!await popupGate(control))throw Error('已停止，成功回执已保留');
      const deadline=Date.now()+30000;
      try {await modalTools.closeModal({expected:settledModal,current:collectionModal,visible,wait,blockers,label:'采集窗口',
        canRetry:() => {
          const status=text(settledModal?.querySelector('.error-message, .error-text, .arco-alert-content')) || text(settledModal?.querySelector('.loading-text'));
          return status==='采集完成' || /采集失败|采集出错|商品不存在|商品已下架/.test(status);
        }});}catch(error){
          if(/验证|登录|授权|已变化/.test(error.message))throw error;
          while(Date.now()<deadline && !control?.isStopping()) {
            if(captchaVisible())if(!await verificationGate(control))throw Error('验证期间已停止');
            await wait(500);
          }
          throw stalled(error.message);
        }
      settledModal=null;
    },
    nextPage: async (previous,control) => {
      if(!await verificationGate(control))return null;
      const pager = listingTools.pager();
      const next = pager?.querySelector('.arco-pagination-item-next');
      if (!next || next.classList.contains('arco-pagination-item-disabled') || next.getAttribute('aria-disabled') === 'true') return null;
      next.click();
      let deadline = Date.now() + 30000;
      let stable = '', count = 0;
      while (Date.now() < deadline) {
        await wait(400);
        if(captchaVisible()) {if(!await verificationGate(control))return null;deadline=Date.now()+30000;}
        blockers();
        let listing;
        try { listing = readListing(); } catch { continue; }
        if (listing.pageSize!==100) throw Error('网站每页条数已变化，请重新读取后再开始');
        if (listing.page !== previous.page + 1 || listing.fingerprint === previous.fingerprint || listing.items.map(x => x.id).join('|') === previous.items.map(x => x.id).join('|')) continue;
        count = stable === listing.fingerprint ? count + 1 : 1; stable = listing.fingerprint;
        if (count >= 3) return listing;
      }
      throw stalled('翻页后 30 秒商品列表未稳定');
    },
  };
  const listingTools=globalThis.GeekbiListingTools.createTools({visible,text,wait,blockers,readListing});
  const runner = GeekbiCollectionRunner.createRunner(adapter);
  async function withReceipts(listing) {
    const history=GeekbiCollectionRunner.indexHistory(await rpc('historyGet'));
    return {...listing,items:listing.items.map(item=>{const status=history.get(GeekbiCollectionRunner.productKey(item.id))?.status;return {...item,alreadyCollected:status==='success',pendingReview:['processing','unknown'].includes(status)};})};
  }
  const templates = globalThis.GeekbiSearchTemplates?.createTools({visible,text,wait,blockers,readListing});
  let templateBusy = false, templateTask = null, templateAction = '', appliedTemplate = '', preparedMode = '', preparedFingerprint = '';
  function useTemplates(action, name) {
    if (runner.busy() || collectionModal()) throw Error('请先结束当前采集并关闭采集弹窗');
    if (templateTask) {
      if(action==='templates' && templateAction==='templates')return templateTask;
      throw Error('另一个控制台正在操作搜索模板，请稍候再读取');
    }
    if (!templates) throw Error('请重新加载新版采集扩展，再刷新极鲸云页面');
    templateBusy = true; templateAction=action;
    templateTask=(async()=>{
      let releaseClock;
      try {
        releaseClock=await retainPageClock();
        if (action === 'templates') return await templates.list();
        appliedTemplate = ''; preparedMode=''; preparedFingerprint='';
        await templates.apply(name);
        const result = {...await listingTools.ensureHundred(),templateName:name}; appliedTemplate = name; preparedMode='template'; preparedFingerprint=result.fingerprint;
        return {...await withReceipts(result),mode:'template',state:runner.snapshot()};
      } finally { releaseClock?.();templateBusy = false;templateTask=null;templateAction=''; }
    })();
    return templateTask;
  }
  async function launch(options) {
          if (templateBusy || !preparedMode || options?.mode!==preparedMode || options?.fingerprint!==preparedFingerprint) throw Error('请先读取当前状态，或应用搜索模板并读取商品');
          if(preparedMode==='template' && (!appliedTemplate || templates?.selected()!==appliedTemplate || options?.templateName!==appliedTemplate))throw Error('搜索模板已变化，请重新读取');
          const selected=new Set(options.ids);
          recoveryOptions={...options,recoveryTemplateName:options.recoveryTemplateName || options.templateName || '',excludeIds:options.resumeState?options.excludeIds || []:readListing().items.filter(row=>!selected.has(row.id)).map(row=>row.id)};
          const releaseClock=await retainPageClock();
          try {
            const {state, task} = runner.start(options);
            void task.catch(error => console.error('采集状态上报失败', error.message)).finally(releaseClock);
            return state;
          } catch(error) { releaseClock();throw error; }
  }
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message?.scope !== scope) return;
    (async () => {
      switch (message.action) {
        case 'templates': return useTemplates('templates');
        case 'applyTemplate': return useTemplates('applyTemplate',message.templateName);
        case 'inspect': {
          if(runner.busy() || templateBusy || collectionModal())throw Error('请先等待当前采集或模板操作结束并关闭采集窗口');
          templateBusy=true;preparedMode='';preparedFingerprint='';
          let releaseClock;
          try {
            releaseClock=await retainPageClock();
            const result=await withReceipts(await listingTools.ensureHundred());
            preparedMode='current';preparedFingerprint=result.fingerprint;
            return {...result,mode:'current',state:runner.snapshot()};
          } finally {releaseClock?.();templateBusy=false;}
        }
        case 'status': return runner.snapshot();
        case 'resumeVerification': {blockers();return runner.resumeVerification();}
        case 'start': return launch(message.options);
        case 'stop': return runner.stop();
        default: throw Error('不支持的采集操作');
      }
    })().then(data => respond({ok: true, data}), error => respond({ok: false, error: error.message}));
    return true;
  });
  void (async()=>{
    let plan;
    try {
      plan=await rpc('sourceReady');if(!plan)return;
      const release=await retainPageClock();
      try {
        await modalTools.until(()=>[...document.querySelectorAll('button')].some(el=>el.querySelector?.('.arco-icon-bookmark')),{wait,timeout:30000,error:'刷新后搜索模板入口未就绪'});
        let listing=await useTemplates('applyTemplate',plan.options.recoveryTemplateName);
        while(listing.page<plan.page) {
          const next=await adapter.nextPage(listing);if(!next)throw Error('无法恢复原来的页码，未扩大商品范围');listing=next;
        }
        if(listing.page!==plan.page)throw Error('恢复页码不一致');
        const excluded=new Set(plan.options.excludeIds || []);
        preparedFingerprint=listing.fingerprint;
        await launch({...plan.options,resumeState:plan.state,mode:'template',templateName:plan.options.recoveryTemplateName,fingerprint:listing.fingerprint,ids:listing.items.filter(row=>!excluded.has(row.id)).map(row=>row.id)});
      }finally{release();}
    }catch(error){if(plan)await rpc('resumeFailed',{jobId:plan.options.jobId,error:error.message}).catch(()=>{});}
  })();
  if (location.hash === '#temu-collection-console') void rpc('openConsole').catch(() => {});
})();
