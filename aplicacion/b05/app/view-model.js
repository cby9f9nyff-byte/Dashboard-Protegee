// Agregación descriptiva de pantalla. No calcula prioridades ni modifica datos.
import {timestampMicros} from './contract.js';
export function hourlySeries(timeline,cutISO){
  const cutMicro=timestampMicros(cutISO),hourMicro=3600000000n,startMicro=cutMicro-24n*hourMicro;
  const cut=Date.parse(cutISO),start=cut-86400000,bins=Array(24).fill(0);
  for(const e of timeline){
    const time=timestampMicros(e.recorded_at);
    if(time>startMicro&&time<=cutMicro){
      // (inicio,fin]: justo en el extremo horario pertenece al intervalo anterior.
      const index=Number((time-startMicro-1n)/hourMicro);bins[index]++;
    }
  }
  // start/cut en ms se usan sólo para etiquetas de pantalla, no para clasificar eventos.
  return{start,cut,bins,total:bins.reduce((a,b)=>a+b,0)};
}
export function filterZones(zones,{source='',search='',technical=''}={}){const q=search.toLocaleLowerCase('es-MX').trim();return zones.filter(z=>z.scope.zone!==null&&(!source||z.scope.source===source)&&(!q||`${z.scope.account} ${z.scope.zone}`.toLocaleLowerCase('es-MX').includes(q))&&(!technical||z.salud_s45.semaforo_mantenimiento===technical));}

