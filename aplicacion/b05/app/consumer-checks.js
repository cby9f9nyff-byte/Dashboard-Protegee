// Verifica correspondencia con evidencias y resúmenes antes de publicar el lote.
// El cálculo de patrones, cobertura y semáforos permanece en el motor Python.
import {timestampMicros, canonical, localDay} from './contract-p0.js';

const zoneKey = x => JSON.stringify([x.source, x.account, x.zone]);
const accountKey = x => JSON.stringify([x.source, x.account]);
const eventKey = identity => JSON.stringify(identity);
const positive = x => Number.isSafeInteger(x) && x > 0;
const strings = x => Array.isArray(x) && x.every(v => typeof v === 'string');
const equal = (a, b) => canonical(a) === canonical(b);
const isCode = (event, code) => event?.protocol === 'SOFTGUARD' && event.code === code;
const currentZoneVersion = '5.2.1-zona-local';
const legacyZoneVersion = '5.2-zona-local';
const uncertainIncidents = new Set([
  'orden_temporal_ambiguo', 'desconocido_intercalado_o_simultaneo',
  'pareja_no_aceptada_por_ambiguedad', 'restauracion_sin_inicio_visible',
  'base_temporal_no_comparable', 'rafaga_con_marcas_empatadas',
]);
const technicalReasons = {
  red: 'Recurrencia supera opción roja experimental explícita; revisión técnica prioritaria propuesta',
  burst: 'Ráfaga de activaciones BUR registradas; revisión técnica sugerida',
  comparable: 'Recurrencia de parejas breves BUR→RES entre marcas comparables',
  exploratory: 'Recurrencia de intervalos registrados breves BUR→RES; revisión exploratoria con reloj no verificado',
  open: 'Activación abierta o repetida sin restauración inequívoca visible',
  unidentified: 'Zona no identificada; no se atribuyen patrones ni salud a una zona real',
  partial: 'Cobertura incompleta o no acreditada de la ventana',
  outside: 'Eventos fuera del intervalo de cobertura declarado',
  baseline: 'Estado inicial de zona no confirmado con evidencia explícita',
  empty: 'Sin eventos recientes de la zona; no se certifica ausencia de anomalías',
  unverified: 'Semántica temporal no verificada o mixta; no equivale a duración física',
  unknown: 'Códigos sin homologar en la zona',
  ambiguous: 'Secuencia incompleta o ambigua; consultar incidencias',
  clear: 'Sin patrones configurados en la ventana observada',
};
const globalBlocked = {
  falsas_confirmadas: ['NO_CALCULABLE', 'Faltan rúbrica, episodios elegibles, relación atención-evento y evidencia humana verificable'],
  proporcion_administrativa: ['PENDIENTE_CONTRATO', 'No hay fuente normalizada completa de resolución/catálogo y correspondencia UI-SQL validada'],
  cobertura_comentarios: ['PENDIENTE_CONTRATO', 'Campos completos, privacidad y relación con evento/atención no verificados'],
  indice_global: ['NO_DEFINIDO', 'Alternativa B mantiene familias separadas; no existe regla de agregación aprobada'],
};
const telemetryBlocked = {
  bateria: {
    persistencia: ['NO_EVALUABLE', 'Faltan identidad de batería/equipo e historia/estado inicial suficientes; LOW/BTR son reportes de cuenta'],
  },
  ac: {
    duracion_fisica_corte: ['NO_CALCULABLE', 'Las marcas y los conteos no acreditan duración física ni parejas de equipo'],
    porcentaje_restaurado: ['NO_CALCULABLE', 'Los totales POW/PWR no constituyen un denominador de incidentes emparejados'],
  },
  supervision: {
    cumplimiento_test: ['NO_CALCULABLE', 'Falta programación/frecuencia/vigencia y alcance de TEST esperado por cuenta/vía'],
    estado_red: ['NO_EVALUABLE', 'TST, NSR o actividad posterior no prueban estado físico de red o canal'],
  },
};

function requireCondition(ok, code) {
  if (!ok) throw new Error(`CONSUMIDOR_24H_${code}`);
}

function checkBlocked(row, fields) {
  for (const [field, [estado, motivo]] of Object.entries(fields)) {
    requireCondition(equal(row[field], {estado, motivo, valor: null, aprobado: false}),
      'INDICADOR_BLOQUEADO_INCOHERENTE');
  }
}

