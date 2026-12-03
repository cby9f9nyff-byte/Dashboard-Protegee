/** Verificador P1 0.2.0: comprueba declaraciones, referencias y copias.
 * Productor único de prioridades: analitica/historicos_p1.py. No ejecuta código
 * del archivo ni transforma esta comprobación en un API analítico JavaScript.
 */
import {validateSnapshot as validateP0,timestampMicros,canonical,ContractError,P0_INACTIVE_REASON,fitsText,localDay} from './contract-p0.js';
import {P1_IMPLEMENTATION,LEGACY_P1} from './p1-metadata.js';
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const stable=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(stable).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')+'}';
const same=(a,b)=>stable(a)===stable(b);
const sk=x=>JSON.stringify([x.source,x.account,x.zone]);
const eid=x=>JSON.stringify([x.source,x.partition,x.event_id]);
function check(ok,code){if(!ok)throw new ContractError(code);}
function exact(x,keys){check(x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k)),'P1_ESTRUCTURA_INCOMPATIBLE');}
function natural(holder,key){const v=holder[key];check(Number.isSafeInteger(v)&&v>=0&&/^[0-9]+$/.test(canonical(v,holder,key)),'CONTEO_NO_ENTERO');}
function strings(xs){check(Array.isArray(xs)&&xs.every(x=>typeof x==='string'&&x.trim()),'P1_TEXTOS_REQUERIDOS');}
function tree(root){let count=0;const active=new WeakSet();function visit(v,depth){check(++count<=1000000&&depth<=40,'COMPLEJIDAD_EXCEDIDA');if(v===null||typeof v==='boolean')return;if(typeof v==='string'){check(fitsText(v),'TEXTO_EXCEDIDO');return;}if(typeof v==='number'){check(Number.isFinite(v)&&Math.abs(v)<=Number.MAX_SAFE_INTEGER,'NUMERO_NO_SEGURO');return;}check(typeof v==='object','VALOR_NO_JSON');check(!active.has(v),'ESTRUCTURA_CICLICA');active.add(v);const p=Object.getPrototypeOf(v);check(Array.isArray(v)||p===null||p===Object.prototype,'OBJETO_NO_JSON');for(const k of Object.keys(v)){check(!['__proto__','prototype','constructor'].includes(k),'CLAVE_NO_ADMITIDA');visit(v[k],depth+1);}if(Array.isArray(v))check(Object.keys(v).length===v.length,'ARREGLO_INCOMPLETO');active.delete(v);}visit(root,0);}
function freeze(x){if(x&&typeof x==='object'&&!Object.isFrozen(x)){Object.values(x).forEach(freeze);Object.freeze(x);}return x;}
// Proyección exclusiva de validación: reutiliza TODOS los chequeos descriptivos
// P0 sobre el MISMO raw. No se muestra ni se guarda como instantánea.
function p0Projection(s){
 const raw=s.engine_payload,timeline=raw.familias.zonas.analisis_s45_7d.timeline;
 const refs=events=>events.map(e=>({source:e.source,partition:e.partition,event_id:e.event_id}));
 const review=(r,negative,evidence)=>({rule_id:r.rule_id,execution:'DESACTIVADA',state:'DESACTIVADA',observed_value:r.observed_value,negative_evaluable:negative,reasons:[P0_INACTIVE_REASON],evidence_refs:refs(evidence)});
 const p={...s.profile,id:'P0',execution:'DESACTIVADA',implementation_evidence:null};delete p.rule_enablement;
 const result={...s,contract_version:'0.1.0',artifact_kind:'EJEMPLO_CONTRATO',profile:p};delete result.historical_layer;
 result.zones=s.zones.map(z=>({...z,historical_review:review(z.historical_review,z.scope.zone!==null&&z.bur_civil.value!==null&&z.salud_s45.cobertura_completa_ventana===true&&z.salud_s45.calidad_datos==='SUFICIENTE_PARA_REGLAS',timeline.filter(e=>sk(e)===sk(z.scope)&&e.protocol==='SOFTGUARD'&&e.code==='BUR'&&e.en_ventana&&!e.futuro_al_corte))}));
 result.accounts=s.accounts.map(a=>a.family!=='bateria'?a:{...a,historical_review:review(a.historical_review,a.metrics.dias_distintos_low_7d.value!==null&&a.quality.ventana_7d.permite_evaluar_negativo===true,timeline.filter(e=>e.source===a.scope.source&&e.account===a.scope.account&&e.protocol==='SOFTGUARD'&&e.code==='LOW'&&e.en_ventana&&!e.futuro_al_corte))});
 result.totals={...s.totals,historical_execution:'DESACTIVADA',identified_by_state:{DESACTIVADA:s.totals.identified_zones,NO_EVALUABLE:0,VERDE:0,AMARILLO:0,ROJO:0}};
 return result;
}
function verifyMessages(review,{z,value,coverage,scope,cfg}){
 const unit=z?(value===1?'reporte BUR':'reportes BUR')+' hoy hasta el corte':
  (value===1?'fecha civil con LOW':'fechas civiles diferentes con LOW')+' en 7d';
 const observation=`${value} ${unit}`;
 const structural=z&&scope.zone===null?'Falta zona textual identificada; BUR conservados sin atribución zonal.':
  cfg===null?(z?'Falta calendario civil explícito.':'Falta calendario para contar fechas civiles LOW.'):null;
 const reasons={
  DESACTIVADA:'Regla no habilitada; conteos y evidencia conservados.',
  ROJO:`Revisión histórica prioritaria: ${observation}.`,
  AMARILLO:`Revisión histórica preventiva: ${observation}.`,
  VERDE:`Sin criterio de revisión activado: ${observation}; evidencia suficiente para esta regla.`,
  NO_EVALUABLE:structural??`${observation}; datos insuficientes para sostener una clasificación negativa.`,
 };
 const warnings=[...coverage.flags];
 if(!coverage.negative_evaluable)warnings.push('Evidencia negativa insuficiente: el nivel positivo es un mínimo observado; no descarta otros patrones.');
 check(eq(review.reasons,[reasons[review.state],'Revisión de reportes; no confirma falsa alarma, intrusión ni falla física.'])&&
  eq(review.warnings,warnings),'P1_MOTIVOS_DIVERGENTES');
}
function verifyReview(r,{rule,value,negative,refs,coverage,scope,snapshot}){
 exact(r,['rule_id','execution','state','observed_value','negative_evaluable','reasons','evidence_refs','rule_version','window','period','evidence_dates','coverage','assessment_complete','warnings']);
 const z=rule==='MAE1.Z01',raw=snapshot.engine_payload,cfg=raw.calendario.configuracion,enabled=snapshot.profile.rule_enablement[rule];
 check(r.rule_id===rule&&r.rule_version===snapshot.historical_layer.version&&r.window===(z?'DIA_CIVIL':'7d'),'P1_REGLA_O_VENTANA_DISTINTA');
 if(r.observed_value!==null)natural(r,'observed_value');
 check(r.observed_value===value&&r.negative_evaluable===negative&&r.assessment_complete===negative,'P1_VALOR_O_CALIDAD_DISTINTOS');
 check(r.execution===(enabled?'IMPLEMENTADA':'DESACTIVADA'),'P1_EJECUCION_DISTINTA');
 strings(r.reasons);check(r.reasons.length>0,'MOTIVO_REQUERIDO');strings(r.warnings);check(negative||r.warnings.length>0,'P1_ADVERTENCIA_AUSENTE');
 exact(r.coverage,['basis_window','complete_declared','negative_evaluable','quality_state','evidence','flags']);check(same(r.coverage,coverage),'P1_COBERTURA_DISTINTA');
 exact(r.period,['start','end','start_included','calendar','cut_local_date','day_is_partial']);
 check(r.period.end===raw.fecha_corte&&same(r.period.calendar,cfg)&&r.period.cut_local_date===raw.calendario.fecha_local_corte,'P1_PERIODO_DISTINTO');
 check(r.period.start_included===z&&r.period.day_is_partial===(z?true:null),'P1_LIMITES_DISTINTOS');
 if(z){
  if(cfg===null)check(r.period.start===null,'P1_INICIO_CIVIL_INVENTADO');
  else{
   const start=timestampMicros(r.period.start),day=raw.calendario.fecha_local_corte;
   // El primer instante del día puede ser la 01:00 si el reloj saltó a medianoche.
   check(start<=timestampMicros(raw.fecha_corte)&&start%1000000n===0n&&
    localDay(start,cfg)===day&&localDay(start-1n,cfg)<day,'P1_MEDIANOCHE_DISTINTA');
   check(refs.every(e=>timestampMicros(e.recorded_at)>=start),'P1_EVIDENCIA_ANTERIOR_AL_INICIO_CIVIL');
  }
 }
 else check(r.period.start===raw.ventanas['7d'].inicio_excluido,'P1_VENTANA_B01_DISTINTA');
 check(Array.isArray(r.evidence_refs),'P1_REFERENCIAS_INVALIDAS');for(const e of r.evidence_refs)exact(e,['source','partition','event_id']);
 check(eq(r.evidence_refs.map(eid),refs.map(eid)),'P1_REFERENCIAS_DISTINTAS');
 const dates=cfg===null?null:[...new Set(refs.map(e=>localDay(timestampMicros(e.recorded_at),cfg)))].sort();check(eq(r.evidence_dates,dates),'P1_FECHAS_DISTINTAS');
 const structural=cfg===null||(z&&scope.zone===null),yellow=z?3:2,red=z?6:3;
 // Verificar la rama DECLARADA no sustituye al productor Python.
 if(!enabled)check(r.state==='DESACTIVADA','P1_DESACTIVADA_CON_COLOR');
 else if(structural)check(r.state==='NO_EVALUABLE','P1_ALCANCE_NO_EVALUABLE');
 else if(r.state==='ROJO')check(value>=red,'P1_ESTADO_INCOHERENTE');
 else if(r.state==='AMARILLO')check(value>=yellow&&value<red,'P1_ESTADO_INCOHERENTE');
 else if(r.state==='VERDE')check(value<yellow&&negative,'P1_VERDE_SIN_EVIDENCIA');
 else if(r.state==='NO_EVALUABLE')check(value<yellow&&!negative,'P1_ESTADO_INCOHERENTE');
 else throw new ContractError('P1_ESTADO_INCOHERENTE');
 verifyMessages(r,{z,value,coverage,scope,cfg});
}
export async function validateP1(s){
 try{
  tree(s);exact(s,['contract_id','contract_version','artifact_kind','snapshot_id','generated_at','synthetic','engine_zip_sha256','engine_input_sha256','engine_payload_sha256','profile','historical_layer','engine_payload','event_index','zones','accounts','totals','operational_actions','historical_validation','formal_approval']);
  check(s.artifact_kind==='RESULTADO_SINTETICO'&&s.profile.id==='P1'&&s.profile.execution==='IMPLEMENTADA','P1_PERFIL_INCOMPATIBLE');
  exact(s.profile,['id','execution','implementation_evidence','z01_yellow_min','z01_red_min','b01_yellow_min','b01_red_min','optional_rules','formally_approved','rule_enablement']);
  exact(s.profile.rule_enablement,['MAE1.Z01','MAE1.B01']);check(Object.values(s.profile.rule_enablement).every(x=>typeof x==='boolean'),'P1_HABILITACION_INVALIDA');
  for(const k of ['z01_yellow_min','z01_red_min','b01_yellow_min','b01_red_min'])natural(s.profile,k);
  for(const k of ['identified_zones','unidentified_zone_scopes'])natural(s.totals,k);
  for(const k of Object.keys(s.totals.identified_by_state))natural(s.totals.identified_by_state,k);
  const h=s.historical_layer;exact(h,['id','version','implementation_sha256','parameters_sha256','input_engine_payload_sha256']);
  const known = [P1_IMPLEMENTATION, LEGACY_P1].some(item=>
    h.version===item.version && h.implementation_sha256===item.implementation_sha256 && h.parameters_sha256===item.parameters_sha256);
  check(known && h.id==='PROTEGE.MAE1.HISTORICA' && h.input_engine_payload_sha256===s.engine_payload_sha256 &&
    s.profile.implementation_evidence===`analitica/historicos_p1.py#sha256:${h.implementation_sha256}`,'P1_IMPLEMENTACION_DISTINTA');
  check(s.totals.historical_execution==='IMPLEMENTADA','P1_TOTALES_EJECUCION');
  await validateP0(p0Projection(s));
  const raw=s.engine_payload,all=raw.familias.zonas.analisis_s45_7d.timeline,cfg=raw.calendario.configuracion;
  const eligible=all.filter(e=>e.en_ventana&&!e.futuro_al_corte&&e.protocol==='SOFTGUARD');
  for(const z of s.zones){const health=z.salud_s45,negative=z.scope.zone!==null&&z.bur_civil.value!==null&&health.cobertura_completa_ventana===true&&health.calidad_datos==='SUFICIENTE_PARA_REGLAS';
   const refs=eligible.filter(e=>cfg!==null&&z.scope.zone!==null&&sk(e)===sk(z.scope)&&e.code==='BUR'&&localDay(timestampMicros(e.recorded_at),cfg)===raw.calendario.fecha_local_corte);
   verifyReview(z.historical_review,{rule:'MAE1.Z01',value:z.bur_civil.value,negative,refs,scope:z.scope,snapshot:s,coverage:{basis_window:'7d',complete_declared:health.cobertura_completa_ventana,negative_evaluable:negative,quality_state:health.calidad_datos,evidence:health.cobertura_evidencia,flags:health.quality_flags}});
  }
  for(const a of s.accounts)if(a.family==='bateria'){const q=a.quality.ventana_7d,negative=a.metrics.dias_distintos_low_7d.value!==null&&q.permite_evaluar_negativo===true,refs=eligible.filter(e=>e.source===a.scope.source&&e.account===a.scope.account&&e.code==='LOW');
   verifyReview(a.historical_review,{rule:'MAE1.B01',value:a.metrics.dias_distintos_low_7d.value,negative,refs,scope:a.scope,snapshot:s,coverage:{basis_window:'7d',complete_declared:q.cobertura_completa_declarada,negative_evaluable:negative,quality_state:q.estado,evidence:q.evidencia_cobertura,flags:q.flags}});
  }
  const actual={DESACTIVADA:0,NO_EVALUABLE:0,VERDE:0,AMARILLO:0,ROJO:0};for(const z of s.zones)if(z.scope.zone!==null)actual[z.historical_review.state]++;
  exact(s.totals.identified_by_state,Object.keys(actual));check(same(actual,s.totals.identified_by_state),'P1_TOTALES_ESTADO_DISTINTOS');
  return freeze(s);
 }catch(error){if(error instanceof ContractError)throw error;throw new ContractError('P1_ESTRUCTURA_INCOMPATIBLE');}
}
