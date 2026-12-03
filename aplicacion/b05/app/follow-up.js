// Registro local de seguimiento, separado de las instantáneas analíticas.
import { timestampMicros } from './contract.js';
import { eventKey } from './view-model.js';

export const FOLLOW_UP_STORAGE_KEY = 'protege.follow-up.v1';
const version = 1;
const familyCodes = {
  bateria: ['LOW', 'BTR'],
  ac: ['POW', 'PWR'],
  supervision: ['TST', 'NSR'],
};

const hasText = value => typeof value === 'string' && value.trim().length > 0;

function normalizeScope(scope) {
  const { source, account, zone, family } = scope ?? {};
  if (!hasText(source) || !hasText(account)) throw new Error('El seguimiento requiere origen y cuenta.');
  if (hasText(zone) && family === undefined) return Object.freeze({ source, account, zone });
  if (zone === undefined && typeof family === 'string' && Object.hasOwn(familyCodes, family)) {
    return Object.freeze({ source, account, family });
  }
  throw new Error('El seguimiento requiere una zona identificada o una familia de telemetría.');
}

function caseKey(scope) {
  return JSON.stringify([scope.source, scope.account, scope.zone ?? null, scope.family ?? null]);
}

function matches(scope, event) {
  if (event.source !== scope.source || event.account !== scope.account) return false;
  if (scope.zone !== undefined) return event.zone === scope.zone;
  return event.protocol === 'SOFTGUARD' && familyCodes[scope.family].includes(event.code);
}

function eventRecord(event, observedAt, observedCut, snapshotId) {
  const { source, account, zone, partition, event_id, protocol, code, recorded_at, time_basis } = event;
  return Object.freeze({
    identity: Object.freeze([...event.identity]),
    source, account, zone, partition, event_id, protocol, code, recorded_at, time_basis,
    observedAt, observedCut, snapshotId,
  });
}

function freezeCase(record) {
  return Object.freeze({
    ...record,
    seen: Object.freeze(record.seen),
    events: Object.freeze(record.events),
  });
}

function readCases(storage) {
  const raw = storage.getItem(FOLLOW_UP_STORAGE_KEY);
  if (raw === null) return [];
  const saved = JSON.parse(raw);
  if (saved?.version !== version || !Array.isArray(saved.cases)) throw new Error('Registro incompatible');
  return saved.cases.map((record, index) => {
    const scope = normalizeScope(record.scope);
    if (record.id !== String(index + 1) || !hasText(record.responsible) || typeof record.resolution !== 'string' ||
        !Array.isArray(record.seen) || !record.seen.every(key => typeof key === 'string') || !Array.isArray(record.events)) {
      throw new Error('Caso local inválido');
    }
    timestampMicros(record.startedAt);
    if (record.closedAt !== null) timestampMicros(record.closedAt);
    if (record.baselineCut !== null) timestampMicros(record.baselineCut);
    if (record.lastObservedCut !== null) timestampMicros(record.lastObservedCut);
    const events = record.events.map(event => eventRecord(event, event.observedAt, event.observedCut, event.snapshotId));
    return freezeCase({ ...record, scope, events });
  });
}

function observationSource(snapshot, stream) {
  if (!hasText(stream) || !(snapshot?.synthetic === true || (snapshot?.contract_version === '0.4.0' && snapshot.synthetic === false))) return null;
  const raw = snapshot.engine_payload;
  const timeline = raw?.familias?.zonas?.analisis_s45_7d?.timeline;
  if (!Array.isArray(timeline)) throw new Error('La instantánea requiere un historial validado.');
  return { cut: raw.fecha_corte, timeline, snapshotId: snapshot.snapshot_id };
}

