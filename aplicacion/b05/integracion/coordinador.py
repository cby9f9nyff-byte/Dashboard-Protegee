"""Entrada normalizada A1 y publicación atómica del resultado analítico B0.4.

Sólo archivos locales y biblioteca estándar. Las marcas ya tienen zona explícita.
La capa analítica y los parámetros existentes conservan sus resultados.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys
from tempfile import NamedTemporaryFile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "analitica"))
sys.path.insert(0, str(ROOT / "motor_5_3"))

from generar import CANONICAL_ENCODER, JsonSizeError, analyze_inputs, canonical, compose
from generar_p2 import extend
from historicos_p2 import PARAMETERS
from calendario_s6 import ConfigCalendario, resolver_calendario
from motor import fecha

INPUT_CONTRACT = "PROTEGE.EVENTOS"
INPUT_VERSION = "1.0.0"
OUTPUT_VERSION = "0.4.0"
AC02_POLICY = "PROVISIONAL_REQUIRES_SUPERVISOR"
MAX_BYTES = 10 * 1024 * 1024
RULES = ("MAE1.Z01", "MAE1.B01", *PARAMETERS)
DEFAULT_CONFIG = {"rules": dict.fromkeys(RULES, True), "ac02_priority": AC02_POLICY}
INPUT_KEYS = {"contract_id", "contract_version", "id", "synthetic", "as_of", "calendar",
              "events", "coverage_accounts", "coverage_zones", "complete_snapshot"}
EVENT_KEYS = {"source", "partition", "event_id", "account", "zone", "device", "protocol",
              "code", "recorded_at", "time_basis", "quality_flags"}
COVERAGE_KEYS = {"source", "account", "observed_from", "observed_through", "complete", "evidence"}


def _object(value, required, optional=()):
    if not isinstance(value, dict) or not set(required) <= value.keys() or value.keys() - set(required) - set(optional):
        raise ValueError("Estructura incompatible con el contrato declarado")


def _text(value, name, maximum=128, nullable=False):
    if nullable and value is None:
        return
    if (not isinstance(value, str) or not value or len(value) > maximum or value != value.strip()
            or all(ch.isspace() or ch == "\ufeff" for ch in value)
            or any(0xD800 <= ord(ch) <= 0xDFFF for ch in value)):
        raise ValueError(f"{name}: texto normalizado no vacío requerido, máximo {maximum} caracteres")


def _coverage(rows, zonal):
    if rows is None:
        return
    if not isinstance(rows, list):
        raise ValueError("Cobertura requiere lista o null")
    required = COVERAGE_KEYS | ({"zone"} if zonal else set())
    optional = ("baseline_clear", "baseline_evidence") if zonal else ()
    for row in rows:
        _object(row, required, optional)
        _text(row["source"], "source")
        _text(row["account"], "account")
        if zonal:
            _text(row["zone"], "zone", nullable=True)
        if type(row["complete"]) is not bool:
            raise ValueError("complete requiere booleano explícito")
        if fecha(row["observed_from"]) > fecha(row["observed_through"]):
            raise ValueError("Cobertura con intervalo invertido")
        _text(row["evidence"], "evidence", maximum=4096)
        if zonal:
            if "baseline_clear" in row and type(row["baseline_clear"]) is not bool:
                raise ValueError("baseline_clear requiere booleano explícito")
            if row.get("baseline_clear") is True:
                _text(row.get("baseline_evidence"), "baseline_evidence", maximum=4096)
            elif row.get("baseline_evidence") is not None:
                _text(row["baseline_evidence"], "baseline_evidence", maximum=4096)


def validate_input(value):
    """Valida A1 completo. La cobertura es una declaración independiente."""
    _object(value, INPUT_KEYS)
    if value["contract_id"] != INPUT_CONTRACT or value["contract_version"] != INPUT_VERSION:
        raise ValueError("Versión de entrada no admitida")
    if value["complete_snapshot"] is not True:
        raise ValueError("Ensamblar el lote completo antes de analizarlo")
    if type(value["synthetic"]) is not bool:
        raise ValueError("synthetic requiere booleano explícito")
    _text(value["id"], "id", maximum=120)
    fecha(value["as_of"])
    if value["calendar"] is not None:
        calendar = value["calendar"]
        _object(calendar, (), ("zona_iana", "offset_minutos", "evidencia"))
        if calendar.get("zona_iana") is None and calendar.get("offset_minutos") is None:
            raise ValueError("calendar requiere zona_iana u offset_minutos. Use null si no hay calendario")
        _text(calendar.get("zona_iana"), "zona_iana", nullable=True)
        _text(calendar.get("evidencia"), "evidencia del calendario", maximum=4096)
        resolver_calendario(ConfigCalendario(**calendar))
    if not isinstance(value["events"], list):
        raise ValueError("events requiere una lista de eventos completa")
    identities = set()
    for event in value["events"]:
        _object(event, EVENT_KEYS)
        for key in ("source", "partition", "event_id", "account", "protocol", "code"):
            _text(event[key], key)
        for key in ("zone", "device"):
            _text(event[key], key, nullable=True)
        identity = (event["source"], event["partition"], event["event_id"])
        if identity in identities:
            raise ValueError("Identidad de evento repetida en el lote")
        identities.add(identity)
        fecha(event["recorded_at"])
        if event["time_basis"] not in ("SINTETICO", "MARCA_NO_VERIFICADA", "RECEPCION_VERIFICADA"):
            raise ValueError("time_basis no admitida")
        if not value["synthetic"] and event["time_basis"] == "SINTETICO":
            raise ValueError("Una fuente declarada normalizada no puede contener marcas SINTETICO")
        if not isinstance(event["quality_flags"], list):
            raise ValueError("quality_flags requiere lista explícita")
        for flag in event["quality_flags"]:
            _text(flag, "quality_flags", maximum=4096)
    _coverage(value["coverage_accounts"], False)
    _coverage(value["coverage_zones"], True)
    return value


def validate_config(config):
    if config is None:
        return {"rules": DEFAULT_CONFIG["rules"].copy(), "ac02_priority": AC02_POLICY}
    _object(config, {"rules", "ac02_priority"})
    _object(config["rules"], RULES)
    if any(type(flag) is not bool for flag in config["rules"].values()):
        raise ValueError("Cada habilitación de regla requiere booleano explícito")
    if config["ac02_priority"] != AC02_POLICY:
        raise ValueError("AC02 debe conservar la advertencia de revisión provisional del supervisor")
    return {"rules": config["rules"].copy(), "ac02_priority": AC02_POLICY}


def build_snapshot(value, config=None, *, generated_at=None):
    """Compone S6, S4/S5 y las reglas históricas con los algoritmos existentes."""
    validate_input(value)
    config = validate_config(config)
    inputs = {key: value[key] for key in ("id", "synthetic", "as_of", "calendar", "events",
                                         "coverage_accounts", "coverage_zones")}
    stamp = generated_at or datetime.now(timezone.utc).isoformat()
    fecha(stamp)
    raw = analyze_inputs(inputs)
    rules = config["rules"]
    base = compose(inputs, raw, generated_at=stamp,
                   enable_z01=rules["MAE1.Z01"], enable_b01=rules["MAE1.B01"], max_bytes=MAX_BYTES)
    # El dispatcher P2 heredado sólo admite la etiqueta sintética. La proyección
    # interna adapta ese guard, sin alterar eventos, marcas, cobertura o reglas.
    # Su synthetic=True nunca se publica ni se usa como prueba de procedencia.
    legacy_guard_projection = {**base, "synthetic": True}
    snapshot = extend(legacy_guard_projection, inputs["coverage_zones"] or [],
                      {rule: rules[rule] for rule in PARAMETERS})
    snapshot.update(synthetic=inputs["synthetic"], contract_version=OUTPUT_VERSION,
                    artifact_kind="RESULTADO_ANALITICO",
                    provenance={"input_contract_version": INPUT_VERSION,
                                "source_kind": "SYNTHETIC_TEST" if inputs["synthetic"] else "NORMALIZED_EVENTS",
                                "ac02_priority": AC02_POLICY})
    return snapshot


def _pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Clave JSON duplicada")
        if key in ("__proto__", "constructor", "prototype"):
            raise ValueError("Clave JSON no admitida")
        result[key] = value
    return result


def _constant(value):
    raise ValueError("JSON requiere números finitos")


def parse_json_bytes(data):
    """Valida y decodifica los mismos bytes a los que corresponde el recibo."""
    if len(data) > MAX_BYTES:
        raise JsonSizeError("El archivo supera 10 MiB")
    return json.loads(data.decode("utf-8-sig", errors="strict"), object_pairs_hook=_pairs,
                      parse_constant=_constant)


def read_json(path):
    with Path(path).open("rb") as stream:
        return parse_json_bytes(stream.read(MAX_BYTES + 1))


def write_json_limited(value, stream, *, limit=MAX_BYTES):
    """Escribe el JSON canónico en un archivo binario temporal; incluye el LF final."""
    total = 1
    if limit < total:
        raise JsonSizeError("El resultado supera el límite de bytes de publicación")
    for part in CANONICAL_ENCODER.iterencode(value):
        data = part.encode("utf-8")
        total += len(data)
        if total > limit:
            raise JsonSizeError("El resultado supera el límite de bytes de publicación")
        stream.write(data)
    stream.write(b"\n")
    return total


def publish_snapshot(snapshot, output):
    """Publica un lote completo mediante replace atómico en el mismo directorio."""
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with NamedTemporaryFile(mode="wb", dir=output.parent, prefix=".snapshot-", delete=False) as stream:
            temporary = Path(stream.name)
            write_json_limited(snapshot, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, output)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, required=True, help="Archivo de entrada A1 normalizado completo")
    parser.add_argument("--output", type=Path, required=True, help="Instantánea analítica B0.4 para publicar por HTTP")
    parser.add_argument("--config", type=Path, help="Configuración de reglas y advertencia AC02")
    args = parser.parse_args()
    try:
        destination = args.output.resolve()
        for original in (args.input, args.config):
            if original is not None and (destination == original.resolve() or
                    (destination.exists() and original.exists() and destination.samefile(original))):
                raise ValueError("La salida debe ser distinta de la entrada y de la configuración")
        config = read_json(args.config) if args.config else None
        result = build_snapshot(read_json(args.input), config)
        publish_snapshot(result, args.output)
    except (OSError, UnicodeError, ValueError, TypeError, KeyError, RecursionError) as error:
        print(f"No se publicó la instantánea: {type(error).__name__}: {error}", file=sys.stderr)
        return 2
    print(json.dumps({"contract_version": result["contract_version"],
                      "snapshot_id": result["snapshot_id"], "synthetic": result["synthetic"],
                      "events": len(result["event_index"]), "output": str(args.output)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