function indexBy(rows, key) {
  const index = new Map();
  for (const row of rows) {
    const id = key(row);
    if (!index.has(id)) index.set(id, []);
    index.get(id).push(row);
  }
  return index;
}

function countByDay(events, day) {
  const counts = Object.create(null);
  for (const event of events) {
    const date = day(event);
    counts[date] = (counts[date] ?? 0) + 1;
  }
  return counts;
}

function timestampMatches(value, event) {
  return event === undefined ? value === null
    : typeof value === 'string' && timestampMicros(value) === event.time;
}

function millisecondsMatch(value, delta) {
  const expected = Number(delta) / 1000;
  // Python emite un flotante en milisegundos. Admitimos sólo el error de representación.
  return typeof value === 'number' && Math.abs(value - expected) <= expected * Number.EPSILON * 2;
}

function checkTimeline(week, day, start) {
  requireCondition(Array.isArray(day.timeline) && day.timeline.length === week.timeline.length,
    'TIMELINE_INCOMPLETA');
  const byIdentity = new Map();
  let previous;
  for (const [i, original] of week.timeline.entries()) {
    const time = timestampMicros(original.recorded_at);
    requireCondition(previous === undefined || previous <= time, '7D_CRONOLOGIA_DESORDENADA');
    previous = time;
    const event = day.timeline[i], id = eventKey(original.identity);
    requireCondition(eventKey(event?.identity) === id && !byIdentity.has(id), 'IDENTIDAD_U_ORDEN_INCOHERENTE');
    byIdentity.set(id, {event: original, time});
    const {en_ventana, ...dayFields} = event;
    const {en_ventana: weekFlag, ...weekFields} = original;
    requireCondition(equal(dayFields, weekFields), 'EVENTO_MODIFICADO');
    requireCondition(en_ventana === (time > start && !original.futuro_al_corte),
      'BANDERA_VENTANA_INCOHERENTE');
  }
  return byIdentity;
}

function checkPairs(analysis, events, start, cfg, legacy) {
  requireCondition(Array.isArray(analysis.pares_candidatos) &&
    Array.isArray(analysis.pares_intervalo_breve_observado), 'PAREJAS_AUSENTES');
  const starts = new Set(), restorations = new Set(), observed = [];
  for (const pair of analysis.pares_candidatos) {
    const startId = eventKey(pair.start_identity), restoreId = eventKey(pair.restore_identity);
    const left = events.get(startId), right = events.get(restoreId);
    requireCondition(isCode(left?.event, 'BUR') && isCode(right?.event, 'RES') &&
      !starts.has(startId) && !restorations.has(restoreId) && pair.zone !== null &&
      zoneKey(pair) === zoneKey(left.event) && zoneKey(pair) === zoneKey(right.event) &&
      pair.device === left.event.device && pair.device === right.event.device &&
      pair.family === 'burglary' && left.time < right.time && !right.event.futuro_al_corte &&
      timestampMatches(pair.inicio, left) && timestampMatches(pair.fin, right),
    'PAREJA_SIN_EVIDENCIA_COMPATIBLE');
    starts.add(startId);
    restorations.add(restoreId);
    const sameBasis = left.event.time_basis === right.event.time_basis;
    const comparable = sameBasis && left.event.time_basis !== 'MARCA_NO_VERIFICADA';
    const inWindow = left.time > start;
    const crossesStart = !inWindow && (legacy || right.time > start);
    const duration = pair.separacion_marcas_registradas_ms;
    requireCondition(millisecondsMatch(duration, right.time - left.time) &&
      pair.duracion_comparable === comparable && pair.misma_base_temporal === sameBasis &&
      pair.duracion_entre_marcas_ms === (comparable ? duration : null) &&
      equal(pair.bases_temporales, [left.event.time_basis, right.event.time_basis]) &&
      pair.inicio_en_ventana === inWindow && pair.cruza_inicio_ventana === crossesStart,
    'MARCAS_DE_PAREJA_INCOHERENTES');
    if (inWindow && sameBasis && duration >= cfg.pulso_min_ms && duration <= cfg.pulso_max_ms) {
      observed.push(pair);
    }
  }
  requireCondition(equal(observed, analysis.pares_intervalo_breve_observado),
    'INTERVALOS_OBSERVADOS_DIVERGENTES');
  return {
    all: indexBy(analysis.pares_candidatos, zoneKey),
    short: indexBy(observed, zoneKey),
    starts,
  };
}

