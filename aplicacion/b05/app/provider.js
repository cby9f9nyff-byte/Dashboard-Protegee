// Todos los proveedores entregan texto para la misma frontera de validación.
import {canonical,parseAndValidate,timestampMicros} from './contract.js';
import {validateConsumerSnapshot} from './consumer-checks.js';
import {BATCH_MODE,ROLLING_MODE,validateSnapshotMode} from './source-config.js';
export const MAX_INPUT_BYTES=10*1024*1024;
const fixtures=Object.freeze({
  default:['fixture-p0.json','F01 / P0'],
  noCalendar:['fixture-sin-calendario.json','F02 / P0 sin calendario'],
  p1:['fixture-p1.json','F01 / P1 calculado'],
  p1NoCalendar:['fixture-p1-sin-calendario.json','F02 / P1 sin calendario'],
  p1Disabled:['fixture-p1-desactivado.json','F01 / P1 reglas desactivadas'],
  p2:['fixture-p2.json','F01 / P2 experimental'],
  p2NoCalendar:['fixture-p2-sin-calendario.json','F02 / P2 sin calendario'],
});
export function decodeSnapshot(bytes){if(bytes.byteLength>MAX_INPUT_BYTES)throw new Error('El lote excede 10 MiB');return new TextDecoder('utf-8',{fatal:true}).decode(bytes);}
export function createSyntheticProvider({fetchImpl=globalThis.fetch}={}){
  return Object.freeze({
    kind:'SYNTHETIC_LOCAL',
    async readFixture(id='default'){
      if(!Object.hasOwn(fixtures,id))throw new Error('Fixture local desconocido');
      const [file,name]=fixtures[id];
      const response=await fetchImpl('/datos/'+file,{cache:'no-store',credentials:'omit'});
      if(!response.ok)throw new Error('No se pudo leer el fixture local');
      const size=Number(response.headers?.get?.('content-length'));
      if(Number.isFinite(size)&&size>MAX_INPUT_BYTES)throw new Error('El archivo excede 10 MiB');
      return{text:decodeSnapshot(await response.arrayBuffer()),name};
    },
    async readFile(file){
      if(!file||typeof file.arrayBuffer!=='function')throw new Error('Archivo local no disponible');
      if(file.size>MAX_INPUT_BYTES)throw new Error('El archivo excede 10 MiB');
      return{text:decodeSnapshot(await file.arrayBuffer()),name:String(file.name||'Archivo local sintético')};
    }
  });
}

export function createFileProvider() {
  return Object.freeze({
    async readFile(file) {
      if (!file || typeof file.arrayBuffer !== 'function') throw new Error('Archivo local no disponible');
      if (file.size > MAX_INPUT_BYTES) throw new Error('El archivo excede 10 MiB');
      return {text: decodeSnapshot(await file.arrayBuffer()), name: String(file.name || 'Resultado JSON local')};
    },
  });
}

function retainedTimeline(snapshot){
  return snapshot.engine_payload.familias.zonas.analisis_s45_7d.timeline;
}

function verifyHttpContinuity(previous, next, mode) {
  if (!previous) return;
  const raw = next.engine_payload;
  const cut = timestampMicros(raw.fecha_corte);
  if (cut < timestampMicros(previous.engine_payload.fecha_corte)) {
    throw new Error('El corte HTTP es anterior al último corte de esta fuente');
  }

  const start = timestampMicros(raw.ventanas['7d'].inicio_excluido);
  const latest = new Map(retainedTimeline(next).map(event => [JSON.stringify(event.identity), event]));
  const fields = ['account', 'zone', 'device', 'protocol', 'code', 'time_basis'];
  for (const original of retainedTimeline(previous)) {
    const current = latest.get(JSON.stringify(original.identity));
    const mark = timestampMicros(original.recorded_at);
    if (!current) {
      if (mode === ROLLING_MODE && mark > start && mark <= cut) {
        throw new Error('Una identidad desapareció dentro de la ventana HTTP de 7 días');
      }
      continue;
    }
    if (mark !== timestampMicros(current.recorded_at) || fields.some(key => original[key] !== current[key])) {
      throw new Error('Una identidad conocida cambió de ámbito, código o marca en la fuente HTTP');
    }
  }
}

function comparablePublication({snapshot_id,generated_at,engine_input_sha256,engine_payload,...visible}){
  // La salida del motor ya se verificó contra engine_payload_sha256. El resto
  // de la proyección incluye perfil, calidad, referencias y resultados de capa.
  return canonical(visible);
}

export function createSnapshotStore(provider,{onSubscriberError=()=>{},acceptSnapshot=()=>{}}={}){
  if(!provider||typeof provider.readFile!=='function')throw new TypeError('Proveedor de lectura incompatible');
  let state=Object.freeze({snapshot:null,name:'',inputHash:'',error:null,loading:false,source:null,attempt:null}),sequence=0;
  let lastHttp=null;
  const listeners=new Set();
  // Un fallo de un componente no revierte ni convierte en fallida una carga validada.
  // El hook permite registrar fallos de presentación sin mezclar ambas fronteras.
  const publish=patch=>{state=Object.freeze({...state,...patch});for(const fn of listeners){try{fn(state);}catch(error){try{onSubscriberError(error);}catch{}}}};
  async function load(read,attempt,{signal,snapshotMode=ROLLING_MODE}={}){
    const current=++sequence;publish({loading:true,error:null,attempt});
    const superseded=()=>current!==sequence;
    try{
      const payload=await read();
      if(superseded())return false;
      signal?.throwIfAborted();
      if(typeof payload?.text!=='string')throw new Error('El proveedor no devolvió texto de contrato');
      if(new TextEncoder().encode(payload.text).byteLength>MAX_INPUT_BYTES)throw new Error('El archivo excede 10 MiB');
      const checked=await parseAndValidate(payload.text);
      validateConsumerSnapshot(checked.snapshot);
      acceptSnapshot(checked.snapshot);
      if(superseded())return false;
      signal?.throwIfAborted();
      if(attempt==='http'){
        validateSnapshotMode(snapshotMode);
        const previous=lastHttp?.snapshot;
        if(checked.hash!==lastHttp?.hash){
          verifyHttpContinuity(previous,checked.snapshot,snapshotMode);
        }
        const sameBatch = snapshotMode !== BATCH_MODE || (previous?.snapshot_id === checked.snapshot.snapshot_id &&
          previous.engine_input_sha256 === checked.snapshot.engine_input_sha256);
        const same = state.source === 'http' && (checked.hash === state.inputHash || (sameBatch &&
          previous.engine_payload_sha256 === checked.snapshot.engine_payload_sha256 &&
          comparablePublication(previous) === comparablePublication(checked.snapshot)));
        if(same){
          publish({error:null,loading:false});
          return true;
        }
        lastHttp=checked;
      }
      publish({snapshot:checked.snapshot,name:String(payload.name||'Resultado analítico'),inputHash:checked.hash,
        error:null,loading:false,source:attempt});
      return true;
    }catch(error){
      if(superseded())return false;
      publish({loading:false,error:signal?.aborted?null:String(error?.message||'Carga rechazada').slice(0,300)});return false;
    }
  }
  return Object.freeze({getState:()=>state,subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);},
    loadFixture:(id='default')=>load(()=>provider.readFixture(id),'fixture'),
    loadFile:file=>load(()=>provider.readFile(file),'file'),
    loadHttp:(read,options)=>load(read,'http',options)});
}
