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
      async save(name) {
        name=String(name || '').trim();
        if(!name || name.length>40)throw Error('模板名称须为 1～40 个字符');
        if((await scan()).some(row=>row.name===name)){await close();throw Error('极鲸云已有同名模板，请换一个名称');}
        const root=modal(), trigger=[...root.querySelectorAll('button')].find(el=>visible(el)&&text(el)==='保存当前筛选条件为模板');
        if(!trigger)throw Error('找不到网站模板保存入口');
        trigger.click();
        const saveModal=()=>[...document.querySelectorAll('.arco-modal')].find(el=>visible(el)&&text(el.querySelector('.arco-modal-title'))==='保存为搜索模板');
        let deadline=Date.now()+10000;
        while(!saveModal()&&Date.now()<deadline)await wait(150);
        const dialog=saveModal(), input=dialog?.querySelector('input[placeholder="请输入模板名称"]');
        if(!input)throw Error('网站模板命名窗口未打开');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,name);
        input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));
        await wait(150);
        const submit=[...dialog.querySelectorAll('button')].find(el=>visible(el)&&text(el)==='确定');
        if(!submit||submit.disabled)throw Error('网站模板保存按钮不可用');
        submit.click(); // One submission only: uncertain results are never retried.
        deadline=Date.now()+20000;
        while(Date.now()<deadline){
          await wait(250);blockers(['搜索模板设置','保存为搜索模板']);
          if(!saveModal()){
            const saved=await scan();await close();
            if(saved.filter(row=>row.name===name).length===1)return saved;
            break;
          }
        }
        throw Error('网站模板保存结果未确认，请在极鲸云核对；未重复提交');
      },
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

