(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const labels = {orders: '订单数', packages: '包裹数', quantity: '已知件数'};
  const units = {orders: '单', packages: '个', quantity: '件'};
  const presets = [['orderShopToday', 0, 0], ['orderShopYesterday', -1, -1],
    ['orderShopWeek', -6, 0], ['orderShopMonth', -29, 0]];
  const views = [['orderShopBarView', 'bar', '各店铺数据柱状图'], ['orderShopTrendView', 'trend', '订单历史趋势图'],
    ['orderShopPieView', 'pie', '各店铺数据占比饼状图']];
  const colors = {current: '#3b82f6', history: '#d97706'};
  const dayMs = 86400000;
  let accountId = null, visible = false, revision = 0, controller = null;
  let data = null, catalog = [], selected = '', callbacks = {}, viewMode = 'bar';
  let customHistoryStart = '', datesDirty = false;
  const day = offset => new Date(Date.now() + 8 * 3600000 + offset * dayMs).toISOString().slice(0, 10);
  const dateStamp = value => Date.parse(value + 'T00:00:00Z');
  const shiftDay = (value, offset) => {
    const change = new Date(dateStamp(value) + offset * dayMs);
    const iso = Number.isFinite(change.getTime()) ? change.toISOString().slice(0, 10) : '';
    return /^\d{4}-\d{2}-\d{2}$/.test(iso) && !iso.startsWith('0000-') ? iso : '';
  };
  const number = value => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
  const showNumber = value => value == null ? '—' : value.toLocaleString('zh-CN');
  const dateRange = (start, end) => start === end ? start : `${start} 至 ${end}`;
  const beijingClock = value => {
    const stamp = Date.parse(value);
    return Number.isFinite(stamp) ? new Date(stamp + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ') : '';
  };

  function difference(current, history) {
    const delta = current - history;
    const sign = delta > 0 ? '+' : delta < 0 ? '−' : '';
    const amount = sign + showNumber(Math.abs(delta));
    return {delta, text: history ? `${amount}（${sign}${(Math.abs(delta) * 100 / history).toFixed(2)}%）` : `${amount}（涨跌幅 —）`};
  }

  function hideTrendTooltip() {
    el('orderShopTrendTooltip').hidden = true;
  }

  function positionTrendTooltip(clientX, clientY) {
    const tip = el('orderShopTrendTooltip');
    if (tip.hidden) return;
    const bounds = el('orderShopPlotFrame').getBoundingClientRect();
    const x = clientX - bounds.left, y = clientY - bounds.top;
    const place = (at, size, limit) => Math.max(6, Math.min(limit - size - 6,
      at + size + 14 <= limit ? at + 12 : at - size - 12));
    tip.style.left = `${place(x, tip.offsetWidth, bounds.width)}px`;
    tip.style.top = `${place(y, tip.offsetHeight, bounds.height)}px`;
  }

  function showTrendTooltip(label, metric, periods, delta, position) {
    const tip = el('orderShopTrendTooltip');
    const element = (tag, content, className = '') => {
      const node = document.createElement(tag);
      node.textContent = content;
      if (className) node.className = className;
      return node;
    };
    const rows = periods.map(([name, range, value], index) => {
      const row = element('div', '', 'order-trend-tooltip-row' + (index ? ' is-history' : ''));
      const period = element('span', name, 'order-trend-tooltip-period');
      period.append(element('small', range));
      row.append(period, element('b', value == null ? '—' : `${showNumber(value)} ${units[metric]}`));
      return row;
    });
    tip.replaceChildren(element('strong', label), ...rows);
    if (delta) tip.append(element('p', `增减 ${delta}`, 'order-trend-tooltip-delta'));
    tip.hidden = false;
    positionTrendTooltip(...position);
  }

  function clear(message) {
    hideTrendTooltip();
    data = null; el('orderShopPlot').replaceChildren(); el('orderShopSummary').replaceChildren();
    el('orderShopHistoryLegend').hidden = true;
    el('orderShopStatus').textContent = message; el('orderShopHint').textContent = '';
  }
  function shortcuts() {
    const start = el('orderShopStart').value, end = el('orderShopEnd').value;
    for (const [id, left, right] of presets) {
      el(id).setAttribute('aria-pressed', String(start === day(left) && end === day(right)));
    }
    const days = (dateStamp(end) - dateStamp(start)) / dayMs + 1;
    const historical = el('orderShopHistoryStart');
    historical.value = customHistoryStart || (days >= 1 ? shiftDay(start, -days) : '');
    historical.max = days >= 1 ? day(-days) : day(-1);
    const historyEnd = days >= 1 ? shiftDay(historical.value, days - 1) : '';
    el('orderShopHistoryRange').textContent = historyEnd && days > 1 ? `至 ${historyEnd}` : '';
    el('orderShopHistoryReset').hidden = !customHistoryStart;
    el('orderShopStart').max = day(0);
    el('orderShopEnd').max = day(0);
    return {days, historyEnd};
  }
  function chartView(mode) {
    viewMode = mode;
    views.forEach(([id,key])=>{
      el(id).setAttribute('aria-pressed',String(mode===key));
      el(id).className=`button ${mode===key?'primary':'subtle'}`;
    });
    el('orderShopPlot').setAttribute('aria-label', views.find(([, key]) => key === mode)[2]);
    render();
  }

  function svgNode(tag, attrs = {}, text) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    Object.entries(attrs).forEach(([key, value]) => node.setAttribute(key, String(value)));
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function plotGrid(width, maximum, description) {
    const power = 10 ** Math.floor(Math.log10(Math.max(1, maximum / 4)));
    const step = Math.max(1, [1, 2, 5, 10].find(n => n * power >= maximum / 4) * power);
    const ceiling = Math.max(4, Math.ceil(maximum / step) * step);
    const y = value => 218 - value / ceiling * 174;
    const svg = svgNode('svg', {width, height: 270, viewBox: `0 0 ${width} 270`, role: 'group', 'aria-label': description});
    for (let value = 0; value <= ceiling; value += step) {
      svg.append(svgNode('line', {x1: 52, x2: width - 20, y1: y(value), y2: y(value), stroke: '#e6edf5', 'stroke-dasharray': value ? '3 4' : 'none'}),
        svgNode('text', {x: 42, y: y(value) + 4, 'text-anchor': 'end', fill: '#64748b', 'font-size': 11}, showNumber(value)));
    }
    return {svg, y};
  }

  function renderTrend(shops, metric, comparison, label) {
    if (!comparison?.buckets?.length) {
      el('orderShopPlot').replaceChildren();
      el('orderShopHint').textContent = '后台更新启用后即可查看历史趋势。';
      return;
    }
    const sum = (period, index) => shops.reduce((value, shop) => value + number(shop[period]?.[index]?.[metric]), 0);
    const points = comparison.buckets.map((bucket, index) => ({
      ...bucket,
      current: bucket.currentEnd ? sum('currentBuckets', index) : null,
      history: bucket.historyEnd && comparison.historyHasOrders ? sum('historyBuckets', index) : null,
    }));
    const plotWidth = el('orderShopPlot').clientWidth || 620;
    const width = Math.max(320, plotWidth, points.length > 40 ? points.length * 12 + 72 : 0);
    const spacing = (width - 72) / points.length;
    const x = index => 52 + (index + .5) * spacing;
    const maximum = Math.max(0, ...points.map(p => Math.max(p.current ?? 0, p.history ?? 0)));
    const {svg, y} = plotGrid(width, maximum, `${data.accountName} ${label}历史趋势`);
    const ticks = Math.ceil(points.length / Math.min(12, Math.max(4, Math.floor((width - 72) / 45))));
    const timeRange = (start, end) => {
      if (!end) return start.slice(0, 16).replace('T', ' ') + ' 暂无数据';
      return `${start.slice(0, 10)} ${start.slice(11, 16)}–${end.slice(0, 10) === start.slice(0, 10) ? end.slice(11, 16) : '24:00'}`;
    };
    for (const period of ['current', 'history']) {
      let path = '', continuous = false;
      points.forEach((point, index) => {
        if (point[period] === null) { continuous = false; return; }
        path += `${continuous ? 'L' : 'M'}${x(index)} ${y(point[period])} `;
        continuous = true;
      });
      svg.append(svgNode('path', {d: path, fill: 'none', stroke: colors[period], 'stroke-width': 2.5}));
    }
    points.forEach((point, index) => {
      if (index === points.length - 1 || index % ticks === 0 && points.length - 1 - index >= ticks) {
        const tick = comparison.hourly ? point.currentStart.slice(11, 16) : point.currentStart.slice(5, 10);
        svg.append(svgNode('text', {x: x(index), y: 244, 'text-anchor': 'middle', fill: '#64748b', 'font-size': 11}, tick));
      }
      if (point.current === null && point.history === null) return;
      const delta = point.current != null && point.history != null ? difference(point.current, point.history).text : '';
      const currentRange = timeRange(point.currentStart, point.currentEnd);
      const historyRange = timeRange(point.historyStart, point.historyEnd);
      const ranges = [['本期', currentRange, point.current], ['历史同期', historyRange, point.history]];
      const caption = `${label} · 本期 ${currentRange} ${showNumber(point.current)} · 历史 ${historyRange} ${showNumber(point.history)}${delta ? ' · 增减 ' + delta : ''}`;
      const group = svgNode('g', {tabindex: 0, role: 'img', class: 'order-trend-point', 'aria-label': caption});
      group.append(svgNode('rect', {x: x(index) - spacing / 2, y: 40, width: spacing, height: 180, fill: 'transparent'}));
      for (const period of ['current', 'history']) {
        if (point[period] != null) group.append(svgNode('circle', {cx: x(index), cy: y(point[period]), r: 2.5, fill: colors[period]}));
      }
      const describe = position => {
        el('orderShopHint').textContent = caption;
        showTrendTooltip(label, metric, ranges, delta, position);
      };
      group.addEventListener('mouseenter', event => describe([event.clientX, event.clientY]));
      group.addEventListener('mousemove', event => positionTrendTooltip(event.clientX, event.clientY));
      group.addEventListener('mouseleave', hideTrendTooltip);
      group.addEventListener('focus', () => {
        const box = group.getBoundingClientRect();
        describe([box.left + box.width / 2, box.top + 20]);
      });
      group.addEventListener('blur', hideTrendTooltip);
      group.addEventListener('keydown', event => { if (event.key === 'Escape') hideTrendTooltip(); });
      svg.append(group);
    });
    el('orderShopPlot').replaceChildren(svg);
    el('orderShopHint').textContent = points.some(p => p.current != null || p.history != null)
      ? '悬停或聚焦查看两期对应时段和增减。' : '所选时段暂无可对比的本地订单数据。';
  }
  function render() {
    hideTrendTooltip();
    if (!data) return;
    const metric = Object.hasOwn(labels, el('orderShopMetric').value) ? el('orderShopMetric').value : 'orders';
    const label = labels[metric];
    const comparison = viewMode === 'pie' ? null : data.comparison;
    const periods = {pie: '店铺占比', trend: comparison?.hourly ? '小时趋势' : '日期趋势', bar: '店铺对比'};
    el('orderShopTitle').textContent = `${label} · ${periods[viewMode]}`;
    const shops = comparison && selected ? data.shops.filter(shop => shop.shopKey === selected) : data.shops;
    const scope = selected && comparison ? (shops[0]?.displayName || '所选店铺') : `${shops.length} 家已记录店铺`;
    const currentRange = dateRange(data.start, data.end);
    const historyRange = comparison ? ` · 历史 ${dateRange(comparison.start, comparison.end)}` : '';
    el('orderShopCaption').textContent = `${data.accountName} · ${currentRange}${historyRange} · ${scope}`;
    el('orderShopHistoryLegend').hidden = !comparison;
    const hasHistory = comparison?.historyHasOrders;
    const hasCurrent = comparison?.buckets?.some(bucket => bucket.currentEnd) ?? true;
    const comparable = hasHistory && hasCurrent && !comparison.waitingForToday
      && !comparison.historyStartsBeforeLocalRecords && !comparison.currentStartsBeforeLocalRecords;
    const total = (key, historical = false) => {
      if (!selected || !comparison) return number((historical ? comparison.totals : data.totals)[key]);
      return shops.reduce((sum, shop) => sum + number((historical ? shop.history : shop)?.[key]), 0);
    };
    el('orderShopSummary').replaceChildren(...Object.entries(labels).map(([key, text]) => {
      const item = document.createElement('span'), value = document.createElement('strong');
      const current = total(key), history = comparison ? total(key, true) : 0;
      item.textContent = text + ' ';
      value.textContent = showNumber(hasCurrent ? current : null);
      item.append(value);
      if (comparison) {
        const older = document.createElement('span');
        older.textContent = ` / ${showNumber(hasHistory ? history : null)}`;
        item.append(older);
        if (comparable) {
          const change = difference(current, history);
          const delta = document.createElement('span');
          delta.className = `order-history-delta${change.delta > 0 ? ' is-up' : change.delta < 0 ? ' is-down' : ''}`;
          delta.textContent = ' · ' + change.text;
          item.append(delta);
        }
      }
      return item;
    }));
    const warnings = [...data.warnings];
    if (total('quantityMissing')) warnings.push(`本期 ${total('quantityMissing')} 个包裹缺少件数`);
    if (comparison) {
      if (total('quantityMissing', true)) warnings.push(`历史 ${total('quantityMissing', true)} 个包裹缺少件数`);
      const last = beijingClock(data.lastOrderSync);
      if (last) warnings.push(`最近同步 ${last}（北京时间）`);
      if (comparison.waitingForToday) warnings.push('今天尚无成功同步记录，比较截至上一完整日');
      if (comparison.cutoff) warnings.push(`两期末日比较到 ${comparison.cutoff.slice(11, 19)}（北京时间）`);
      if (!hasHistory) warnings.push('所选历史时段暂无本地订单，无法确认覆盖范围');
      else if (comparison.historyStartsBeforeLocalRecords) warnings.push('历史起始日早于本地最早订单，历史值仅显示已记录部分');
      if (comparison.currentStartsBeforeLocalRecords) warnings.push('本期起始日早于本地最早订单，本期值仅显示已记录部分');
    }
    el('orderShopStatus').textContent = warnings.length ? warnings.join(' · ') : '按下单日期统计，同一店铺的拆分包裹只计一单。';
    if (viewMode === 'trend') { renderTrend(shops, metric, comparison, label); return; }
    const peak = shop => Math.max(hasCurrent ? number(shop[metric]) : 0, hasHistory ? number(shop.history?.[metric]) : 0);
    const orderedShops = [...shops].sort((a, b) => peak(b) - peak(a) || a.displayName.localeCompare(b.displayName, 'zh-CN'));
    if (!shops.length) {
      el('orderShopPlot').replaceChildren();
      el('orderShopHint').textContent = '该账号暂无已保存订单，请同步订单后查看店铺数据。';
      return;
    }
    if (viewMode === 'pie') {
      const colors=new Map([...shops].sort((a,b)=>a.shopKey.localeCompare(b.shopKey)).map((shop,index)=>[shop.shopKey,window.proportionCharts.colors[index%window.proportionCharts.colors.length]]));
      const result=window.proportionCharts.render(el('orderShopPlot'),{
        label,description:`${data.accountName}各店铺${label}占比`,selected,
        entries:orderedShops.map(shop=>({key:shop.shopKey,label:shop.displayName,value:number(shop[metric]),color:colors.get(shop.shopKey),shop,selectable:!!shop.shopKey})),
        onDescribe:text=>{el('orderShopHint').textContent=text;},
        onSelect:row=>{const shop=row.shop;if(visible&&accountId===shop.accountId&&shop.shopKey)callbacks.onSelect?.(shop);},
      });
      el('orderShopHint').textContent=result.total?'占比按当前账号和所选日期汇总 · 点击扇区或图例筛选下方订单明细。':'该日期范围内当前指标均为 0，暂无占比。';
      return;
    }
    const paired = hasCurrent && hasHistory;
    const width = Math.max(640, el('orderShopPlot').clientWidth || 0, shops.length * (paired ? 118 : 104) + 72);
    const span = (width - 72) / shops.length;
    const maximum = Math.max(0, ...shops.map(peak));
    const {svg, y} = plotGrid(width, maximum, `${data.accountName}各店铺${label}`);
    orderedShops.forEach((shop, index) => {
      const value = number(shop[metric]), history = number(shop.history?.[metric]);
      const x = 52 + span * (index + .5);
      const delta = comparable ? ` · 增减 ${difference(value, history).text}` : '';
      const caption = comparison
        ? `${shop.displayName} · ${label} · 本期 ${showNumber(hasCurrent ? value : null)} · 历史 ${showNumber(hasHistory ? history : null)}${delta}`
        : `${shop.displayName} · ${label} ${showNumber(value)}`;
      const group = svgNode('g', {tabindex: 0, role: shop.shopKey ? 'button' : 'img', 'aria-label': caption, 'data-shop-key': shop.shopKey});
      const barWidth = Math.min(paired ? 35 : 46, span * (paired ? .29 : .45));
      const offset = paired ? (barWidth + 5) / 2 : 0;
      group.append(svgNode('title', {}, `${caption}${shop.shopId ? ` · 店铺编号 ${shop.shopId}` : ''}`));
      const bar = (center, count, fill) => {
        group.append(svgNode('rect', {x: center - barWidth / 2, y: y(count), width: barWidth, height: 218 - y(count), rx: 4, fill}),
          svgNode('text', {x: center, y: y(count) - 8, 'text-anchor': 'middle', fill: '#475569', 'font-size': 12}, showNumber(count)));
      };
      if (hasCurrent) bar(x - offset, value, !selected || selected === shop.shopKey ? colors.current : '#b7d1fb');
      if (hasHistory) bar(x + offset, history, colors.history);
      const limit = Math.max(6, Math.min(14, Math.floor(span / 11))), name = shop.displayName.length > limit ? shop.displayName.slice(0, limit - 1) + '…' : shop.displayName;
      group.append(svgNode('text', {x, y: 244, 'text-anchor': 'middle', fill: '#64748b', 'font-size': 11}, name));
      const describe = () => { el('orderShopHint').textContent = caption; };
      group.addEventListener('mouseenter', describe); group.addEventListener('focus', describe);
      const choose = () => { if (visible && accountId === shop.accountId && shop.shopKey) callbacks.onSelect?.(shop); };
      if (shop.shopKey) {
        group.style.cursor = 'pointer'; group.addEventListener('click', choose);
        group.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(); } });
      }
      svg.append(group);
    });
    el('orderShopPlot').replaceChildren(svg);
    el('orderShopHint').textContent = maximum ? '点击柱体筛选下方订单明细，悬停或聚焦可查看数值。'
      : '该日期范围内暂无该指标的非零本地记录。';
  }
  async function load() {
    if (!visible || !accountId) return;
    const request = ++revision, requestedAccount = accountId;
    controller?.abort();
    const {days, historyEnd} = shortcuts();
    if (!(days >= 1 && days <= 93) || el('orderShopEnd').value > day(0)) {
      datesDirty = true;
      clear('请选择有效的本期日期，每次最多查询 93 天。');
      return;
    }
    if (!historyEnd || historyEnd >= day(0)) {
      datesDirty = true;
      clear('历史区间需要在今天前结束，请选择更早的起始日或恢复默认日期。');
      return;
    }
    datesDirty = false;
    controller = new AbortController();
    clear('正在读取当前账号的两期订单数据…');
    const query = new URLSearchParams({accountId: String(accountId), start: el('orderShopStart').value,
      end: el('orderShopEnd').value, compare: '1'});
    if (customHistoryStart) query.set('historyStart', customHistoryStart);
    try {
      const response = await fetch(`/api/statistics/shops?${query}`, {signal: controller.signal});
      const result = await response.json().catch(() => ({}));
      if (request !== revision || accountId !== requestedAccount || !visible) return;
      if (!response.ok) throw new Error(result.error || '店铺统计读取失败');
      if (result.data?.accountId !== requestedAccount || !Array.isArray(result.data.shops) ||
          result.data.shops.some(shop => shop.accountId !== requestedAccount || typeof shop.shopKey !== 'string' || typeof shop.displayName !== 'string')) throw new Error('店铺统计账号不匹配，请刷新后重试');
      data = result.data; catalog = data.shops; render(); callbacks.onLoaded?.(requestedAccount);
    } catch (error) {
      if (request === revision && visible && error.name !== 'AbortError') clear(`店铺统计读取失败：${error.message}`);
    }
  }
  function open(id, name = '') {
    if (accountId !== Number(id)) { catalog = []; selected = ''; }
    accountId = Number(id); visible = true;
    el('orderShopCaption').textContent = `${name || `账号 ${accountId}`} · 店铺数据`;
    return load();
  }
  function close() { visible = false; revision += 1; controller?.abort(); data = null; catalog = []; hideTrendTooltip(); }
  function datesChanged() {
    revision += 1;
    datesDirty = true;
    controller?.abort();
    clear('日期已修改，请查询店铺数据。');
    shortcuts();
  }
  document.addEventListener('DOMContentLoaded', () => {
    el('orderShopStart').value = day(0); el('orderShopEnd').value = day(0); shortcuts();
    el('orderShopMetric').value = 'orders'; el('orderShopMetric').addEventListener('change', render);
    el('orderShopPlot').addEventListener('scroll', hideTrendTooltip);
    chartView('bar');
    views.forEach(([id, key]) => el(id).addEventListener('click', () => chartView(key)));
    el('orderShopForm').addEventListener('submit', event => { event.preventDefault(); load(); });
    ['orderShopStart', 'orderShopEnd'].forEach(id => el(id).addEventListener('change', datesChanged));
    el('orderShopHistoryStart').addEventListener('change', event => {
      customHistoryStart = event.target.value;
      datesChanged();
    });
    el('orderShopHistoryReset').addEventListener('click', () => { customHistoryStart = ''; load(); });
    presets.forEach(([id, startOffset, endOffset]) => el(id).addEventListener('click', () => {
      el('orderShopStart').value = day(startOffset); el('orderShopEnd').value = day(endOffset); load();
    }));
  });
  window.orderShopCharts = {open, close, configure: options => { callbacks = options; },
    shopsFor: id => Number(id) === accountId ? catalog : [],
    selectionChanged: key => { selected = String(key || ''); render(); },
    ordersSynced: id => { if (visible && !datesDirty && Number(id) === accountId) return load(); }};
})();