// Presentación Fase B: consume resultados existentes. Ninguna función clasifica salud.
export const scopeKey=scope=>JSON.stringify([scope.source,scope.account,scope.zone]);
export const eventKey=event=>JSON.stringify(event.identity);
const ordered=(a,b)=>{const x=Array.from(a),y=Array.from(b);for(let i=0;i<Math.min(x.length,y.length);i++){const d=x[i].codePointAt(0)-y[i].codePointAt(0);if(d)return d;}return x.length-y.length;};
function checkWindow(w){if(w!=='24h'&&w!=='7d')throw new RangeError('Ventana desconocida');}
const query=f=>String(f?.search||'').trim().toLocaleLowerCase('es-MX');
function matches(scope,filters={},accountOnly=false){
  const q=query(filters),account=String(filters.account||'').trim().toLocaleLowerCase('es-MX'),zone=String(filters.zone||'').trim();
  return(!filters.source||scope.source===filters.source)
    &&(!account||scope.account.toLocaleLowerCase('es-MX').includes(account))
    &&(accountOnly||!zone||scope.zone===zone)
    &&(!q||(accountOnly?scope.account:`${scope.account} ${scope.zone??''}`).toLocaleLowerCase('es-MX').includes(q));
}
export function windowContext(snapshot,w){checkWindow(w);const raw=snapshot.engine_payload;return Object.freeze({key:w,label:w==='24h'?'Últimas 24 horas móviles':'Últimos 7 días móviles',start:raw.ventanas[w].inicio_excluido,end:raw.ventanas[w].fin_incluido,cut:raw.fecha_corte,interval:'(inicio, fin]',technicalSource:`engine_payload.familias.zonas.analisis_s45_${w}`,calendar:raw.calendario});}
export function analysisForWindow(snapshot,w){checkWindow(w);return snapshot.engine_payload.familias.zonas[`analisis_s45_${w}`];}
export function eventsForWindow(snapshot,w,filters={}){return analysisForWindow(snapshot,w).timeline.filter(e=>e.en_ventana&&!e.futuro_al_corte&&matches(e,filters));}
export function zoneRows(snapshot,w,filters={}, {includeUnidentified=false}={}){
  const analysis=analysisForWindow(snapshot,w),health=new Map(analysis.estados_zona.map(z=>[scopeKey(z),z]));
  const counts=new Map();
  for(const event of eventsForWindow(snapshot,w)){
    const key=scopeKey(event);
    counts.set(key,(counts.get(key)||0)+1);
  }
  const experiments=new Map(snapshot.experimental_layer?.results.zones.map(row=>[row.source_row_index,row]));
  const sortHistory=snapshot.profile.rule_enablement?.['MAE1.Z01']===true ||
    ['MAE1.Z02','MAE1.Z03'].some(rule=>snapshot.profile.optional_rules?.[rule]);
  const rows=snapshot.zones.filter(z=>(includeUnidentified||z.scope.zone!==null)&&matches(z.scope,filters)).map(z=>{
    const experiment=experiments.get(z.source_row_index)??null;
    return Object.freeze({scope:z.scope,original:z,health:health.get(scopeKey(z.scope))??null,
      bur:z[`bur_${w}`],quality:z.quality[`ventana_${w}`]??null,reportCount:counts.get(scopeKey(z.scope))||0,
      experiment,history:experiment?.priority??z.historical_review});
  });
  return rows.filter(r=>!filters.technical||r.health?.semaforo_mantenimiento===filters.technical)
    .sort((a,b)=>(sortHistory?(historyRank(a.history)-historyRank(b.history)||
      ((b.original.bur_civil.value??-1)-(a.original.bur_civil.value??-1))||
      ((b.original.bur_7d.value??-1)-(a.original.bur_7d.value??-1))):0)||
      ordered(a.scope.source,b.scope.source)||ordered(a.scope.account,b.scope.account)||
      ordered(a.scope.zone??'',b.scope.zone??''));
}
export function summaryForWindow(snapshot,w,filters={}){
  const events=eventsForWindow(snapshot,w,filters),bur=events.filter(e=>e.protocol==='SOFTGUARD'&&e.code==='BUR');
  const zones=zoneRows(snapshot,w,{source:filters.source,search:filters.search,account:filters.account,zone:filters.zone});
  const states={VERDE:0,AMARILLO:0,ROJO:0,SIN_DATOS:0};for(const z of zones)states[z.health?.semaforo_mantenimiento||'SIN_DATOS']++;
  return Object.freeze({reports:events.length,burEvents:bur.length,uniqueZonesWithBur:new Set(bur.filter(e=>e.zone!==null).map(scopeKey)).size,unidentifiedBur:bur.filter(e=>e.zone===null).length,declaredZones:zones.length,noDataZones:states.SIN_DATOS,technicalStates:Object.freeze(states),fullLot:snapshot.totals.windows[w],civil:snapshot.totals.windows.DIA_CIVIL,retainedEvents:snapshot.event_index.length,futureEvents:analysisForWindow(snapshot,w).timeline.filter(e=>e.futuro_al_corte&&matches(e,filters)).length});
}
export function familyRows(snapshot,family,w,filters={}){
  checkWindow(w);if(!['bateria','ac','supervision'].includes(family))throw new RangeError('Familia desconocida');
  const codes={bateria:['low','btr'],ac:['pow','pwr'],supervision:['tst','nsr']}[family],raw=snapshot.engine_payload.familias[family];
  const experiments=new Map(snapshot.experimental_layer?.results.accounts.filter(row=>row.family===family)
    .map(row=>[row.source_row_index,row.review]));
  return snapshot.accounts.filter(a=>a.family===family&&matches(a.scope,filters,true)).map(a=>Object.freeze({
    scope:a.scope,original:a,raw:raw.cuentas[a.source_row_index],
    metrics:Object.freeze(Object.fromEntries(codes.map(c=>[c.toUpperCase(),a.metrics[`reportes_${c}_${w}`]??null]))),
    quality:a.quality[`ventana_${w}`]??null,recurrence7d:a.metrics[`dias_distintos_${codes[0]==='tst'?'nsr':codes[0]}_7d`]??null,
    history:experiments.get(a.source_row_index)??a.historical_review,
  }));
}
export function timelineSeries(snapshot,w,filters={}){
  const context=windowContext(snapshot,w),events=eventsForWindow(snapshot,w,filters),count=w==='24h'?24:7,stepMicro=w==='24h'?3600000000n:86400000000n,start=timestampMicros(context.start),bins=Array(count).fill(0);
  for(const event of events){const delta=timestampMicros(event.recorded_at)-start;if(delta>0n&&delta<=stepMicro*BigInt(count)){const i=Number((delta-1n)/stepMicro);bins[i]++;}}
  return Object.freeze({start:context.start,end:context.end,bins:Object.freeze(bins),stepHours:w==='24h'?1:24,total:bins.reduce((a,b)=>a+b,0),labels:Object.freeze(bins.map((_,i)=>new Date(Date.parse(context.start)+i*Number(stepMicro/1000n)).toISOString()))});
}
export function zoneDetail(snapshot,scope,w){
  const k=scopeKey(scope),row=zoneRows(snapshot,w,{}, {includeUnidentified:true}).find(r=>scopeKey(r.scope)===k);
  if(!row)return null;
  const analysis=analysisForWindow(snapshot,w),allEvents=analysis.timeline.filter(e=>scopeKey(e)===k),selectedEvents=allEvents.filter(e=>e.en_ventana&&!e.futuro_al_corte);
  return Object.freeze({...row,window:windowContext(snapshot,w),allEvents,selectedEvents});
}

// Paginación local sobre una lista de presentación, nunca sobre el contrato recibido.
export function paginate(items,page=1,pageSize=10){
  if(!Array.isArray(items))throw new TypeError('Lista de presentación inválida');
  if(!Number.isSafeInteger(page)||page<1)throw new RangeError('Página inválida');
  if(!Number.isSafeInteger(pageSize)||pageSize<1)throw new RangeError('Tamaño de página inválido');
  const total=items.length,totalPages=Math.max(1,Math.ceil(total/pageSize)),current=Math.min(page,totalPages),offset=(current-1)*pageSize;
  return Object.freeze({items:Object.freeze(items.slice(offset,offset+pageSize)),page:current,pageSize,total,totalPages,start:total?offset+1:0,end:Math.min(offset+pageSize,total)});
}

// Orden de presentación S7.02: prioridades evaluables y bloque gris propio.
function historyRank(review){return({ROJO:0,AMARILLO:1,VERDE:2,DESACTIVADA:3,NO_EVALUABLE:4})[review.state];}
