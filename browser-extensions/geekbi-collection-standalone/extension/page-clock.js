/* Let the site's pending UI transitions finish while a collection task is hidden. */
(() => {
  'use strict';
  const request = window.requestAnimationFrame.bind(window);
  const cancel = window.cancelAnimationFrame.bind(window);
  const pending = new Map();
  let token='', active=false, tick='', serial=0;
  function schedule() {
    if (!active || !document.hidden || ![...pending.values()].some(row=>row.token===token) || tick) return;
    tick=String(++serial);
    window.postMessage({source:'geekbi-standalone-animation-clock',token,tick},location.origin);
  }
  function deliver(id, time) {
    const row=pending.get(id); if (!row) return;
    pending.delete(id);
    try { row.callback(time); } catch (error) { queueMicrotask(() => { throw error; }); }
  }
  window.requestAnimationFrame = callback => {
    if (!active || typeof callback !== 'function') return request(callback);
    const id=request(time => deliver(id,time));
    pending.set(id,{callback,token}); schedule(); return id;
  };
  window.cancelAnimationFrame = id => { pending.delete(id);cancel(id); };
  window.addEventListener('message',event => {
    const data=event.data;
    if (event.source !== window || event.origin !== location.origin) return;
    if (data?.source === 'geekbi-standalone-animation-control' && typeof data.token === 'string') {
      token=data.token;active=data.active===true;tick='';
      window.postMessage({source:'geekbi-standalone-animation-ready',token,active},location.origin);
      schedule();return;
    }
    if (data?.source !== 'geekbi-standalone-animation-tick' || data.token !== token || !tick || data.tick !== tick) return;
    tick='';
    if (active && document.hidden) {
      const time=performance.now();
      // One frame per background pulse. Newly requested frames wait for the next pulse.
      for (const [id,row] of [...pending]) if(row.token===token) { cancel(id); deliver(id,time); }
    }
    schedule();
  });
  document.addEventListener('visibilitychange',schedule);
})();
