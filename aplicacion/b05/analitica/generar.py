"""Construcción offline reproducible del contrato P1. Sólo biblioteca estándar.

Ejecutar: python3 -B analitica/generar.py [--check]. --check no escribe: recalcula
los fixtures empaquetados con su generated_at y compara el contenido completo.
El servidor web sirve instantáneas terminadas; no ejecuta Python ni SQL.
"""
from pathlib import Path
from datetime import datetime, timezone
from collections import Counter
import argparse
import copy
import hashlib
import json
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "motor_5_3"))
from kpis_s6 import analizar_kpis_s6, ConfigKPIS6
from calendario_s6 import ConfigCalendario, resolver_calendario, fecha_local
from historicos_p1 import calculate, PARAMETERS, VERSION, STATES, instant, ref

# Identifica el ZIP del motor base de la serie 5.3. La revisión distribuida
# se identifica por su manifiesto y la versión anidada de análisis de zonas.
ENGINE_ZIP = "6b99325e243ba817a46de71fd02123ebb38da4cd428a22c93ae6a2156aba2ad8"
LEGACY_P1 = {
    "version": "0.1.0-experimental",
    "implementation_sha256": "cf7cf172cdeb4ade0a3985047846b1db03ec066d7332120c715797cfad0b11c8",
    "parameters_sha256": "0fa70d45f55d3dbe35aebc45995472cb42041c536f7d51b7b5c25913ec5af4c5",
}
CANONICAL_ENCODER = json.JSONEncoder(ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)

class JsonSizeError(ValueError):
    """La representación UTF-8 no cabe en el contrato de publicación."""


def canonical(value):
    return CANONICAL_ENCODER.encode(value)


def sha(value, *, max_bytes=None):
    digest = hashlib.sha256()
    size = 0
    for part in CANONICAL_ENCODER.iterencode(value):
        encoded = part.encode("utf-8")
        if max_bytes is not None:
            size += len(encoded)
            if size > max_bytes:
                raise JsonSizeError("El contenido del motor por sí solo excede el límite de publicación")
        digest.update(encoded)
    return digest.hexdigest()


def implementation_hash():
    return hashlib.sha256((ROOT / "analitica/historicos_p1.py").read_bytes()).hexdigest()


def run_engine(inputs):
    if inputs.get("synthetic") is not True:
        raise ValueError("Esta demo sólo admite entradas declaradas sintéticas")
    return analyze_inputs(inputs)


def analyze_inputs(inputs):
    """Calcula eventos normalizados sin asignarles un origen sintético."""
    cal = ConfigCalendario(**inputs["calendar"]) if inputs["calendar"] else None
    return analizar_kpis_s6(inputs["events"], inputs["as_of"], ConfigKPIS6(calendario=cal),
                           inputs["coverage_accounts"], inputs["coverage_zones"])


def build(inputs, *, generated_at, enable_z01=True, enable_b01=True):
    raw = run_engine(inputs)
    return compose(inputs, raw, generated_at=generated_at,
                   enable_z01=enable_z01, enable_b01=enable_b01)


