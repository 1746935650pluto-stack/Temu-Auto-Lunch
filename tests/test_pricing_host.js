const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createDocument}=require('./dom_fixture');
const parentCode=fs.readFileSync(path.join(__dirname,'..','pricing-workbench.js'),'utf8');
const bridgeCode=fs.readFileSync(path.join(__dirname,'..','browser-extensions/temu-api-pricing-integration/host-bridge.js'),'utf8');
function setup(){
 const document=createDocument();document.addEventListener=()=>{};
 for(const id of ['pricingWorkbenchEmbed','pricingWorkbenchFrame','pricingWorkbenchState','pricingConfigStatus'])document.createNode(id);
 document.getElementById('pricingWorkbenchEmbed').classList.remove=name=>document.getElementById('pricingWorkbenchEmbed').classList.toggle(name,false);
 const callbacks={},sent=[],timers=[];const window={location:{origin:'http://127.0.0.1:8787'},addEventListener:(name,fn)=>callbacks[name]=fn,postMessage:(data,origin)=>sent.push({data,origin}),clearTimeout:()=>{},setTimeout:fn=>{timers.push(fn);return timers.length;}};
 vm.runInNewContext(parentCode,{window,document,URL});
 const receive=(data,origin=window.location.origin)=>callbacks.message({source:window,origin,data});
 const ready=(version='1.6.48.44')=>({source:'temu-api-pricing-workbench',engine:'api-price',protocol:2,type:'temuPricingWorkbenchExtensionReady',url:'chrome-extension://abcdefghijklmnopabcdefghijklmnop/workbench.html',version});
 return {window,document,sent,receive,ready,timers};
}
test('parent mounts the new API workbench and sends settings only on its distinct channel',()=>{
 const h=setup();h.window.pricingWorkbench.open();assert.equal(h.sent[0].data.source,'temu-api-pricing-workbench');
 h.receive(h.ready());assert.match(h.document.getElementById('pricingWorkbenchFrame').src,/embedded=1/);assert.match(h.document.getElementById('pricingWorkbenchState').textContent,/1.6.48.44/);
 assert.ok(h.sent.every(row=>row.data.source!=='temu-pricing-workbench'));
});
test('legacy, other-origin and malformed workbench replies cannot mount a frame',()=>{
 const h=setup();h.receive({...h.ready(),source:'temu-pricing-workbench'});h.receive(h.ready(),'https://bad.example');h.receive({...h.ready(),url:'https://bad.example/workbench.html'});
 assert.equal(h.document.getElementById('pricingWorkbenchFrame').src,undefined);
});
test('an empty srcdoc placeholder cannot hide a connected extension workbench',()=>{
 const h=setup(),frame=h.document.getElementById('pricingWorkbenchFrame');frame.setAttribute('srcdoc','');h.receive(h.ready());
 assert.equal(Object.hasOwn(frame.attrs,'srcdoc'),false);assert.match(frame.src,/workbench.html/);
});
test('the installed API engine is accepted without a fixed version requirement',()=>{
 const h=setup();h.receive(h.ready('1.6.48.43'));assert.equal(h.document.getElementById('pricingWorkbenchFrame').hidden,false);
 h.receive(h.ready('1.7.0'));assert.equal(h.document.getElementById('pricingWorkbenchFrame').hidden,false);
});
test('host bridge ignores legacy traffic and only exposes settings in its own extension',async()=>{
 const messages=[],runtime=[],writes=[],store={temuWorkbenchSettings:{fixed:'9',otherSetting:'kept'}};let listener;
 const location={origin:'http://127.0.0.1:8787',port:'8787',hostname:'127.0.0.1'};
 const window={addEventListener:(name,fn)=>listener=fn,postMessage:data=>messages.push(data)};window.top=window;
 const chrome={runtime:{sendMessage:async data=>{runtime.push(data);},getURL:value=>'chrome-extension://self/'+value,getManifest:()=>({version:'1.6.48.44'})},storage:{local:{get:async()=>store,set:async data=>{writes.push(data);Object.assign(store,data);}}}};
 vm.runInNewContext(bridgeCode,{window,location,chrome});
 const send=data=>listener({source:window,origin:location.origin,data});
 send({source:'temu-pricing-workbench',type:'temuPricingWorkbenchSettingsSave',settings:{fixed:'1'}});await new Promise(setImmediate);assert.equal(writes.length,0);
 send({source:'temu-api-pricing-workbench',engine:'api-price',type:'temuPricingWorkbenchSettingsSave',settings:{fixed:'4',cookie:'must not pass'}});await new Promise(setImmediate);
 assert.equal(store.temuWorkbenchSettings.fixed,'4');assert.equal(store.temuWorkbenchSettings.otherSetting,'kept');assert.equal(store.temuWorkbenchSettings.cookie,undefined);
 assert.equal(runtime.length,1);assert.equal(messages[0].engine,'api-price');
});
