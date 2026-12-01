(() => {
  'use strict';
  if (window !== window.top || location.port !== '8787') return;
  const allowed = new Set(['hello', 'tabs', 'inspect', 'templates', 'applyTemplate', 'queryRead', 'queryApply', 'saveTemplate', 'status', 'start', 'stop', 'focus']);
  window.addEventListener('message', event => {
    const data = event.data;
    if (event.source !== window || event.origin !== location.origin || data?.source !== 'temu-geekbi-control' || !allowed.has(data.action) || typeof data.requestId !== 'string' || data.requestId.length > 100) return;
    const request = {scope:'geekbi-collection-v1', action:data.action, tabId:data.tabId, options:data.options, templateName:data.templateName,values:data.values};
    chrome.runtime.sendMessage(request).then(reply => {
      window.postMessage({source:'temu-geekbi-extension', requestId:data.requestId, ...reply}, location.origin);
    }, () => {
      window.postMessage({source:'temu-geekbi-extension', requestId:data.requestId, ok:false, error:'扩展已更新，请刷新控制台和极鲸云页面'}, location.origin);
    });
  });
})();
