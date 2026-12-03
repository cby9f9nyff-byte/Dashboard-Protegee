import {el,stamp} from './components.js';

const familyNames={bateria:'Batería',ac:'Alimentación AC',supervision:'Supervisión'};
function scopeText(scope){
  return `${scope.source} / ${scope.account} / ${scope.zone!==undefined?`Zona ${scope.zone}`:familyNames[scope.family]}`;
}
function button(label){
  const node=el('button','',label);
  node.type='button';
  return node;
}

export function followUpControl(store,scope,getBaseline){
  const section=el('section','panel follow-control');
  const fields=el('div');
  const feedback=el('p','');
  feedback.setAttribute('role','status');
  function render(){
    const active=store.activeFor(scope);
    const check=el('input');
    check.type='checkbox';
    check.checked=!!active;
    const label=el('label','follow-check');
    label.append(check,el('span','','En seguimiento'));
    const form=el('form','follow-form');
    form.hidden=true;
    const input=el(active?'textarea':'input');
    input.maxLength=active?2048:128;
    input.required=!active;
    const caption=el('label','',active?'Comentario de resolución (opcional)':'Responsable');
    caption.append(input);
    const basisNote=el('p','follow-basis');
    let basis;
    const submit=button(active?'Cerrar seguimiento':'Iniciar seguimiento');
    submit.type='submit';
    const cancel=button('Cancelar');
    cancel.addEventListener('click',()=>{form.hidden=true;check.focus();});
    if(!active)form.append(basisNote);
    form.append(caption,submit,cancel);
    check.addEventListener('change',()=>{
      check.checked=!!active;
      if(!form.hidden){form.hidden=true;return;}
      try{
        if(!active){
          basis=getBaseline();
          basisNote.textContent=basis.snapshot
            ? `Corte de referencia para nuevas observaciones: ${stamp(basis.snapshot.engine_payload.fecha_corte)}.`
            : 'Se guardará el caso local. Para comparar eventos desde su inicio se necesita un lote HTTP conectado.';
        }
        feedback.textContent='';
        form.hidden=false;
        input.focus();
      }catch(error){feedback.textContent=error.message;}
    });
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      const value=input.value;
      submit.disabled=check.disabled=cancel.disabled=true;
      try{
        await store.withWriteLock(()=>{
          if(active)return store.close(active.id,{resolution:value});
          const current=getBaseline();
          if(current.snapshot!==basis.snapshot){
            throw new Error('Cambió la referencia HTTP. Vuelve a marcar la casilla para confirmar el corte.');
          }
          return store.start(scope,{responsible:value,...basis});
        });
        feedback.textContent=active?'Seguimiento cerrado. Se conservó en el historial.':'Seguimiento abierto.';
        render();
        if(section.isConnected)fields.querySelector('input[type=checkbox]').focus();
      }catch(error){
        feedback.textContent=error.message;
      }finally{
        submit.disabled=check.disabled=cancel.disabled=false;
      }
    });
    fields.replaceChildren(label);
    if(active)fields.append(el('p','',`Abierto · ${active.responsible} · ${stamp(active.startedAt)}`));
    if(store.getState().error)fields.append(el('p','empty',store.getState().error));
    fields.append(form);
  }
  section.append(el('h3','','Seguimiento local'),el('p','',
    'Se guarda en este navegador. Cerrar un seguimiento registra el cierre de la revisión.'),fields,feedback);
  render();
  return section;
}

function caseEvents(record){
  if(record.baselineCut===null)return el('p','empty','Sin un lote HTTP de referencia al iniciar. No se puede acreditar qué eventos se incorporaron después.');
  const evidence=el('div','follow-events');
  evidence.append(el('p','follow-basis',`Corte de referencia: ${stamp(record.baselineCut)}`));
  if(!record.events.length){
    evidence.append(el('p','empty','Aún no hay eventos nuevos observados con evidencia suficiente.'));
    return evidence;
  }
  const details=el('details');
  details.dataset.disclosureKey=`seguimiento.eventos.${record.id}`;
  const list=el('ul');
  for(const event of record.events){
    list.append(el('li','',
      `${event.code} · ${event.source} / ${event.partition??'Sin partición'} / ID ${event.event_id} · Marca ${stamp(event.recorded_at)} · Observado al corte ${stamp(event.observedCut)} · Primera observación en este navegador ${stamp(event.observedAt)}`));
  }
  const summary=el('summary','',`Eventos nuevos observados (${record.events.length})`);
  summary.dataset.focusKey=details.dataset.disclosureKey;
  details.append(summary,list);
  evidence.append(details);
  return evidence;
}

export function followUpPage(state,manage){
  const root=el('div','follow-page');
  root.append(el('p','',
    'Registro de este navegador. Los eventos nuevos son observaciones de los lotes disponibles desde el corte de referencia.'));
  if(state.error)root.append(el('p','error-box',state.error));
  for(const closed of [false,true]){
    const group=el('section','panel');
    group.append(el('h2','',closed?'Historial de seguimientos cerrados':'Seguimientos abiertos'));
    const records=state.cases.filter(item=>(item.closedAt!==null)===closed).reverse();
    if(!records.length)group.append(el('p','empty',closed?'Sin seguimientos cerrados.':'Sin seguimientos abiertos.'));
    for(const record of records){
      const item=el('article','follow-case');
      item.append(el('h3','',scopeText(record.scope)),
        el('p','',`Responsable: ${record.responsible} · Inicio: ${stamp(record.startedAt)}`));
      if(closed){
        item.append(el('p','',`Cierre: ${stamp(record.closedAt)}`),
          el('p','',record.resolution?`Comentario: ${record.resolution}`:'Sin comentario de resolución.'));
      }else{
        const action=button('Gestionar seguimiento');
        action.dataset.focusKey=`seguimiento.gestionar.${record.id}`;
        action.addEventListener('click',()=>manage(record.scope));
        item.append(action);
      }
      item.append(caseEvents(record));
      group.append(item);
    }
    root.append(group);
  }
  return root;
}