function checkHealth(row, recent, evidence, cfg, legacy) {
  const {open, ambiguous, bursts, pairs, short, quality} = evidence;
  const pulseCount = short.filter(p => p.duracion_comparable).length;
  requireCondition(row.pares_con_inicio_en_ventana === pairs.filter(p => p.inicio_en_ventana).length &&
    row.pares_cruzando_inicio_ventana === pairs.filter(p => p.cruza_inicio_ventana).length &&
    row.pulsos_breves_candidatos === pulseCount &&
    row.pares_intervalo_breve_observado === short.length &&
    row.rafagas_registradas === bursts.length &&
    row.recurrencia_pulsos_breves === (pulseCount >= cfg.min_pulsos) &&
    row.recurrencia_intervalos_registrados_breves === (short.length >= cfg.min_pulsos) &&
    Array.isArray(row.episodios) &&
    row.episodios_observados_con_bur_en_ventana === (cfg.silencio_minutos === null ? null : row.episodios.length),
  'CONTEO_TECNICO_SIN_EVIDENCIA');

  requireCondition(strings(row.motivos) && row.motivos.length > 0 && strings(row.quality_flags) &&
    ['SUFICIENTE_PARA_REGLAS', 'INSUFICIENTE'].includes(row.calidad_datos) &&
    typeof row.cobertura_completa_ventana === 'boolean' && typeof row.baseline_clear_acreditado === 'boolean' &&
    (row.cobertura_evidencia === null || typeof row.cobertura_evidencia === 'string') &&
    Array.isArray(row.eventos_fuera_de_cobertura_declarada) && row.accion_externa === false,
  'CALIDAD_TECNICA_INVALIDA');
  const flags = [...new Set(recent.flatMap(({event}) => event.quality_flags))].sort();
  requireCondition(quality.cobertura_completa_declarada === row.cobertura_completa_ventana &&
    quality.estado === row.calidad_datos && quality.registros_bur_observados === row.activaciones_bur &&
    equal([...row.quality_flags].sort(), flags) && equal([...quality.flags].sort(), flags),
  'CALIDAD_TECNICA_DIVERGENTE');

  const red = cfg.min_pulsos_rojo !== null && pulseCount >= cfg.min_pulsos_rojo;
  const yellow = row.zone !== null && (bursts.length > 0 || short.length >= cfg.min_pulsos || open);
  const bases = new Set(recent.map(({event}) => event.time_basis));
  const minimumForGreen = row.zone !== null && row.cobertura_completa_ventana &&
    row.baseline_clear_acreditado && recent.length > 0 && !flags.length &&
    !row.eventos_fuera_de_cobertura_declarada.length &&
    bases.size === 1 && !bases.has('MARCA_NO_VERIFICADA') &&
    recent.every(({event}) => event.family !== 'unknown');
  const sufficient = row.calidad_datos === 'SUFICIENTE_PARA_REGLAS';
  requireCondition(!sufficient || minimumForGreen, 'SUFICIENCIA_TECNICA_INCOMPATIBLE');
  const color = red ? 'ROJO' : yellow ? 'AMARILLO' : sufficient ? 'VERDE' : 'SIN_DATOS';
  const rule = cfg.min_pulsos_rojo === null ? 'DESACTIVADA_CRITERIO_PENDIENTE' : 'PROPUESTA_EXPLICITA_NO_APROBADA';
  requireCondition(row.semaforo_mantenimiento === color && row.regla_roja === rule,
    'SEMAFORO_SIN_EVIDENCIA_COMPATIBLE');

  // El vocabulario del productor evita presentar texto libre como diagnóstico técnico.
  const reason = technicalReasons, expected = [];
  if (red) expected.push(reason.red);
  if (row.zone !== null) {
    if (bursts.length) expected.push(reason.burst);
    if (pulseCount >= cfg.min_pulsos) expected.push(reason.comparable);
    else if (short.length >= cfg.min_pulsos) expected.push(reason.exploratory);
    if (open) expected.push(reason.open);
  }
  const diagnosticStart = expected.length;
  if (row.zone === null) expected.push(reason.unidentified);
  if (!row.cobertura_completa_ventana) expected.push(reason.partial);
  if (row.eventos_fuera_de_cobertura_declarada.length) expected.push(reason.outside);
  if (!row.baseline_clear_acreditado) expected.push(reason.baseline);
  if (!recent.length) expected.push(reason.empty);
  if (flags.length) {
    const message = 'Advertencias de calidad del adaptador: ' + row.quality_flags.join(', ');
    expected.push(!legacy && Array.from(message).length > 4096
      ? 'Advertencias de calidad del adaptador: consulte la lista de indicadores de calidad.' : message);
  }
  if (bases.has('MARCA_NO_VERIFICADA') || bases.size > 1) expected.push(reason.unverified);
  if (recent.some(({event}) => event.family === 'unknown')) expected.push(reason.unknown);
  // Una incidencia de energía opcional puede aparecer en el mismo ámbito.
  if (ambiguous && (!cfg.incluir_candidatos_energia || row.motivos.includes(reason.ambiguous))) {
    expected.push(reason.ambiguous);
  }
  requireCondition(sufficient === (diagnosticStart === expected.length) &&
    equal(row.motivos, expected.length ? expected : [reason.clear]) &&
    row.identidad_fisica_confirmada === false &&
    row.significado_verde === 'Sin patrones configurados con evidencia suficiente; no certifica salud física',
  'MOTIVOS_TECNICOS_DIVERGENTES');
}

