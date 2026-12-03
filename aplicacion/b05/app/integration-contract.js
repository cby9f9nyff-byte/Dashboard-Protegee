// Contrato B0.5: metadatos de integración y el mismo núcleo analítico verificado.
import {ContractError} from './contract-p0.js';
import {validateP2} from './p2-contract.js';

function check(value, code) {
  if (!value) throw new ContractError('B05_' + code);
}

export async function validateIntegrationSnapshot(snapshot) {
  check(snapshot?.contract_version === '0.4.0' && snapshot.artifact_kind === 'RESULTADO_ANALITICO', 'VERSION_O_TIPO');
  check(typeof snapshot.synthetic === 'boolean', 'PROCEDENCIA_REQUERIDA');
  const provenance = snapshot.provenance;
  check(provenance && typeof provenance === 'object' && !Array.isArray(provenance) &&
    Object.keys(provenance).length === 3 &&
    ['input_contract_version', 'source_kind', 'ac02_priority'].every(key => Object.hasOwn(provenance, key)), 'PROCEDENCIA_INVALIDA');
  check(provenance.input_contract_version === '1.0.0' &&
    provenance.source_kind === (snapshot.synthetic ? 'SYNTHETIC_TEST' : 'NORMALIZED_EVENTS') &&
    provenance.ac02_priority === 'PROVISIONAL_REQUIRES_SUPERVISOR', 'PROCEDENCIA_INCOMPATIBLE');
  const {provenance: _, ...core} = snapshot;
  // La proyección solo adapta la cabecera al validador heredado. La salida y sus
  // huellas se verifican completas. El consumidor recibe el objeto original.
  await validateP2({...core, contract_version: '0.3.0', artifact_kind: 'RESULTADO_SINTETICO', synthetic: true});
  if (!snapshot.synthetic) {
    for (const window of ['24h', '7d']) {
      check(snapshot.engine_payload.familias.zonas['analisis_s45_' + window].timeline
        .every(event => event.time_basis !== 'SINTETICO'), 'MARCA_SINTETICA_EN_FUENTE_NORMAL');
    }
  }
  Object.freeze(provenance);
  return Object.freeze(snapshot);
}
