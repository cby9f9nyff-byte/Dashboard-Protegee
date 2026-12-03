"""PROTEGE S5 v5.1: observación local explicable; no conecta a servicios externos.

El contrato JSON es propio del prototipo, no el esquema de SoftGuard.
Todos los umbrales son provisionales. Véase documentacion/ESPECIFICACION.md.
Python 3.10+; biblioteca estándar.
"""
from __future__ import annotations

import argparse
import csv
import json
import re
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from itertools import groupby
from pathlib import Path

from patrones_temporales import segmentar_activaciones

ROOT = Path(__file__).resolve().parents[1]
INSTANTE_ISO = re.compile(
    r"(?P<segundo>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})"
    r"(?:\.(?P<fraccion>[0-9]{1,6}))?"
    r"(?P<desfase>Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])"
)


def fecha(value: str) -> datetime:
    if not isinstance(value, str):
        raise ValueError("La fecha debe ser texto ISO 8601 con zona horaria")
    # El parser de Python puede truncar fracciones y mover un evento al corte.
    if re.search(r"[.,][0-9]{7}", value):
        raise ValueError("La fecha admite hasta seis decimales de segundo")
    match = INSTANTE_ISO.fullmatch(value)
    if match is None:
        raise ValueError("La fecha requiere ISO 8601 con segundos y desfase Z o ±HH:MM")
    offset = match["desfase"].replace("Z", "+00:00")
    fraction = (match["fraccion"] or "").ljust(6, "0")
    # Python 3.9 exige tres o seis dígitos cuando hay una fracción.
    return datetime.fromisoformat(f"{match['segundo']}.{fraction}{offset}").astimezone(timezone.utc)


def iso(d: datetime) -> str:
    return d.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def texto(row, key, nullable=False):
    v = row.get(key)
    if nullable and v is None:
        return None
    if not isinstance(v, str) or not v.strip():
        raise ValueError(f"{key}: se requiere texto no vacío; conservar ceros iniciales")
    return v.strip()


def clave(row):
    return tuple(texto(row, k, k == "zone") for k in ("source", "account", "device", "zone"))


@dataclass(frozen=True)
class Config:
    dias: int = 7
    pulso_min_ms: int = 1000
    pulso_max_ms: int = 5000
    min_pulsos: int = 3
    rafaga_gap_ms: int = 1000
    min_activaciones: int = 3
    min_903: int = 3

    def __post_init__(self):
        for k, v in vars(self).items():
            if type(v) is not int or v <= 0:
                raise ValueError(f"{k}: entero positivo requerido")
        if self.pulso_min_ms > self.pulso_max_ms:
            raise ValueError("Umbral mínimo de pulso mayor al máximo")


