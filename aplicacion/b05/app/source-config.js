export const ROLLING_MODE = 'rolling_7d';
export const BATCH_MODE = 'independent_batches';
export const DEFAULT_RUNTIME = Object.freeze({
  snapshot_url: null, refresh_interval_seconds: 30, development: false, snapshot_mode: ROLLING_MODE,
});

export function validateSnapshotMode(mode) {
  if (mode !== BATCH_MODE && mode !== ROLLING_MODE) throw new Error('Modo de instantánea incompatible');
  return mode;
}

export function validateRuntimeConfig(value, base = globalThis.location?.href) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !Object.hasOwn(DEFAULT_RUNTIME, key)) ||
      !['snapshot_url', 'refresh_interval_seconds', 'development'].every(key => Object.hasOwn(value, key))) {
    throw new Error('Configuración de fuente incompatible');
  }
  const {snapshot_url: url, refresh_interval_seconds: seconds, development} = value;
  if (typeof development !== 'boolean' || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 3600) {
    throw new Error('Configuración de actualización inválida');
  }
  if (url !== null) {
    if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//') || url.includes('\\')) {
      throw new Error('La URL de instantáneas debe ser una ruta del mismo servidor');
    }
    const parsed = new URL(url, base);
    if (parsed.origin !== new URL(base).origin || parsed.hash || parsed.username || parsed.password) {
      throw new Error('Fuente HTTP incompatible');
    }
  }
  const mode = Object.hasOwn(value, 'snapshot_mode') ? value.snapshot_mode : ROLLING_MODE;
  return Object.freeze({...value, snapshot_mode: validateSnapshotMode(mode)});
}

export function assertNormalSnapshot(snapshot) {
  if (snapshot.contract_version !== '0.4.0' || snapshot.synthetic !== false) {
    throw new Error('El modo normal requiere un resultado analítico 0.4.0 de eventos normalizados');
  }
}

export function emptySourceState(config, phase = 'off', configurationError = null) {
  if (configurationError) return Object.freeze({
    title: 'No se pudo leer la configuración de la fuente',
    message: 'Revisa la configuración del servidor y vuelve a cargar la página. La fuente HTTP permanece desactivada.',
  });
  if (!config.snapshot_url) return Object.freeze({
    title: 'Fuente de datos no configurada',
    message: 'Configura una fuente HTTP de resultados o carga un resultado JSON validado. Los conteos estarán disponibles cuando exista un lote válido.',
  });
  if (phase === 'stale') return Object.freeze({
    title: 'Error de comunicación con la fuente',
    message: 'Todavía no hay un resultado válido disponible. La actualización volverá a intentarse mientras esté activa.',
  });
  return Object.freeze({
    title: phase === 'off' ? 'Fuente configurada en pausa' : 'Esperando el primer resultado válido',
    message: 'La consulta mostrará sus conteos y resultados después de validar la instantánea completa.',
  });
}

// Aplica el mismo límite de espera de 10 s que el lector HTTP de instantáneas.
export async function readRuntimeConfig({
  fetchImpl = globalThis.fetch, base = globalThis.location?.href,
  timeoutMs = 10_000, schedule = setTimeout, cancel = clearTimeout,
} = {}) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = schedule(() => {
      controller.abort();
      reject(new Error('La configuración de la fuente no respondió a tiempo'));
    }, timeoutMs);
  });
  const read = async () => {
    const response = await fetchImpl('/configuracion.json', {
      cache: 'no-store', credentials: 'omit', redirect: 'error', signal: controller.signal,
    });
    if (!response.ok) throw new Error('No se pudo leer la configuración de la fuente');
    return validateRuntimeConfig(await response.json(), base);
  };
  try {
    return await Promise.race([read(), deadline]);
  } finally {
    cancel(timer);
  }
}
