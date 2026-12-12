(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const metrics = ['collected', 'tasks', 'saved', 'submitted', 'editFailed', 'publishFailed', 'needsInput', 'orders', 'packages', 'quantity'];
  const headings = ['日期', '妙手账号', '采集入池', '新建任务', '保存成功', '发布已提交', '编辑异常', '发布异常', '待选择', '订单数', '包裹数', '已知件数'];
  const presets = [['statisticsToday', 0, 0], ['statisticsYesterday', -1, -1], ['statisticsWeek', -6, 0], ['statisticsMonth', -29, 0]];
  const orderMetrics = new Set(['orders', 'packages', 'quantity']);
  const dayMs = 86400000;
  let revision = 0, current = null, requestController = null, viewMode = 'bar';
  let historyStart = '', historicalRows = new Map(), historicalOffset = 0;
  // Chart-only visibility: new accounts are included unless explicitly hidden.
  const hiddenChartAccounts = new Set();
  let pageActive = false;
  let autoPollTimer = null, autoPollController = null, autoRevision = 0;
  const autoCompletions = new Map();
  const metricLabels = {...Object.fromEntries(metrics.map((key, index) => [key, headings[index + 2]])), failed: '编辑／发布异常'};
  const colors = ['#2f6fed','#0c987f','#e69520','#8954ce','#d64c75','#1795b3','#98713e','#506ab0','#6d9c32','#bf6339', '#6c5bba','#d87926','#248963','#a94378','#377fb1','#8b8932','#aa5844','#525cc2','#227b82','#a168ba'];

  const dateStamp = value => Date.parse(value + 'T00:00:00Z');
  function shiftDay(value, days) {
    const date = new Date(dateStamp(value) + days * dayMs);
    const result = Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : '';
    return /^\d{4}-\d{2}-\d{2}$/.test(result) && !result.startsWith('0000-') ? result : '';
  }
  const range = (start, end) => start === end ? start : `${start} 至 ${end}`;
  const format = value => value == null ? '—' : value.toLocaleString('zh-CN');
  function metricValue(row, metric) {
    if (metric === 'failed') return metricValue(row, 'editFailed') + metricValue(row, 'publishFailed');
    const value = Number(row?.[metric]);
    return Number.isFinite(value) ? Math.max(0, value) : 0;
  }
  function historicalRow(date, accountId) {
    return historicalRows.get(`${shiftDay(date, historicalOffset)}:${accountId}`);
  }
  function coveredValue(row, metric, lastDay) {
    if (!row) return null;
    const value = metricValue(row, metric);
    const coverage = current.comparison?.orderCoverage?.[row.accountId];
    if (!value && orderMetrics.has(metric) && coverage) {
      if (!coverage.firstOrderDate || !coverage.lastSyncDate || row.date < coverage.firstOrderDate || row.date > coverage.lastSyncDate) return null;
      if (coverage.waitingForToday && row.date === lastDay) return null;
    }
    return value;
  }
  const historyValue = (row, metric) => coveredValue(row, metric, current.comparison.end);
  function difference(currentValue, older) {
    if (currentValue == null || older == null) return '';
    const delta = currentValue - older;
    const sign = delta > 0 ? '+' : delta < 0 ? '−' : '';
    return `${sign}${format(Math.abs(delta))}（${older ? sign + (Math.abs(delta) * 100 / older).toFixed(2) + '%' : '涨跌幅 —'}）`;
  }
  function clearChart(message = '查询统计后显示图表。') {
    el('statisticsChartPlot').replaceChildren(); el('statisticsChartLegend').replaceChildren();
    el('statisticsChartHint').textContent = message;
  }
  function chartView(mode) {
    viewMode = mode;
    const table = mode === 'table';
    el('statisticsTable').hidden = !table;
    el('statisticsChartPanel').hidden = table;
    el('statisticsMetric').disabled = table;
    el('statisticsChartLegend').hidden = false;
    el('statisticsChartPlot').setAttribute('aria-label', mode === 'pie' ? '各账号数据占比饼状图' : '每日柱状图，可横向滚动');
    if (!table && current) renderChart();
    if (table) {
      el('statisticsChartTitle').textContent = '每日账号明细';
      if (current?.comparison) el('statisticsChartCaption').textContent = comparisonCaption();
    }
    [['statisticsChartView', mode === 'bar'], ['statisticsPieView', mode === 'pie'], ['statisticsTableView', table]].forEach(([id, selected]) => {
      el(id).className = `button ${selected ? 'primary' : 'subtle'}`;
      el(id).setAttribute('aria-pressed', String(selected));
    });
  }
  function comparisonCaption() {
    const c = current.comparison;
    return `本期 ${range(current.start, current.end)} · 历史 ${range(c.start, c.end)}`;
  }
  function renderChart() {
    const metric = el('statisticsMetric').value || 'orders', label = metricLabels[metric] || metricLabels.orders;
    Array.from(el('statisticsCards').children).forEach(card => {
      const selected = card.dataset.metric === metric;
      card.classList.toggle('statistics-kpi-primary', selected);
      card.setAttribute('aria-pressed', String(selected));
    });
    el('statisticsChartTitle').textContent = viewMode === 'pie' ? `${label} · 账号占比` : el('statisticsTable').hidden ? `${label}趋势` : '每日账号明细';
    if (!current?.rows.length) { if(current)el('statisticsChartCaption').textContent=`${current.start} — ${current.end} · 0 个账号`;clearChart('当前筛选没有可展示的每日数据。'); return; }
    const dates = [...new Set(current.rows.map(row => row.date))].sort();
    const availableAccounts = [...new Map(current.rows.map(row => [row.accountId, {id: row.accountId, name: row.accountName}])).values()].sort((a, b) => a.id - b.id);
    const accounts = availableAccounts.filter(account => !hiddenChartAccounts.has(String(account.id)));
    const legend = el('statisticsChartLegend');
    const choices = availableAccounts.map(account => {
      const key = String(account.id), selected = !hiddenChartAccounts.has(key);
      const item = document.createElement('button'), swatch = document.createElement('i'), name = document.createElement('span');
      item.type = 'button'; item.className = 'statistics-chart-account';
      item.setAttribute('aria-pressed', String(selected)); item.setAttribute('aria-label', `${selected ? '隐藏' : '显示'}账号 ${account.name}`);
      item.setAttribute('data-account-id', key); swatch.style.backgroundColor = colors[(account.id - 1) % colors.length];
      name.textContent = account.name; item.append(swatch, name);
      item.addEventListener('click', () => {
        const wasFocused = document.activeElement === item;
        if (hiddenChartAccounts.has(key)) hiddenChartAccounts.delete(key); else hiddenChartAccounts.add(key);
        renderChart();
        if (wasFocused) Array.from(legend.children)[availableAccounts.findIndex(account => String(account.id) === key)]?.focus();
      });
      return item;
    });
    const showAll = document.createElement('button'); showAll.type = 'button'; showAll.className = 'statistics-chart-select-all';
    showAll.textContent = '显示全部'; showAll.disabled = accounts.length === availableAccounts.length;
    showAll.addEventListener('click', () => { hiddenChartAccounts.clear(); renderChart(); });
    const clear = document.createElement('button'); clear.type = 'button'; clear.className = 'statistics-chart-select-all';
    clear.textContent = '清空选择'; clear.disabled = !accounts.length;
    clear.addEventListener('click', () => { availableAccounts.forEach(account => hiddenChartAccounts.add(String(account.id))); renderChart(); });
    const tip = document.createElement('span'); tip.className = 'statistics-chart-select-tip'; tip.textContent = '点击账号筛选';
    legend.replaceChildren(...choices, tip, clear, showAll);
    const singleDay = dates.length === 1;
    if (el('statisticsTable').hidden && singleDay) el('statisticsChartTitle').textContent = `${label}对比`;
    const comparison = viewMode === 'bar' && current.comparison;
    const chartRange = comparison ? comparisonCaption() : `${current.start} — ${current.end}`;
    el('statisticsChartCaption').textContent = `${chartRange} · ${accounts.length} 个账号`;
    const values = new Map(current.rows.filter(row => !hiddenChartAccounts.has(String(row.accountId)))
      .map(row => [`${row.date}:${row.accountId}`, comparison ? coveredValue(row, metric, current.end) : metricValue(row, metric)]));
    const historicalValues = new Map();
    if (comparison) {
      for (const row of current.rows) {
        if (!hiddenChartAccounts.has(String(row.accountId))) {
          historicalValues.set(`${row.date}:${row.accountId}`, historyValue(historicalRow(row.date, row.accountId), metric));
        }
      }
      ['本期', '历史同期'].forEach((text, index) => {
        const entry = document.createElement('span'), swatch = document.createElement('i'), label = document.createElement('span');
        entry.className = 'statistics-history-legend' + (index ? ' is-historical' : '');
        label.textContent = text; entry.append(swatch, label);
        legend.append(entry);
      });
    }
    if (!accounts.length) {
      el('statisticsChartPlot').replaceChildren();
      el('statisticsChartHint').textContent = '请选择至少一个账号，或点击显示全部。';
      return;
    }
    if (viewMode === 'pie') {
      el('statisticsChartTitle').textContent = `${label} · 账号占比`;
      const result = window.proportionCharts.render(el('statisticsChartPlot'), {
        label, description: `${current.start} 至 ${current.end}各账号${label}占比`,
        entries: accounts.map(account => ({key:String(account.id),label:account.name,
          color:colors[(account.id-1)%colors.length],value:dates.reduce((sum,date)=>sum+(values.get(`${date}:${account.id}`)||0),0)})),
        onDescribe: text => { el('statisticsChartHint').textContent = text; },
        onSelect: metric === 'orders' ? row => openOrderAccount(Number(row.key)) : undefined,
      });
      el('statisticsChartHint').textContent = result.total ? '按所选日期范围汇总各账号占比 · 悬停查看数量和百分比' + (metric === 'orders' ? ' · 点击扇区或图例查看账号订单' : '') : '当前筛选下该指标均为 0，暂无占比。';
      return;
    }
    const maximum = Math.max(0, ...values.values(), ...historicalValues.values());
    const power = 10 ** Math.floor(Math.log10(Math.max(1, maximum / 4)));
    const step = Math.max(1, [1, 2, 5, 10].find(n => n * power >= maximum / 4) * power);
    const ceiling = Math.max(4, Math.ceil(maximum / step) * step);
    const groupWidth = Math.max(72, accounts.length * (comparison ? (singleDay ? 68 : 24) : 12) + 18);
    const width = Math.max(640, el('statisticsChartPlot').clientWidth || 0, dates.length * groupWidth + 82), plotWidth = width - 82;
    const groupSpace = plotWidth / dates.length, barSpace = singleDay ? groupSpace / accounts.length : Math.min(comparison ? 44 : 30, (groupSpace - 14) / accounts.length);
    const color = account => colors[(account.id - 1) % colors.length];
    const svgNode = (tag, attrs = {}, text) => {
      const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
      Object.entries(attrs).forEach(([key, value]) => node.setAttribute(key, String(value)));
      if (text !== undefined) node.textContent = text;
      return node;
    };
    const svg = svgNode('svg', {width, height: 322, viewBox: `0 0 ${width} 322`, role: 'group', 'aria-label': `${label}，按日期与妙手账号分组`});
    svg.append(svgNode('text', {x: 58, y: 19, fill: '#94a3b8', 'font-size': 11}, '数量'));
    for (let value = 0; value <= ceiling; value += step) {
      const y = 280 - value / ceiling * 240;
      svg.append(svgNode('line', {x1: 62, x2: width - 20, y1: y, y2: y, stroke: '#edf1f6', 'stroke-dasharray': value ? '3 4' : 'none'}),
        svgNode('text', {x: 50, y: y + 4, fill: '#94a3b8', 'font-size': 11, 'text-anchor': 'end'}, value.toLocaleString()));
    }
    dates.forEach((date, dateIndex) => {
      const center = 62 + groupSpace * (dateIndex + .5), start = center - accounts.length * barSpace / 2;
      if (!singleDay) svg.append(svgNode('text', {x: center, y: 306, fill: '#64748b', 'font-size': 11, 'text-anchor': 'middle'}, date.slice(5)));
      accounts.forEach((account, accountIndex) => {
        const key = `${date}:${account.id}`;
        const value = comparison ? values.get(key) ?? null : values.get(key) || 0, older = historicalValues.get(key);
        const x = start + (accountIndex + .5) * barSpace;
        const olderDate = comparison && shiftDay(date, historicalOffset);
        const delta = difference(value, older);
        const caption = comparison
          ? `${account.name} · ${label} · 本期 ${date} ${format(value)} · 历史同期 ${olderDate} ${format(older)}${delta ? ' · 增减 ' + delta : ''}`
          : `${date} · ${account.name} · ${label} ${format(value)}`;
        const group = svgNode('g', {tabindex: 0, role: metric === 'orders' ? 'button' : 'img', 'aria-label': caption, 'data-chart-account': account.id, 'data-chart-date': date});
        group.append(svgNode('title', {}, caption));
        const barWidth = comparison ? Math.min(singleDay ? 31 : 16, (barSpace - 6) / 2)
          : singleDay ? Math.min(46, barSpace * .48) : Math.max(4, barSpace - 4);
        const offset = comparison ? (barWidth + 3) / 2 : 0;
        function bar(count, center, historyBar = false) {
          const height = (count ?? 0) / ceiling * 240;
          if (count != null) group.append(svgNode('rect', {x: center - barWidth / 2, y: 280 - height,
            width:barWidth, height, rx:3, fill:color(account), 'fill-opacity':historyBar ? .26 : 1,
            ...(historyBar ? {stroke: color(account), 'stroke-width': 1} : {})}));
          if (singleDay || barSpace >= (comparison ? 42 : 24)) {
            group.append(svgNode('text', {x:center, y:271 - height, 'text-anchor':'middle',
              'font-size':singleDay ? 12 : 10, fill:'#475569'}, format(count)));
          }
        }
        bar(value, x - offset);
        if (comparison) bar(older, x + offset, true);
        if (singleDay) {
          const name = account.name.length > 11 ? account.name.slice(0, 10) + '…' : account.name;
          svg.append(svgNode('text', {x, y: 306, 'text-anchor': 'middle', 'font-size': 11, fill: '#64748b'}, name));
        }
        const describe = () => { el('statisticsChartHint').textContent = caption; };
        group.addEventListener('mouseenter', describe); group.addEventListener('focus', describe);
        if (metric === 'orders') {
          group.style.cursor = 'pointer';
          group.addEventListener('click', () => openOrderAccount(account.id));
          group.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openOrderAccount(account.id); } });
        }
        svg.append(group);
      });
    });
    el('statisticsChartPlot').replaceChildren(svg);
    el('statisticsChartHint').textContent = maximum ? '悬停或聚焦柱体查看数值' + (metric === 'orders' ? ' · 点击柱体查看对应账号订单' : '') : '当前筛选下该指标均为 0。';
  }
  function formatOrderAutoSync(autoSync) {
    if (!autoSync) return '自动同步：等待后台更新启用';
    if (!autoSync?.enabled) return '自动同步：未启用';
    const minutes = Math.max(1, Math.round(Number(autoSync.intervalSeconds || 300) / 60));
    if (autoSync.running) return `自动同步：正在同步订单（每 ${minutes} 分钟，最近 100 条）`;
    const next = new Date(Number(autoSync.nextRunAt || 0) * 1000);
    if (Number.isNaN(next.getTime()) || next.getTime() <= 0) return `自动同步：每 ${minutes} 分钟，最近 100 条`;
    const time = new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai', hour:'2-digit', minute:'2-digit', hourCycle:'h23'}).format(next);
    return `自动同步：每 ${minutes} 分钟，最近 100 条 · 下次 ${time}`;
  }
  function beijingDate(offset = 0) {
    return new Date(Date.now() + 8 * 3600000 + offset * dayMs).toISOString().slice(0, 10);
  }
  function invalidate() {
    revision += 1;
    requestController?.abort();
    current = null;
    clearChart('筛选已修改，请重新查询统计。');
    el('statisticsExport').disabled = true;
    el('statisticsRows').replaceChildren();
    el('statisticsCards').replaceChildren();
    el('statisticsStatus').textContent = '筛选已修改，请查询统计。';
    dateShortcuts();
  }
  function dateShortcuts() {
    const today = beijingDate(), start = el('statisticsStart').value, end = el('statisticsEnd').value;
    for (const [id, left, right] of presets) {
      el(id).setAttribute('aria-pressed', String(start === beijingDate(left) && end === beijingDate(right)));
    }
    const days = (dateStamp(end) - dateStamp(start)) / dayMs + 1;
    const history = el('statisticsHistoryStart');
    history.value = historyStart || (days >= 1 ? shiftDay(start, -days) : '');
    history.max = days >= 1 ? beijingDate(-days) : beijingDate(-1);
    const last = days >= 1 ? shiftDay(history.value, days - 1) : '';
    el('statisticsHistoryEnd').textContent = days > 1 && last ? `至 ${last}` : '';
    el('statisticsHistoryReset').hidden = !historyStart;
    el('statisticsStart').max = el('statisticsEnd').max = today;
    return {days, last, today};
  }
  function accountsChanged(accounts) {
    const selected = el('statisticsAccount').value || 'all';
    const options = [{id: 'all', name: '全部账号'}, ...accounts];
    el('statisticsAccount').replaceChildren(...options.map(account => {
      const option = document.createElement('option');
      option.value = String(account.id); option.textContent = account.name;
      return option;
    }));
    el('statisticsAccount').value = options.some(a => String(a.id) === selected) ? selected : 'all';
  }
  function render(data) {
    current = data;
    const comparison = data.comparison;
    historicalRows = new Map((comparison?.rows || []).map(row => [`${row.date}:${row.accountId}`, row]));
    historicalOffset = comparison ? (dateStamp(comparison.start) - dateStamp(data.start)) / dayMs : 0;
    accountsChanged(data.accounts);
    const cards = [['orders', '订单数', data.totals.orders, '按下单日期去重'], ['collected', '采集入池', data.totals.collected, '本地新增商品'],
      ['saved', '保存成功', data.totals.saved, '已保存至妙手'], ['submitted', '发布已提交', data.totals.submitted, '妙手已接受请求'],
      ['failed', '编辑／发布异常', data.totals.editFailed + data.totals.publishFailed, `编辑 ${data.totals.editFailed} · 发布 ${data.totals.publishFailed}`]];
    el('statisticsCards').replaceChildren(...cards.map(([key, label, value, note]) => {
      const card = document.createElement('button'), title = document.createElement('span'), number = document.createElement('strong'), detail = document.createElement('small');
      card.type = 'button'; card.className = 'statistics-kpi'; card.dataset.metric = key;
      card.title = `查看${label}统计图`;
      card.addEventListener('click', () => { el('statisticsMetric').value = key; chartView(viewMode === 'pie' ? 'pie' : 'bar'); });
      const present = comparison && key === 'orders' && !data.rows.some(row => coveredValue(row, key, data.end) != null)
        ? null : Number(value || 0);
      title.textContent = label; number.textContent = format(present); detail.textContent = note;
      card.append(title, number);
      if (comparison) {
        const older = key === 'orders' && !comparison.rows.some(row => historyValue(row, key) != null)
          ? null : metricValue(comparison.totals, key);
        const compare = document.createElement('span'), change = document.createElement('b');
        compare.className = 'statistics-kpi-comparison';
        compare.textContent = `历史同期 ${format(older)}`;
        const delta = difference(present, older);
        if (delta) {
          change.textContent = ` · ${delta}`;
          change.className = value > older ? 'is-up' : value < older ? 'is-down' : '';
          compare.append(change);
        }
        card.append(compare);
      }
      card.append(detail);
      return card;
    }));
    el('statisticsRows').replaceChildren(...data.rows.map(row => {
      const tr = document.createElement('tr');
      const older = comparison ? historicalRow(row.date, row.accountId) : null;
      const values = [row.date, row.accountName, ...metrics.map(key => comparison ? format(coveredValue(row, key, data.end)) : row[key])];
      values.forEach((value, index) => {
        const td = document.createElement('td'); td.textContent = String(value);
        if (index === 11 && row.quantityMissing) td.textContent = `${row.quantity}（${row.quantityMissing} 包裹缺失）`;
        if (index === 9) {
          const button = document.createElement('button'); button.type = 'button'; button.className = 'statistics-order-link';
          button.textContent = String(value); button.title = `查看${row.accountName}订单明细`;
          button.addEventListener('click', () => openOrderAccount(row.accountId)); td.replaceChildren(button);
        }
        if (comparison && (index === 0 || index >= 2)) {
          const baseline = document.createElement('small');
          baseline.className = 'statistics-cell-history';
          baseline.textContent = `同期 ${index === 0 ? older?.date || '—' : format(historyValue(older, metrics[index - 2]))}`;
          td.append(baseline);
        }
        tr.append(td);
      });
      return tr;
    }));
    const missing = [];
    if (data.totals.quantityMissing) missing.push(`${data.totals.quantityMissing} 个包裹缺少件数`);
    const syncTimes = Object.values(data.lastOrderSync || {}).sort();
    const sync = syncTimes.length ? `；订单最近同步 ${new Date(syncTimes.at(-1)).toLocaleString('zh-CN', {timeZone: 'Asia/Shanghai', hour12: false})}` : '；订单尚无本地同步记录';
    if (comparison?.activityCutoff) missing.push(`本机任务比较到北京时间 ${comparison.activityCutoff.slice(11, 19)}，订单按各账号最近成功同步时刻对齐`);
    if (comparison && (comparison.rows.some(row => historyValue(row, 'orders') == null) ||
        data.rows.some(row => coveredValue(row, 'orders', data.end) == null))) {
      missing.push('本地订单记录未覆盖的账号或日期以 — 标记');
    }
    el('statisticsStatus').textContent = `${data.rows.length} 条每日账号记录${sync}。${[...data.warnings, ...missing].join('；')}`;
    el('statisticsExport').disabled = false;
    renderChart();
  }
  async function open() {
    const {days, last, today} = dateShortcuts();
    const request = ++revision;
    requestController?.abort(); requestController = new AbortController();
    current = null; el('statisticsExport').disabled = true;
    clearChart('正在读取每日账号统计…');
    el('statisticsRows').replaceChildren(); el('statisticsCards').replaceChildren();
    el('statisticsStatus').textContent = '正在读取每日账号统计…';
    const start = el('statisticsStart').value, end = el('statisticsEnd').value;
    if (!(days >= 1 && days <= 93) || end > today || !last || last >= today) {
      el('statisticsStatus').textContent = '请选择有效的本期和历史区间。本期最多 93 天，历史区间须在今天之前结束。';
      return;
    }
    const query = new URLSearchParams({start, end, accountId: el('statisticsAccount').value || 'all', compare: '1'});
    if (historyStart) query.set('historyStart', historyStart);
    try {
      const response = await fetch(`/api/statistics/daily?${query}`, {signal: requestController.signal});
      const result = await response.json();
      if (request !== revision) return;
      if (!response.ok || !Array.isArray(result.data?.rows)) throw new Error(result.error || '统计结果不完整');
      render(result.data);
    } catch (error) {
      if (request === revision && error.name !== 'AbortError') el('statisticsStatus').textContent = `统计读取失败：${error.message}`;
    }
  }
  async function pollAutoSync() {
    if (!pageActive || document.hidden || autoPollController) return;
    const request = ++autoRevision, filterRevision = revision;
    const controller = new AbortController(); autoPollController = controller;
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch('/api/orders/auto-sync', {cache: 'no-store', signal: controller.signal});
      const result = await response.json();
      if (!pageActive || request !== autoRevision) return;
      if (!response.ok || !Array.isArray(result.data?.accounts)) throw Error('状态暂不可用');
      const data = result.data, selected = el('statisticsAccount').value || 'all';
      const rows = data.accounts.filter(row => selected === 'all' || String(row.accountId) === selected);
      let changed = false;
      for (const row of rows) {
        if (row.status !== 'completed' || !row.finishedAt) continue;
        const token = `${row.startedAt}:${row.finishedAt}`;
        if (autoCompletions.get(row.accountId) !== token) changed = true;
      }
      // Respect unsent date edits, current reads, and late filter changes.
      if (changed && current && revision === filterRevision) {
        await open();
        if (current && pageActive && request === autoRevision) {
          for (const row of rows) if (row.status === 'completed' && row.finishedAt)
            autoCompletions.set(row.accountId, `${row.startedAt}:${row.finishedAt}`);
        }
      }
    } catch (_) {
      // Retry the next status poll; background synchronization is independent.
    } finally {
      clearTimeout(timeout);
      if (autoPollController === controller) autoPollController = null;
    }
  }
  function setPage(page) {
    pageActive = page === 'dataStatistics';
    if (pageActive && autoPollTimer === null) autoPollTimer = setInterval(pollAutoSync, 15000);
    if (!pageActive) {
      if (autoPollTimer !== null) clearInterval(autoPollTimer);
      autoPollTimer = null; autoRevision++;
      autoPollController?.abort(); autoPollController = null;
    }
    // Navigation starts with today's Beijing date. In-page queries and account
    // changes still use the user's selected range via open().
    if (page === 'dataStatistics') {
      el('statisticsStart').value = el('statisticsEnd').value = beijingDate();
      historyStart = '';
      dateShortcuts();
    }
    const active = page === 'dataStatistics' || page === 'orders';
    document.body.classList.toggle('statistics-workspace-active', active);
    const collectionContext = document.querySelector('.collection-context-bar');
    if (collectionContext) collectionContext.hidden = active;
    el('statisticsTabs').hidden = !active;
    ['statisticsDailyTab', 'statisticsOrdersTab'].forEach((id, index) => {
      const selected = index === 0 ? page === 'dataStatistics' : page === 'orders';
      el(id).setAttribute('aria-selected', String(selected));
      el(id).className = `button ${selected ? 'primary' : 'subtle'}`;
    });
  }
  function csvCell(value) {
    let text = String(value ?? '');
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  }
  document.addEventListener('DOMContentLoaded', () => {
    // Install the order module formatter after the legacy app entry loads.
    window.orderAutoSyncText = formatOrderAutoSync;
    el('statisticsMetric').value = 'orders';
    chartView('bar');
    el('statisticsMetric').addEventListener('change', renderChart);
    el('statisticsChartView').addEventListener('click', () => chartView('bar'));
    el('statisticsPieView').addEventListener('click', () => chartView('pie'));
    el('statisticsTableView').addEventListener('click', () => chartView('table'));
    el('statisticsStart').value = el('statisticsEnd').value = beijingDate();
    dateShortcuts();
    el('statisticsFilters').addEventListener('submit', event => { event.preventDefault(); open(); });
    ['statisticsStart', 'statisticsEnd'].forEach(id => el(id).addEventListener('change', invalidate));
    el('statisticsAccount').addEventListener('change', open);
    el('statisticsHistoryStart').addEventListener('change', event => { historyStart = event.target.value; invalidate(); });
    el('statisticsHistoryReset').addEventListener('click', () => { historyStart = ''; open(); });
    presets.forEach(([id, startOffset, endOffset]) => el(id).addEventListener('click', () => {
      el('statisticsStart').value = beijingDate(startOffset); el('statisticsEnd').value = beijingDate(endOffset); open();
    }));
    el('statisticsDailyTab').addEventListener('click', () => activatePage('dataStatistics'));
    el('statisticsOrdersTab').addEventListener('click', () => openOrderAccount(activeOrderAccountId));
    el('statisticsExport').addEventListener('click', () => {
      if (!current) return;
      const columns = [...headings, '缺少件数的包裹数'];
      if (current.comparison) columns.push('历史同期日期', ...metrics.map(key => `历史同期${metricLabels[key]}`));
      const data = [columns, ...current.rows.map(row => {
        const values = [row.date, row.accountName,
          ...metrics.map(key => current.comparison ? coveredValue(row, key, current.end) : row[key]), row.quantityMissing];
        if (current.comparison) {
          const older = historicalRow(row.date, row.accountId);
          values.push(older?.date || '', ...metrics.map(key => historyValue(older, key)));
        }
        return values;
      })];
      const url = URL.createObjectURL(new Blob(['\ufeff' + data.map(row => row.map(csvCell).join(',')).join('\r\n')], {type: 'text/csv;charset=utf-8'}));
      const link = document.createElement('a'); link.href = url; link.download = `妙手每日统计_${current.start}_${current.end}.csv`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  });
  window.dataStatistics = {open, setPage, accountsChanged};
})();
