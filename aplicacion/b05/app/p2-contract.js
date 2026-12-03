/** Valida el anexo experimental y reutiliza el contrato P1 para la base.
 * El productor de los resultados que se muestran sigue siendo Python.
 */
import {fitsText,canonical, ContractError, epochMillis, sha256, timestampMicros} from './contract-p0.js';
import {validateP1} from './p1-contract.js';
import {P2_IMPLEMENTATION, P2_PARAMETERS} from './p2-metadata.js';

const [Z02,Z03,AC02,RED02] = Object.keys(P2_PARAMETERS);
const zoneRules = [Z02,Z03];
const familyRules = {ac:AC02,supervision:RED02};
const precedence = ['ROJO','AMARILLO','NO_EVALUABLE','VERDE'];
const HOUR = 3600000000n;
const scopeKey = ({source,account,zone}) => JSON.stringify([source,account,zone]);
const accountKey = ({source,account}) => JSON.stringify([source,account]);
const ref = ({source,partition,event_id}) => ({source,partition,event_id});
const same = (a,b) => canonical(a)===canonical(b);

function check(ok, code){
  if(!ok)throw new ContractError('P2_'+code);
}
function exact(obj, keys){
  check(obj && typeof obj==='object' && !Array.isArray(obj) &&
    Object.keys(obj).length===keys.length && keys.every(k=>Object.hasOwn(obj,k)), 'ESTRUCTURA_INCOMPATIBLE');
}
function natural(obj, key){
  check(Number.isSafeInteger(obj[key]) && obj[key]>=0 &&
    /^\d+$/.test(canonical(obj[key],obj,key)), 'CONTEO_NO_ENTERO');
}
function strings(values){
  check(Array.isArray(values) && values.every(v=>typeof v==='string' && v.trim() && fitsText(v)),
    'TEXTOS_REQUERIDOS');
}
function freeze(obj){
  if(obj && typeof obj==='object' && !Object.isFrozen(obj)){
    for(const value of Object.values(obj))freeze(value);
    Object.freeze(obj);
  }
  return obj;
}
function civilDateReader(calendar){
  if(!calendar)return null;
  const formatter = calendar.zona_iana ? new Intl.DateTimeFormat('en-US',{
    timeZone:calendar.zona_iana,year:'numeric',month:'2-digit',day:'2-digit'
  }) : null;
  return ({time})=>{
    const ms = epochMillis(time);
    if(!formatter)return new Date(ms+calendar.offset_minutos*60000).toISOString().slice(0,10);
    const parts=formatter.formatToParts(ms);
    const get=type=>parts.find(p=>p.type===type).value;
    return `${get('year').padStart(4,'0')}-${get('month')}-${get('day')}`;
  };
}
function append(map,key,value){
  if(!map.has(key))map.set(key,[]);
  map.get(key).push(value);
}
function indexEvents(raw){
  const zones = new Map(), accounts = new Map();
  let previous = null;
  for(const e of raw.familias.zonas.analisis_s45_7d.timeline){
    const time = timestampMicros(e.recorded_at);
    check(previous===null || time>=previous,'CRONOLOGIA_DESORDENADA');
    previous=time;
    append(zones,scopeKey(e),{e,time});
    append(accounts,accountKey(e),{e,time});
  }
  return {zones,accounts};
}