def catalogo(path=None):
    archivo = Path(path) if path is not None else ROOT / "datos/catalogo_eventos.csv"
    if not archivo.is_file():
        raise ValueError("El motor independiente requiere un catálogo CSV. "
                         "Indique la ruta del catálogo verificado con --catalogo.")
    with archivo.open(encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        required = {"protocol", "code", "family", "phase", "priority", "label"}
        if not required.issubset(reader.fieldnames or []):
            raise ValueError("El catálogo requiere las columnas protocol, code, family, phase, priority y label")
        rows = list(reader)
    result = {}
    for r in rows:
        k = (r["protocol"], r["code"])
        if k in result:
            raise ValueError(f"Código duplicado en catálogo: {k}")
        result[k] = r
    return result


def normalizar(events, rules, asof):
    """Solo deduplica la MISMA identidad de fila; no borra códigos/horas iguales."""
    seen, valid, future, duplicates = {}, [], 0, 0
    for raw in events:
        e = {k: texto(raw, k, k == "zone") for k in
             ("event_id", "source", "account", "device", "zone", "protocol", "code")}
        e["protocol"] = e["protocol"].upper()
        e["code"] = e["code"].upper()
        e["qualifier"] = raw.get("qualifier")
        if e["qualifier"] not in (None, "NEW", "RESTORE"):
            raise ValueError("qualifier requiere NEW, RESTORE o null del adaptador verificado")
        e["t"] = fecha(texto(raw, "received_at"))
        # event_id debe incluir tabla/partición cuando la clave no sea global.
        uid = (e["source"], e["event_id"])
        if uid in seen:
            if e != seen[uid]:
                raise ValueError(f"Identidad de evento en conflicto: {uid}")
            duplicates += 1
            continue
        seen[uid] = e.copy()
        if e["t"] > asof:
            future += 1
            continue
        r = rules.get((e["protocol"], e["code"]))
        if r is None:
            e.update(family="unknown", phase="unknown", priority="", label="Código sin homologar")
        else:
            e.update(family=r["family"], phase=r["phase"], priority=r["priority"], label=r["label"])
            if e["protocol"] == "CID" and r["phase"] == "qualified":
                if e["qualifier"] is None:
                    e["phase"] = "unknown"
                else:
                    e["phase"] = "start" if e["qualifier"] == "NEW" else "restore"
            elif e["protocol"] == "CID" and e["phase"] in ("test_ok", "test_problem") and e["qualifier"] != "NEW":
                e["phase"] = "unknown"
        valid.append(e)
    # Igual timestamp: orden reproducible por ID, pero no se infiere orden físico.
    valid.sort(key=lambda e: (e["t"], e["source"], e["event_id"]))
    return valid, {"duplicados_identidad": duplicates, "eventos_futuros_excluidos": future}


def analizar(events, inventory, as_of, config=None, rules=None):
    cfg = config or Config()
    asof = fecha(as_of)
    start = asof - timedelta(days=cfg.dias)
    ev, stats = normalizar(events, catalogo() if rules is None else rules, asof)
    assets = {}
    for raw in inventory:
        k = clave(raw)
        if k in assets:
            raise ValueError(f"Activo repetido en inventario: {k}")
        a = dict(raw)
        a.update(dict(zip(("source", "account", "device", "zone"), k)))
        for flag in ("contact_loop", "test_expected", "coverage_complete", "baseline_clear"):
            if type(a.get(flag)) is not bool:
                raise ValueError(f"{flag}: booleano explícito requerido en inventario")
        a["_from"] = fecha(texto(raw, "observed_from"))
        a["_through"] = fecha(texto(raw, "observed_through"))
        if a["_from"] > a["_through"]:
            raise ValueError("Rango de observación inválido")
        assets[k] = a

    by_asset, by_device = defaultdict(list), defaultdict(list)
    orphaned, operational, timeline = [], [], []
    for e in ev:
        k = clave(e)
        if k in assets and e["t"] > assets[k]["_through"]:
            raise ValueError(f"Evento {e['event_id']} posterior al final declarado de observación: {k}")
        by_device[k[:3]].append(e)
        if k not in assets:
            orphaned.append({"event_id": e["event_id"], "asset": list(k)})
        by_asset[k].append(e)
        if e["t"] >= start:
            timeline.append({
                **{field: e[field] for field in ("event_id", "source", "account", "device", "zone",
                                                 "protocol", "code", "qualifier")},
                "received_at": iso(e["t"]), "familia": e["family"], "fase": e["phase"],
                "etiqueta": e["label"],
                "prioridad_catalogo": (e["priority"] or None) if e["phase"] != "unknown" else None,
                "homologado": e["phase"] != "unknown", "inventario_conocido": k in assets,
                "accion_externa": False,
            })
        if e["priority"] == "P1" and e["phase"] in ("start", "signal") and e["t"] >= start:
            operational.append({"event_id": e["event_id"], "asset": list(k),
                                "codigo": e["code"], "fecha": iso(e["t"]),
                                "prioridad": "P1", "accion": "Aplicar protocolo operativo vigente",
                                "confirmacion_intrusion": False})

    pulses, bursts, issues, rows = [], [], [], []
    for k, asset in assets.items():
        stream = [e for e in by_asset[k] if e["t"] >= asset["_from"]]
        recent = [e for e in stream if e["t"] >= start]
        red, yellow, unknown = [], [], []
        opened, unresolved, starts = {}, {}, defaultdict(list)
        ambiguous = set()
        own_pulses, own_bursts = [], []
        # El orden por ID sólo presenta datos. Se evalúan juntos los eventos de igual reloj.
        for _, same_time in groupby(stream, key=lambda e: e["t"]):
            block = list(same_time)
            has_unknown = any(e["phase"] == "unknown" for e in block)
            if has_unknown:
                unknown.append("Eventos sin homologar o sin calificador")
                ambiguous.update(opened)
            transitions = defaultdict(list)
            for e in block:
                if e["phase"] in ("start", "restore"):
                    f = (e["protocol"], e["family"], e["code"] if e["protocol"] == "CID" else "")
                    transitions[f].append(e)
            for f, group in transitions.items():
                is_loop = asset["contact_loop"] and f[1] in ("burglary", "tamper")
                is_technical = f[1] in ("loop_fault", "sensor_fault", "fire_fault", "ac", "battery", "battery_tx", "communication")
                initiators = [e for e in group if e["phase"] == "start"]
                if is_loop and has_unknown:
                    # Un desconocido simultáneo tampoco tiene un "antes/después" derivable de su ID.
                    ambiguous.add(f)
                if len(group) > 1:
                    unknown.append("Empate temporal no resuelto")
                    if is_loop:
                        ambiguous.add(f)
                        starts[f].extend(e for e in initiators if e["t"] >= start)
                    if is_loop or is_technical:
                        issue_type = "transicion_lazo_con_empate_temporal" if is_loop else "transicion_tecnica_con_empate_temporal"
                        issues.extend({"asset": list(k), "event_id": e["event_id"], "tipo": issue_type} for e in group)
                        target = opened if is_loop else unresolved
                        if initiators and f not in target:
                            # El representante no resuelve orden: este grupo no produce cierre ni pulso.
                            target[f] = min(initiators, key=lambda e: (e["code"], e["label"], e["event_id"]))
                    continue
                e = group[0]
                local_id = {"asset": list(k), "event_id": e["event_id"]}
                if is_loop:
                    if e["phase"] == "start":
                        if e["t"] >= start:
                            starts[f].append(e)
                        if f in opened:
                            ambiguous.add(f)
                            issues.append({**local_id, "tipo": "activacion_repetida_sin_restaurar"})
                            if e["t"] >= start:
                                yellow.append("Activaciones repetidas sin restauración intermedia verificable")
                        else:
                            opened[f] = e
                    elif f in opened:
                        first = opened.pop(f)
                        # Comparación exacta, sin redondear antes del umbral.
                        ms = (e["t"] - first["t"]).total_seconds() * 1000
                        if first["t"] >= start:
                            if f not in ambiguous and cfg.pulso_min_ms <= ms <= cfg.pulso_max_ms:
                                item = {"asset": list(k), "inicio": iso(first["t"]), "fin": iso(e["t"]),
                                        "duracion_recepcion_ms": round(ms, 3),
                                        "eventos": [first["event_id"], e["event_id"]],
                                        "familia": e["family"]}
                                pulses.append(item)
                                own_pulses.append(item)
                        ambiguous.discard(f)
                    else:
                        issues.append({**local_id, "tipo": "restauracion_sin_inicio"})
                        if e["t"] >= start:
                            unknown.append("Restauración sin inicio en el extracto")
                if is_technical:
                    if e["phase"] == "start":
                        unresolved[f] = e
                    else:
                        if f not in unresolved:
                            issues.append({**local_id, "tipo": "restauracion_tecnica_sin_inicio"})
                            if e["t"] >= start:
                                unknown.append("Restauración técnica sin inicio en el extracto")
                        else:
                            unresolved.pop(f)

        for f, seq in starts.items():
            for g in segmentar_activaciones(seq, cfg.rafaga_gap_ms):
                if len(g) >= cfg.min_activaciones:
                    if len({x["t"] for x in g}) != len(g):
                        unknown.append("Ráfaga con marcas de tiempo iguales")
                        continue
                    item = {"asset": list(k), "inicio": iso(g[0]["t"]), "fin": iso(g[-1]["t"]),
                            "activaciones": len(g), "intervalos": len(g)-1,
                            "familia": f[1], "eventos": [x["event_id"] for x in g]}
                    own_bursts.append(item)
                    bursts.append(item)
        if own_bursts:
            yellow.append("Ráfaga de activaciones; causa física pendiente de revisión")
        if len(own_pulses) >= cfg.min_pulsos:
            yellow.append("Recurrencia de pulsos breves autorrestaurados")
        n903 = sum(e["protocol"] == "PEGASUS" and e["code"] == "903" for e in recent)
        if n903 >= cfg.min_903:
            yellow.append("Recurrencia de reportes Pegasus 903; revisar retorno del panel")
        elif any(e["protocol"] == "PEGASUS" and e["code"] == "903" for e in stream):
            yellow.append("Reporte Pegasus 903; restauración del retorno sin homologar")
        if any(e["family"] == "service" and e["phase"] == "signal" for e in stream):
            yellow.append("Servicio requerido reportado")
        # No existe pareja de restauración Pegasus en las referencias recibidas.
        if any(e["protocol"] == "PEGASUS" and e["code"] in ("900", "910", "911", "990") for e in stream):
            red.append("Falla Pegasus reportada sin restauración homologada en el extracto")
        for f, last in unresolved.items():
            if f[1] in ("ac", "battery", "battery_tx"):
                yellow.append(f"Falla reportada sin restaurar: {last['label']}")
            else:
                red.append(f"Falla reportada sin restaurar: {last['label']}")
        if opened:
            yellow.append("Activación de zona pendiente de restauración; revisar contexto")
        if ambiguous:
            unknown.append("Secuencia de pulso ambigua")

        complete = (asset["coverage_complete"] and asset["_from"] <= start
                    and asset["_through"] >= asof)
        if not complete:
            unknown.append("Cobertura incompleta de la ventana de análisis")
        if not asset["baseline_clear"]:
            unknown.append("Estado inicial del activo sin confirmar")
        if not recent:
            unknown.append("Sin eventos recientes del activo")
        # Solo TEST válido del MISMO dispositivo; otro evento nunca reinicia plazo.
        device_stream = [e for e in by_device[k[:3]] if asset["_from"] <= e["t"] <= asset["_through"]]
        problem_times = {e["t"] for e in device_stream if e["phase"] == "test_problem"}
        if any(e["phase"] == "test_ok" and e["t"] in problem_times for e in device_stream):
            unknown.append("TEST válido y TEST CON PROBLEMA con igual recepción; reinicio sin confirmar")
        tests = [e for e in device_stream if e["phase"] == "test_ok" and e["t"] not in problem_times]
        last_test = max((e["t"] for e in tests), default=None)
        age = (asof-last_test).total_seconds()/3600 if last_test else None
        if asset["test_expected"]:
            if last_test is None:
                unknown.append("Sin TEST válido; no se conoce el inicio del plazo")
            elif age >= 25:
                red.append("TEST válido con antigüedad de al menos 25 h")
            elif age >= 24:
                yellow.append("TEST válido con antigüedad de al menos 24 h")
        if any(e["phase"] == "test_problem" and (last_test is None or e["t"] > last_test)
               for e in device_stream):
            yellow.append("TEST CON PROBLEMA posterior al último TEST válido")
        # Un TEST del dispositivo no certifica funcionamiento de cada sensor.
        reasons = list(dict.fromkeys(red + yellow + unknown))
        color = "ROJO" if red else "AMARILLO" if yellow else "SIN_DATOS" if unknown else "VERDE"
        rows.append({"asset": list(k), "semaforo_mantenimiento": color,
                     "motivos": reasons or ["Sin patrones configurados en la ventana observada"],
                     "calidad_datos": "INSUFICIENTE" if unknown else "SUFICIENTE_PARA_REGLAS",
                     "pulsos_breves": len(own_pulses), "rafagas": len(own_bursts),
                     "reportes_903": n903, "ultimo_test_valido": iso(last_test) if last_test else None,
                     "horas_desde_test": round(age, 3) if age is not None else None,
                     "significado_verde": "Sin anomalías según reglas; no certifica salud física"})

    return {"version": "5.1", "modo": "OBSERVACION_LOCAL", "fecha_evaluacion": iso(asof),
            "inicio_ventana": iso(start), "parametros_provisionales": vars(cfg),
            "estadisticas": {**stats, "eventos_evaluados": len(ev), "activos": len(assets)},
            "estados": rows, "pulsos": pulses, "rafagas": bursts,
            "alertas_operativas": operational, "incidencias_secuencia": issues,
            "timeline_observacion": timeline,
            "eventos_sin_activo": orphaned,
            "limites": ["Sin diagnóstico causal confirmado", "Sin envío a Bitrix ni cambios en consola",
                         "Esquema local; adaptación a datos PROTEGE pendiente",
                         "Timeline analítico conserva eventos en ventana; no sustituye ni controla la consola",
                         "Recalcular ventana completa al incorporar datos tardíos"]}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--events", required=True, type=Path)
    p.add_argument("--inventory", required=True, type=Path)
    p.add_argument("--catalogo", type=Path, help="CSV verificado de códigos para el motor independiente")
    p.add_argument("--as-of", required=True)
    p.add_argument("--output", required=True, type=Path)
    args = p.parse_args()
    try:
        result = analizar(json.loads(args.events.read_text(encoding="utf-8")),
                          json.loads(args.inventory.read_text(encoding="utf-8")), args.as_of,
                          rules=catalogo(args.catalogo))
    except (ValueError, KeyError, TypeError, OSError, csv.Error) as ex:
        p.error(str(ex))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
    print(f"Análisis local guardado: {args.output}")


if __name__ == "__main__":
    main()