function checkTechnical(analysis, events, start, snapshot, window) {
  const cfg = analysis.parametros_propuestos_no_aprobados;
  const legacy = analysis.version === legacyZoneVersion;
  requireCondition(cfg && positive(cfg.rafaga_gap_ms) && positive(cfg.min_activaciones) &&
    positive(cfg.pulso_min_ms) && positive(cfg.pulso_max_ms) &&
    cfg.pulso_min_ms <= cfg.pulso_max_ms && positive(cfg.min_pulsos) &&
    (cfg.min_pulsos_rojo === null || (positive(cfg.min_pulsos_rojo) && cfg.min_pulsos_rojo > cfg.min_pulsos)),
  'PARAMETROS_TECNICOS_INVALIDOS');
  const recent = [...events.values()].filter(({event, time}) => !event.futuro_al_corte && time > start);
  const byZone = indexBy(recent, ({event}) => zoneKey(event));
  const burs = recent.filter(({event}) => isCode(event, 'BUR'));
  const currentBur = new Map(burs.map(entry => [eventKey(entry.event.identity), entry]));
  requireCondition(Array.isArray(analysis.alertas_observacion) &&
    analysis.alertas_observacion.length === burs.length, 'ALERTAS_BUR_INCOMPLETAS');
  const alerts = new Set();
  for (const alert of analysis.alertas_observacion) {
    const id = eventKey(alert.identity), entry = currentBur.get(id);
    requireCondition(entry && !alerts.has(id) && zoneKey(alert) === zoneKey(entry.event) &&
      alert.code === 'BUR' && alert.device === entry.event.device && timestampMatches(alert.recorded_at, entry) &&
      alert.accion === 'Conservar atención conforme al protocolo vigente; observación local' &&
      alert.clasificacion_falsa === null && alert.intrusion_confirmada === null, 'ALERTA_BUR_DIVERGENTE');
    alerts.add(id);
  }

  requireCondition(Array.isArray(analysis.rafagas_registradas) && Array.isArray(analysis.incidencias),
    'EVIDENCIA_TECNICA_AUSENTE');
  const bursts = indexBy(analysis.rafagas_registradas, zoneKey);
  const burstEvents = new Set();
  const gap = BigInt(cfg.rafaga_gap_ms) * 1000n;
  for (const burst of analysis.rafagas_registradas) {
    requireCondition(Array.isArray(burst.identities) && Array.isArray(burst.intervalos_marcas_registradas_ms),
      'RAFAGA_SIN_EVIDENCIA_COMPATIBLE');
    const references = burst.identities.map(eventKey);
    requireCondition(burst.zone !== null && burst.activaciones === references.length &&
      burst.activaciones >= cfg.min_activaciones && burst.intervalos === references.length - 1 &&
      burst.intervalos_marcas_registradas_ms.length === burst.intervalos,
    'RAFAGA_SIN_EVIDENCIA_COMPATIBLE');
    const bases = new Set();
    let previous;
    for (const [i, id] of references.entries()) {
      const entry = currentBur.get(id);
      requireCondition(entry && !burstEvents.has(id) && zoneKey(entry.event) === zoneKey(burst),
        'RAFAGA_SIN_EVIDENCIA_COMPATIBLE');
      if (previous) {
        const delta = entry.time - previous.time;
        requireCondition(delta > 0n && delta <= gap &&
          millisecondsMatch(burst.intervalos_marcas_registradas_ms[i - 1], delta), 'INTERVALOS_DE_RAFAGA_DIVERGENTES');
      }
      previous = entry;
      bases.add(entry.event.time_basis);
      burstEvents.add(id);
    }
    requireCondition(timestampMatches(burst.inicio, currentBur.get(references[0])) &&
      timestampMatches(burst.fin, previous) &&
      burst.base_temporal_comparable === (bases.size === 1 && !bases.has('MARCA_NO_VERIFICADA')),
    'MARCAS_DE_RAFAGA_DIVERGENTES');
  }
  const pairs = checkPairs(analysis, events, start, cfg, legacy);
  const open = new Set(), ambiguous = new Set();
  for (const issue of analysis.incidencias) {
    const repeated = issue.tipo === 'activacion_repetida_sin_restauracion_visible';
    const pendingStart = issue.tipo === 'activacion_sin_restauracion_visible';
    const uncertain = uncertainIncidents.has(issue.tipo) || (!legacy && repeated);
    if (!legacy) {
      if (pendingStart) requireCondition(issue.vigente_al_corte === true, 'INCIDENCIA_ABIERTA_SIN_VIGENCIA');
      if (issue.vigente_al_corte !== undefined) {
        const mayPersist = pendingStart || repeated || issue.tipo === 'orden_temporal_ambiguo' ||
          issue.tipo === 'desconocido_intercalado_o_simultaneo';
        requireCondition(mayPersist && issue.vigente_al_corte === true, 'VIGENCIA_DE_INCIDENCIA_INVALIDA');
      }
    }
    if (!uncertain && !repeated && !pendingStart) continue;
    const identities = issue.identities ?? [issue.identity];
    const entries = identities.map(identity => events.get(eventKey(identity)));
    requireCondition(entries.length > 0 && entries.every(entry => entry && !entry.event.futuro_al_corte),
      'INCIDENCIA_SIN_EVIDENCIA_COMPATIBLE');
    if (repeated || pendingStart) {
      requireCondition(entries.length === 1 && !pairs.starts.has(eventKey(issue.identity)),
        'INCIDENCIA_SIN_EVIDENCIA_COMPATIBLE');
    }
    // La versión anterior aplicaba todas las incidencias del historial a cada ventana.
    if (!legacy && issue.vigente_al_corte !== true && !entries.some(entry => entry.time > start)) continue;
    if (uncertain) {
      for (const entry of entries) ambiguous.add(zoneKey(entry.event));
    }
    if ((repeated || pendingStart) && isCode(entries[0].event, 'BUR')) open.add(zoneKey(entries[0].event));
  }

  const states = new Map(analysis.estados_zona.map(z => [zoneKey(z), z]));
  requireCondition(states.size === snapshot.zones.length &&
    analysis.estados_zona.length === states.size, 'ESTADOS_INCOMPLETOS');
  for (const zone of snapshot.zones) {
    const key = zoneKey(zone.scope), row = states.get(key);
    requireCondition(row, 'AMBITO_INCOHERENTE');
    const zoneEvents = byZone.get(key) ?? [];
    const zoneBurs = zoneEvents.filter(({event}) => isCode(event, 'BUR'));
    requireCondition(row.activaciones_bur === zoneBurs.length &&
      row.activaciones_bur === zone['bur_' + window].value &&
      timestampMatches(row.ultima_activacion_en_ventana, zoneBurs.at(-1)),
    'CONTEO_BUR_TECNICO_DIVERGENTE');
    checkHealth(row, zoneEvents, {
      bursts: bursts.get(key) ?? [],
      pairs: pairs.all.get(key) ?? [],
      short: pairs.short.get(key) ?? [],
      open: open.has(key),
      ambiguous: ambiguous.has(key),
      quality: zone.quality['ventana_' + window],
    }, cfg, legacy);
  }
}

