/* Reads and applies the site's saved search templates through its own UI. */
(() => {
  'use strict';
  // DOM changes wake the check immediately; the bounded background clock is a fallback.
  async function until(check, {wait, timeout=30000, interval=250, root=document.documentElement, error='网站状态未能确认'}) {
    const deadline = Date.now() + timeout;
    let observer, wake, clock;
    try {
      if (typeof MutationObserver === 'function' && root) {
        observer = new MutationObserver(() => wake?.());
        observer.observe(root, {subtree:true,childList:true,attributes:true,characterData:true});
      }
      for (;;) {
        const result = check();
        if (result) return result;
        if (Date.now() >= deadline) throw Error(error);
        let signal;
        const changed = new Promise(resolve => { signal=resolve; wake=resolve; });
        if (!clock) clock=wait(interval).then(() => {clock=null;});
        try { await Promise.race([clock, changed]); }
        finally { if (wake === signal) wake=null; }
      }
    } finally { wake=null; observer?.disconnect(); }
  }
  async function closeModal({expected, current, visible, wait, blockers, allowed='', canRetry=()=>true, label}) {
    blockers(allowed);
    if (!current()) return; // The website/user already closed the settled result.
    if (!expected || current() !== expected) throw Error(label+'已变化，请手动检查；未关闭其他窗口');
    let attempts=0, nextAttempt=0;
    await until(() => {
      blockers(allowed);
      const root=current();
      if (!root) return true;
      if (root !== expected) throw Error(label+'已变化，请手动检查；未关闭其他窗口');
      if (attempts < 3 && Date.now() >= nextAttempt && canRetry()) {
        const control=root.querySelector('.arco-modal-close-btn');
        if (!visible(control) || control.disabled) throw Error('找不到'+label+'关闭按钮，请手动检查');
        // Retry only the close control, never the product's collection button.
        attempts++; nextAttempt=Date.now()+3000; control.click();
      }
      return !current();
    }, {wait, timeout:30000, error:label+'未关闭，已保留采集记录并停止后续商品'});
  }
  globalThis.GeekbiModalTools = {until, closeModal};
  function createListingTools({visible,text,wait,blockers,readListing}) {
    const pager=() => {
      const matches=[...document.querySelectorAll('.arco-table-pagination .arco-pagination')].filter(visible);
      if (matches.length!==1) throw Error('无法唯一确认商品分页控件，请等待列表加载后重试');
      return matches[0];
    };
    const sizeControl=() => pager().querySelector('.arco-pagination-options .arco-select');
    const pageSize=() => Number(text(sizeControl()?.querySelector('.arco-select-view-value')).match(/^(\d+)\s*条\s*\/\s*页$/)?.[1]) || 0;
    const disabled=el => !el || el.classList.contains('arco-pagination-item-disabled') || el.getAttribute('aria-disabled')==='true';
    const menus=() => [...document.querySelectorAll('.arco-select-dropdown')].filter(visible);
    return {pager,pageSize,async ensureHundred() {
      blockers();
      const changed=pageSize()!==100;
      let before;
      try {before=readListing();} catch { /* A loading list is checked below. */ }
      const beforeSingle=disabled(pager().querySelector('.arco-pagination-item-previous')) && disabled(pager().querySelector('.arco-pagination-item-next'));
      if (changed) {
        if (menus().length) {
          document.body.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));
          await until(()=>!menus().length,{wait,timeout:5000,error:'请先关闭网站其他下拉菜单，再重新读取'});
        }
        const control=sizeControl();
        if (!visible(control) || control.getAttribute('aria-disabled')==='true') throw Error('每页条数控件不可用');
        control.click();
        const option=await until(()=>{
          blockers();
          const open=menus(); if (open.length>1) throw Error('存在多个下拉菜单，未修改每页条数');
          const options=[...(open[0]?.querySelectorAll('.arco-select-option') || [])].filter(el=>visible(el) && /^100\s*条\s*\/\s*页$/.test(text(el)));
          if (options.length>1) throw Error('每页 100 条选项不唯一');
          if (options[0]?.classList.contains('arco-select-option-disabled') || options[0]?.getAttribute('aria-disabled')==='true') throw Error('每页 100 条选项不可用');
          return options[0];
        },{wait,timeout:5000,error:'找不到每页 100 条选项，未开始采集'});
        option.click();
      }
      const earliest=Date.now()+(changed?1000:0);
      let fingerprint='',stable=0,lastCheck=-Infinity;
      return until(()=>{
        blockers();
        if (pageSize()!==100 || menus().length || [...document.querySelectorAll('.arco-spin-loading')].some(visible)) {stable=0;return false;}
        let listing;try{listing=readListing();}catch{stable=0;return false;}
        // Changing 20/50 to 100 may update the label before the response arrives.
        const unchanged=before && listing.items.map(x=>x.id).join('|')===before.items.map(x=>x.id).join('|');
        if (Date.now()<earliest || (changed && unchanged && !beforeSingle)) {stable=0;return false;}
        if (Date.now()-lastCheck<400) return false;
        lastCheck=Date.now();
        stable=fingerprint===listing.fingerprint?stable+1:1;fingerprint=listing.fingerprint;
        return stable>=3?listing:false;
      },{wait,interval:400,timeout:30000,error:'每页 100 条设置或商品列表未稳定，未开始采集'});
    }};
  }
  globalThis.GeekbiListingTools={createTools:createListingTools};
  function createTools({visible, text, wait, blockers, readListing}) {
    const modal = () => [...document.querySelectorAll('.arco-modal')].find(el => visible(el) && text(el.querySelector('.arco-modal-title')) === '搜索模板设置');
    const button = () => [...document.querySelectorAll('button')].find(el => visible(el) && el.querySelector('.arco-icon-bookmark'));
    const rows = root => [...root.querySelectorAll('tbody tr')].filter(el => visible(el) && el.querySelector('.template-name'));
    const pageOf = root => Number(text(root.querySelector('.arco-pagination-item-active'))) || 1;
    async function currentPage() {
      const deadline = Date.now() + 15000, started = Date.now();
      let previous = '', count = 0;
      while (Date.now() < deadline) {
        blockers('搜索模板设置');
        const root = modal();
        if (!root) throw Error('搜索模板设置窗口已关闭，请重新读取模板');
        const entries = rows(root), fingerprint = JSON.stringify(entries.map(el => text(el.querySelector('.template-name'))));
        const loading = [...root.querySelectorAll('.arco-spin-loading')].some(visible);
        if (!loading && (entries.length || (text(root).includes('暂无搜索模板') && Date.now() - started > 3000))) {
          count = previous === fingerprint ? count + 1 : 1; previous = fingerprint;
          if (count >= 3) return {root, entries, page:pageOf(root)};
        }
        await wait(250);
      }
      throw Error('搜索模板列表未能稳定加载，请检查网站');
    }
    async function move(direction, current) {
      const control = current.root.querySelector('.arco-pagination-item-' + direction);
      if (!control || control.classList.contains('arco-pagination-item-disabled') || control.getAttribute('aria-disabled') === 'true') return null;
      control.click();
      const expected = current.page + (direction === 'next' ? 1 : -1), deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        await wait(250); blockers('搜索模板设置');
        if (modal() && pageOf(modal()) === expected) return currentPage();
      }
      throw Error('模板翻页未完成，请检查网站');
    }
    async function open() {
      blockers('搜索模板设置');
      if (!modal()) {
        const readyDeadline=Date.now()+10000;
        let trigger=button();
        while(!trigger && Date.now()<readyDeadline){await wait(200);blockers('搜索模板设置');trigger=button();}
        if (!trigger) throw Error('找不到极鲸云搜索模板入口');
        trigger.click();
        const deadline = Date.now() + 10000; let settingsClicked = false;
        while (!modal() && Date.now() < deadline) {
          await wait(200);
          if (!settingsClicked) {
            const settings = [...document.querySelectorAll('button,[role="menuitem"]')].find(el => visible(el) && text(el) === '搜索模板设置');
            if (settings) { settings.click(); settingsClicked = true; }
          }
        }
      }
      let current = await currentPage();
      for (let n = 0; current.page > 1 && n < 100; n++) {
        const previous = await move('previous', current);
        if (!previous) throw Error('无法回到模板首页');
        current = previous;
      }
      return current;
    }
    async function scan() {
      let current = await open(); const templates = [], names = new Set();
      for (let n = 0; n < 100; n++) {
        for (const row of current.entries) {
          const name = text(row.querySelector('.template-name'));
          if (names.has(name)) throw Error('存在重名搜索模板，请先在极鲸云修改名称');
          names.add(name);
          templates.push({name, page:current.page, common:row.querySelector('[role="switch"]')?.getAttribute('aria-checked') === 'true'});
        }
        const next = await move('next', current);
        if (!next) return templates;
        current = next;
      }
      throw Error('模板页数过多，请在网站整理模板后重试');
    }
    async function close() {
      const root = modal();
      await closeModal({expected:root,current:modal,visible,wait,blockers,allowed:'搜索模板设置',label:'模板窗口'});
    }
    return {
      selected: () => text(button()),
      async list() { try { return await scan(); } finally { await close(); } },
      async apply(name) {
        if (typeof name !== 'string' || !name.trim()) throw Error('请选择搜索模板');
        const templates = await scan(), match = templates.filter(row => row.name === name);
        if (match.length !== 1) { await close(); throw Error('所选搜索模板已不存在，请重新读取模板'); }
        let current = await open();
        while (current.page < match[0].page) {
          current = await move('next',current);
          if (!current) throw Error('模板位置已变化，请重新读取');
        }
        const matches = current.entries.filter(row => text(row.querySelector('.template-name')) === name);
        if (matches.length !== 1) throw Error('模板名称或位置已变化，请重新读取');
        const apply = [...matches[0].querySelectorAll('button')].find(el => visible(el) && text(el) === '应用');
        if (!apply || apply.disabled) throw Error('模板应用按钮不可用');
        apply.click();
        const deadline = Date.now() + 30000; let fingerprint = '', stable = 0;
        while (Date.now() < deadline) {
          await wait(350); blockers('搜索模板设置');
          // The website closes this dialog after applying and updates the bookmark label.
          if (modal() || text(button()) !== name) continue;
          const loading = [...document.querySelectorAll('.arco-spin-loading')].some(visible);
          if (loading) { stable=0; continue; }
          let listing; try { listing = readListing(); } catch { continue; }
          stable = fingerprint === listing.fingerprint ? stable + 1 : 1; fingerprint = listing.fingerprint;
          if (stable >= 3) return {...listing, templateName:name};
        }
        throw Error('模板应用后未能确认商品列表，请检查网站并重新读取');
      },
    };
  }
  globalThis.GeekbiSearchTemplates = {createTools};
})();