def compose(inputs, raw, *, generated_at, enable_z01=True, enable_b01=True, max_bytes=None):
    """Proyecta un resultado del motor sin recalcular ni cambiar sus valores."""
    # El resultado contiene raw íntegro. Su huella proporciona a la vez un
    # límite inferior exacto antes de duplicar datos en las proyecciones.
    payload_hash = sha(raw, max_bytes=max_bytes)
    reviews = calculate(raw, enable_z01, enable_b01)
    timeline = raw["familias"]["zonas"]["analisis_s45_7d"]["timeline"]

    def metric(value, unit, window):
        return {"status": "AUSENTE" if value is None else "OBSERVADO", "value": value,
                "unit": unit, "window": window,
                "reason": "Dato ausente por falta de calendario/alcance" if value is None
                else "Conteo observado; cero no acredita salud física"}

    zones = []
    for i, row in enumerate(raw["familias"]["zonas"]["zonas"]):
        zones.append({"scope": {k: row[k] for k in ("source", "account", "zone")},
                      "source_row_index": i,
                      "bur_civil": metric(row["bur_dia_local_actual"], "REPORTES", "DIA_CIVIL"),
                      "bur_24h": metric(row["bur_24h"], "REPORTES", "24h"),
                      "bur_7d": metric(row["bur_7d"], "REPORTES", "7d"),
                      "quality": copy.deepcopy(row["calidad"]),
                      "salud_s45": copy.deepcopy(row["salud_s45"]),
                      "salud_s45_sha256": sha(row["salud_s45"]),
                      "historical_review": reviews["zones"][i]})
    accounts = []
    for family in ("bateria", "ac", "supervision"):
        for i, row in enumerate(raw["familias"][family]["cuentas"]):
            fields = [k for k in row if k.startswith("reportes_")]
            if family == "bateria":
                fields.append("dias_distintos_low_7d")
            accounts.append({"scope": {k: row[k] for k in ("source", "account")}, "family": family,
                             "source_row_index": i,
                             "metrics": {k: metric(row[k], "FECHAS" if k.startswith("dias_") else "REPORTES",
                                                   "24h" if k.endswith("_24h") else "7d") for k in fields},
                             "quality": copy.deepcopy(row["calidad"]),
                             "historical_review": reviews["bateria"][i] if family == "bateria" else None})
    cut = instant(raw["fecha_corte"])
    cfg = raw["calendario"]["configuracion"]
    tz = resolver_calendario(ConfigCalendario(**cfg)) if cfg else None
    totals = {}
    for window in ("DIA_CIVIL", "24h", "7d"):
        if window == "DIA_CIVIL" and tz is None:
            totals[window] = {k: None for k in ("bur_events", "bur_without_zone", "unique_zones_with_bur")}
            continue
        start = instant(raw["ventanas"]["24h" if window == "24h" else "7d"]["inicio_excluido"])
        burs = [e for e in timeline if e["protocol"] == "SOFTGUARD" and e["code"] == "BUR"
                and start < instant(e["recorded_at"]) <= cut]
        if window == "DIA_CIVIL":
            burs = [e for e in burs if fecha_local(instant(e["recorded_at"]), tz) == fecha_local(cut, tz)]
        totals[window] = {"bur_events": len(burs), "bur_without_zone": sum(e["zone"] is None for e in burs),
                          "unique_zones_with_bur": len({(e["source"], e["account"], e["zone"])
                                                        for e in burs if e["zone"] is not None})}
    identified = [z for z in zones if z["scope"]["zone"] is not None]
    states = Counter(z["historical_review"]["state"] for z in identified)
    code_hash = implementation_hash()
    return {"contract_id": "PROTEGE.S7.PRESENTACION", "contract_version": "0.2.0",
            "artifact_kind": "RESULTADO_SINTETICO" if inputs["synthetic"] else "RESULTADO_ANALITICO",
            "snapshot_id": inputs["id"] + "-P1",
            "generated_at": generated_at, "synthetic": inputs["synthetic"], "engine_zip_sha256": ENGINE_ZIP,
            "engine_input_sha256": sha(inputs), "engine_payload_sha256": payload_hash,
            "profile": {"id": "P1", "execution": "IMPLEMENTADA",
                        "implementation_evidence": "analitica/historicos_p1.py#sha256:" + code_hash,
                        **PARAMETERS,
                        "optional_rules": {k: False for k in ("MAE1.Z02", "MAE1.Z03", "MAE1.AC02", "MAE1.RED02")},
                        "formally_approved": False,
                        "rule_enablement": {"MAE1.Z01": enable_z01, "MAE1.B01": enable_b01}},
            "historical_layer": {"id": "PROTEGE.MAE1.HISTORICA", "version": VERSION,
                                  "implementation_sha256": code_hash, "parameters_sha256": sha(PARAMETERS),
                                  "input_engine_payload_sha256": payload_hash},
            "engine_payload": raw, "event_index": [{"identity": ref(e), "timeline_index": i} for i, e in enumerate(timeline)],
            "zones": zones, "accounts": accounts,
            "totals": {"scope": "LOTE_COMPLETO", "identified_zones": len(identified),
                       "unidentified_zone_scopes": len(zones) - len(identified), "historical_execution": "IMPLEMENTADA",
                       "identified_by_state": {k: states[k] for k in STATES}, "windows": totals},
            "operational_actions": False, "historical_validation": "PENDIENTE", "formal_approval": "NO_CONFIRMADA"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    entries = [("S7_02_F01_ENTRADA_SINTETICA.json", "fixture-p1.json", True, True),
               ("S7_02_F02_ENTRADA_SIN_CALENDARIO.json", "fixture-p1-sin-calendario.json", True, True),
               ("S7_02_F01_ENTRADA_SINTETICA.json", "fixture-p1-desactivado.json", False, False)]
    report = []
    for filename, output, z01, b01 in entries:
        inputs = json.loads((ROOT / "analitica/entradas" / filename).read_text(encoding="utf-8"))
        dest = ROOT / "datos" / output
        old = json.loads(dest.read_text(encoding="utf-8")) if args.check else None
        stamp = old["generated_at"] if old else datetime.now(timezone.utc).isoformat()
        result = build(inputs, generated_at=stamp, enable_z01=z01, enable_b01=b01)
        if not z01 and not b01:
            result["snapshot_id"] += "-DESACTIVADO"
        if args.check:
            if canonical(old) != canonical(result):
                raise ValueError(f"Resultado no reproducido: {output}")
        else:
            dest.write_text(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
        report.append({"file": output, "canonical_sha256": sha(result), "events": len(result["event_index"]),
                       "states": result["totals"]["identified_by_state"], "reproduced": True})
    # Catálogo fijo de implementación local; nunca ejecutar rutas del JSON recibido.
    meta_path = ROOT / "app/p1-metadata.js"
    content = metadata_module()
    if args.check:
        if meta_path.read_text(encoding="utf-8") != content:
            raise ValueError("Metadatos de implementación distintos")
    else:
        meta_path.write_text(content, encoding="utf-8")
    print(json.dumps({"mode": "check" if args.check else "generate", "fixtures": report}, ensure_ascii=False, indent=2))


def metadata_module():
    metadata = {"version": VERSION, "implementation_sha256": implementation_hash(), "parameters_sha256": sha(PARAMETERS)}
    return ("// Generado por analitica/generar.py. Implementaciones P1 admitidas.\n"
            + "export const P1_IMPLEMENTATION = Object.freeze(" + json.dumps(metadata) + ");\n"
            + "export const LEGACY_P1 = Object.freeze(" + json.dumps(LEGACY_P1) + ");\n")


if __name__ == "__main__":
    main()
