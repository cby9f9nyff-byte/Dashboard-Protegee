// Presentación local: conserva el contrato completo y escribe contenido externo como texto.
import {timestampMicros} from './contract.js';
import {effectiveFilters} from './state.js';
import {zoneRows,eventsForWindow,summaryForWindow,familyRows,timelineSeries,zoneDetail,scopeKey,paginate} from './view-model.js';

export const meanings=Object.freeze({BUR:'Reporte de alarma de robo',RES:'Restablecimiento registrado',LOW:'Reporte de batería baja',BTR:'Restablecimiento de batería registrado',POW:'Falla de alimentación AC reportada',PWR:'Restablecimiento AC registrado',TST:'Prueba registrada',NSR:'Señal no recibida reportada',CLO:'Cierre o armado registrado',OPN:'Apertura o desarmado registrado'});
export const el=(tag,cls,text)=>{const node=document.createElement(tag);if(cls)node.className=cls;if(text!==undefined)node.textContent=String(text);return node;};
const put=(parent,...children)=>{parent.append(...children);return parent;};
const text=value=>value===null||value===undefined?'No disponible':String(value);
export const stamp=iso=>typeof iso==='string'?iso.replace('T',' ').replace('.000000Z','Z').replace(/Z$/,' UTC'):'No disponible';
const states={VERDE:['green','Verde'],AMARILLO:['yellow','Amarillo'],ROJO:['red','Rojo'],SIN_DATOS:['gray','No evaluable']};
const humanStates={OBSERVADO:'Observado en el lote',AUSENTE:'Dato ausente',SIN_DATOS:'No evaluable',INSUFICIENTE:'Evidencia insuficiente',SUFICIENTE_PARA_REGLAS:'Evidencia suficiente para estas reglas',COBERTURA_DECLARADA:'Cobertura declarada',SIN_REGISTROS_OBSERVADOS:'Sin registros observados',NO_CALCULABLE:'No calculable',NO_EVALUABLE:'No evaluable',DESACTIVADA:'Desactivada',PENDIENTE:'Pendiente',NO_CONFIRMADA:'No confirmada',NO_DEFINIDO:'No definido',PENDIENTE_CONTRATO:'Contrato pendiente'};
const human=value=>humanStates[value]||text(value);
const note=message=>el('p','scope-note',message);
const keyAttribute=(node,name,key)=>{node.setAttribute(name,String(key));return node;};
function badge(health){const state=states[health?.semaforo_mantenimiento];return el('span','badge technical '+(state?.[0]||'gray'),state?.[1]||'No calculable');}
const historyLabels={ROJO:['red','Revisión prioritaria'],AMARILLO:['yellow','Revisión preventiva'],VERDE:['green','Sin criterio activado'],NO_EVALUABLE:['gray','No evaluable'],DESACTIVADA:['gray','Regla no habilitada']};
function historicalBadge(review){const state=historyLabels[review?.state]||['gray','Dato ausente'];return el('span','badge '+state[0],state[1]);}
function historicalCell(review){return put(el('td','historical-cell'),historicalBadge(review),el('small','historical-reason',review.reasons[0]),...(review.warnings?.length?[el('small','historical-warning','Evaluación con límites · consultar evidencia')]:[]));}
function zonalHistory(row){
  if(!row.experiment)return row.original.historical_review;
  const labels={
    'MAE1.Z01': value=>`${text(value)} BUR civil`,
    'MAE1.Z02': value=>`máximo ${text(value)} BUR en 60 min`,
    'MAE1.Z03': value=>`${text(value)} fechas con BUR en 7d`,
  };
  const reviews={'MAE1.Z01':row.original.historical_review,...row.experiment.reviews};
  const reasons=row.history.governing_rules.map(rule=>{
    const review=reviews[rule];
    const brief=review.state==='NO_EVALUABLE'?review.reasons[0]:labels[rule](review.observed_value);
    return `${rule.slice(5)} · ${brief}`;
  });
  return {...row.history,reasons:[reasons.join(' / ')||'Reglas zonales desactivadas.'],
    warnings:row.history.assessment_complete||row.history.state==='DESACTIVADA'?[]:['Evaluación parcial']};
}
function historicalCard(row){
  const review=zonalHistory(row);
  const label=row.experiment?'Prioridad histórica · Z01/Z02/Z03':'Z01 · día civil al corte';
  return put(el('div','historical-card'),el('span','window-tag',label),historicalBadge(review),
    el('p','historical-reason',review.reasons[0]),
    ...(review.warnings?.length?[el('p','historical-warning','Evidencia con límites · consultar detalle')]:[]));
}
function historicalDetail(snapshot,review,actions){
 const body=put(el('section','historical-detail'),el('h3','',`${review.rule_id} · Prioridad de revisión histórica`),historicalBadge(review));
 for(const reason of review.reasons)body.append(el('p','',reason));
 if(review.winning_window){
  const {start_excluded,end_included}=review.winning_window;
  body.append(el('p','',`Hora de máxima concentración: (${stamp(start_excluded)}, ${stamp(end_included)}]`));
 }
 if(review.counts)body.append(el('p','',`${review.counts.reports_24h} reportes en 24h · ${review.counts.reports_7d} en 7d`));
 if(review.coverage?.required_from)body.append(el('p','',`Cobertura requerida desde ${stamp(review.coverage.required_from)} hasta el corte.`));
 if(review.period){const p=review.period;body.append(el('p','',`${review.window==='DIA_CIVIL'?'Hoy hasta el corte · día parcial':'Ventana fija de siete días móviles'}: ${p.start_included?'[':'('}${stamp(p.start)}, ${stamp(p.end)}]`),el('p','',`Fechas civiles de evidencia: ${review.evidence_dates===null?'No disponibles':review.evidence_dates.length?review.evidence_dates.join(' · '):'Ninguna observada'}`),el('p','',`Evidencia negativa suficiente: ${review.negative_evaluable?'sí':'no'}. Cobertura de referencia: ${review.coverage.basis_window}; completa declarada: ${review.coverage.complete_declared?'sí':'no'}.`),el('p','',review.coverage.evidence??'Sin evidencia de cobertura declarada.'));
  for(const warning of review.warnings)body.append(el('p','historical-warning',warning));
 }
 const timeline=snapshot.engine_payload.familias.zonas.analisis_s45_7d.timeline,lookup=new Map(timeline.map(e=>[JSON.stringify(e.identity),e]));
 body.append(el('h3','',`${review.evidence_refs.length} reportes de evidencia de la regla`));
 const list=el('div','evidence-links');for(const ref of review.evidence_refs){const event=lookup.get(JSON.stringify([ref.source,ref.partition,ref.event_id]));if(event)list.append(button(`${event.code} · ${stamp(event.recorded_at)} · ${event.event_id}`,()=>actions.event(event),'row-detail'));}body.append(list);
 return body;
}
function button(label,action,cls='',key=''){const node=el('button',cls,label);node.type='button';node.addEventListener('click',action);if(key)keyAttribute(node,'data-focus-key',key);return node;}
function panel(title,index,...children){return put(el('section','instrument'),put(el('div','panel-heading'),el('h2','',title),el('span','panel-index',index)),...children);}
const iconPaths = {
  activity: 'M3 12h5l3-7 4 14 3-7h3',
  signal: 'M12 3v3m0 12v3M3 12h3m12 0h3M12 8a4 4 0 1 1 0 8 4 4 0 0 1 0-8Z',
  layers: 'm12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5',
  check: 'M12 22s7-3 7-9V5l-7-3-7 3v8c0 6 7 9 7 9Zm-3-10 2 2 4-4',
  review: 'M12 8v5m0 3h.01M12 3l10 17H2L12 3Z',
  battery: 'M2 7h18v10H2zM22 10v4M6 12h5m-2.5-2.5v5',
  power: 'm13 2-9 12h7l-1 8 10-12h-8l1-8Z',
  radio: 'M5 8a10 10 0 0 1 14 0M8 11a6 6 0 0 1 8 0m-5 3a2 2 0 0 1 2 0m-1 3h.01',
};
function icon(name){
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns,'svg');
  svg.setAttribute('class','ui-icon');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  const path = document.createElementNS(ns,'path');
  path.setAttribute('d',iconPaths[name]);
  svg.append(path);
  return svg;
}
function metric(label,value,caption,symbol){
  const heading = put(el('div','metric-label'),el('span','',label),icon(symbol));
  return put(el('article','metric'),heading,el('div','metric-value',text(value)),el('div','metric-caption',caption));
}
function table(headings,rows,label,key=''){
  const wrap=el('div','table-scroll');wrap.tabIndex=0;wrap.setAttribute('role','region');wrap.setAttribute('aria-label',label);if(key)keyAttribute(wrap,'data-region-key',key);
  const node=el('table','data-table');node.append(el('caption','sr-only',label));const header=el('tr');
  for(const item of headings){const h=typeof item==='string'?{label:item}:item;const cell=el('th',h.selected?'selected-period':'',h.label);cell.scope='col';header.append(cell);}
  const body=el('tbody');for(const cells of rows){const row=el('tr');for(const cell of cells)row.append(cell instanceof Node?cell:el('td','',text(cell)));body.append(row);}
  put(node,put(el('thead'),header),body);wrap.append(node);
  if(!rows.length)wrap.append(el('p','empty','Sin coincidencias con los filtros activos. El lote completo se conserva.'));
  return wrap;
}
function who(scope){return put(el('td'),el('span','source',scope.source),el('span','account',scope.account));}
function countCell(metric,selected=false){const cell=el('td','numeric'+(selected?' selected-period':''));cell.append(el('span','count',text(metric?.value)));if(metric?.status!=='OBSERVADO')cell.append(el('small','metric-state',human(metric?.status)));return cell;}
function qualityText(quality){if(!quality)return'Dato de calidad ausente';return`${human(quality.estado)} · cobertura declarada: ${quality.cobertura_completa_declarada===true?'sí':quality.cobertura_completa_declarada===false?'no':'ausente'}`;}
function qualityCell(quality){return el('td','quality-cell',qualityText(quality));}
function currentPage(state,key){return state.presentation?.pages?.[key]||1;}
function pageSlice(rows,state,key){return paginate(rows,currentPage(state,key),state.presentation?.pageSize||10);}
function pagination(page,state,key,actions,unit){
  const root=el('div','pagination');root.setAttribute('aria-label',`Paginación local de ${unit}`);
  const summary=el('span','page-summary',`${page.start}–${page.end} de ${page.total} ${unit} · página ${page.page} de ${page.totalPages}`);summary.setAttribute('role','status');root.append(summary);
  const controls=el('div','page-buttons');const previous=button('Anterior',()=>actions.page?.(key,page.page-1),'',`${key}.previous`);previous.disabled=page.page<=1;previous.setAttribute('aria-label',`Página anterior de ${unit}`);
  const next=button('Siguiente',()=>actions.page?.(key,page.page+1),'',`${key}.next`);next.disabled=page.page>=page.totalPages;next.setAttribute('aria-label',`Página siguiente de ${unit}`);put(controls,previous,next);root.append(controls);
  const label=el('label','page-size','Filas por página '),select=el('select');select.setAttribute('aria-label',`Filas por página de ${unit}`);keyAttribute(select,'data-focus-key',`${key}.size`);
  for(const size of[5,10,20,50]){const option=el('option','',size);option.value=String(size);select.append(option);}select.value=String(page.pageSize);select.addEventListener('change',()=>actions.pageSize?.(Number(select.value)));label.append(select);root.append(label);return root;
}
// Los details conservan claves de estado y no construyen tablas secundarias hasta abrirse.
function lazyDetails(key,title,state,build,cls='panel-body',remember=true){
  const details=el('details',cls);if(remember)keyAttribute(details,'data-disclosure-key',key);const summary=el('summary','',title);if(remember)keyAttribute(summary,'data-focus-key',`disclosure.${key}`);const body=el('div','disclosure-content');put(details,summary,body);
  let built=false;const populate=()=>{if(details.open&&!built){body.append(build());built=true;}};
  if(remember&&(state.presentation?.disclosures?.[`${state.view}:${key}`]===true||state.presentation?.disclosures?.[key]===true)){details.open=true;populate();}
  details.addEventListener('toggle',populate);return details;
}
function fullReasons(health){return health?.motivos?.join(' · ')||'La salida técnica de este ámbito no está disponible.';}
function shortReason(health){const all=health?.motivos;if(!all?.length)return'Salida técnica no disponible';return all.length>1?`${all[0]} (+${all.length-1} motivo${all.length>2?'s':''})`:all[0];}
function detailButton(row,actions,mobile=false){const b=button('Detalle',()=>actions.zone(row.scope),'row-detail',`zone.${mobile?'card':'table'}.${scopeKey(row.scope)}`);b.setAttribute('aria-label',`Detalle de ${row.scope.source}, ${row.scope.account}, zona ${row.scope.zone}`);return b;}
function periodCards(row,state){const root=el('dl','period-counts');for(const[key,label]of[['civil','Día civil'],['24h','24h'],['7d','7d']]){const metric=key==='civil'?row.original.bur_civil:row.original[`bur_${key}`];const box=el('div','period-count'+(state.window===key?' selected-period':''));put(box,el('dt','',label),el('dd','count',text(metric?.value)));if(metric?.status!=='OBSERVADO')box.append(el('small','metric-state',human(metric?.status)));root.append(box);}return root;}
function zoneCards(rows,state,actions){const root=el('div','zone-cards');for(const row of rows){const card=el('article','zone-card');put(card,put(el('div','zone-card-identity'),el('span','source',row.scope.source),el('strong','account',row.scope.account),el('span','zone-code',`Zona ${row.scope.zone}`)),periodCards(row,state),put(el('div','zone-card-tech'),el('span','window-tag',`Técnico S4/S5 · ${state.window}`),badge(row.health)),el('p','zone-reason',shortReason(row.health)),el('p','zone-quality',qualityText(row.quality)),...(row.original.historical_review.execution==='IMPLEMENTADA'||row.original.historical_review.rule_version?[historicalCard(row)]:[]),detailButton(row,actions,true));root.append(card);}if(!rows.length)root.append(el('p','empty','Sin coincidencias con los filtros activos.'));return root;}
function unidentifiedPanel(snapshot,state,actions){
  // Un registro sin zona no se atribuye al filtro de una zona concreta.
  const rows=zoneRows(snapshot,state.window,{...state.filters,zone:'',technical:''},{includeUnidentified:true}).filter(row=>row.scope.zone===null);
  const count=rows.reduce((sum,row)=>sum+(row.bur?.value??0),0),body=el('div','unidentified');
  body.append(el('strong','',`${count} BUR sin zona identificada · ${rows.length} ámbitos de origen/cuenta.`),el('p','',`Fuera del total de zonas únicas. Se conserva la evidencia; los filtros de zona y técnico no se aplican a este bloque${state.filters.zone?' porque no puede atribuirse a esa zona':''}.`));
  for(const row of rows)body.append(button(`Ver ámbito ${row.scope.source} / ${row.scope.account}`,()=>actions.zone(row.scope),'',`unidentified.${scopeKey(row.scope)}`));
  return panel('Sin zona identificada',state.window.toUpperCase(),body);
}
// Componente único usado por Inicio y por Zonas; sólo cambia la clave de página.
function zonalComponent(snapshot,state,actions){
 const key=`zones.${state.view}`,all=zoneRows(snapshot,state.window,state.filters);
 const context=summaryForWindow(snapshot,state.window,{...state.filters,technical:''});
 const hasHistory=snapshot.profile.id!=='P0',p2=snapshot.profile.id==='P2';
 const name=p2?'Histórica Z01/Z02/Z03':'Histórica Z01';
 const issues=hasHistory?all.filter(row=>row.history.state==='NO_EVALUABLE'):[];
 const rows=hasHistory?all.filter(row=>row.history.state!=='NO_EVALUABLE'):all;
 function listing(list,pageKey,title,emptyMessage=null){
  if(!list.length&&emptyMessage)return panel(title,state.window.toUpperCase(),note(emptyMessage));
  const page=pageSlice(list,state,pageKey),cells=page.items.map(row=>[who(row.scope),el('td','zone-code',row.scope.zone),countCell(row.original.bur_civil),countCell(row.original.bur_24h,state.window==='24h'),countCell(row.original.bur_7d,state.window==='7d'),...(hasHistory?[historicalCell(zonalHistory(row))]:[]),put(el('td'),badge(row.health)),put(el('td','zone-reason'),el('span','',shortReason(row.health)),el('small','zone-quality',qualityText(row.quality))),put(el('td'),detailButton(row,actions))]);
  const tab=table(['Origen / cuenta','Zona','BUR civil',{label:'BUR 24h',selected:state.window==='24h'},{label:'BUR 7d',selected:state.window==='7d'},...(hasHistory?[p2?'Histórica · Z01/Z02/Z03':'Histórica Z01 · civil']:[]),`Técnico S4/S5 · ${state.window}`,'Motivo técnico y calidad','Evidencia'],cells,'Zonas con sus tres conteos BUR y resultados histórico y técnico separados',pageKey);tab.className+=' zone-desktop';tab.children[0].className+=' zone-table'+(hasHistory?' zone-table-p1':'');
  return panel(title,state.window.toUpperCase(),tab,zoneCards(page.items,state,actions),pagination(page,state,pageKey,actions,'zonas'));
 }
 const root=el('div','zone-presentation'),unidentifiedCount=summaryForWindow(snapshot,state.window,{...state.filters,zone:'',technical:''}).unidentifiedBur;
 root.append(el('div','history-note',`${p2?'Prioridad experimental: Z01 usa día civil; Z02 y Z03 consultan 7d. El resultado técnico se muestra por separado.':hasHistory?'Histórica experimental: Z01 usa día civil; B01 usa 7d por cuenta en Telemetría. Revisión de reportes, sin diagnóstico ni despacho.':'Histórica: Z01/B01 desactivadas en P0, separadas del técnico.'} ${unidentifiedCount} BUR sin zona por origen/cuenta, no atribuibles a un filtro zonal.`));
 if(hasHistory){const counts=Object.fromEntries(['ROJO','AMARILLO','VERDE','NO_EVALUABLE','DESACTIVADA'].map(k=>[k,all.filter(r=>r.history.state===k).length]));root.append(el('p','historical-summary',`${name} del contexto: ${counts.ROJO} prioritaria · ${counts.AMARILLO} preventiva · ${counts.VERDE} sin criterio · ${counts.NO_EVALUABLE} no evaluable · ${counts.DESACTIVADA} no habilitada.`));}
 root.append(note(`${all.length} de ${context.declaredZones} zonas del contexto tras el filtro técnico. Ceros observados conservados. Verde no certifica salud física.`),listing(rows,key,hasHistory?'Zonas · revisión histórica y técnico independiente':'Zonas · técnico y evidencia',hasHistory?(issues.length?`${issues.length} zonas están en el bloque histórico no evaluable siguiente; no se han eliminado sus eventos.`:'Sin zonas identificadas que coincidan con los filtros de esta consulta. El lote completo se conserva.'):null));
 if(hasHistory)root.append(listing(issues,`historyissues.${state.view}`,`${name} no evaluable · ${issues.length} ${issues.length===1?'zona':'zonas'}`,'Sin zonas históricas no evaluables en este contexto de consulta.'));
 root.append(note('Conteos observados del lote: cero no acredita salud. Día civil parcial al corte, últimas 24h y 7d son unidades distintas; la columna resaltada es la ventana seleccionada.'),unidentifiedPanel(snapshot,state,actions));return root;
}
function compactSummary(snapshot,state){
  const summary = summaryForWindow(snapshot,state.window,{...state.filters,technical:''});
  const cards = el('section','metrics compact-metrics');
  cards.setAttribute('aria-label','Resumen del contexto de consulta');
  return put(cards,
    metric('Reportes observados',summary.reports,`Todos los códigos · ${state.window}`,'activity'),
    metric('Reportes BUR',summary.burEvents,`Alarmas de robo registradas · ${state.window}`,'signal'),
    metric('Zonas con BUR',summary.uniqueZonesWithBur,`${summary.declaredZones} zonas consultadas`,'layers'),
    metric('Técnico no evaluable',summary.noDataZones,`Zonas · ${state.window}`,'review')
  );
}
function reviewQueue(snapshot,state,actions){
  const rows = zoneRows(snapshot,state.window,state.filters);
  const flagged = rows.filter(row => ['ROJO','AMARILLO'].includes(row.history?.state));
  const list = el('div','queue-list');
  const visible = flagged.slice(0,4);
  for(const row of visible){
    const {scope, original} = row;
    const metrics = el('div','queue-metrics');
    for(const [label, field] of [['Civil','bur_civil'],['24h','bur_24h'],['7d','bur_7d']]){
      metrics.append(put(el('span'),el('strong','',text(original[field].value)),el('span','',` ${label}`)));
    }
    const statuses = put(el('div','queue-states'),
      el('span','window-tag','Histórica'),historicalBadge(row.history),
      el('span','window-tag','Técnico'),badge(row.health)
    );
    const detail = detailButton(row,actions);
    detail.textContent = 'Evidencia';
    list.append(put(el('article','queue-row'),
      put(el('div'),el('strong','queue-id',`Zona ${scope.zone}`),
        el('span','queue-account',`${scope.source} / ${scope.account}`),metrics,statuses,
        el('p','queue-reason',zonalHistory(row).reasons[0])),
      detail
    ));
  }
  if(!flagged.length){
    const hasRule=snapshot.profile.rule_enablement?.['MAE1.Z01'] ||
      ['MAE1.Z02','MAE1.Z03'].some(rule=>snapshot.profile.optional_rules?.[rule]);
    const message = hasRule
      ? 'Sin coincidencias con los criterios de revisión histórica en esta consulta.'
      : 'Regla no habilitada en el perfil de consulta.';
    list.append(el('p','empty',message));
  }
  return panel('Zonas con prioridad histórica',`${flagged.length} ZONAS`,list,
    put(el('div','panel-footer'),
      el('small','',`BUR civil / 24h / 7d · ${visible.length} de ${flagged.length}`),
      button('Ver todas las zonas',()=>actions.navigate('zonas'),'quick-link','overview.zones')
    )
  );
}
const familyDefinitions = [
  ['bateria','Batería',['LOW','BTR'],'battery'],
  ['ac','Alimentación AC',['POW','PWR'],'power'],
  ['supervision','Supervisión',['TST','NSR'],'radio'],
];
function familyTotals(rows,codes){
  return codes.map(code => rows.reduce((sum,row) => sum+(row.metrics[code]?.value??0),0));
}
function telemetryGlance(snapshot,state,actions){
  const grid = el('div','quick-families');
  for(const [family,title,codes,symbol] of familyDefinitions){
    const rows = familyRows(snapshot,family,state.window,state.filters);
    const totals = familyTotals(rows,codes);
    const item = put(el('div','quick-family'),put(el('h3'),icon(symbol),el('span','',title)));
    const counts = el('p');
    for(const [index,code] of codes.entries()){
      counts.append(el('span','',index ? ` · ${code} ` : `${code} `),el('strong','',totals[index]));
    }
    item.append(counts);
    const rule = familyRule(snapshot,family);
    if(rule){
      const flagged = rows.filter(row => ['ROJO','AMARILLO'].includes(row.history?.state)).length;
      const active = snapshot.profile.rule_enablement?.['MAE1.'+rule] ?? snapshot.profile.optional_rules['MAE1.'+rule];
      item.append(el('p','',active?`${rule} · ${flagged} cuentas con criterio`:`${rule} · desactivada`));
    }
    grid.append(item);
  }
  return panel('Telemetría por cuenta',state.window.toUpperCase(),grid,
    put(el('div','panel-footer'),el('small','','Ámbito de origen y cuenta'),
      button('Ver telemetría',()=>actions.navigate('telemetria'),'quick-link','overview.telemetry')));
}
function qualityGlance(snapshot,state,actions){
  const rows = zoneRows(snapshot,state.window,{...state.filters,technical:''});
  const complete = rows.filter(row => row.health?.cobertura_completa_ventana===true).length;
  const context = rows.filter(row => row.health?.baseline_clear_acreditado===true).length;
  const missing = rows.filter(row => !row.health || row.health.semaforo_mantenimiento==='SIN_DATOS').length;
  const historic = rows.filter(row=>row.history.state==='NO_EVALUABLE').length;
  const summary = put(el('div','quality-glance'),
    put(el('p'),el('strong','',`${complete} / ${rows.length}`),el('span','',' zonas con cobertura declarada completa')),
    put(el('p'),el('strong','',`${context}`),el('span','',' zonas con contexto inicial acreditado')),
    el('p','',`${missing} zonas con evidencia técnica insuficiente · ${state.window}`)
  );
  if(snapshot.profile.id!=='P0')summary.append(el('p','',`${historic} ${historic===1?'zona':'zonas'} con prioridad histórica no evaluable`));
  return panel('Calidad y trazabilidad',state.window.toUpperCase(),summary,
    put(el('div','panel-footer'),el('small','','Cobertura de la consulta'),
      button('Ver calidad',()=>actions.navigate('calidad'),'quick-link','overview.quality')));
}
function summary(snapshot,state,actions){
  return put(el('div','view-stack'),compactSummary(snapshot,state),
    put(el('div','overview-grid'),chart(snapshot,state),reviewQueue(snapshot,state,actions)),
    put(el('div','overview-grid overview-lower'),telemetryGlance(snapshot,state,actions),qualityGlance(snapshot,state,actions)));
}
function zones(snapshot,state,actions){return zonalComponent(snapshot,state,actions);}
function eventRows(events,actions){return events.map(event=>[el('td','event-time',stamp(event.recorded_at)),who(event),el('td','zone-code',event.zone===null?'Sin zona':event.zone),put(el('td'),el('span','event-code',event.code),el('small','meaning',(event.protocol==='SOFTGUARD'?meanings[event.code]:null)||'Código sin significado homologado')),el('td','quality-cell',`${event.time_basis==='SINTETICO'?'Marca sintética':event.time_basis==='RECEPCION_VERIFICADA'?'Recepción verificada':'Marca no verificada'} · ${event.quality_flags.length?event.quality_flags.join(' · '):'Sin banderas declaradas'}`),put(el('td','event-reference'),button('Ver referencia original',()=>actions.event(event),'row-detail',`event.${JSON.stringify(event.identity)}`),el('code','',JSON.stringify(event.identity)))]);}
function eventTable(events,actions,key=''){return table(['Marca registrada / desfase','Origen / cuenta','Zona','Código / significado','Base temporal / calidad','Identidad original'],eventRows(events,actions),'Eventos y referencias originales, tabla desplazable',key);}
function pagedEvents(events,state,actions,key){const page=pageSlice(events,state,key);return put(el('div'),eventTable(page.items,actions,key),pagination(page,state,key,actions,'eventos'));}
function matchesScope(event,filters){const account=String(filters.account||'').trim().toLocaleLowerCase('es-MX'),zone=String(filters.zone||'').trim();return(!filters.source||event.source===filters.source)&&(!account||event.account.toLocaleLowerCase('es-MX').includes(account))&&(!zone||event.zone===zone);}
function events(snapshot,state,actions){
  const selected=eventsForWindow(snapshot,state.window,state.filters),ids=new Set(selected.map(event=>JSON.stringify(event.identity)));
  const context=snapshot.engine_payload.familias.zonas.analisis_s45_7d.timeline.filter(event=>matchesScope(event,state.filters)&&!ids.has(JSON.stringify(event.identity)));
  return put(el('div','view-stack'),panel('Eventos observados en la ventana',`${selected.length} REPORTES`,note('Marcas registradas, no duraciones físicas. La selección conserva origen, partición e ID original.'),pagedEvents(selected,state,actions,'events.selected')),lazyDetails('events.context',`${context.length} registros de contexto o posteriores al corte, conservados fuera de los conteos`,state,()=>pagedEvents(context,state,actions,'events.context')),lazyDetails('events.chart','Gráfica · Frecuencia de reportes registrados (desplegar)',state,()=>chart(snapshot,state)));
}
function chart(snapshot,state){
  const series = timelineSeries(snapshot,state.window,state.filters);
  const box = el('div');
  box.append(put(el('div','chart-meta'),
    el('span','',`${series.total} reportes · todos los códigos`),
    el('span','',`Intervalos de ${series.stepHours} h · UTC`)));
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns,'svg');
  svg.setAttribute('viewBox','0 0 720 168');
  svg.setAttribute('role','img');
  svg.setAttribute('aria-label',`Frecuencia de ${series.total} reportes por marca registrada. Valores disponibles al desplegar el detalle.`);
  function make(tag,attrs){
    const node = document.createElementNS(ns,tag);
    for(const [key,value] of Object.entries(attrs))node.setAttribute(key,String(value));
    return node;
  }
  const max = Math.max(1,...series.bins);
  const width = 670/series.bins.length;
  const levels = [...new Set([max,Math.floor(max/2),0])];
  for(const level of levels){
    const y = 129-110*level/max;
    const line = make('line',{x1:32,x2:709,y1:y,y2:y,class:'grid'});
    const label = make('text',{x:1,y:y+4});
    label.textContent = String(level);
    svg.append(line,label);
  }
  series.bins.forEach((value,index)=>{
    const h = 110*value/max;
    const x = 36+index*width;
    const bar = make('rect',{x,y:129-h,width:width*.72,height:h,rx:3,class:value===max?'bar peak':'bar'});
    const title = make('title',{});
    title.textContent = `Desde ${stamp(series.labels[index])} · ${value} reportes en ${series.stepHours} h`;
    bar.append(title);
    svg.append(bar);
    if(series.bins.length===7 || index%6===0 || index===23){
      const label = make('text',{x:index===23?x+width*.65:x,y:151,'text-anchor':index===23?'end':'start'});
      label.textContent = series.bins.length===7 ? series.labels[index].slice(5,10) : series.labels[index].slice(11,16);
      svg.append(label);
    }
  });
  const values = lazyDetails(`${state.view}.chart.values`,'Ver los valores de la gráfica',state,()=>{
    const grid = el('div','chart-values');
    series.bins.forEach((value,index)=>grid.append(el('span','',
      `Desde ${stamp(series.labels[index])}, inicio excluido · ${value} reportes / ${series.stepHours}h`)));
    return grid;
  });
  box.append(put(el('div','chart'),svg),values);
  return panel('Frecuencia de reportes registrados',state.window.toUpperCase(),box,
    note('Conteo por marca registrada. En 7d, cada barra abarca 24 horas móviles.'));
}
function familySummary(rows,codes){
  const totals = familyTotals(rows,codes);
  const cells = codes.map((code,index)=>put(el('div'),el('strong','',totals[index]),el('span','',`Reportes ${code}`)));
  return put(el('div','family-summary'),...cells,
    put(el('div'),el('strong','',rows.length),el('span','','Cuentas de esta familia')));
}
function familyRule(snapshot,family){
  if(snapshot.profile.id==='P0')return null;
  if(family==='bateria')return 'B01';
  return snapshot.profile.id==='P2'?{ac:'AC02',supervision:'RED02'}[family]:null;
}
function telemetry(snapshot,state,actions){
  const root=el('div','view-stack'),nav=el('nav','family-nav');
  nav.setAttribute('aria-label','Ir a una familia de telemetría');
  for(const [id,title] of familyDefinitions){
    nav.append(button(title,()=>{
      const target=document.getElementById(`family-${id}`);
      if(target){target.tabIndex=-1;target.focus({preventScroll:true});target.scrollIntoView({block:'start'});}
    },'',`family-nav.${id}`));
  }
  root.append(nav);
  const fixedCode={bateria:'LOW',ac:'POW',supervision:'NSR'};
  const captions={
    bateria:'LOW y BTR son reportes por cuenta. B01 conserva las fechas LOW de 7d para priorizar revisión.',
    ac:'POW y PWR se cuentan por separado. Los reportes no acreditan duración física ni porcentaje restaurado.',
    supervision:'TST y NSR son reportes. El cumplimiento TEST requiere un calendario de pruebas programadas.',
  };
  for(const [id,title,codes] of familyDefinitions){
    const key=`family.${id}`,rows=familyRows(snapshot,id,state.window,state.filters),page=pageSlice(rows,state,key);
    const rule=familyRule(snapshot,id), dateCode=fixedCode[id];
    const cells=page.items.map(row=>[
      who(row.scope),...codes.map(code=>countCell(row.metrics[code])),
      el('td','numeric',text(row.raw[`dias_distintos_${dateCode.toLowerCase()}_7d`])),
      ...(rule?[historicalCell(row.history)]:[]),qualityCell(row.quality),
      put(el('td'),button('Ver evidencia',()=>actions.family(id,row),'row-detail',`family.${id}.${JSON.stringify(row.scope)}`))
    ]);
    const basis=rule==='B01'?'fijo 7d':'24h y 7d';
    const headings=['Origen / cuenta',...codes.map(code=>`${code} · ${state.window}`),`Fechas ${dateCode} · fijo 7d`,
      ...(rule?[`Histórica ${rule} · ${basis}`]:[]),'Calidad de cuenta','Referencias'];
    const optional=rule && rule!=='B01'?` ${rule} es experimental y usa ambos conteos de ${dateCode} (24h y 7d).${rule==='AC02'?' Regla provisional de alimentación eléctrica AC del panel; su uso para generar prioridades requiere decisión del supervisor.':''}`:'';
    const section=panel(title+' · origen y cuenta',state.window.toUpperCase(),familySummary(rows,codes),
      note(captions[id]+optional),table(headings,cells,`Reportes de ${title}, independientes por cuenta`,key),
      pagination(page,state,key,actions,'cuentas'));
    section.id=`family-${id}`;
    root.append(section);
  }
  root.append(note('Conteos observados; cero no acredita salud. Cada familia conserva su propia revisión por cuenta. Los filtros que no aplican se conservan para volver a consultas zonales.'));
  return root;
}
function quality(snapshot,state,actions){
  const root=el('div','view-stack'),rows=zoneRows(snapshot,state.window,{...state.filters,technical:''}),issues=rows.filter(row=>!row.health||row.health.semaforo_mantenimiento==='SIN_DATOS'),body=el('div','panel-body');
  const complete = rows.filter(row => row.health?.cobertura_completa_ventana===true).length;
  const baseline = rows.filter(row => row.health?.baseline_clear_acreditado===true).length;
  root.append(put(el('section','metrics quality-metrics'),
    metric('Zonas consultadas',rows.length,'Ámbito de origen, cuenta y zona','layers'),
    metric('Cobertura completa',complete,`Declarada · ${state.window}`,'check'),
    metric('Contexto inicial',baseline,'Zonas con evidencia acreditada','signal'),
    metric('Técnico no evaluable',issues.length,`Zonas · ${state.window}`,'review')
  ));
  if(!issues.length)body.append(el('p','','Sin casos técnicos no evaluables en las zonas consultadas. Esto no certifica salud física.'));
  for(const row of issues){const item=el('article','quality-issue');put(item,el('strong','',`${row.scope.source} / ${row.scope.account} / zona ${row.scope.zone}`),badge(row.health),el('p','',fullReasons(row.health)),button('Ver evidencia de zona',()=>actions.zone(row.scope),'',`quality.${scopeKey(row.scope)}`));body.append(item);}
  if(snapshot.profile.id!=='P0'){
    const p2=snapshot.profile.id==='P2';
    const hasLimits=review=>review?.state==='NO_EVALUABLE' ||
      (review?.state!=='DESACTIVADA' && review?.assessment_complete===false);
    const forZone=row=>[row.original.historical_review,...Object.values(row.experiment?.reviews??{})];
    const hist=rows.filter(row=>forZone(row).some(hasLimits)),box=el('div','panel-body');
    for(const row of hist){
      const limits=forZone(row).filter(hasLimits);
      box.append(put(el('article','historical-quality-issue'),
        el('strong','',`${row.scope.source} / ${row.scope.account} / zona ${row.scope.zone}`),historicalBadge(row.history),
        ...limits.map(r=>el('p','',`${r.rule_id.slice(5)} · ${r.reasons[0]} ${r.warnings.join(' · ')}`)),
        button('Ver evidencia de zona',()=>actions.zone(row.scope))));
    }
    const families=familyDefinitions.filter(([id])=>familyRule(snapshot,id));
    let familyCases=0;
    for(const [id,title] of families){
      const accounts=familyRows(snapshot,id,state.window,{...state.filters,zone:'',technical:''}).filter(row=>hasLimits(row.history));
      familyCases+=accounts.length;
      for(const row of accounts){
        const r=row.history;
        box.append(put(el('article','historical-quality-issue'),
          el('strong','',`${r.rule_id.slice(5)} · ${row.scope.source} / ${row.scope.account}`),historicalBadge(r),
          el('p','',r.reasons[0]),button(`Ver evidencia de ${title.toLowerCase()}`,()=>actions.family(id,row))));
      }
    }
    if(!hist.length&&!familyCases)box.append(el('p','','Sin evaluaciones históricas con límites en esta consulta.'));
    const countLabel=p2?'CASOS CUENTA/FAMILIA':'CUENTAS B01';
    root.append(panel('Evaluaciones históricas con límites',`${hist.length} ZONAS · ${familyCases} ${countLabel}`,
      note('La prioridad zonal es independiente. La consulta por cuenta no aplica el filtro zonal. Un positivo con datos parciales conserva la advertencia.'),box));
  }
  root.append(panel('Casos técnicos no evaluables',`${issues.length} ZONAS · ${state.window}`,body));
  root.append(panel('Cobertura y alcance del contexto',state.window.toUpperCase(),put(el('div','panel-body'),el('p','',`Cobertura completa declarada en ${complete} de ${rows.length} zonas; estado inicial acreditado en ${baseline}. ${snapshot.synthetic?'Son declaraciones sintéticas de prueba.':'La cobertura corresponde a la declaración de la fuente.'} La disponibilidad física requiere verificación independiente.`),el('p','',snapshot.profile.id!=='P0'?'El técnico y la histórica permanecen independientes. Los verdes exigen evidencia suficiente; los positivos parciales conservan advertencias.':'No se confunde un resultado técnico no evaluable con prioridad histórica: Z01/B01 continúan desactivadas en P0.'))),unidentifiedPanel(snapshot,state,actions));
  root.append(lazyDetails('quality.metadata', 'Consultar procedencia y metadatos técnicos', state, () => {
    const fields = [
      ['Instantánea', snapshot.snapshot_id],
      ['Contrato', `${snapshot.contract_id} / ${snapshot.contract_version}`],
      ['Motor', snapshot.engine_payload.version],
      ['Perfil', `${snapshot.profile.id} · ${human(snapshot.profile.execution)}`],
      ['Datos', snapshot.synthetic ? 'Sintéticos' : 'Eventos normalizados'],
      ['Creación del artefacto', stamp(snapshot.generated_at)],
      ['Corte analítico', stamp(snapshot.engine_payload.fecha_corte)],
      ['Validación histórica', human(snapshot.historical_validation)],
      ['Aprobación formal', human(snapshot.formal_approval)],
      ['Ventana técnica visible', state.window],
      ['Acciones externas', 'Desactivadas'],
    ];
    const list = el('dl', 'quality-list');
    for (const [label, value] of fields) {
      const field = el('div');
      field.append(el('dt', '', label), el('dd', '', text(value)));
      list.append(field);
    }
    const metadata = el('div');
    metadata.append(list, el('p', 'quality-detail', `SHA-256 canónico de salida: ${snapshot.engine_payload_sha256}`));
    const layer = snapshot.experimental_layer;
    if (layer) {
      metadata.append(
        el('p', '', `Anexo experimental ${layer.id} · ${layer.version}`),
        el('p', 'quality-detail', `SHA-256 canónico del anexo: ${layer.results_sha256}`),
      );
    }
    metadata.append(el('p', '', 'La huella comprueba coherencia interna, no autoría. ' +
      'La creación del artefacto no equivale a una extracción reciente ni a conexión SoftGuard.'));
    return metadata;
  }));
  root.append(lazyDetails('quality.limits','Consultar limitaciones e incidencias del lote completo',state,()=>{const limits=el('ul','warning-list');for(const limit of snapshot.engine_payload.limites)limits.append(el('li','',limit));for(const[key,value]of Object.entries(snapshot.engine_payload.bloqueados))limits.append(el('li','',`${({falsas_confirmadas:'Falsas alarmas confirmadas',proporcion_administrativa:'Proporción administrativa',cobertura_comentarios:'Cobertura de comentarios',indice_global:'Índice global'})[key]||key}: ${human(value.estado)}. ${value.motivo}`));const incidents=snapshot.engine_payload.familias.zonas[`analisis_s45_${state.window}`]?.incidencias||[];for(const incident of incidents){const item=el('li');put(item,el('span','',`${incident.tipo==='zona_no_identificada'?'Zona no identificada':human(incident.tipo)} · ${text(incident.source)} / ${text(incident.account)}`),el('code','quality-detail',JSON.stringify(incident)));limits.append(item);}return limits;}));return root;
}
export function renderView(snapshot,state,actions){const effective={...state,filters:effectiveFilters(state)};return{inicio:summary,zonas:zones,eventos:events,telemetria:telemetry,calidad:quality}[state.view](snapshot,effective,actions);}