function reportRef({event}) {
  return {identity: event.identity, code: event.code, recorded_at: event.recorded_at};
}

function checkNsrActivity(row, reports, observed) {
  const activity = row.actividad_posterior_nsr;
  requireCondition(Array.isArray(activity) && activity.length === reports.length, 'ACTIVIDAD_NSR_INCOMPLETA');
  const candidates = {
    tst_posterior_observado: observed.filter(({event}) => isCode(event, 'TST')),
    otra_senal_posterior_observada: observed.filter(({event}) =>
      event.protocol === 'SOFTGUARD' && !['TST', 'NSR'].includes(event.code)),
  };
  const cursors = Object.fromEntries(Object.keys(candidates).map(field => [field, 0]));
  for (const [i, observation] of activity.entries()) {
    const nsr = reports[i];
    requireCondition(equal(observation.identity_nsr, nsr.event.identity) &&
      timestampMatches(observation.recorded_at_nsr, nsr) && observation.restauracion_confirmada === null &&
      observation.limite === 'Posterioridad de marcas, no restauración de red/vía ni secuencia física confirmada',
    'ACTIVIDAD_NSR_DIVERGENTE');
    for (const [field, sequence] of Object.entries(candidates)) {
      while (sequence[cursors[field]]?.time <= nsr.time) cursors[field]++;
      const next = sequence[cursors[field]];
      requireCondition(equal(observation[field], next ? reportRef(next) : null), 'REFERENCIA_NSR_INCOMPATIBLE');
    }
    const hasLater = observation.tst_posterior_observado || observation.otra_senal_posterior_observada;
    requireCondition(observation.estado === (hasLater
      ? 'ACTIVIDAD_POSTERIOR_OBSERVADA' : 'NO_LOCALIZADA_EN_HISTORIA_AL_CORTE'), 'ESTADO_NSR_DIVERGENTE');
  }
  for (const field of ['tst_posterior_observado', 'otra_senal_posterior_observada']) {
    requireCondition(row['nsr_con_' + field] === activity.filter(item => item[field] !== null).length,
      'CONTEO_NSR_DIVERGENTE');
  }
}

