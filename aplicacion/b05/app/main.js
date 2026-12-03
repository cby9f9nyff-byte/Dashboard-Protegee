// Estado de consulta y de presentación separados de la instantánea analítica.
import {createSyntheticProvider,createFileProvider,createSnapshotStore} from './provider.js';
import {createHttpProvider,createHttpRefresh} from './http-snapshots.js';
import {createFollowUpStore,FOLLOW_UP_STORAGE_KEY} from './follow-up.js';
import {followUpControl,followUpPage} from './follow-up-view.js';
import {createViewState,VIEWS,filterScope,presentationKey} from './state.js';
import {windowContext} from './view-model.js';
import {DEFAULT_RUNTIME,assertNormalSnapshot,emptySourceState,readRuntimeConfig} from './source-config.js';
import {el,stamp,renderView,zoneContent,eventContent,familyContent,helpContent} from './components.js';
const $=id=>document.getElementById(id);
const query=createViewState();
// La app guarda la posición por consulta. El navegador no debe restaurar la de otra vista.
history.scrollRestoration='manual';
let runtime=DEFAULT_RUNTIME;
let configurationError=null;
const store=createSnapshotStore(createFileProvider(),{acceptSnapshot:snapshot=>{if(!runtime.development)assertNormalSnapshot(snapshot);},onSubscriberError:error=>{
  console.error('Error de presentación',error);
  $('error-box').hidden=false;
  $('error-box').textContent='No se pudo presentar el lote. Sus datos no se sustituyeron por ceros.';
}});
const refresh=createHttpRefresh({provider:{read:options=>{
  if(!runtime.snapshot_url)throw new Error('Fuente de datos no configurada');
  return createHttpProvider({url:runtime.snapshot_url}).read(options);
}},store});
let httpStream='';
let storage;
try{storage=window.localStorage;}catch{}
const followUp=createFollowUpStore({storage,locks:navigator.locks});
window.addEventListener('storage',event=>{
  if(event.storageArea===storage&&(event.key===FOLLOW_UP_STORAGE_KEY||event.key===null)){
    try{followUp.reload();}catch{}
  }
});
const titles={inicio:'Panorama de señales',zonas:'Consulta de zonas',eventos:'Eventos y cronología',telemetria:'Telemetría por familias',calidad:'Calidad y cobertura',seguimiento:'Seguimiento'};
const dialogStack=[],positions=new Map();
let visibleSnapshot=null,lastState=null,rendering=false,renderQueued=false;
let recordedHttpSnapshot=null;
const pendingObservations=new WeakSet();
function layoutSignature(s){return JSON.stringify([s.view,s.window,s.filters,s.presentation.pages,s.presentation.pageSize]);}
function positionKey(s){return presentationKey(s,'outer');}
function restoreFocus(key){if(!key)return;const target=[...document.querySelectorAll('#view-content [data-focus-key]')].find(e=>e.dataset.focusKey===key);if(target&&!target.disabled)target.focus({preventScroll:true});else if(target?.disabled){const region=target.closest('.pagination');if(region){region.tabIndex=-1;region.focus({preventScroll:true});}}}
function capture(){
  if(!lastState)return;
  positions.set(positionKey(lastState),window.scrollY);
  for(const d of document.querySelectorAll('#view-content details[data-disclosure-key]'))query.setDisclosure(`${lastState.view}:${d.dataset.disclosureKey}`,d.open);
  for(const r of document.querySelectorAll('#view-content [data-region-key]'))query.setRegionScroll(presentationKey(lastState,r.dataset.regionKey),{left:r.scrollLeft,top:r.scrollTop});
}
function updateDetailCut(){
  const snapshot=dialogStack.at(-1)?.snapshot;
  const label=$('detail-cut');
  label.hidden=!snapshot;
  if(!snapshot)return;
  const {snapshot:current,source}=store.getState();
  const phase=refresh.getState().phase;
  const changed=snapshot!==current?' Hay una instantánea distinta en la vista principal. Cierra y vuelve a abrir para consultarla.':'';
  const stale=source==='http'&&['stale','off'].includes(phase)?' Los datos de la fuente HTTP pueden estar desactualizados.':'';
  const message=`Detalle del corte ${stamp(snapshot.engine_payload.fecha_corte)}.${changed}${stale}`;
  if(label.textContent!==message)label.textContent=message;
}
function displayDialog(frame){$('detail-title').textContent=frame.title;$('detail-content').replaceChildren();if(dialogStack.length>1){const back=el('button','','← Volver al detalle anterior');back.type='button';back.addEventListener('click',()=>{dialogStack.pop();displayDialog(dialogStack.at(-1));});$('detail-content').append(back);}$('detail-content').append(frame.content);updateDetailCut();}
function showDialog(title,content,snapshot=null){if(!$('detail-dialog').open)dialogStack.length=0;dialogStack.push({title,content,snapshot});displayDialog(dialogStack.at(-1));if(!$('detail-dialog').open)$('detail-dialog').showModal();}
function navigate(view){
  if(!VIEWS.includes(view))return;
  if(location.hash!==`#${view}`)history.pushState(null,'',`#${view}`);
  query.navigate(view);
}
function openEvent(event,snapshot,state){
  showDialog('Referencia original del evento',eventContent(event,snapshot,state),snapshot);
}
function trackingControl(scope,pinnedSnapshot=store.getState().snapshot){
  return followUpControl(followUp,scope,()=>{
    const {source,snapshot}=store.getState();
    if(source==='http'&&refresh.getState().phase==='connected'){
      if(snapshot!==pinnedSnapshot)throw new Error('El corte cambió. Cierra y abre de nuevo el detalle para iniciar con el corte vigente.');
      return {snapshot,stream:httpStream};
    }
    return {};
  });
}
function openEvidence(title,build,scope){
  const snapshot=store.getState().snapshot;
  const state=query.getState();
  const detailActions={...actions,event:event=>openEvent(event,snapshot,state)};
  const content=build(snapshot,state,detailActions);
  if(scope)content.prepend(trackingControl(scope,snapshot));
  showDialog(title,content,snapshot);
}
async function loadFixture(id){
  if(!runtime.development)throw new Error('Los ejemplos requieren el entorno de desarrollo');
  refresh.stop();
  if($('detail-dialog').open)$('detail-dialog').close();
  const payload=await createSyntheticProvider().readFixture(id);
  const bytes=new TextEncoder().encode(payload.text);
  return store.loadFile({name:payload.name,size:bytes.byteLength,arrayBuffer:async()=>bytes.buffer});
}
const actions={
  navigate,
  zone:scope=>openEvidence('Detalle de zona',(snapshot,state,a)=>zoneContent(snapshot,scope,state,a),scope.zone===null?null:scope),
  event:event=>openEvent(event,store.getState().snapshot,query.getState()),
  family:(id,row)=>openEvidence('Evidencia de familia',(snapshot,state,a)=>familyContent(snapshot,id,row,state,a),{...row.scope,family:id}),
  fixture:loadFixture,page:(key,n)=>query.setPage(key,n),pageSize:n=>query.setPageSize(n),
};
function clearFilter(key){
  query.setFilters({[key]:''});
  const target=$(({source:'source-filter',account:'account-filter',zone:'zone-filter',technical:'technical-filter'})[key]);
  ($('filters-disclosure').open&&target&&!target.disabled?target:$('filters-summary')).focus({preventScroll:true});
}
function syncControls(s){
  const tracking=s.view==='seguimiento';
  document.querySelector('.window-switch').hidden=tracking;
  for(const id of ['filters-disclosure','active-filters','window-interval'])$(id).hidden=tracking;
  for(const [key,id]of[['source','source-filter'],['account','account-filter'],['zone','zone-filter'],['technical','technical-filter']])$(id).value=s.filters[key]||'';
  $('zone-filter').disabled=s.view==='telemetria';
  $('technical-filter').disabled=!['inicio','zonas'].includes(s.view);
  for(const w of ['24h','7d'])$(`window-${w}`).setAttribute('aria-pressed',String(w===s.window));
  const scope=filterScope(s);$('active-filters').replaceChildren();
  if(!scope.applied.length)$('active-filters').append(el('span','filter-default','Consulta sin filtros aplicados'));
  for(const f of scope.applied){const chip=el('button','filter-chip',`${f.label}: ${f.value} ×`);chip.type='button';chip.setAttribute('aria-label',`Quitar filtro ${f.label}: ${f.value}`);chip.addEventListener('click',()=>clearFilter(f.key));$('active-filters').append(chip);}
  $('inactive-filters').hidden=tracking||!scope.inactive.length;
  $('inactive-filters').replaceChildren();
  for(const f of scope.inactive){const line=el('div');line.append(el('span','',`${f.label}: ${f.value} · Conservado, sin aplicar. ${f.reason} `));const clear=el('button','text-button','Quitar');clear.type='button';clear.setAttribute('aria-label',`Quitar filtro conservado ${f.label}: ${f.value}`);clear.addEventListener('click',()=>clearFilter(f.key));line.append(clear);$('inactive-filters').append(line);}
  $('filters-summary').textContent=`Filtros de consulta · ${scope.applied.length} aplicados${scope.inactive.length?` · ${scope.inactive.length} conservados sin aplicar`:''}`;
}
function render(){
  if(rendering){renderQueued=true;return;}rendering=true;
  try{
    const active=document.activeElement;
    const focusKey=active?.closest('#view-content')?active.dataset.focusKey:null;
    const previous=lastState,changedView=previous&&previous.view!==query.getState().view;
    capture();const s=query.getState();lastState=s;
    $('view-title').textContent=titles[s.view];document.title=`PROTEGE · ${titles[s.view]} · B0.5`;
    for(const link of document.querySelectorAll('nav [data-view]')){const selected=link.dataset.view===s.view;link.classList.toggle('active',selected);if(selected)link.setAttribute('aria-current','page');else link.removeAttribute('aria-current');}
    syncControls(s);
    const snapshot=store.getState().snapshot;
    if(s.view==='seguimiento'){
      $('view-content').replaceChildren(followUpPage(followUp.getState(),scope=>showDialog('Gestionar seguimiento',trackingControl(scope))));
    }else if(snapshot){
      const c=windowContext(snapshot,s.window);
      $('window-interval').textContent=`(${stamp(c.start)}, ${stamp(c.end)}] · inicio excluido, corte incluido`;
      $('view-content').replaceChildren(renderView(snapshot,s,actions));
    }else{
      const empty=el('section','empty-source');
      const state=emptySourceState(runtime,refresh.getState().phase,configurationError);
      empty.append(el('h2','',state.title),el('p','',state.message));
      $('view-content').replaceChildren(empty);
    }
    for(const d of document.querySelectorAll('#view-content details[data-disclosure-key]')){const key=`${s.view}:${d.dataset.disclosureKey}`;if(Object.hasOwn(s.presentation.disclosures,key))d.open=s.presentation.disclosures[key];}
    for(const r of document.querySelectorAll('#view-content [data-region-key]')){const saved=s.presentation.regionScroll[presentationKey(s,r.dataset.regionKey)];if(saved){r.scrollLeft=saved.left;r.scrollTop=saved.top;}}
    if(changedView){$('view-title').focus({preventScroll:true});window.scrollTo({top:positions.get(positionKey(s))||0,behavior:'instant'});}else restoreFocus(focusKey);
  }finally{rendering=false;if(renderQueued){renderQueued=false;render();}}
}
let lastSignature=layoutSignature(query.getState());
query.subscribe(s=>{const signature=layoutSignature(s);if(signature!==lastSignature){lastSignature=signature;render();}});
followUp.subscribe(()=>{if(query.getState().view==='seguimiento')render();});
$('view-content').addEventListener('toggle',event=>{const d=event.target;if(d.matches?.('details[data-disclosure-key]')&&lastState)query.setDisclosure(`${lastState.view}:${d.dataset.disclosureKey}`,d.open);},true);
$('view-content').addEventListener('scroll',event=>{const r=event.target;if(r.dataset?.regionKey&&lastState)query.setRegionScroll(presentationKey(lastState,r.dataset.regionKey),{left:r.scrollLeft,top:r.scrollTop});},true);
function profileText(profile){
  if(profile.id==='P0')return 'P0 · Histórica Z01/B01 desactivada';
  const active=rule=>(profile.rule_enablement[rule]??profile.optional_rules[rule])?'activa':'apagada';
  const base=`Z01 ${active('MAE1.Z01')} / B01 ${active('MAE1.B01')}`;
  if(profile.id==='P1')return `P1 · Histórica experimental · ${base}`;
  const optional=Object.keys(profile.optional_rules).filter(rule=>profile.optional_rules[rule])
    .map(rule=>rule.slice(5)).join(', ');
  return `P2 · Experimental · ${base} · ${optional||'opcionales apagadas'}`;
}
function showRefresh(){
  const s=refresh.getState();
  const source=store.getState().source;
  const labels={
    off:source==='http'?'Actualización en pausa. Los datos pueden estar desactualizados.':source==='file'?'Fuente JSON local. Actualización manual.':runtime.snapshot_url?'Fuente HTTP configurada. Actualización en pausa.':'Fuente de datos no configurada',
    connecting:'Conectando a la fuente HTTP…',
    connected:'Fuente HTTP conectada.',
    stale:`No se pudo actualizar. Los datos pueden estar desactualizados. ${s.error}`,
  };
  const label=$('refresh-status');
  const message=configurationError?'Error de configuración de la fuente. '+configurationError:labels[s.phase];
  if(label.textContent!==message)label.textContent=message;
  label.dataset.phase=s.phase;
  $('refresh-check').textContent=`Última comprobación HTTP: ${stamp(s.lastChecked)}`;
  $('refresh-toggle').textContent=s.running?'Pausar actualización':'Activar actualización';
  $('refresh-interval').disabled=s.running||!runtime.snapshot_url||!!configurationError;
  $('refresh-toggle').disabled=!runtime.snapshot_url||!!configurationError;
  updateDetailCut();
  if(configurationError&&!store.getState().snapshot)$('load-status').textContent='Configuración de fuente no disponible';
  if(!store.getState().snapshot&&!rendering)render();
}
refresh.subscribe(status=>{
  showRefresh();
  const {source,snapshot}=store.getState();
  if(status.phase!=='connected'||source!=='http'||snapshot===recordedHttpSnapshot||pendingObservations.has(snapshot))return;
  const observedAt=new Date().toISOString();
  pendingObservations.add(snapshot);
  followUp.withWriteLock(()=>followUp.observe(snapshot,{stream:httpStream,observedAt}))
    .then(()=>{recordedHttpSnapshot=snapshot;})
    // Un fallo local queda visible en Seguimiento y se reintenta en la próxima comprobación válida.
    .catch(()=>{})
    .finally(()=>pendingObservations.delete(snapshot));
});
$('refresh-toggle').addEventListener('click',()=>{
  if(refresh.getState().running){refresh.stop();return;}
  const input=$('refresh-interval');
  if(input.reportValidity())refresh.start(input.valueAsNumber*1000,runtime.snapshot_mode);
});
store.subscribe(s=>{
  const local=s.attempt!=='http';
  $('error-box').hidden=!s.error||!local;
  if(s.error&&local){$('error-box').replaceChildren(el('strong','','No se pudo cargar el nuevo archivo. '),document.createTextNode(s.snapshot?`Se conserva el lote vigente: ${s.name}. `:'No hay una instantánea válida. '));const d=el('details');d.append(el('summary','','Ver causa técnica'),el('p','',s.error),el('p','','Se requiere el contrato analítico 0.4.0 para la fuente normal. Consulta el contrato de integración.'));$('error-box').append(d);}
  const status=s.loading&&local?'Validando resultado JSON…':s.snapshot?`Lote vigente: ${s.name} · ${s.snapshot.event_index.length} eventos conservados`:runtime.snapshot_url?'Esperando el primer resultado válido de la fuente.':'Fuente de datos no configurada';
  if($('load-status').textContent!==status)$('load-status').textContent=status;
  $('load-button').setAttribute('aria-busy',String(s.loading&&local));
  if(s.snapshot&&s.snapshot!==visibleSnapshot){if($('demo-profile'))$('demo-profile').value='';visibleSnapshot=s.snapshot;syncProvenance(s.snapshot);const cfg=s.snapshot.engine_payload.calendario.configuracion;$('profile-label').textContent=runtime.development?profileText(s.snapshot.profile):'Reglas históricas provisionales · AC02 requiere decisión del supervisor';$('cut-label').textContent=`Corte: ${stamp(s.snapshot.engine_payload.fecha_corte)}`;$('calendar-label').textContent=cfg?(cfg.zona_iana||`Offset ${cfg.offset_minutos} min`):'Sin calendario · civil no disponible';$('footer-source').textContent=s.snapshot.snapshot_id;
    $('refresh-updated').textContent=`Última actualización: ${stamp(new Date().toISOString())}`;
    const sources=[...new Set([...s.snapshot.zones.map(z=>z.scope.source),...s.snapshot.accounts.map(a=>a.scope.source)])].sort();$('source-filter').replaceChildren(new Option('Todos',''));for(const source of sources)$('source-filter').append(new Option(source,source));if(query.getState().filters.source&&!sources.includes(query.getState().filters.source)){$('source-filter').append(new Option(`${query.getState().filters.source} (sin coincidencias)`,query.getState().filters.source));}
    if(query.getState().view!=='seguimiento')render();
  }
  showRefresh();
});
for(const [key,id,event]of[['source','source-filter','change'],['account','account-filter','input'],['zone','zone-filter','input'],['technical','technical-filter','change']])$(id).addEventListener(event,()=>query.setFilters({[key]:$(id).value}));
$('clear-filters').addEventListener('click',()=>query.resetFilters());for(const w of ['24h','7d'])$(`window-${w}`).addEventListener('click',()=>query.setWindow(w));
function syncRoute(){
  const view=location.hash.slice(1);
  query.navigate(VIEWS.includes(view)?view:'inicio');
}
window.addEventListener('popstate',syncRoute);
window.addEventListener('hashchange',syncRoute);
for(const link of document.querySelectorAll('nav [data-view]')){
  link.addEventListener('click',event=>{
    if(event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
    event.preventDefault();
    navigate(link.dataset.view);
  });
}
document.querySelector('.skip').addEventListener('click',event=>{event.preventDefault();$('contenido').focus();});
$('help-button').addEventListener('click',()=>showDialog('Glosario y ayuda',helpContent({...actions,development:runtime.development})));$('close-dialog').addEventListener('click',()=>$('detail-dialog').close());$('detail-dialog').addEventListener('close',()=>{dialogStack.length=0;});
$('load-button').addEventListener('click',()=>$('file-input').click());$('file-input').addEventListener('change',async()=>{const f=$('file-input').files?.[0];if(f){refresh.stop();await store.loadFile(f);}$('file-input').value='';});
function setTheme(theme){const safe=theme==='cyan'?'cyan':'phosphor';document.documentElement.dataset.theme=safe;for(const t of ['phosphor','cyan'])$(`theme-${t}`).setAttribute('aria-pressed',String(t===safe));try{localStorage.setItem('protege-theme',safe);}catch{}}
for(const theme of ['phosphor','cyan'])$(`theme-${theme}`).addEventListener('click',()=>setTheme(theme));$('reduce-effects').addEventListener('change',()=>{document.documentElement.classList.toggle('no-effects',$('reduce-effects').checked);try{localStorage.setItem('protege-reduce-effects',String($('reduce-effects').checked));}catch{}});
try{setTheme(localStorage.getItem('protege-theme')||'phosphor');if(localStorage.getItem('protege-reduce-effects')==='true'){$('reduce-effects').checked=true;document.documentElement.classList.add('no-effects');}}catch{}
function syncProvenance(snapshot){
  const synthetic=snapshot?.synthetic===true;
  for(const selector of ['.demo-badge','.synthetic-indicator','.dialog-synthetic'])document.querySelector(selector)?.remove();
  if(!synthetic)return;
  document.querySelector('.header-controls').prepend(el('span','demo-badge','DATOS SINTÉTICOS'));
  document.body.append(el('div','synthetic-indicator','DATOS SINTÉTICOS'));
  document.querySelector('.dialog-heading > div').prepend(el('p','dialog-synthetic','DATOS SINTÉTICOS'));
}
function developmentControls(){
  const label=el('label','demo-profile','Entorno de desarrollo '),select=el('select');
  select.id='demo-profile';select.setAttribute('aria-label','Ejemplo de desarrollo');
  for(const [id,title]of[['','Elegir ejemplo…'],['p1','P1 · Z01/B01'],['p2','P2 · Todas las reglas'],['p2NoCalendar','P2 · Sin calendario'],['default','P0 · Histórica desactivada']])select.append(new Option(title,id));
  label.append(select);document.querySelector('.context-actions').prepend(label);
  select.addEventListener('change',async()=>{const id=select.value;select.value='';if(id){try{await loadFixture(id);}catch(error){$('error-box').hidden=false;$('error-box').textContent=String(error.message);}}});
}
async function initializeSource(){
  try{
    runtime=await readRuntimeConfig();
    $('refresh-interval').value=String(runtime.refresh_interval_seconds);
    if(runtime.development)developmentControls();
    if(runtime.snapshot_url){httpStream=new URL(runtime.snapshot_url,location.href).href;await refresh.start(runtime.refresh_interval_seconds*1000,runtime.snapshot_mode);}
  }catch(error){configurationError=String(error.message);$('error-box').hidden=false;$('error-box').textContent='No se pudo leer la configuración de la fuente. '+configurationError;}
  showRefresh();
}
const initial=location.hash.slice(1);if(VIEWS.includes(initial))query.navigate(initial);else render();
showRefresh();initializeSource();