function verifyDeclaration(declaration, health, events, period){
  if(declaration===null){
    check(health.cobertura_evidencia===null && !health.cobertura_completa_ventana,'COBERTURA_SIN_DECLARACION');
    return null;
  }
  exact(declaration,['observed_from','observed_through','complete','evidence']);
  check(typeof declaration.complete==='boolean' && typeof declaration.evidence==='string' &&
    declaration.evidence.trim() && declaration.evidence===health.cobertura_evidencia,'COBERTURA_DISTINTA');
  const from = timestampMicros(declaration.observed_from), through = timestampMicros(declaration.observed_through);
  check(from<=through,'COBERTURA_INVERTIDA');
  // La revisión zonal 5.2.1 circunscribe las incidencias a la ventana evaluada.
  // Los documentos 5.2 conservan sus declaraciones sobre toda la historia previa.
  const observed = events.filter(({time})=>time<=period.cut &&
    (period.zoneVersion!=='5.2.1-zona-local' || time>period.start));
  const outside = observed.filter(({time})=>time<from || time>through);
  check(same(outside.map(({e})=>e.identity),health.eventos_fuera_de_cobertura_declarada),
    'COBERTURA_DIVERGENTE_DEL_MOTOR');
  check(Boolean(declaration.complete && !outside.length && from<=period.start && through>=period.cut)===
    health.cobertura_completa_ventana, 'COBERTURA_DIVERGENTE_DEL_MOTOR');
  return {from,through,complete:declaration.complete};
}
function zoneCoverage(health,context,declaration,period,identified,extended,hasCalendar){
  const start = extended ? period.start-HOUR : period.start;
  const flags = new Set(health.quality_flags);
  let complete = health.cobertura_completa_ventana;
  if(extended){
    const outside = declaration && context.some(({time})=>time<declaration.from || time>declaration.through);
    complete = Boolean(complete && declaration?.complete && declaration.from<=start &&
      declaration.through>=period.cut && !outside);
    const bases = new Set();
    for(const {e} of context){
      for(const flag of e.quality_flags)flags.add(flag);
      bases.add(e.time_basis);
      if(e.family==='unknown')flags.add('codigos_sin_homologar');
    }
    if(bases.has('MARCA_NO_VERIFICADA'))flags.add('marca_temporal_no_verificada');
    if(bases.size>1)flags.add('bases_temporales_mixtas');
    if(outside)flags.add('registros_fuera_cobertura_declarada');
  }
  const negative = Boolean(identified && (extended || hasCalendar) && complete &&
    health.calidad_datos==='SUFICIENTE_PARA_REGLAS' && !flags.size);
  return {basis_window:extended?'7d+60m':'7d',start,complete,negative,
    quality:negative?'SUFICIENTE_PARA_REGLAS':'INSUFICIENTE',evidence:health.cobertura_evidencia,flags};
}
// Comprueba el máximo declarado y su evidencia en una pasada sobre el historial del ámbito.
function peakWithinHour(reports, start){
  let left=0, bestStart=0, bestEnd=0;
  for(const [i,{time}] of reports.entries()){
    while(reports[left].time<=time-HOUR)left++;
    if(time>start && i+1-left>bestEnd-bestStart){
      bestStart=left;bestEnd=i+1;
    }
  }
  return reports.slice(bestStart,bestEnd);
}
function verifyMessages(review,rule,expected,state){
  const {value,counts,coverage}=expected;
  const description=counts?`${counts.reports_24h} ${P2_PARAMETERS[rule].code} en 24h y ${counts.reports_7d} en 7d`:
    rule===Z02?`máximo de ${value} BUR en 60 minutos con final dentro de 7d`:
    `${value} fechas civiles con BUR en 7d`;
  const reasons={
    DESACTIVADA:'Regla no habilitada. Conteos y evidencia conservados.',
    ROJO:`Revisión prioritaria · ${description}.`,
    AMARILLO:`Revisión preventiva · ${description}.`,
    VERDE:`Sin criterio de revisión activado · ${description}.`,
    NO_EVALUABLE:expected.structural??`${description}. Evidencia insuficiente para un negativo.`,
  };
  const warnings=[...review.coverage.flags];
  if(rule===Z02&&!coverage.complete)warnings.push('Contexto horario incompleto o sin acreditar desde el inicio requerido.');
  if(!coverage.negative)warnings.push('Evidencia insuficiente para descartar otros patrones. Un positivo indica el mínimo observado.');
  check(same(review.reasons,[reasons[state]])&&same(review.warnings,warnings),'MOTIVOS_DIVERGENTES');
}
function verifyReview(review, rule, expected, context){
  exact(review,['rule_id','execution','state','observed_value','negative_evaluable','reasons','evidence_refs',
    'rule_version','window','period','evidence_dates','coverage','assessment_complete','warnings',
    'counts','winning_window']);
  const enabled = context.enabled[rule], extended = rule===Z02;
  check(review.rule_id===rule && review.rule_version===P2_IMPLEMENTATION.version &&
    review.window===(extended?'60m/7d':'7d'),'REGLA_O_VENTANA_DISTINTA');
  check(review.execution===(enabled?'IMPLEMENTADA':'DESACTIVADA'),'EJECUCION_DISTINTA');
  if(review.observed_value!==null)natural(review,'observed_value');
  check(review.observed_value===expected.value && review.negative_evaluable===expected.coverage.negative &&
    review.assessment_complete===expected.coverage.negative, 'VALOR_O_CALIDAD_DISTINTOS');
  const params = P2_PARAMETERS[rule], counts = expected.counts ?? null;
  let red = expected.value>=params.red_min, yellow = expected.value>=params.yellow_min;
  if(counts){
    exact(review.counts,['reports_24h','reports_7d']);
    for(const key of Object.keys(counts))natural(review.counts,key);
    red=counts.reports_24h>=params.red_min_24h || counts.reports_7d>=params.red_min_7d;
    yellow=counts.reports_7d>=params.yellow_min_7d;
  }
  check(same(review.counts,counts),'CONTEOS_DISTINTOS_DEL_MOTOR');
  const state = !enabled ? 'DESACTIVADA' : expected.value===null ? 'NO_EVALUABLE' :
    red ? 'ROJO' : yellow ? 'AMARILLO' : expected.coverage.negative ? 'VERDE' : 'NO_EVALUABLE';
  check(review.state===state,'ESTADO_INCOHERENTE');
  strings(review.reasons);strings(review.warnings);
  check(review.reasons.length>0 && (expected.coverage.negative || review.warnings.length>0),'MOTIVO_O_ADVERTENCIA_AUSENTE');

  const period = review.period, scope = context.period;
  exact(period,['start','end','start_included','calendar','cut_local_date','day_is_partial']);
  check(timestampMicros(period.start)===scope.start && timestampMicros(period.end)===scope.cut &&
    period.start_included===false && period.day_is_partial===null &&
    same(period.calendar,scope.calendar) && period.cut_local_date===scope.cutLocalDate,'PERIODO_DISTINTO');
  const c = review.coverage, q = expected.coverage;
  exact(c,['basis_window','required_from','required_through','complete_declared','negative_evaluable',
    'quality_state','evidence','flags']);
  strings(c.flags);
  check(c.basis_window===q.basis_window && timestampMicros(c.required_from)===q.start &&
    timestampMicros(c.required_through)===scope.cut && c.complete_declared===q.complete &&
    c.negative_evaluable===q.negative && c.quality_state===q.quality && c.evidence===q.evidence &&
    same([...c.flags].sort(),[...q.flags].sort()),'COBERTURA_DISTINTA');
  check(same(review.evidence_refs,expected.evidence.map(({e})=>ref(e))) &&
    same(review.evidence_dates,expected.dates),'REFERENCIAS_O_FECHAS_DISTINTAS');
  const witness = review.winning_window, last = expected.evidence.at(-1);
  if(extended && last){
    exact(witness,['start_excluded','end_included']);
    check(timestampMicros(witness.start_excluded)===last.time-HOUR &&
      timestampMicros(witness.end_included)===last.time,'TESTIGO_HORARIO_DISTINTO');
  }else check(witness===null,'TESTIGO_HORARIO_INVENTADO');
  verifyMessages(review,rule,expected,state);
}
function datesFor(reports, readDate){
  return readDate ? [...new Set(reports.map(readDate))].sort() : null;
}
function verifyPriority(priority, reviews){
  exact(priority,['state','assessment_complete','governing_rules']);
  const active = reviews.filter(r=>r.execution==='IMPLEMENTADA');
  const state = precedence.find(key=>active.some(r=>r.state===key)) ?? 'DESACTIVADA';
  const rules = active.filter(r=>r.state===state).map(r=>r.rule_id);
  const complete = active.length>0 && active.every(r=>r.assessment_complete);
  check(priority.state===state && priority.assessment_complete===complete &&
    same(priority.governing_rules,rules),'PRIORIDAD_COMBINADA_DISTINTA');
}
function verifyZone(result, base, events, context){
  exact(result,['source_row_index','scope','coverage_declaration','reviews','priority']);
  natural(result,'source_row_index');
  check(result.source_row_index===base.source_row_index && same(result.scope,base.scope),'ZONA_DIVERGENTE');
  exact(result.reviews,zoneRules);
  const period=context.period, health=base.salud_s45, identified=base.scope.zone!==null;
  const declaration=verifyDeclaration(result.coverage_declaration,health,events,period);
  const extended=events.filter(({time})=>period.start-HOUR<time && time<=period.cut);
  const reports=identified ? extended.filter(({e})=>e.protocol==='SOFTGUARD' && e.code==='BUR') : [];
  const peak=peakWithinHour(reports,period.start), weekly=reports.filter(({time})=>time>period.start);
  const readDate=identified ? context.readDate : null;
  const dates=datesFor(weekly,readDate);
  const unidentified=identified?null:'Zona sin identificar. Reportes conservados en su ámbito de origen y cuenta.';
  verifyReview(result.reviews[Z02],Z02,{
    value:identified?peak.length:null,coverage:zoneCoverage(health,extended,declaration,period,identified,true,!!readDate),
    evidence:peak,dates:datesFor(peak,readDate),structural:unidentified
  },context);
  verifyReview(result.reviews[Z03],Z03,{
    value:dates?.length??null,coverage:zoneCoverage(health,extended,declaration,period,identified,false,!!readDate),
    evidence:weekly,dates,structural:unidentified??(!readDate?'Falta calendario civil explícito.':null)
  },context);
  verifyPriority(result.priority,[base.historical_review,result.reviews[Z02],result.reviews[Z03]]);
}
function verifyAccount(result, base, events, context){
  exact(result,['family','source_row_index','scope','review']);
  natural(result,'source_row_index');
  check(result.family===base.family && result.source_row_index===base.source_row_index &&
    same(result.scope,base.scope),'CUENTA_DIVERGENTE');
  const rule=familyRules[base.family], code=P2_PARAMETERS[rule].code, lower=code.toLowerCase();
  const period=context.period, q=base.quality.ventana_7d;
  const weekly=events.filter(({e,time})=>e.protocol==='SOFTGUARD' && e.code===code && period.start<time && time<=period.cut);
  const count24=base.metrics[`reportes_${lower}_24h`].value;
  const count7=base.metrics[`reportes_${lower}_7d`].value;
  check(weekly.length===count7 && weekly.filter(({time})=>time>period.start24).length===count24,
    'CONTEOS_DISTINTOS_DEL_MOTOR');
  verifyReview(result.review,rule,{
    value:count7,evidence:weekly,dates:datesFor(weekly,context.readDate),
    coverage:{basis_window:'7d',start:period.start,complete:q.cobertura_completa_declarada,
      negative:q.permite_evaluar_negativo,quality:q.estado,evidence:q.evidencia_cobertura,flags:q.flags},
    counts:{reports_24h:count24,reports_7d:count7}
  },context);
}
export async function validateP2(snapshot){
  try{
    const {experimental_layer:layer,...base}=snapshot;
    const enabled=snapshot.profile.optional_rules;
    exact(enabled,Object.keys(P2_PARAMETERS));
    check(snapshot.profile.id==='P2' && Object.values(enabled).every(v=>typeof v==='boolean'),'PERFIL_INVALIDO');
    for(const key of ['z01_yellow_min','z01_red_min','b01_yellow_min','b01_red_min'])natural(snapshot.profile,key);
    await validateP1({...base,contract_version:'0.2.0',profile:{...base.profile,id:'P1',
      optional_rules:Object.fromEntries(Object.keys(enabled).map(k=>[k,false]))}});

    exact(layer,[...Object.keys(P2_IMPLEMENTATION),'parameters','input_engine_payload_sha256','results_sha256','results']);
    check(Object.entries(P2_IMPLEMENTATION).every(([k,v])=>layer[k]===v) &&
      layer.input_engine_payload_sha256===base.engine_payload_sha256,'IMPLEMENTACION_DISTINTA');
    check(same(layer.parameters,P2_PARAMETERS) &&
      await sha256(canonical(layer.parameters))===layer.parameters_sha256,'PARAMETROS_DISTINTOS');
    const results=layer.results;
    exact(results,['zones','accounts']);
    const accounts=base.accounts.filter(a=>Object.hasOwn(familyRules,a.family));
    check(Array.isArray(results.zones) && results.zones.length===base.zones.length &&
      Array.isArray(results.accounts) && results.accounts.length===accounts.length,'AMBITOS_INCOMPLETOS');
    const raw=base.engine_payload,calendar=raw.calendario.configuracion;
    const period={zoneVersion:raw.familias.zonas.analisis_s45_7d.version,
      start:timestampMicros(raw.ventanas['7d'].inicio_excluido),
      start24:timestampMicros(raw.ventanas['24h'].inicio_excluido),cut:timestampMicros(raw.fecha_corte),
      calendar,cutLocalDate:raw.calendario.fecha_local_corte};
    const context={enabled,period,readDate:civilDateReader(calendar)};
    const events=indexEvents(raw);
    results.zones.forEach((result,i)=>verifyZone(result,base.zones[i],events.zones.get(scopeKey(result.scope))??[],context));
    results.accounts.forEach((result,i)=>verifyAccount(result,accounts[i],events.accounts.get(accountKey(result.scope))??[],context));
    check(await sha256(canonical(results))===layer.results_sha256,'HUELLA_RESULTADOS_INCORRECTA');
    return freeze(snapshot);
  }catch(error){
    if(error instanceof ContractError)throw error;
    throw new ContractError('P2_ESTRUCTURA_INCOMPATIBLE');
  }
}