function checkAccountQualityWindow(quality, observed, period) {
  requireCondition(quality && quality.inicio_excluido === period.inicio_excluido &&
    quality.fin_incluido === period.fin_incluido && quality.registros_observados === observed.length &&
    typeof quality.cobertura_completa_declarada === 'boolean' &&
    (quality.evidencia_cobertura === null ||
      (typeof quality.evidencia_cobertura === 'string' && quality.evidencia_cobertura.trim())) &&
    strings(quality.flags) && Array.isArray(quality.registros_fuera_cobertura),
  'CALIDAD_CUENTA_DIVERGENTE');
  const {cobertura_completa_declarada: complete, evidencia_cobertura: evidence,
    registros_fuera_cobertura: outside} = quality;
  const outsideIds = new Set(outside.map(eventKey));
  requireCondition(equal(outside, observed.filter(({event}) => outsideIds.has(eventKey(event.identity)))
    .map(({event}) => event.identity)) &&
    (outside.length === 0 || (evidence !== null && !complete)) &&
    (!complete || evidence !== null), 'COBERTURA_CUENTA_INCOHERENTE');
  const flags = new Set(observed.flatMap(({event}) => event.quality_flags));
  const bases = new Set(observed.map(({event}) => event.time_basis));
  if (outside.length) flags.add('registros_fuera_cobertura_declarada');
  if (bases.has('MARCA_NO_VERIFICADA')) flags.add('marca_temporal_no_verificada');
  if (bases.size > 1) flags.add('bases_temporales_mixtas');
  if (observed.some(({event}) => event.family === 'unknown')) flags.add('codigos_sin_homologar');
  const state = !observed.length ? 'SIN_REGISTROS_OBSERVADOS' : !complete ? 'DATOS_PARCIALES'
    : flags.size ? 'COBERTURA_DECLARADA_CON_ADVERTENCIAS' : 'COBERTURA_DECLARADA';
  requireCondition(equal([...quality.flags].sort(), [...flags].sort()) && quality.estado === state &&
    quality.permite_evaluar_negativo === Boolean(observed.length && complete && !flags.size) &&
    quality.interpretacion_cero === 'Cero observado en el lote; no acredita ausencia física ni salud',
  'NEGATIVO_CUENTA_SIN_EVIDENCIA');
}

