/* Bridge only the local workbench UI; pricing data stays in this extension. */
(() => {
  'use strict';
  if(window!==window.top||location.port!=='8787'||!['127.0.0.1','localhost'].includes(location.hostname))return;
  const source='temu-api-pricing-workbench',engine='api-price',settingsKey='temuWorkbenchSettings';
  const fields=new Set(['formula','rate','fixed','minProfit','minMargin','minQuote','passAction','mixedAction']);
  const post=(type,extra={})=>window.postMessage({source,type,engine,protocol:2,...extra},location.origin);
  function announce(){
    void chrome.runtime.sendMessage({type:'temuPricingWorkbenchHostReady'}).catch(()=>{});
    post('temuPricingWorkbenchExtensionReady',{url:chrome.runtime.getURL('workbench.html'),version:chrome.runtime.getManifest().version});
  }
  window.addEventListener('message',event=>{
    const data=event.data;
    if(event.source!==window||event.origin!==location.origin||data?.source!==source||data.engine!==engine)return;
    if(data.type==='temuPricingWorkbenchHostReady'){announce();return;}
    if(data.type==='temuPricingWorkbenchSettingsRead'){
      void chrome.storage.local.get(settingsKey).then(saved=>post('temuPricingWorkbenchSettingsSnapshot',{settings:saved[settingsKey]||{}})).catch(error=>post('temuPricingWorkbenchSettingsError',{message:error.message}));return;
    }
    if(data.type==='temuPricingWorkbenchSettingsSave'){
      const incoming=data.settings;
      if(!incoming||typeof incoming!=='object'||Array.isArray(incoming)){post('temuPricingWorkbenchSettingsError',{message:'核价配置格式无效'});return;}
      const settings={};for(const key of fields)if(Object.prototype.hasOwnProperty.call(incoming,key))settings[key]=String(incoming[key]??'').slice(0,key==='formula'?500:100);
      void chrome.storage.local.get(settingsKey).then(saved=>({...saved[settingsKey],...settings})).then(value=>chrome.storage.local.set({[settingsKey]:value}).then(()=>value)).then(value=>post('temuPricingWorkbenchSettingsSaved',{settings:value})).catch(error=>post('temuPricingWorkbenchSettingsError',{message:error.message}));
    }
  });
  announce();
})();
