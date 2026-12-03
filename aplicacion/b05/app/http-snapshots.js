import {decodeSnapshot,MAX_INPUT_BYTES} from './provider.js';
import {ROLLING_MODE,validateSnapshotMode} from './source-config.js';

export function createHttpProvider({url,fetchImpl=globalThis.fetch}){
  if(typeof url!=='string'||!url)throw new TypeError('Se requiere una URL de instantáneas');
  return Object.freeze({
    async read({signal}={}){
      const response=await fetchImpl(url,{signal,cache:'no-store',credentials:'omit',redirect:'error'});
      if(!response.ok)throw new Error(`La fuente respondió HTTP ${response.status}`);
      const size=Number(response.headers.get('content-length'));
      if(size>MAX_INPUT_BYTES)throw new Error('El lote HTTP excede 10 MiB');
      return {text:decodeSnapshot(await response.arrayBuffer()),name:'Fuente HTTP'};
    },
  });
}

async function readWithDeadline(provider,signal){
  signal.throwIfAborted();
  let onAbort;
  const aborted=new Promise((_,reject)=>{
    onAbort=()=>reject(signal.reason);
    signal.addEventListener('abort',onAbort,{once:true});
  });
  try{
    return await Promise.race([provider.read({signal}),aborted]);
  }finally{
    signal.removeEventListener('abort',onAbort);
  }
}

export function createHttpRefresh({
  provider,store,now=()=>new Date().toISOString(),schedule=setTimeout,cancel=clearTimeout,timeoutMs=10_000,
}){
  let state=Object.freeze({running:false,phase:'off',lastChecked:null,lastUpdated:null,error:null});
  let timer,controller,session=0;
  const listeners=new Set();
  function publish(patch){
    state=Object.freeze({...state,...patch});
    for(const listener of listeners)listener(state);
  }
  async function refresh(run,intervalMs,snapshotMode){
    const request=new AbortController();
    controller=request;
    let timedOut=false;
    const deadline=schedule(()=>{timedOut=true;request.abort();},timeoutMs);
    const previous=store.getState();
    let accepted;
    try{
      accepted=await store.loadHttp(()=>readWithDeadline(provider,request.signal),{signal:request.signal,snapshotMode});
    }finally{
      cancel(deadline);
    }
    if(run!==session)return;
    controller=undefined;
    const checked=now(),loaded=store.getState();
    if(accepted){
      const updated=loaded.snapshot!==previous.snapshot||previous.source!=='http';
      publish({phase:'connected',lastChecked:checked,lastUpdated:updated?checked:state.lastUpdated,error:null});
    }else{
      publish({phase:'stale',lastChecked:checked,error:timedOut?'La fuente no respondió a tiempo':loaded.error??'Actualización interrumpida'});
    }
    if(run===session)timer=schedule(()=>refresh(run,intervalMs,snapshotMode),intervalMs);
  }
  return Object.freeze({
    getState:()=>state,
    subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    start(intervalMs,snapshotMode=ROLLING_MODE){
      validateSnapshotMode(snapshotMode);
      if(!Number.isSafeInteger(intervalMs)||intervalMs<1000||intervalMs>3_600_000)throw new RangeError('Usa un intervalo de 1 a 3600 segundos');
      if(state.running)return;
      const run=++session;
      publish({running:true,phase:'connecting',error:null});
      if(run===session)return refresh(run,intervalMs,snapshotMode);
    },
    stop(){
      if(!state.running)return;
      session++;
      cancel(timer);
      controller?.abort();
      controller=undefined;
      publish({running:false,phase:'off',error:null});
    },
  });
}