function checkAccountQuality(quality, weekly, windows) {
  const start24 = timestampMicros(windows['24h'].inicio_excluido);
  const daily = weekly.filter(({time}) => time > start24);
  const week = quality.ventana_7d, day = quality.ventana_24h;
  checkAccountQualityWindow(week, weekly, windows['7d']);
  checkAccountQualityWindow(day, daily, windows['24h']);
  const dailyIds = new Set(daily.map(({event}) => eventKey(event.identity)));
  const combinedFlags = [...new Set([...week.flags, ...day.flags])].sort();
  requireCondition(strings(quality.flags) && equal([...quality.flags].sort(), combinedFlags) &&
    week.evidencia_cobertura === day.evidencia_cobertura &&
    (!week.cobertura_completa_declarada || day.cobertura_completa_declarada) &&
    equal(week.registros_fuera_cobertura.filter(id => dailyIds.has(eventKey(id))), day.registros_fuera_cobertura),
  'COBERTURA_CUENTA_DIVERGENTE_ENTRE_VENTANAS');
}

function checkTelemetry(raw, events) {
  const known = [...events.values()].filter(({event}) => !event.futuro_al_corte);
  const byAccount = indexBy(known.filter(({event}) => event.en_ventana), ({event}) => accountKey(event));
  const requiredAccounts = new Set(known.map(({event}) => accountKey(event)));
  const accountQuality = new Map();
  const calendar = raw.calendario.configuracion;
  const families = [['bateria', 'low', 'btr'], ['ac', 'pow', 'pwr'], ['supervision', 'nsr', 'tst']];
  for (const [family, primary, secondary] of families) {
    const rows = raw.familias[family].cuentas;
    const accounts = new Set();
    for (const row of rows) {
      const account = accountKey(row);
      requireCondition(!accounts.has(account) && row.accion_externa === false &&
        row.estado_indicador === 'DESCRIPTIVO' && row.unidad === 'CUENTA_OBSERVADA', 'CUENTA_TELEMETRICA_INCOHERENTE');
      accounts.add(account);
      const observed = byAccount.get(account) ?? [];
      if (accountQuality.has(account)) {
        requireCondition(equal(accountQuality.get(account), row.calidad), 'CALIDAD_CUENTA_DIVERGENTE_ENTRE_FAMILIAS');
      } else {
        checkAccountQuality(row.calidad, observed, raw.ventanas);
        accountQuality.set(account, row.calidad);
      }
      checkBlocked(row, telemetryBlocked[family]);
      const reports = observed.filter(({event}) => isCode(event, primary.toUpperCase()));
      const other = observed.filter(({event}) => isCode(event, secondary.toUpperCase()));
      const dates = calendar === null ? null : countByDay(reports, ({time}) => localDay(time, calendar));
      requireCondition(equal(row['fechas_locales_' + primary + '_7d'], dates && Object.keys(dates).sort()) &&
        row['dias_distintos_' + primary + '_7d'] === (dates && Object.keys(dates).length),
      'FECHAS_TELEMETRICAS_DIVERGENTES');
      requireCondition(timestampMatches(row['ultima_marca_' + primary + '_7d'], reports.at(-1)) &&
        timestampMatches(row['ultima_marca_' + secondary + '_7d'], other.at(-1)),
      'MARCA_TELEMETRICA_DIVERGENTE');
      if (family === 'supervision') {
        checkNsrActivity(row, reports, observed);
      } else {
        requireCondition(equal(row[primary + '_por_fecha_local_7d'], dates) &&
          equal(row['evidencias_' + primary], reports.map(reportRef)) &&
          equal(row['evidencias_' + secondary], other.map(reportRef)), 'EVIDENCIA_TELEMETRICA_DIVERGENTE');
      }
      if (family === 'bateria') {
        requireCondition(equal(row.revision_experimental, {
          habilitada: false, umbral_experimental: raw.configuracion_experimental.dias_low_revision,
          valor_observado: row.dias_distintos_low_7d, cumple_umbral: null, aprobada: false, accion_externa: false,
          estado: 'DESACTIVADA', motivo: 'Regla experimental no habilitada; los conteos se conservan',
        }), 'REVISION_DE_BATERIA_INCOHERENTE');
      }
    }
    requireCondition([...requiredAccounts].every(account => accounts.has(account)) &&
      (family === 'bateria' || accounts.size === requiredAccounts.size), 'CUENTAS_TELEMETRICAS_OMITIDAS');
    if (family === 'bateria') {
      for (const account of accounts) requiredAccounts.add(account);
    }
  }
  const {cuentas, totales} = raw.familias.supervision;
  for (const field of ['nsr_con_tst_posterior_observado', 'nsr_con_otra_senal_posterior_observada']) {
    requireCondition(totales[field] === cuentas.reduce((total, row) => total + row[field], 0) &&
      totales['cuentas_' + field] === cuentas.filter(row => row[field] > 0).length &&
      totales.clases_posteriores_solapables === true, 'TOTALES_NSR_DIVERGENTES');
  }
}

