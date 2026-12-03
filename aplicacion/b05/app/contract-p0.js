/** Consumidor P0 de PROTEGE.S7.PRESENTACION 0.1.0. No calcula prioridades.
 * Cargar texto mediante parseAndValidate; conserva lexemas de números Python (.0).
 */
export const MAX_BYTES = 10 * 1024 * 1024;
export const P0_INACTIVE_REASON = 'Regla de presentación desactivada; se conservan conteos';
const MAX_NODES = 1_000_000;
const BLOCKED = new Set(['__proto__', 'prototype', 'constructor']);
const numericLexemes = new WeakMap();
const VERSION_HASH = '6b99325e243ba817a46de71fd02123ebb38da4cd428a22c93ae6a2156aba2ad8';
const encoder = new TextEncoder();
export class ContractError extends Error { constructor(code) { super(code); this.name = 'ContractError'; this.code = code; } }
function check(value, code) { if (!value) throw new ContractError(code); }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function exact(value, keys, code = 'ESTRUCTURA_INCOMPATIBLE') { check(object(value), code); const actual = Object.keys(value); check(actual.length === keys.length && keys.every(k => Object.hasOwn(value, k)), code); }
// A1 cuenta puntos de código Unicode. Un carácter suplementario ocupa dos
// unidades UTF-16 en JavaScript y un solo punto de código en Python.
export function fitsText(value, maximum = 4096) {
  if (value.length <= maximum) return true;
  if (value.length > 2 * maximum) return false;
  let count = 0;
  for (const _ of value) if (++count > maximum) return false;
  return true;
}
function text(value, maximum = 4096) { check(typeof value === 'string' && value.trim().length > 0 && fitsText(value, maximum), 'TEXTO_INVALIDO'); }
function keyText(value) { text(value, 128); }
function natural(value, holder, property) {
  check(Number.isSafeInteger(value) && value >= 0, 'CONTEO_NO_ENTERO');
  const lexeme = holder && numericLexemes.get(holder)?.get(String(property));
  check(!lexeme || !/[.eE]/.test(lexeme), 'CONTEO_NO_ENTERO');
}
function hashText(value) { check(typeof value === 'string' && /^[0-9a-f]{64}$/.test(value), 'HUELLA_INVALIDA'); }
function validateTree(value) {
  let nodes = 0;
  const visiting = new WeakSet();
  function visit(v, depth) {
    check(++nodes <= MAX_NODES && depth <= 40, 'COMPLEJIDAD_EXCEDIDA');
    if (v === null || typeof v === 'boolean') return;
    if (typeof v === 'string') { check(fitsText(v), 'TEXTO_EXCEDIDO'); return; }
    if (typeof v === 'number') { check(Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER, 'NUMERO_NO_SEGURO'); return; }
    check(typeof v === 'object', 'VALOR_NO_JSON');
    check(!visiting.has(v), 'ESTRUCTURA_CICLICA'); visiting.add(v);
    const proto = Object.getPrototypeOf(v);
    check(Array.isArray(v) || proto === Object.prototype || proto === null, 'OBJETO_NO_JSON');
    for (const k of Object.keys(v)) { check(!BLOCKED.has(k), 'CLAVE_NO_ADMITIDA'); visit(v[k], depth + 1); }
    if (Array.isArray(v)) check(Object.keys(v).length === v.length, 'ARREGLO_INCOMPLETO');
    visiting.delete(v);
  }
  visit(value, 0);
}
/** JSON estricto. Rechaza duplicados incluso escapados y guarda tipos léxicos numéricos. */
export function parseSnapshot(input) {
  check(typeof input === 'string', 'TEXTO_JSON_REQUERIDO');
  check(encoder.encode(input).byteLength <= MAX_BYTES, 'ARCHIVO_EXCEDE_10_MIB');
  let source = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  let at = 0, nodes = 0;
  const whitespace = () => { while (at < source.length && /[\x20\t\r\n]/.test(source[at])) at++; };
  function str() {
    const start = at++;
    while (at < source.length) {
      const c = source[at++];
      if (c === '"') {
        let result; try { result = JSON.parse(source.slice(start, at)); } catch { throw new ContractError('JSON_INVALIDO'); }
        check(fitsText(result), 'TEXTO_EXCEDIDO'); return result;
      }
      if (c === '\\') at++;
    }
    throw new ContractError('JSON_INVALIDO');
  }
  function value(depth, holder = null, property = '') {
    check(++nodes <= MAX_NODES && depth <= 40, 'COMPLEJIDAD_EXCEDIDA'); whitespace();
    const c = source[at];
    if (c === '{') {
      at++; const result = Object.create(null), keys = new Set(); whitespace();
      if (source[at] === '}') { at++; return result; }
      while (at < source.length) {
        whitespace(); check(source[at] === '"', 'JSON_INVALIDO'); const k = str();
        check(!keys.has(k), 'CLAVE_JSON_DUPLICADA'); check(!BLOCKED.has(k), 'CLAVE_NO_ADMITIDA'); keys.add(k);
        whitespace(); check(source[at++] === ':', 'JSON_INVALIDO'); result[k] = value(depth + 1, result, k); whitespace();
        if (source[at] === '}') { at++; return result; }
        check(source[at++] === ',', 'JSON_INVALIDO');
      }
      throw new ContractError('JSON_INVALIDO');
    }
    if (c === '[') {
      at++; const result = []; whitespace(); if (source[at] === ']') { at++; return result; }
      while (at < source.length) {
        result.push(value(depth + 1, result, String(result.length))); whitespace();
        if (source[at] === ']') { at++; return result; }
        check(source[at++] === ',', 'JSON_INVALIDO');
      }
      throw new ContractError('JSON_INVALIDO');
    }
    if (c === '"') return str();
    for (const [word, literal] of [['true', true], ['false', false], ['null', null]]) {
      if (source.startsWith(word, at)) { at += word.length; return literal; }
    }
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(source.slice(at));
    check(match, 'JSON_INVALIDO'); at += match[0].length;
    const number = Number(match[0]); check(Number.isFinite(number) && Math.abs(number) <= Number.MAX_SAFE_INTEGER, 'NUMERO_NO_SEGURO');
    if (holder) { if (!numericLexemes.has(holder)) numericLexemes.set(holder, new Map()); numericLexemes.get(holder).set(String(property), match[0]); }
    return number;
  }
  const result = value(0); whitespace(); check(at === source.length, 'JSON_INVALIDO'); return result;
}
function codepointCompare(a, b) {
  const x = Array.from(a), y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) { const d = x[i].codePointAt(0) - y[i].codePointAt(0); if (d) return d; }
  return x.length - y.length;
}
export function canonical(value, holder = null, property = '') {
  if (value === null) return 'null';
  if (typeof value === 'number') {
    const lexeme = holder && numericLexemes.get(holder)?.get(String(property));
    return lexeme && Number(lexeme) === value ? lexeme : JSON.stringify(value);
  }
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((v, i) => canonical(v, value, String(i))).join(',') + ']';
  return '{' + Object.keys(value).sort(codepointCompare).map(k => JSON.stringify(k) + ':' + canonical(value[k], value, k)).join(',') + '}';
}
function plainCanonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  return Array.isArray(v) ? '[' + v.map(plainCanonical).join(',') + ']' : '{' + Object.keys(v).sort(codepointCompare).map(k => JSON.stringify(k) + ':' + plainCanonical(v[k])).join(',') + '}';
}
function equal(a, b) { return plainCanonical(a) === plainCanonical(b); }
export async function sha256(textOrBytes) {
  const bytes = typeof textOrBytes === 'string' ? encoder.encode(textOrBytes) : textOrBytes;
  let subtle = globalThis.crypto?.subtle;
  if (!subtle && typeof process !== 'undefined' && process.versions?.node) subtle = (await import('node:crypto')).webcrypto.subtle;
  check(subtle, 'CRIPTOGRAFIA_LOCAL_NO_DISPONIBLE');
  return Array.from(new Uint8Array(await subtle.digest('SHA-256', bytes)), v => v.toString(16).padStart(2, '0')).join('');
}
function instant(s) {
  check(typeof s === 'string', 'FECHA_INVALIDA');
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/.exec(s);
  check(m, 'FECHA_CON_ZONA_REQUERIDA');
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  check(year >= 100 && month >= 1 && month <= 12 && day >= 1 && hour <= 23 && minute <= 59 && second <= 59, 'FECHA_INVALIDA');
  const utc = Date.UTC(year, month - 1, day, hour, minute, second), d = new Date(utc);
  check(d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day, 'FECHA_INVALIDA');
  let offset = 0;
  if (m[8] !== 'Z') { const hh = Number(m[8].slice(1, 3)), mm = Number(m[8].slice(4, 6)); check(hh <= 23 && mm <= 59, 'FECHA_INVALIDA'); offset = (hh * 60 + mm) * (m[8][0] === '-' ? -1 : 1); }
  return BigInt(utc - offset * 60000) * 1000n + BigInt((m[7] || '').padEnd(6, '0'));
}
function scope(r, zone = true) { exact(r, zone ? ['source', 'account', 'zone'] : ['source', 'account']); keyText(r.source); keyText(r.account); if (zone && r.zone !== null) keyText(r.zone); return JSON.stringify(zone ? [r.source, r.account, r.zone] : [r.source, r.account]); }
function eventRef(r) { exact(r, ['source', 'partition', 'event_id']); keyText(r.source); keyText(r.event_id); if (r.partition !== null) keyText(r.partition); return JSON.stringify([r.source, r.partition, r.event_id]); }
function eventKey(r) { return JSON.stringify([r.source, r.partition, r.event_id]); }
function scopeKey(r) { return JSON.stringify([r.source, r.account, r.zone]); }
function metric(m, value, unit, window) {
  exact(m, ['status', 'value', 'unit', 'window', 'reason']); text(m.reason);
  check(m.unit === unit && m.window === window, 'UNIDAD_O_VENTANA_INCORRECTA');
  if (m.value !== null) natural(m.value, m, 'value');
  check(m.value === value && m.status === (value === null ? 'AUSENTE' : 'OBSERVADO'), 'METRICA_DISTINTA_DEL_MOTOR');
}
function review(r, rule, value, negative, refs) {
  exact(r, ['rule_id', 'execution', 'state', 'observed_value', 'negative_evaluable', 'reasons', 'evidence_refs']);
  check(r.rule_id === rule && r.execution === 'DESACTIVADA' && r.state === 'DESACTIVADA', 'PRIORIDAD_HISTORICA_NO_IMPLEMENTADA');
  if (r.observed_value !== null) natural(r.observed_value, r, 'observed_value');
  check(r.observed_value === value && typeof r.negative_evaluable === 'boolean' && r.negative_evaluable === negative, 'VALOR_O_CALIDAD_DISTINTOS');
  check(equal(r.reasons, [P0_INACTIVE_REASON]), 'MOTIVO_P0_DIVERGENTE');
  check(Array.isArray(r.evidence_refs) && equal(r.evidence_refs.map(eventRef), refs), 'REFERENCIAS_DE_REGLA_DISTINTAS');
}
// La división BigInt trunca hacia cero. Antes de la época, el milisegundo
// anterior conserva la fecha y evita cruzar la medianoche por redondeo.
export function epochMillis(micros) {
  return Number((micros < 0n ? micros - 999n : micros) / 1000n);
}
function localDay(t, cfg) {
  const date = new Date(epochMillis(t));
  if (cfg.zona_iana) {
    let parts; try { parts = new Intl.DateTimeFormat('en-US', {timeZone: cfg.zona_iana, year: 'numeric', month: '2-digit', day: '2-digit'}).formatToParts(date); } catch { throw new ContractError('CALENDARIO_NO_DISPONIBLE'); }
    const get = k => parts.find(p => p.type === k).value;
    return `${get('year').padStart(4, '0')}-${get('month')}-${get('day')}`;
  }
  return new Date(date.getTime() + cfg.offset_minutos * 60000).toISOString().slice(0, 10);
}
function deepFreeze(o) { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; }
/** Valida consistencia interna y huellas declaradas. Un hash no autentica al productor. */
export async function validateSnapshot(s) {
  try {
    validateTree(s);
    exact(s, ['contract_id','contract_version','artifact_kind','snapshot_id','generated_at','synthetic','engine_zip_sha256','engine_input_sha256','engine_payload_sha256','profile','engine_payload','event_index','zones','accounts','totals','operational_actions','historical_validation','formal_approval']);
    check(s.contract_id === 'PROTEGE.S7.PRESENTACION' && s.contract_version === '0.1.0', 'VERSION_CONTRATO_NO_ADMITIDA');
    check(s.artifact_kind === 'EJEMPLO_CONTRATO' && s.synthetic === true && s.operational_actions === false && s.historical_validation === 'PENDIENTE' && s.formal_approval === 'NO_CONFIRMADA', 'SOLO_P0_SINTETICO');
    keyText(s.snapshot_id); instant(s.generated_at); hashText(s.engine_input_sha256); hashText(s.engine_payload_sha256);
    check(s.engine_zip_sha256 === VERSION_HASH, 'BASE_MOTOR_DISTINTA');
    const p = s.profile;
    exact(p,['id','execution','implementation_evidence','z01_yellow_min','z01_red_min','b01_yellow_min','b01_red_min','optional_rules','formally_approved']);
    check(p.id === 'P0' && p.execution === 'DESACTIVADA' && p.implementation_evidence === null && p.formally_approved === false, 'SOLO_P0_SINTETICO');
    for (const [k,n] of [['z01_yellow_min',3],['z01_red_min',6],['b01_yellow_min',2],['b01_red_min',3]]) { natural(p[k],p,k); check(p[k] === n,'PERFIL_ALTERADO'); }
    exact(p.optional_rules,['MAE1.Z02','MAE1.Z03','MAE1.AC02','MAE1.RED02']); check(Object.values(p.optional_rules).every(v=>v===false),'OPCIONALES_NO_APAGADAS');
    const raw = s.engine_payload;
    check(object(raw) && raw.version === '5.3-kpis-s6' && raw.accion_externa === false && raw.reglas_aprobadas === false, 'VERSION_O_MODO_MOTOR_DISTINTO');
    check(raw.configuracion_experimental?.habilitar_revision_bur === false && raw.configuracion_experimental?.habilitar_revision_bateria === false, 'CAMBIO_PERFIL_MOTOR');
    check(await sha256(canonical(raw)) === s.engine_payload_sha256, 'HUELLA_MOTOR_INCORRECTA');
    const cut = instant(raw.fecha_corte);
    for (const [name,hours] of [['24h',24],['7d',168]]) {
      const w = raw.ventanas[name]; check(instant(w.fin_incluido) === cut && instant(w.inicio_excluido) === cut - BigInt(hours)*3600000000n, 'VENTANA_INCONSISTENTE');
    }
    const cfg = raw.calendario.configuracion;
    if (cfg !== null) {
      check(object(cfg), 'CALENDARIO_INVALIDO'); text(cfg.evidencia);
      if (cfg.zona_iana !== null) { keyText(cfg.zona_iana); check(cfg.offset_minutos === null, 'CALENDARIO_AMBIGUO'); }
      else { check(Number.isInteger(cfg.offset_minutos) && Math.abs(cfg.offset_minutos)<=840, 'OFFSET_INVALIDO'); }
      check(localDay(cut,cfg) === raw.calendario.fecha_local_corte, 'FECHA_CIVIL_DISTINTA');
    } else check(raw.calendario.fecha_local_corte === null,'CALENDARIO_AUSENTE_CON_FECHA');
    const timeline = raw.familias.zonas.analisis_s45_7d.timeline;
    check(Array.isArray(timeline) && timeline.length <= 100000,'DEMASIADOS_EVENTOS');
    const ids = new Set(), validEvents = [];
    for (const e of timeline) {
      eventRef({source:e.source,partition:e.partition,event_id:e.event_id}); keyText(e.account); if(e.zone!==null)keyText(e.zone);
      text(e.protocol); text(e.code); check(Array.isArray(e.quality_flags),'CALIDAD_EVENTO_INVALIDA'); e.quality_flags.forEach(v=>text(v));
      check(['SINTETICO','RECEPCION_VERIFICADA','MARCA_NO_VERIFICADA'].includes(e.time_basis),'BASE_TEMPORAL_INVALIDA');
      check(Array.isArray(e.identity) && equal(e.identity,[e.source,e.partition,e.event_id]),'IDENTIDAD_ORIGINAL_DISTINTA');
      const id=eventKey(e); check(!ids.has(id),'IDENTIDAD_EVENTO_DUPLICADA');ids.add(id);
      const t = instant(e.recorded_at); check(e.futuro_al_corte === (t>cut) && e.en_ventana === (t>cut-604800000000n && t<=cut),'MARCA_DE_VENTANA_INCORRECTA');
      validEvents.push({e,t});
    }
    check(Array.isArray(s.event_index) && s.event_index.length === timeline.length,'EVENTOS_OMITIDOS');
    const indices = new Set();
    for (const x of s.event_index) { exact(x,['identity','timeline_index']);natural(x.timeline_index,x,'timeline_index');check(!indices.has(x.timeline_index)&&x.timeline_index<timeline.length,'INDICE_INCOMPLETO');indices.add(x.timeline_index);check(eventRef(x.identity)===eventKey(timeline[x.timeline_index]),'REFERENCIA_CAMBIADA'); }
    const sourceZones=raw.familias.zonas.zonas;
    check(Array.isArray(s.zones)&&Array.isArray(sourceZones)&&s.zones.length===sourceZones.length,'AMBITOS_ZONA_OMITIDOS');
    const zi=new Set(),zk=new Set();
    for(const z of s.zones){
      exact(z,['scope','source_row_index','bur_civil','bur_24h','bur_7d','quality','salud_s45','salud_s45_sha256','historical_review']);
      const sk=scope(z.scope);check(!zk.has(sk),'ZONAS_FUSIONADAS');zk.add(sk);natural(z.source_row_index,z,'source_row_index');check(!zi.has(z.source_row_index)&&z.source_row_index<sourceZones.length,'INDICE_ZONA_INVALIDO');zi.add(z.source_row_index);
      const r=sourceZones[z.source_row_index]; check(sk===scopeKey(r),'ALCANCE_ZONA_DISTINTO');
      check(equal(z.quality,r.calidad)&&equal(z.salud_s45,r.salud_s45),'SALUD_O_CALIDAD_ALTERADA');hashText(z.salud_s45_sha256);check(await sha256(canonical(z.salud_s45))===z.salud_s45_sha256,'HUELLA_SALUD_INCORRECTA');
      check(['ROJO','AMARILLO','VERDE','SIN_DATOS'].includes(z.salud_s45.semaforo_mantenimiento),'ESTADO_TECNICO_DESCONOCIDO');
      for(const [a,b,w] of [['bur_civil','bur_dia_local_actual','DIA_CIVIL'],['bur_24h','bur_24h','24h'],['bur_7d','bur_7d','7d']])metric(z[a],r[b],'REPORTES',w);
      const scopeBur=validEvents.filter(({e,t:tm})=>scopeKey(e)===scopeKey(r)&&e.protocol==='SOFTGUARD'&&e.code==='BUR'&&tm<=cut&&tm>cut-604800000000n);
      check(r.bur_7d===scopeBur.length&&r.bur_24h===scopeBur.filter(({t:tm})=>tm>cut-86400000000n).length,'CONTEO_ZONA_NO_CORRESPONDE_A_EVENTOS');
      const daily=cfg!==null&&r.zone!==null?scopeBur.filter(({t:tm})=>localDay(tm,cfg)===localDay(cut,cfg)).length:null;
      check(r.bur_dia_local_actual===daily,'DIA_CIVIL_ZONA_INCONSISTENTE');
      const negative=r.zone!==null&&r.bur_dia_local_actual!==null&&r.salud_s45.cobertura_completa_ventana===true&&r.salud_s45.calidad_datos==='SUFICIENTE_PARA_REGLAS';
      const refs=timeline.filter(e=>scopeKey(e)===scopeKey(r)&&e.protocol==='SOFTGUARD'&&e.code==='BUR'&&e.en_ventana&&!e.futuro_al_corte).map(eventKey);
      review(z.historical_review,'MAE1.Z01',r.bur_dia_local_actual,negative,refs);
    }
    for(const {e,t:tm} of validEvents){
      if(tm<=cut&&e.protocol==='SOFTGUARD'&&['BUR','RES'].includes(e.code)){
        check(zk.has(scopeKey(e)),'AMBITO_ZONAL_CON_EVENTOS_OMITIDO');
      }
    }
    const families=['bateria','ac','supervision'];
    check(Array.isArray(s.accounts)&&s.accounts.length===families.reduce((n,f)=>n+raw.familias[f].cuentas.length,0),'FILAS_FAMILIA_OMITIDAS');
    const ai=new Set();
    for(const a of s.accounts){
      exact(a,['scope','family','source_row_index','metrics','quality','historical_review']);scope(a.scope,false);check(families.includes(a.family),'FAMILIA_INVALIDA');natural(a.source_row_index,a,'source_row_index');
      const ix=JSON.stringify([a.family,a.source_row_index]);check(!ai.has(ix),'FILA_CUENTA_REPETIDA');ai.add(ix);
      const r=raw.familias[a.family].cuentas[a.source_row_index];check(r&&a.scope.source===r.source&&a.scope.account===r.account,'CUENTAS_ORIGENES_MEZCLADOS');check(equal(a.quality,r.calidad),'CALIDAD_CUENTA_ALTERADA');
      const codes={bateria:['low','btr'],ac:['pow','pwr'],supervision:['tst','nsr']}[a.family];const fields=codes.flatMap(c=>['24h','7d'].map(w=>`reportes_${c}_${w}`));if(a.family==='bateria')fields.push('dias_distintos_low_7d');exact(a.metrics,fields);
      for(const k of fields)metric(a.metrics[k],r[k],k.startsWith('dias_')?'FECHAS':'REPORTES',k.endsWith('_24h')?'24h':'7d');
      const accountEvents=validEvents.filter(({e,t:tm})=>e.source===r.source&&e.account===r.account&&e.protocol==='SOFTGUARD'&&tm<=cut&&tm>cut-604800000000n);
      for(const code of codes)for(const w of ['24h','7d']){
        const field=`reportes_${code}_${w}`,observed=accountEvents.filter(({e,t:tm})=>e.code===code.toUpperCase()&&(w==='7d'||tm>cut-86400000000n)).length;
        check(r[field]===observed,'CONTEO_CUENTA_NO_CORRESPONDE_A_EVENTOS');
      }
      if(a.family==='bateria'){
        const dates=cfg===null?null:new Set(accountEvents.filter(({e})=>e.code==='LOW').map(({t:tm})=>localDay(tm,cfg))).size;
        check(r.dias_distintos_low_7d===dates,'FECHAS_LOW_INCONSISTENTES');
        const negative=r.dias_distintos_low_7d!==null&&r.calidad.ventana_7d.permite_evaluar_negativo===true;
        const refs=timeline.filter(e=>e.source===r.source&&e.account===r.account&&e.protocol==='SOFTGUARD'&&e.code==='LOW'&&e.en_ventana&&!e.futuro_al_corte).map(eventKey);
        review(a.historical_review,'MAE1.B01',r.dias_distintos_low_7d,negative,refs);
      }else check(a.historical_review===null,'COLOR_GLOBAL_NO_ADMITIDO');
    }
    for(const f of families){
      const rows=raw.familias[f].cuentas,totals=raw.familias[f].totales,codes={bateria:['low','btr'],ac:['pow','pwr'],supervision:['tst','nsr']}[f];
      for(const code of codes)for(const w of ['24h','7d']){
        const field=`reportes_${code}_${w}`,n=rows.reduce((sum,r)=>sum+r[field],0),affected=rows.filter(r=>r[field]>0).length;
        check(totals[field]===n&&totals[`cuentas_con_${code}_${w}`]===affected,'TOTAL_FAMILIA_INCONSISTENTE');
      }
    }
    const t=s.totals;exact(t,['scope','identified_zones','unidentified_zone_scopes','historical_execution','identified_by_state','windows']);natural(t.identified_zones,t,'identified_zones');natural(t.unidentified_zone_scopes,t,'unidentified_zone_scopes');
    const identified=s.zones.filter(z=>z.scope.zone!==null).length;
    check(t.scope==='LOTE_COMPLETO'&&t.historical_execution==='DESACTIVADA'&&t.identified_zones===identified&&t.unidentified_zone_scopes===s.zones.length-identified,'TOTALES_ZONA_INCORRECTOS');
    exact(t.identified_by_state,['DESACTIVADA','NO_EVALUABLE','VERDE','AMARILLO','ROJO']);for(const [k,v] of Object.entries(t.identified_by_state)){natural(v,t.identified_by_state,k);check(v===(k==='DESACTIVADA'?identified:0),'REGLAS_APAGADAS_CON_TOTALES');}
    exact(t.windows,['DIA_CIVIL','24h','7d']);
    for(const w of ['DIA_CIVIL','24h','7d']){
      const total=t.windows[w];exact(total,['bur_events','bur_without_zone','unique_zones_with_bur']);
      if(w==='DIA_CIVIL'&&cfg===null){check(Object.values(total).every(v=>v===null),'DIA_SIN_CALENDARIO_COMPLETADO');continue;}
      let burs=validEvents.filter(({e,t:tm})=>e.protocol==='SOFTGUARD'&&e.code==='BUR'&&tm<=cut&&tm>cut-BigInt(w==='24h'?24:168)*3600000000n);
      if(w==='DIA_CIVIL')burs=burs.filter(({t:tm})=>localDay(tm,cfg)===localDay(cut,cfg));
      const expected={bur_events:burs.length,bur_without_zone:burs.filter(({e})=>e.zone===null).length,unique_zones_with_bur:new Set(burs.filter(({e})=>e.zone!==null).map(({e})=>scopeKey(e))).size};
      for(const [k,v]of Object.entries(expected)){natural(total[k],total,k);check(total[k]===v,'TOTAL_NO_CORRESPONDE_A_EVENTOS');}
    }
    return deepFreeze(s);
  } catch(error) { if(error instanceof ContractError)throw error; throw new ContractError('ESTRUCTURA_INCOMPATIBLE'); }
}
export async function parseAndValidate(text) {
  const snapshot=await validateSnapshot(parseSnapshot(text));return Object.freeze({snapshot,hash:await sha256(encoder.encode(text))});
}

// Conversión exacta compartida por comprobaciones y agrupación descriptiva.
export {instant as timestampMicros, localDay};