export function zoneContent(snapshot,scope,state,actions){
  const detail=zoneDetail(snapshot,scope,state.window),root=el('div');if(!detail)return el('p','','Ámbito no disponible en este lote.');
  root.append(el('p','identity-full',`${scope.source} / ${scope.account} / ${scope.zone===null?'Sin zona identificada':'Zona '+scope.zone}`),el('div','detail-metrics',`BUR seleccionados (${state.window}): ${text(detail.bur?.value)} · Civil fijo: ${text(detail.original.bur_civil?.value)} · 24h: ${text(detail.original.bur_24h?.value)} · 7d: ${text(detail.original.bur_7d?.value)}`));
  const tech=put(el('div','detail-block'),el('h3','',`Técnico S4/S5 · ${state.window}`),badge(detail.health)),reasons=el('ul');for(const reason of detail.health?.motivos||['Salida ausente: no calculable.'])reasons.append(el('li','',reason));tech.append(reasons);
  if(detail.health)tech.append(el('p','',`Ráfagas registradas: ${text(detail.health.rafagas_registradas)} · intervalos breves observados: ${text(detail.health.pares_intervalo_breve_observado)} · episodios con BUR: ${text(detail.health.episodios_observados_con_bur_en_ventana)}. Valores originales; no diagnóstico físico.`));
  const history=el('div','detail-block');
  if(detail.experiment)history.append(el('h3','','Prioridad histórica combinada'),historicalBadge(detail.history),
    el('p','',zonalHistory(detail).reasons[0]),
    el('p','',detail.history.assessment_complete?'Evidencia suficiente en todas las reglas activas.':'Consultar los límites de evidencia por regla.'));
  history.append(historicalDetail(snapshot,detail.original.historical_review,actions));
  for(const review of Object.values(detail.experiment?.reviews??{}))history.append(historicalDetail(snapshot,review,actions));
  history.append(el('p','','Z01 conserva día civil. B01 se presenta por cuenta en Telemetría y conserva 7d. La ventana seleccionada no cambia esas reglas.'),
    el('p','','La copia salud_s45 original de 7d permanece intacta; la consulta 24h consume su salida específica.'));
  root.append(put(el('div','detail-grid'),tech,history),el('h3','','Calidad de la ventana'),el('p','',`Cobertura completa declarada: ${detail.health?.cobertura_completa_ventana===true?'sí':'no o ausente'}. Estado inicial acreditado: ${detail.health?.baseline_clear_acreditado===true?'sí':'no o ausente'}.`),el('p','',detail.health?.cobertura_evidencia??'Sin evidencia explícita de cobertura.'),el('h3','',`${detail.selectedEvents.length} eventos en la ventana seleccionada`),eventTable(detail.selectedEvents,actions));
  const ids=new Set(detail.selectedEvents.map(event=>JSON.stringify(event.identity))),context=detail.allEvents.filter(event=>!ids.has(JSON.stringify(event.identity)));
  root.append(lazyDetails(`zone.context.${scopeKey(scope)}`,`${context.length} eventos de contexto o posteriores al corte conservados`,state,()=>eventTable(context,actions),'panel-body',false),el('p','quality-detail',`Referencia técnica: engine_payload.familias.zonas.analisis_s45_${state.window}.estados_zona · identidad ${scopeKey(scope)}`));return root;
}
export function eventContent(event,snapshot,state){
  const origin=snapshot.engine_payload.familias.zonas.analisis_s45_24h.timeline.includes(event)?'24h':'7d',window=snapshot.engine_payload.ventanas[state.window],time=timestampMicros(event.recorded_at),selected=time>timestampMicros(window.inicio_excluido)&&time<=timestampMicros(window.fin_incluido),root=el('div'),dl=el('dl','quality-list');
  for(const[label,value]of[['Origen',event.source],['Partición original',event.partition],['ID original',event.event_id],['Cuenta',event.account],['Zona',event.zone],['Equipo declarado',event.device],['Protocolo declarado',event.protocol],['Código',event.code],['Significado',(event.protocol==='SOFTGUARD'?meanings[event.code]:null)||'Sin homologación comprobada'],['Marca original',event.recorded_at],['Base temporal',event.time_basis],['Ventana de la salida original',origin],['Flag original en_ventana',event.en_ventana?'sí':'no'],['Dentro de la consulta '+state.window,selected?'sí':'no'],['Futuro al corte',event.futuro_al_corte?'sí':'no'],['Calidad declarada',event.quality_flags.join(' · ')||'Sin banderas declaradas']])put(dl,put(el('div'),el('dt','',label),el('dd','',text(value))));
  root.append(dl,el('p','','La identidad original no se cambia al filtrar. La marca registrada no equivale a una duración física exacta.'));return root;
}
export function familyContent(snapshot,family,row,state,actions){
  const root=el('div'),titles={bateria:'Batería',ac:'Alimentación AC',supervision:'Supervisión'};root.append(el('p','identity-full',`${row.scope.source} / ${row.scope.account} · ${titles[family]} · ${state.window}`),el('p','',qualityText(row.quality)),el('p','',row.quality?.evidencia_cobertura??'Sin evidencia de cobertura.'),el('p','',row.quality?.interpretacion_cero??'Dato ausente no equivale a cero.'));
  if(row.history)root.append(historicalDetail(snapshot,row.history,actions));
  if(family==='ac')root.append(el('p','history-note','AC02 conserva una regla provisional sobre reportes de alimentación eléctrica AC del panel. La prioridad requiere decisión del supervisor.'));
  const labels={persistencia:'Persistencia física de batería',duracion_fisica_corte:'Duración física de corte AC',porcentaje_restaurado:'Porcentaje de incidentes restaurados',cumplimiento_test:'Cumplimiento del horario TEST',estado_red:'Estado físico de red',revision_experimental:'Bandera experimental original del motor 5.3'};
  for(const[key,title]of Object.entries(labels)){const value=row.raw[key];if(value&&typeof value==='object')root.append(el('h3','',title),el('p','',`${human(value.estado)} · ${value.motivo??'Regla experimental no aprobada.'}`));}
  const dates=family==='bateria'?row.raw.fechas_locales_low_7d:family==='ac'?row.raw.fechas_locales_pow_7d:row.raw.fechas_locales_nsr_7d;
  root.append(el('h3','','Fechas observadas · ventana fija 7d'),el('p','',dates===null?'Calendario ausente: fechas no disponibles.':Array.isArray(dates)?dates.length?dates.map(date=>typeof date==='string'?date:'Fecha no interpretable').join(' · '):'Ninguna fecha observada en el lote.':'Dato ausente.'));
  const latestKeys={bateria:['low','btr'],ac:['pow','pwr'],supervision:['tst','nsr']}[family];for(const code of latestKeys)root.append(el('p','',`Última marca ${code.toUpperCase()} · 7d: ${stamp(row.raw[`ultima_marca_${code}_7d`])}`));
  const codes={bateria:['LOW','BTR'],ac:['POW','PWR'],supervision:['TST','NSR']}[family],events=eventsForWindow(snapshot,state.window).filter(event=>event.source===row.scope.source&&event.account===row.scope.account&&event.protocol==='SOFTGUARD'&&codes.includes(event.code));
  root.append(el('h3','',`${events.length} reportes con referencia original en la ventana`),eventTable(events,actions));
  if(family==='supervision'){
    root.append(el('h3','','Actividad posterior a NSR · salida fija 7d'),el('p','','Las categorías de actividad posterior pueden solaparse; no prueban restauración de red ni cumplimiento TEST.'));
    const observations=row.raw.actividad_posterior_nsr;if(Array.isArray(observations)&&observations.length){const list=el('ul');for(const observation of observations){if(!observation||typeof observation!=='object'){list.append(el('li','','Observación no interpretable; consultar campos originales.'));continue;}const item=el('li');item.append(el('strong','',`NSR ${JSON.stringify(observation.identity_nsr??null)} · ${stamp(observation.recorded_at_nsr)}`));for(const[field,label]of[['tst_posterior_observado','Prueba TST posterior'],['otra_senal_posterior_observada','Otra señal posterior']]){const later=observation[field];item.append(el('p','',later&&typeof later==='object'?`${label}: ${text(later.code)} · ${stamp(later.recorded_at)} · referencia ${JSON.stringify(later.identity)}`:`${label}: sin registro posterior declarado.`));}item.append(el('p','',observation.limite??'No acredita restauración física.'));list.append(item);}root.append(list);}else root.append(el('p','','Sin observaciones posteriores declaradas en esta salida.'));
  }
  root.append(lazyDetails(`family.raw.${family}.${JSON.stringify(row.scope)}`,'Consultar campos y referencias originales de la familia',state,()=>el('pre','quality-detail',JSON.stringify(row.raw,null,2)),'panel-body',false));return root;
}
export function helpContent(actions){
  const root=el('div');root.append(el('p','','PROTEGE // MONITOR B0.5. Inicio destaca las zonas con prioridad y su evidencia. Consulta todos los ámbitos en Zonas, las marcas originales en Eventos y las familias por cuenta en Telemetría.'));
  const grid=el('div','glossary-grid');for(const[code,meaning]of Object.entries(meanings))grid.append(put(el('div','glossary-item'),el('b','',code),el('p','',meaning)));
  root.append(grid,el('h3','','Estados y ventanas'),el('p','','Las reglas Z01, Z02 y Z03 orientan la revisión histórica por zona. B01, AC02 y RED02 se consultan por familia y cuenta. Los umbrales son provisionales. AC02 estudia reportes de alimentación eléctrica AC del panel y su uso para prioridades requiere decisión del supervisor. Técnico S4/S5 conserva su resultado específico para 24h o 7d y sus motivos.'),el('p','','Cero observado es un conteo de 0 en el lote. Dato ausente indica falta de valor. Una regla desactivada queda fuera del cálculo. No calculable indica que faltan condiciones o evidencia.'),el('p','','Los conteos civil, 24h y 7d se conservan juntos en las zonas. Día civil es parcial al corte y necesita calendario. Las últimas 24h y 7d son móviles. Las fechas LOW conservan su ventana fija de 7d. Una zona puede contener varios sensores.'),el('h3','','Filtros y páginas'),el('p','','Origen y cuenta se comparten. Zona se aplica a las consultas zonales y se conserva sin aplicar en Telemetría. Técnico se aplica a las listas de Inicio y Zonas. El resumen indica cuáles filtros están activos.'),el('p','','La paginación de pantalla recorre una instantánea completa y validada. Los registros conservan su identidad original. La atención de alarmas sigue su protocolo habitual.'),el('h3','','Datos y actualización'),el('p','','El corte indica hasta dónde llegan los datos. La última actualización indica cuándo cambió el lote visible. La última comprobación HTTP indica cuándo se consultó la fuente. Ante un fallo permanece el último lote válido con un aviso de posible desactualización.'),el('h3','','Apariencia'),el('p','','Fósforo y Cian cambian la apariencia. Reducir textura y brillo atenúa la decoración.'));
  if(actions.development)root.append(put(el('div','action-row'),button('Abrir ejemplo P1',()=>actions.fixture('p1')),button('Abrir ejemplo P2',()=>actions.fixture('p2'))));
  return root;
}