/* Query controls use rendered website fields/options, never private API state. */
(() => {
  'use strict';
  const ranges={price:'价格（美元）',sold:'总销量',daySold:'日销量',weekSold:'周销量',monthSold:'月销量',goodsScore:'评分',reviewNum:'评论数'};
  const choices={match:'匹配模式',catIds:'品类',siteId:'站点',hostingMode:'店铺类型',productTag:'商品标签',productMode:'商品模式'};
  const dates={onSaleTime:'上架时间',mallOpenTime:'开店时间'};
  function validate(fields, values) {
    const result={};
    for(const field of fields){
      let value=values[field.id];
      if(field.type==='range'||field.type==='date'){
        if(!Array.isArray(value)||value.length!==2)throw Error(field.label+'范围无效');
        value=value.map(x=>String(x??'').trim());
        if(field.type==='range'){
          if(value.some(x=>x!==''&&(!/^\d+(?:\.\d+)?$/.test(x)||!Number.isFinite(Number(x)))))throw Error(field.label+'须为非负数字');
          if(['sold','daySold','weekSold','monthSold','reviewNum'].includes(field.id)&&value.some(x=>x!==''&&!Number.isInteger(Number(x))))throw Error(field.label+'须为整数');
          if(field.id==='goodsScore'&&value.some(x=>Number(x)>5))throw Error('评分须在 0～5 之间');
        }else{
          if(value.some(x=>x&&!/^\d{4}-\d{2}-\d{2}$/.test(x)))throw Error(field.label+'日期格式无效');
          if(value.some(x=>x&&(!Number.isFinite(Date.parse(x))||new Date(x).toISOString().slice(0,10)!==x)))throw Error(field.label+'日期不存在');
          if(Boolean(value[0])!==Boolean(value[1]))throw Error(field.label+'请填写完整日期范围');
        }
        if(value[0]&&value[1]&&(field.type==='range'?Number(value[0])>Number(value[1]):value[0]>value[1]))throw Error(field.label+'下限不能大于上限');
      }else if(field.type==='choice'){
        const list=field.multiple?value:[value];
        if(!Array.isArray(list)||list.some(x=>typeof x!=='string'||(x&&!field.options.includes(x))))throw Error(field.label+'选项已变化，请重新读取网站条件');
        value=field.multiple?[...new Set(list)]:String(value||'');
      }else{value=String(value??'');if(value.length>10000)throw Error(field.label+'内容过长');}
      result[field.id]=value;
    }
    return result;
  }
  function createTools({visible,text,wait,blockers,readListing}) {
    const header=()=>[...document.querySelectorAll('.arco-card-header-title')].find(el=>visible(el)&&text(el)==='商品查询');
    const root=id=>document.querySelector(id==='match'?'#keyword .arco-select':'#'+id);
    const inputs=id=>[...root(id).querySelectorAll('input')];
    const multiple=id=>['catIds','productTag'].includes(id);
    function ensure(){blockers();if(!header()||!root('price')||!root('keyword'))throw Error('当前页面不支持商品查询，请打开极鲸云商品列表');}
    const selected=id=>multiple(id)?[...root(id).querySelectorAll('.arco-select-view-tag')].map(el=>text(el.querySelector('.arco-tag-content')||el)):text(root(id).querySelector('.arco-select-view-value'));
    const popups=()=>[...document.querySelectorAll('.arco-trigger-popup-wrapper')].filter(visible);
    async function dismiss(){
      const target=header();
      // Arco closes on outside mousedown; HTMLElement.click() alone leaves old menus open.
      target.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));
      target.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));target.click();
      const deadline=Date.now()+3000;
      while(popups().some(el=>el.querySelector('.arco-tree-node,.arco-select-option'))&&Date.now()<deadline)await wait(100);
      if(popups().some(el=>el.querySelector('.arco-tree-node,.arco-select-option')))throw Error('网站下拉菜单未关闭，请在网站空白处点击后重新读取');
    }
    async function open(id){
      ensure();await dismiss();
      const control=root(id).matches('.arco-select')?root(id):root(id).querySelector('.arco-select-view');
      if(!control)throw Error(choices[id]+'控件不可用');
      control.click();
      const deadline=Date.now()+8000;
      while(Date.now()<deadline){
        await wait(100);blockers();
        const popup=popups().find(el=>el.querySelector(id==='catIds'?'.arco-tree-node':'.arco-select-option'));
        if(popup)return popup;
      }
      throw Error(choices[id]+'选项未加载');
    }
    const optionNodes=(id,popup)=>[...popup.querySelectorAll(id==='catIds'?'.arco-tree-node':'.arco-select-option')].filter(visible);
    const optionLabel=(id,node)=>text(id==='catIds'?node.querySelector('.arco-tree-node-title-text'):node.querySelector('.arco-select-option-content,.arco-checkbox-label')||node);
    async function read(){
      ensure();const fields=[{id:'keyword',label:'关键词 / 商品 ID',type:'text',value:inputs('keyword')[0].value},{id:'exclude',label:'排除关键词',type:'text',value:inputs('keyword')[1].value}];
      try{
        for(const [id,label]of Object.entries(choices)){
          const value=selected(id),popup=await open(id),options=optionNodes(id,popup).map(el=>optionLabel(id,el));
          if(multiple(id))options.push(...value);else if(value)options.push(value);
          fields.push({id,label,type:'choice',multiple:multiple(id),options:[...new Set(options)],value});await dismiss();
        }
        for(const [id,label]of Object.entries({...ranges,...dates}))fields.push({id,label,type:dates[id]?'date':'range',value:inputs(id).slice(0,2).map(el=>el.value)});
        return {fields};
      }finally{await dismiss();}
    }
    async function setInput(input,value,commit=false){
      input.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);
      input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));
      if(commit)input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true}));
      input.blur();await wait(80);
    }
    async function setChoice(id,value){
      if(!multiple(id)&&!value)value=id==='siteId'?'全部':id==='match'?'模糊匹配':'不限';
      const desired=multiple(id)?value:[value],current=multiple(id)?selected(id):[selected(id)];
      if(JSON.stringify([...desired].sort())===JSON.stringify([...current].sort()))return;
      if(multiple(id)){
        for(const old of current.filter(x=>!desired.includes(x))){
          const tag=[...root(id).querySelectorAll('.arco-select-view-tag')].find(el=>text(el.querySelector('.arco-tag-content')||el)===old);
          const close=tag?.querySelector('.arco-tag-close-btn');if(!close)throw Error(choices[id]+'无法移除 '+old);close.click();await wait(100);
        }
      }else if(!value){
        const clear=root(id).querySelector('.arco-select-view-clear-btn');
        if(clear){clear.click();await wait(100);return;}
      }
      for(const desiredValue of desired.filter(x=>x&&!current.includes(x))){
        const popup=await open(id),matches=optionNodes(id,popup).filter(el=>optionLabel(id,el)===desiredValue);
        if(matches.length!==1)throw Error(choices[id]+'选项不可用：'+desiredValue+'，请在网站调整后重新读取');
        const target=id==='catIds'?matches[0].querySelector('.arco-tree-node-title'):matches[0];target.click();await wait(150);await dismiss();
      }
      const actual=multiple(id)?selected(id):[selected(id)];
      if(JSON.stringify([...desired].sort())!==JSON.stringify([...actual].sort()))throw Error(choices[id]+'未能确认选中，请检查网站');
    }
    async function apply(values){
      ensure();const schema=await read(),clean=validate(schema.fields,values);
      try{
        // Validate every field before the first mutation.
        await setInput(inputs('keyword')[0],clean.keyword);await setInput(inputs('keyword')[1],clean.exclude);
        for(const id of Object.keys(choices))await setChoice(id,clean[id]);
        for(const id of Object.keys({...ranges,...dates})){
          const pair=inputs(id).slice(0,2);
          if(dates[id]&&!clean[id][0]){const clear=root(id).querySelector('.arco-picker-clear-icon');if(clear)clear.click();}
          else for(let i=0;i<2;i++)await setInput(pair[i],clean[id][i],!!dates[id]);
        }
        await dismiss();
        for(const id of Object.keys({...ranges,...dates}))if(inputs(id).slice(0,2).some((el,i)=>dates[id]?el.value!==clean[id][i]:(el.value===''||clean[id][i]==='')?el.value!==clean[id][i]:Number(el.value)!==Number(clean[id][i])))throw Error((ranges[id]||dates[id])+'未生效，请检查网站后重试');
        const search=[...document.querySelectorAll('button')].find(el=>visible(el)&&text(el)==='搜索');
        if(!search||search.disabled)throw Error('网站搜索按钮不可用');search.click();
        const deadline=Date.now()+30000;let previous='',stable=0;
        while(Date.now()<deadline){
          await wait(400);blockers();if([...document.querySelectorAll('.arco-spin-loading')].some(visible)){stable=0;continue;}
          let listing;try{listing=readListing();}catch(error){if(text(document.querySelector('.goods-wrap')).includes('暂无数据'))return {items:[],page:1,fingerprint:'',empty:true};continue;}
          stable=listing.fingerprint===previous?stable+1:1;previous=listing.fingerprint;
          if(stable>=4)return listing;
        }
        throw Error('搜索后未能确认商品列表，请检查网站；未启动采集');
      }finally{await dismiss();}
    }
    return {read,apply};
  }
  globalThis.GeekbiQueryControls={createTools,validate};
})();
