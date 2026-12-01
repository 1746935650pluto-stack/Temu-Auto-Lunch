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
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const rpc = async (action, extra = {}) => {
    const reply = await chrome.runtime.sendMessage({scope, action, ...extra});
    if (!reply?.ok) throw Error(reply?.error || '扩展后台未响应');
    return reply.data;
  };
  const modals = () => [...document.querySelectorAll('.arco-modal')].filter(visible);
  const collectionModal = () => modals().find(el => text(el.querySelector('.arco-modal-title')) === '一键上架');
  function blockers(allowedModal = '') {
    const captcha = [...document.querySelectorAll('#tCaptchaDyMainWrap, iframe[src*="captcha"], [class*="captcha-mask"]')].find(onScreen);
    if (captcha) throw Error('出现安全验证，请手动完成验证后重新读取');
    const otherModal = modals().find(el => !['一键上架', ...(Array.isArray(allowedModal)?allowedModal:[allowedModal])].includes(text(el.querySelector('.arco-modal-title'))));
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
    const pager = [...document.querySelectorAll('.arco-pagination')].find(visible);
    const page = Number(text(pager?.querySelector('.arco-pagination-item-active'))) || 1;
    const templateName = text([...document.querySelectorAll('button')].find(el => el.querySelector?.('.arco-icon-bookmark')));
    const queryState=[...document.querySelectorAll('form.arco-form input')].map(el=>el.value);
    const fingerprint = JSON.stringify([location.href, page, templateName, items.map(item => item.id),queryState]);
    return {items, page, fingerprint, url: location.href, title: document.title};
  }
  async function collect(item, beforeClick) {
    blockers();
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
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      await wait(350);
      blockers();
      if (location.href !== listing.url) return {status: 'unknown', message: '采集期间页面地址变化，结果未确认'};
      const modal = collectionModal();
      if (!modal) continue;
      const status = text(modal.querySelector('.loading-text'));
      const open = modal.querySelector('.open-collect-box-btn');
      // The step heading always contains “采集完成”; it is not a receipt.
      if (status === '采集完成' && visible(open) && !open.disabled) return {status: 'success', message: '采集完成'};
      const error = text(modal.querySelector('.error-message, .error-text, .arco-alert-content')) || status;
      if (/登录|授权|验证|限流|频繁|次数.*(?:上限|不足)/.test(error)) return {status: 'unknown', message: error};
      if (/采集失败|采集出错|商品不存在|商品已下架/.test(error)) return {status: 'failed', message: error};
    }
    return {status: 'unknown', message: '90 秒内未确认结果，请核对采集箱；未重复点击'};
  }
  const adapter = {
    history: () => rpc('historyGet'),
    save: (id, row) => rpc('historyPut', {id, row}),
    changed: state => rpc('progress', {state}),
    inspect: async () => { if (collectionModal()) throw Error('请先关闭当前“一键上架”窗口'); return readListing(); },
    guard: async fingerprint => {
      if (readListing().fingerprint !== fingerprint) throw Error('筛选、排序或商品列表已变化，请重新读取');
    },
    collect,
    closeResult: async () => {
      const modal = collectionModal(), close = modal?.querySelector('.arco-modal-close-btn');
      if (!visible(close)) throw Error('无法确认采集窗口已关闭，请手动检查');
      close.click();
      const deadline = Date.now() + 5000;
      while (collectionModal() && Date.now() < deadline) await wait(150);
      if (collectionModal()) throw Error('采集窗口未关闭，已停止后续商品');
      await wait(500);
    },
    nextPage: async previous => {
      const pager = [...document.querySelectorAll('.arco-pagination')].find(visible);
      const next = pager?.querySelector('.arco-pagination-item-next');
      if (!next || next.classList.contains('arco-pagination-item-disabled') || next.getAttribute('aria-disabled') === 'true') return null;
      next.click();
      const deadline = Date.now() + 30000;
      let stable = '', count = 0;
      while (Date.now() < deadline) {
        await wait(400); blockers();
        let listing;
        try { listing = readListing(); } catch { continue; }
        if (listing.page !== previous.page + 1 || listing.fingerprint === previous.fingerprint || listing.items.map(x => x.id).join('|') === previous.items.map(x => x.id).join('|')) continue;
        count = stable === listing.fingerprint ? count + 1 : 1; stable = listing.fingerprint;
        if (count >= 3) return listing;
      }
      throw Error('翻页后商品列表未稳定，已停止');
    },
  };
  const runner = GeekbiCollectionRunner.createRunner(adapter);
  async function withReceipts(listing) {
    const history=GeekbiCollectionRunner.indexHistory(await rpc('historyGet'));
    return {...listing,items:listing.items.map(item=>({...item,alreadyCollected:history.get(GeekbiCollectionRunner.productKey(item.id))?.status==='success'}))};
  }
  const templates = globalThis.GeekbiSearchTemplates?.createTools({visible,text,wait,blockers,readListing});
  const queryTools = globalThis.GeekbiQueryControls?.createTools({visible,text,wait,blockers,readListing});
  let templateBusy = false, templateTask = null, templateAction = '', appliedTemplate = '', preparedMode = '', preparedFingerprint = '';
  function useTemplates(action, name, values) {
    if (runner.busy() || collectionModal()) throw Error('请先结束当前采集并关闭采集弹窗');
    if (templateTask) {
      if(action==='templates' && templateAction==='templates')return templateTask;
      throw Error('另一个控制台正在操作搜索模板，请稍候再读取');
    }
    if (!templates) throw Error('请重新加载新版采集扩展，再刷新极鲸云页面');
    templateBusy = true; templateAction=action;
    templateTask=(async()=>{
      try {
        if (action === 'templates') return await templates.list();
        if (action === 'queryRead') return await queryTools.read();
        appliedTemplate = ''; preparedMode=''; preparedFingerprint='';
        if(action==='queryApply'||action==='saveTemplate'){
          const result=await queryTools.apply(values);
          if(action==='saveTemplate')return {templates:await templates.save(name)};
          preparedMode='query';preparedFingerprint=result.fingerprint;
          return {...await withReceipts(result),mode:'query',state:runner.snapshot()};
        }
        const result = await templates.apply(name); appliedTemplate = name; preparedMode='template'; preparedFingerprint=result.fingerprint;
        return {...await withReceipts(result),mode:'template',state:runner.snapshot()};
      } finally { templateBusy = false;templateTask=null;templateAction=''; }
    })();
    return templateTask;
  }
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message?.scope !== scope) return;
    (async () => {
      switch (message.action) {
        case 'templates': return useTemplates('templates');
        case 'applyTemplate': return useTemplates('applyTemplate',message.templateName);
        case 'queryRead': return useTemplates('queryRead');
        case 'queryApply': return useTemplates('queryApply','',message.values);
        case 'saveTemplate': return useTemplates('saveTemplate',message.templateName,message.values);
        case 'inspect': {
          if(runner.busy() || templateBusy)throw Error('请先等待当前采集或模板操作结束');
          const result=await withReceipts(await adapter.inspect());
          preparedMode='current';preparedFingerprint=result.fingerprint;
          return {...result,mode:'current',state:runner.snapshot()};
        }
        case 'status': return runner.snapshot();
        case 'start': {
          if (templateBusy || !preparedMode || message.options?.mode!==preparedMode || message.options?.fingerprint!==preparedFingerprint) throw Error('请先读取当前状态，或应用搜索模板并读取商品');
          if(preparedMode==='template' && (!appliedTemplate || templates?.selected()!==appliedTemplate || message.options?.templateName!==appliedTemplate))throw Error('搜索模板已变化，请重新读取');
          const {state, task} = runner.start(message.options); void task.catch(error => console.error('采集状态上报失败', error.message)); return state;
        }
        case 'stop': return runner.stop();
        default: throw Error('不支持的采集操作');
      }
    })().then(data => respond({ok: true, data}), error => respond({ok: false, error: error.message}));
    return true;
  });
  if (location.hash === '#temu-collection-console') void rpc('openConsole').catch(() => {});
})();
