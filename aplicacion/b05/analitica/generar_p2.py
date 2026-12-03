"""Construye o verifica los lotes P2 desde los mismos datos sintéticos que P1."""

from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
import argparse
import hashlib
import json

from generar import ROOT, build as build_p1, canonical, sha
from historicos_p2 import LAYER_ID, PARAMETERS, VERSION, calculate, zone_key

ENTRIES = (
    ("S7_02_F01_ENTRADA_SINTETICA.json", "fixture-p2.json"),
    ("S7_02_F02_ENTRADA_SIN_CALENDARIO.json", "fixture-p2-sin-calendario.json"),
)


def implementation():
    source = Path(__file__).with_name("historicos_p2.py").read_bytes()
    return {
        "id": LAYER_ID,
        "version": VERSION,
        "implementation_sha256": hashlib.sha256(source).hexdigest(),
        "parameters_sha256": sha(PARAMETERS),
    }


def extend(base, coverage_zones, enabled):
    results = calculate(base, coverage_zones, enabled)
    return {
        **base,
        "contract_version": "0.3.0",
        "snapshot_id": base["snapshot_id"].removesuffix("-P1") + "-P2",
        "profile": {**base["profile"], "id": "P2", "optional_rules": enabled.copy()},
        "experimental_layer": {
            **implementation(),
            "parameters": PARAMETERS,
            "input_engine_payload_sha256": base["engine_payload_sha256"],
            "results_sha256": sha(results),
            "results": results,
        },
    }


def build(inputs, *, generated_at, enabled, enable_z01=True, enable_b01=True):
    base = build_p1(inputs, generated_at=generated_at, enable_z01=enable_z01, enable_b01=enable_b01)
    return extend(base, inputs["coverage_zones"], enabled)


def comparison(base, declared):
    def summarize(results):
        return {
            "zones": dict(Counter(z["priority"]["state"] for z in results["zones"] if z["scope"]["zone"] is not None)),
            "accounts": {
                family: dict(Counter(a["review"]["state"] for a in results["accounts"] if a["family"] == family))
                for family in ("ac", "supervision")
            },
        }

    def positives(results):
        return {zone_key(row["scope"]) for row in results["zones"]
                if row["scope"]["zone"] is not None and row["priority"]["state"] in {"ROJO", "AMARILLO"}}

    off = calculate(base, declared, dict.fromkeys(PARAMETERS, False))
    scenarios = {"P1": summarize(off)}
    original = positives(off)
    for rule in PARAMETERS:
        one = calculate(base, declared, {item: item == rule for item in PARAMETERS})
        scenarios[rule] = {**summarize(one), "zonas_positivas_adicionales": len(positives(one) - original)}
    combined = calculate(base, declared, dict.fromkeys(PARAMETERS, True))
    scenarios["P2"] = {**summarize(combined), "zonas_positivas_adicionales": len(positives(combined) - original)}
    overlaps = Counter()
    for row, base_row in zip(combined["zones"], base["zones"]):
        if row["scope"]["zone"] is None:
            continue
        active = [r["rule_id"] for r in [base_row["historical_review"], *row["reviews"].values()]
                  if r["state"] in {"ROJO", "AMARILLO"}]
        if active:
            overlaps[" + ".join(active)] += 1
    return {"escenarios": scenarios, "solapamiento_zonas_por_criterio": dict(overlaps)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    report = []
    enabled = dict.fromkeys(PARAMETERS, True)
    for source, target in ENTRIES:
        inputs = json.loads((ROOT / "analitica/entradas" / source).read_text(encoding="utf-8"))
        dest = ROOT / "datos" / target
        stored = json.loads(dest.read_text(encoding="utf-8")) if args.check else None
        stamp = stored["generated_at"] if stored else datetime.now(timezone.utc).isoformat()
        base = build_p1(inputs, generated_at=stamp)
        actual = extend(base, inputs["coverage_zones"], enabled)
        if args.check:
            if canonical(stored) != canonical(actual):
                raise ValueError(f"Lote no reproducido: {target}")
        else:
            dest.write_text(json.dumps(actual, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
        report.append({"file": target, "canonical_sha256": sha(actual), "events": len(actual["event_index"]),
                       "reproduced": True, **comparison(base, inputs["coverage_zones"])})
    metadata = "// Generado por analitica/generar_p2.py. Registro de reglas MAE1 empaquetado.\n"
    metadata += "export const P2_IMPLEMENTATION = Object.freeze(" + json.dumps(implementation()) + ");\n"
    metadata += "export const P2_PARAMETERS = Object.freeze(" + json.dumps(PARAMETERS) + ");\n"
    path = ROOT / "app/p2-metadata.js"
    if args.check:
        if path.read_text(encoding="utf-8") != metadata:
            raise ValueError("Metadatos de la capa opcional distintos")
    else:
        path.write_text(metadata, encoding="utf-8")
    print(json.dumps({"mode": "check" if args.check else "generate", "fixtures": report}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
