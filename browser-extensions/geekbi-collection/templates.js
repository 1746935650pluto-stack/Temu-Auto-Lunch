/* Reads and applies the site's saved search templates through its own UI. */
(() => {
  'use strict';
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
      const root = modal(); if (!root) return;
      const control = root.querySelector('.arco-modal-close-btn');
      if (!visible(control)) throw Error('无法关闭模板窗口，请手动关闭');
      control.click();
      const deadline=Date.now()+5000;
      while (modal() && Date.now()<deadline) await wait(150);
      if (modal()) throw Error('模板窗口未关闭');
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