export function validateConsumerSnapshot(snapshot) {
  const raw = snapshot.engine_payload, zones = raw.familias.zonas;
  requireCondition(Object.keys(raw.bloqueados).length === Object.keys(globalBlocked).length &&
    equal(raw.limites, [
      'Sólo reportes observados, no diagnósticos físicos ni falsas alarmas confirmadas',
      'Ventana móvil de siete días puede intersectar ocho fechas civiles parciales',
      'BUR_24h y BUR del día civil local son métricas diferentes',
      'Recalcular lote completo cuando se incorporen señales tardías',
      'Ningún indicador suprime, oculta o retrasa alarmas ni genera servicios',
    ]), 'LIMITES_OPERATIVOS_DIVERGENTES');
  checkBlocked(raw.bloqueados, globalBlocked);
  const week = zones.analisis_s45_7d, day = zones.analisis_s45_24h;
  const originalZones = new Map(snapshot.zones.map(z => [zoneKey(z.scope), z.salud_s45]));
  for (const [analysis, window] of [[week, '7d'], [day, '24h']]) {
    const expected = raw.ventanas[window];
    requireCondition(analysis && analysis.fecha_corte === raw.fecha_corte &&
      analysis.ventana?.inicio_excluido === expected.inicio_excluido &&
      analysis.ventana?.fin_incluido === expected.fin_incluido, 'VENTANA_INCOHERENTE');
  }
  requireCondition(day.modo === week.modo && day.version === week.version &&
    [legacyZoneVersion, currentZoneVersion].includes(week.version), 'VERSION_INCOHERENTE');
  requireCondition(day.parametros_propuestos_no_aprobados && week.parametros_propuestos_no_aprobados,
    'PARAMETROS_TECNICOS_INVALIDOS');
  const {dias: dayLength, ...dayParameters} = day.parametros_propuestos_no_aprobados;
  const {dias: weekLength, ...weekParameters} = week.parametros_propuestos_no_aprobados;
  requireCondition(dayLength === 1 && weekLength === 7 && equal(dayParameters, weekParameters),
    'PERFIL_TECNICO_DIVERGENTE');
  requireCondition(Array.isArray(week.estados_zona) && week.estados_zona.length === originalZones.size,
    '7D_ESTADOS_INCOMPLETOS');
  for (const row of week.estados_zona) {
    requireCondition(equal(row, originalZones.get(zoneKey(row))), '7D_SALUD_DIVERGENTE');
  }

  const start24 = timestampMicros(raw.ventanas['24h'].inicio_excluido);
  const start7 = timestampMicros(raw.ventanas['7d'].inicio_excluido);
  const events = checkTimeline(week, day, start24);
  checkTechnical(day, events, start24, snapshot, '24h');
  checkTechnical(week, events, start7, snapshot, '7d');
  checkTelemetry(raw, events);
  return snapshot;
}
