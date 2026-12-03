// Despacho versionado. P0 y P1 conservan su validación; P2 verifica el anexo experimental.
import {validateSnapshot as validateP0,parseSnapshot,sha256,ContractError} from './contract-p0.js';
import {validateP1} from './p1-contract.js';
import {validateP2} from './p2-contract.js';
import {validateIntegrationSnapshot} from './integration-contract.js';
export {MAX_BYTES,ContractError,parseSnapshot,sha256,canonical,timestampMicros} from './contract-p0.js';
export async function validateSnapshot(s){
 if(s?.contract_version==='0.4.0')return validateIntegrationSnapshot(s);
 if(s?.contract_version==='0.1.0')return validateP0(s);
 if(s?.contract_version==='0.2.0')return validateP1(s);
 if(s?.contract_version==='0.3.0')return validateP2(s);
 throw new ContractError('VERSION_CONTRATO_NO_ADMITIDA');
}
export async function parseAndValidate(text){const snapshot=await validateSnapshot(parseSnapshot(text));return Object.freeze({snapshot,hash:await sha256(new TextEncoder().encode(text))});}
