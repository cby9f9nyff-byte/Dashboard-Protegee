// Consulta y estado de presentación locales. No modifica la instantánea analítica.
export const VIEWS=Object.freeze(['inicio','zonas','eventos','telemetria','calidad','seguimiento']);
export const WINDOWS=Object.freeze(['24h','7d']);
export const PAGE_SIZES=Object.freeze([5,10,20,50]);
const defaults=Object.freeze({source:'',search:'',technical:'',account:'',zone:''});
const techStates=['','VERDE','AMARILLO','ROJO','SIN_DATOS'];
const empty=()=>Object.freeze({});
const initialPresentation=()=>Object.freeze({pages:empty(),pageSize:10,disclosures:empty(),regionScroll:empty()});
const natural=value=>Number.isSafeInteger(value)&&value>=0;
function keyText(key){if(typeof key!=='string'||key.length===0||key.length>8192)throw new TypeError('Clave de presentación inválida');}

// El origen y la cuenta se comparten. Una zona nunca se reinterpreta como cuenta.
export function effectiveFilters(state){
  const f=state.filters||{},zonal=state.view!=='telemetria';
  return Object.freeze({source:f.source||'',account:String(f.account||'').trim(),zone:zonal?String(f.zone||'').trim():'',technical:['inicio','zonas'].includes(state.view)?(f.technical||''):''});
}
export function filterScope(state){
  const f=state.filters||{},effective=effectiveFilters(state),applied=[],inactive=[];
  for(const [key,label] of [['source','Origen'],['account','Cuenta contiene'],['zone','Zona exacta'],['technical','Técnico']]){
    const value=['account','zone'].includes(key)?String(f[key]||'').trim():(f[key]||'');if(!value)continue;
    if(effective[key])applied.push(Object.freeze({key,label,value}));
    else inactive.push(Object.freeze({key,label,value,reason:key==='zone'?'No aplica a familias: los reportes se agrupan por origen y cuenta, sin dimensión de zona.':'No aplica a esta vista: el filtro técnico se usa sólo en Inicio y Zonas.'}));
  }
  if(f.search)inactive.push(Object.freeze({key:'search',label:'Consulta heredada',value:f.search,reason:'La interfaz B0.2 usa los campos Cuenta y Zona por separado; este filtro heredado no se aplica.'}));
  return Object.freeze({applied:Object.freeze(applied),inactive:Object.freeze(inactive)});
}
export function presentationKey(state,key){
  keyText(key);const f=effectiveFilters(state);
  return JSON.stringify([state.view,state.window,f.source,f.account,f.zone,f.technical,key]);
}
export function createViewState(){
  let state=Object.freeze({view:'inicio',window:'24h',filters:defaults,presentation:initialPresentation()});
  const listeners=new Set();
  const set=patch=>{state=Object.freeze({...state,...patch});for(const fn of listeners)fn(state);return state;};
  const presentation=patch=>Object.freeze({...state.presentation,...patch});
  const resetPages=()=>presentation({pages:empty()});
  return Object.freeze({
    getState:()=>state,
    subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);},
    navigate(view){if(!VIEWS.includes(view))throw new RangeError('Vista desconocida');return view===state.view?state:set({view});},
    setWindow(window){if(!WINDOWS.includes(window))throw new RangeError('Ventana desconocida');return window===state.window?state:set({window,presentation:resetPages()});},
    setFilters(patch){
      for(const k of Object.keys(patch))if(!Object.hasOwn(defaults,k))throw new RangeError('Filtro desconocido');
      for(const v of Object.values(patch))if(typeof v!=='string')throw new TypeError('Filtro no textual');
      if(patch.technical!==undefined&&!techStates.includes(patch.technical))throw new RangeError('Estado técnico desconocido');
      if(Object.entries(patch).every(([k,v])=>state.filters[k]===v))return state;
      return set({filters:Object.freeze({...state.filters,...patch}),presentation:resetPages()});
    },
    resetFilters(){return set({filters:defaults,presentation:resetPages()});},
    setPage(key,page){keyText(key);if(!natural(page)||page<1)throw new RangeError('Página inválida');if(state.presentation.pages[key]===page)return state;return set({presentation:presentation({pages:Object.freeze({...state.presentation.pages,[key]:page})})});},
    setPageSize(pageSize){if(!PAGE_SIZES.includes(pageSize))throw new RangeError('Tamaño de página no admitido');if(state.presentation.pageSize===pageSize)return state;return set({presentation:presentation({pageSize,pages:empty()})});},
    setDisclosure(key,open){keyText(key);if(typeof open!=='boolean')throw new TypeError('Despliegue no booleano');if(state.presentation.disclosures[key]===open)return state;return set({presentation:presentation({disclosures:Object.freeze({...state.presentation.disclosures,[key]:open})})});},
    setRegionScroll(key,position){keyText(key);if(!position||!Number.isFinite(position.left)||!Number.isFinite(position.top)||position.left<0||position.top<0)throw new RangeError('Posición inválida');const previous=state.presentation.regionScroll[key];if(previous?.left===position.left&&previous?.top===position.top)return state;return set({presentation:presentation({regionScroll:Object.freeze({...state.presentation.regionScroll,[key]:Object.freeze({left:position.left,top:position.top})})})});}
  });
}