export function createFollowUpStore({ storage, locks, now = () => new Date(), onSubscriberError = () => {} } = {}) {
  let state = Object.freeze({ cases: Object.freeze([]), error: null });
  const listeners = new Set();
  function publish(cases, error = null) {
    state = Object.freeze({ cases: Object.freeze(cases), error });
    for (const listener of listeners) {
      try { listener(state); } catch (problem) {
        try { onSubscriberError(problem); } catch {}
      }
    }
  }
  function read() {
    try {
      return readCases(storage);
    } catch {
      const message = 'No se pudo leer el seguimiento local en este navegador.';
      publish(state.cases, message);
      throw new Error(message);
    }
  }
  function commit(cases) {
    try {
      storage.setItem(FOLLOW_UP_STORAGE_KEY, JSON.stringify({ version, cases }));
    } catch {
      const message = 'No se pudo guardar el seguimiento local en este navegador.';
      publish(state.cases, message);
      throw new Error(message);
    }
    publish(cases);
  }
  try { publish(read()); } catch {}

  function activeFor(scope, cases = state.cases) {
    const key = caseKey(normalizeScope(scope));
    return cases.find(record => record.closedAt === null && caseKey(record.scope) === key) ?? null;
  }

  function start(scope, { responsible, snapshot, stream } = {}) {
    scope = normalizeScope(scope);
    if (!hasText(responsible) || responsible.trim().length > 128) {
      throw new Error('Escribe un responsable de hasta 128 caracteres.');
    }
    const cases = read();
    if (activeFor(scope, cases)) throw new Error('Este ámbito ya está en seguimiento.');
    const baseline = observationSource(snapshot, stream);
    const baselineCut = baseline?.cut ?? null;
    const record = freezeCase({
      id: String(cases.length + 1),
      scope,
      responsible: responsible.trim(),
      startedAt: now().toISOString(),
      closedAt: null,
      resolution: '',
      stream: baseline ? stream : null,
      baselineCut,
      lastObservedCut: baselineCut,
      seen: baseline ? baseline.timeline.filter(event => matches(scope, event)).map(eventKey) : [],
      events: [],
    });
    commit([...cases, record]);
    return record;
  }

  function close(id, { resolution = '' } = {}) {
    if (typeof resolution !== 'string' || resolution.trim().length > 2048) {
      throw new Error('El comentario admite hasta 2048 caracteres.');
    }
    const cases = read();
    const index = cases.findIndex(record => record.id === id && record.closedAt === null);
    if (index < 0) throw new Error('El seguimiento activo no está disponible.');
    const previous = cases[index];
    const closedAt = now().toISOString();
    if (timestampMicros(closedAt) < timestampMicros(previous.startedAt)) {
      throw new Error('La hora local del cierre precede al inicio.');
    }
    const record = freezeCase({ ...previous, closedAt, resolution: resolution.trim(), seen: [] });
    cases[index] = record;
    commit(cases);
    return record;
  }

  function observe(snapshot, { stream, observedAt = now().toISOString() } = {}) {
    const observation = observationSource(snapshot, stream);
    if (!observation) return false;
    const cases = read();
    const { cut, timeline, snapshotId } = observation;
    const cutMicros = timestampMicros(cut);
    const observedMicros = timestampMicros(observedAt);
    let updated = false;
    const revised = cases.map(record => {
      if (record.closedAt !== null || record.stream !== stream || record.baselineCut === null ||
          observedMicros < timestampMicros(record.startedAt)) return record;

      const baseline = timestampMicros(record.baselineCut);
      const lastCut = timestampMicros(record.lastObservedCut);
      if (cutMicros <= baseline || cutMicros < lastCut) return record;
      const seen = new Set(record.seen);
      const events = [...record.events];
      for (const event of timeline) {
        if (event.futuro_al_corte || event.time_basis === 'MARCA_NO_VERIFICADA' || !matches(record.scope, event)) continue;
        const key = eventKey(event);
        if (seen.has(key)) continue;
        const mark = timestampMicros(event.recorded_at);
        if (mark > baseline && mark <= cutMicros) {
          seen.add(key);
          events.push(eventRecord(event, observedAt, cut, snapshotId));
        }
      }
      if (cutMicros === lastCut && events.length === record.events.length) return record;
      updated = true;
      return freezeCase({ ...record, seen: [...seen], events, lastObservedCut: cut });
    });
    if (updated) commit(revised);
    return updated;
  }

  return Object.freeze({
    getState: () => state,
    activeFor,
    start,
    close,
    observe,
    reload() { publish(read()); },
    // Todas las escrituras de la interfaz usan este bloqueo entre pestañas.
    withWriteLock(action) {
      return locks ? locks.request(FOLLOW_UP_STORAGE_KEY, action) : Promise.resolve().then(action);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
}
