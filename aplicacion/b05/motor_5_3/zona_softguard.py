"""Prototipo local por cuenta/zona; no contiene conexiones ni acciones externas.

SOFTGUARD es un espacio semántico propio, nunca una conversión ficticia a SIA/CID.
Los datos de entrada son un contrato local; no son columnas SQL confirmadas.
"""
from __future__ import annotations

import argparse
import json
from bisect import bisect_right
from collections import defaultdict
from dataclasses import dataclass
from datetime import timedelta
from operator import itemgetter
from pathlib import Path

from motor import Config as ConfigMotor
from motor import fecha
from patrones_temporales import segmentar_activaciones

_REGLAS_BASE = ConfigMotor()
VERSION = "5.2.1-zona-local"
_INCIERTAS = {
    "orden_temporal_ambiguo", "desconocido_intercalado_o_simultaneo",
    "pareja_no_aceptada_por_ambiguedad", "restauracion_sin_inicio_visible",
    "base_temporal_no_comparable", "rafaga_con_marcas_empatadas",
    "activacion_repetida_sin_restauracion_visible",
}


def iso(value):
    return value.isoformat(timespec="microseconds").replace("+00:00", "Z")


def texto(row, name, nullable=False):
    value = row.get(name)
    if nullable and value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name}: texto no vacío requerido")
    return value.strip()


@dataclass(frozen=True)
class ConfigZona:
    dias: int = 7
    silencio_minutos: int | None = None
    incluir_candidatos_energia: bool = False
    rafaga_gap_ms: int = _REGLAS_BASE.rafaga_gap_ms
    min_activaciones: int = _REGLAS_BASE.min_activaciones
    pulso_min_ms: int = _REGLAS_BASE.pulso_min_ms
    pulso_max_ms: int = _REGLAS_BASE.pulso_max_ms
    min_pulsos: int = _REGLAS_BASE.min_pulsos
    min_pulsos_rojo: int | None = None

    def __post_init__(self):
        if type(self.dias) is not int or self.dias not in (1, 3, 7, 14):
            raise ValueError("dias: opción propuesta 1, 3, 7 o 14")
        if self.silencio_minutos is not None and (
                type(self.silencio_minutos) is not int or self.silencio_minutos <= 0):
            raise ValueError("silencio_minutos: entero positivo explícito o null")
        if type(self.incluir_candidatos_energia) is not bool:
            raise ValueError("incluir_candidatos_energia: booleano requerido")
        ConfigMotor(dias=self.dias, rafaga_gap_ms=self.rafaga_gap_ms,
                    min_activaciones=self.min_activaciones, pulso_min_ms=self.pulso_min_ms,
                    pulso_max_ms=self.pulso_max_ms, min_pulsos=self.min_pulsos)
        if self.min_pulsos_rojo is not None and (
                type(self.min_pulsos_rojo) is not int or self.min_pulsos_rojo <= self.min_pulsos):
            raise ValueError("min_pulsos_rojo: entero mayor al umbral amarillo o null")


# Evidencia de cada familia en CONTRATO_SOFTGUARD_Y_KPIS.md. No es catálogo productivo.
MAPA = {
    "BUR": ("burglary", "start", "DOC_SQL_OP"),
    "RES": ("burglary", "restore", "DOC_SQL_OP"),
    "CLO": ("arming", "info", "DOC_SQL_OP"),
    "OPN": ("arming", "info", "DOC_SQL_OP"),
    "TST": ("test", "info", "DOC_SQL_OP_SIN_RELOJ_EQUIPO"),
    "NSR": ("test", "info", "DOC_SQL_SIN_RELOJ_EQUIPO"),
    "LOW": ("battery", "start", "CANDIDATO_SQL"),
    "BTR": ("battery", "restore", "CANDIDATO_SQL"),
    "POW": ("ac", "start", "CANDIDATO_SQL"),
    "PWR": ("ac", "restore", "CANDIDATO_SQL"),
}


def _normalizar(events):
    seen, normalized = set(), []
    for raw in events:
        e = {name: texto(raw, name, name in ("partition", "zone", "device"))
             for name in ("source", "partition", "event_id", "account", "zone",
                          "device", "protocol", "code")}
        e["protocol"], e["code"] = e["protocol"].upper(), e["code"].upper()
        e["t"] = fecha(raw.get("recorded_at"))
        e["time_basis"] = texto(raw, "time_basis")
        flags = raw.get("quality_flags", [])
        if not isinstance(flags, list) or any(not isinstance(v, str) or not v.strip() for v in flags):
            raise ValueError("quality_flags: lista de textos no vacíos requerida")
        e["quality_flags"] = list(flags)
        if e["time_basis"] not in ("SINTETICO", "RECEPCION_VERIFICADA", "MARCA_NO_VERIFICADA"):
            raise ValueError("time_basis no admitida")
        e["identity"] = [e["source"], e["partition"], e["event_id"]]
        uid = tuple(e["identity"])
        if uid in seen:
            raise ValueError(f"Identidad local repetida; revisar extracción: {uid}")
        seen.add(uid)
        semantic = MAPA.get(e["code"]) if e["protocol"] == "SOFTGUARD" else None
        e["family"], e["phase"], e["evidence"] = semantic or ("unknown", "unknown", "SIN_HOMOLOGAR")
        normalized.append(e)
    # El desempate sólo hace reproducible la salida; no prueba un orden de emisión.
    return sorted(normalized, key=lambda e: (e["t"], e["source"], e["partition"] or "", e["event_id"]))


def _scope(e):
    return e["source"], e["account"], e["zone"]


def _public_event(e, start, end):
    return {k: v for k, v in e.items() if k != "t"} | {
        "recorded_at": iso(e["t"]), "en_ventana": start < e["t"] <= end,
        "futuro_al_corte": e["t"] > end}


def _coverage(rows):
    result = {}
    for raw in rows:
        key = tuple(texto(raw, k, k == "zone") for k in ("source", "account", "zone"))
        if key in result:
            raise ValueError("Cobertura repetida para cuenta/zona")
        if type(raw.get("complete")) is not bool:
            raise ValueError("complete: booleano explícito requerido")
        first, last = fecha(raw.get("observed_from")), fecha(raw.get("observed_through"))
        if first > last:
            raise ValueError("Cobertura con intervalo invertido")
        baseline_clear = raw.get("baseline_clear", False)
        if type(baseline_clear) is not bool:
            raise ValueError("baseline_clear: booleano explícito requerido")
        baseline_evidence = texto(raw, "baseline_evidence") if baseline_clear else raw.get("baseline_evidence")
        if baseline_evidence is not None and (not isinstance(baseline_evidence, str) or not baseline_evidence.strip()):
            raise ValueError("baseline_evidence: texto no vacío o null requerido")
        result[key] = {"from": first, "through": last, "complete": raw["complete"],
                       "evidence": texto(raw, "evidence"), "baseline_clear": baseline_clear,
                       "baseline_evidence": baseline_evidence}
    return result


def _sequence(stream, family, start, issues, known_only=False):
    """Parejas candidatas dentro de la misma zona y la MISMA identidad disponible.

    device=null permite sólo secuencia observada de zona; no identifica un sensor.
    La mezcla conocido/desconocido nunca crea una pareja entre ambos alcances.
    """
    result, times = [], defaultdict(list)
    devices = {e["device"] for e in stream if e["family"] == family and (not known_only or e["device"] is not None)}
    for e in stream:
        times[e["t"]].append(e)
    blocks = [times[timestamp] for timestamp in sorted(times)]
    for device in sorted(devices, key=lambda value: (value is not None, value or "")):
        opened, ambiguity_origin = None, None
        for same_time in blocks:
            relevant = [e for e in same_time if e["device"] == device and e["family"] == family
                        and e["phase"] in ("start", "restore")]
            pollutants = [e for e in same_time if
                          (e["family"] == "unknown" and (device is None or e["device"] in (None, device)))
                          or (device is not None and e["device"] is None and e["family"] == family)]
            if pollutants and (opened or relevant or ambiguity_origin is not None):
                issues.append({"tipo": "desconocido_intercalado_o_simultaneo",
                               "identities": [e["identity"] for e in pollutants + relevant], "device": device})
                opened = None
                if ambiguity_origin is None:
                    ambiguity_origin = issues[-1]
                continue
            if len(relevant) > 1:
                issues.append({"tipo": "orden_temporal_ambiguo", "identities": [e["identity"] for e in relevant],
                               "device": device})
                opened = None
                if ambiguity_origin is None:
                    ambiguity_origin = issues[-1]
                continue  # El bloque empatado nunca se recorre en pseudoorden por ID.
            if not relevant:
                continue
            e = relevant[0]
            if ambiguity_origin is not None:
                issues.append({"tipo": "pareja_no_aceptada_por_ambiguedad", "identity": e["identity"],
                               "explicacion": "Se requiere restauración posterior inequívoca para reiniciar el estado"})
                if e["phase"] == "restore":
                    ambiguity_origin = None
                continue
            if e["phase"] == "start":
                if opened is not None:
                    issues.append({"tipo": "activacion_repetida_sin_restauracion_visible", "identity": e["identity"]})
                    opened, ambiguity_origin = None, issues[-1]
                else:
                    opened = e
            elif opened is None:
                issues.append({"tipo": "restauracion_sin_inicio_visible", "identity": e["identity"],
                               "explicacion": "Puede faltar contexto anterior al extracto"})
            else:
                comparable = opened["time_basis"] == e["time_basis"] and e["time_basis"] != "MARCA_NO_VERIFICADA"
                if not comparable:
                    issues.append({"tipo": "base_temporal_no_comparable", "identities": [opened["identity"], e["identity"]]})
                result.append({"source": e["source"], "account": e["account"], "zone": e["zone"],
                               "device": device, "family": family,
                               "start_identity": opened["identity"], "restore_identity": e["identity"],
                               "inicio": iso(opened["t"]), "fin": iso(e["t"]),
                               "duracion_entre_marcas_ms": (e["t"] - opened["t"]).total_seconds() * 1000 if comparable else None,
                               "separacion_marcas_registradas_ms": (e["t"] - opened["t"]).total_seconds() * 1000,
                               "duracion_comparable": comparable,
                               "misma_base_temporal": opened["time_basis"] == e["time_basis"],
                               "bases_temporales": [opened["time_basis"], e["time_basis"]],
                               "limitacion_temporal": None if comparable else "Bases temporales distintas o no verificadas; no se acepta duración",
                               "inicio_en_ventana": opened["t"] > start,
                               "cruza_inicio_ventana": opened["t"] <= start < e["t"],
                               "alcance": "EQUIPO_DECLARADO_SIN_DIAGNOSTICO" if device else "ZONA_SIN_EQUIPO_IDENTIFICADO"})
                opened = None
        if ambiguity_origin is not None:
            ambiguity_origin["vigente_al_corte"] = True
        if opened:
            issues.append({"tipo": "activacion_sin_restauracion_visible", "identity": opened["identity"],
                           "family": family, "device": device, "ambigua": False, "vigente_al_corte": True})
    return result


def _episodios(burs, start, end, silence, cov):
    if silence is None:
        return []
    gap = timedelta(minutes=silence)
    groups = []
    for e in burs:
        if not groups or e["t"] - groups[-1][-1]["t"] > gap:
            groups.append([e])
        else:
            groups[-1].append(e)
    result = []
    for group in groups:
        inside = [e for e in group if start < e["t"] <= end]
        if not inside:
            continue
        first, last = group[0]["t"], group[-1]["t"]
        enough_left = bool(cov and cov["complete"] and cov["from"] <= first - gap)
        enough_right = bool(cov and cov["complete"] and cov["through"] >= last + gap and last + gap <= end)
        result.append({"inicio_observado": iso(first), "ultima_activacion_observada": iso(last),
                       "activaciones_observadas": len(group), "activaciones_en_ventana": len(inside),
                       "identities": [e["identity"] for e in group],
                       "cruza_inicio_ventana": first <= start,
                       "inicio_censurado": not enough_left, "fin_censurado": not enough_right,
                       "definicion": "Mismo episodio si intervalo entre BUR consecutivos <= silencio configurado"})
    return result


def _rafagas_zona(burs, key, cfg):
    """Ráfagas de marcas BUR registradas; no rebote físico ni sensor identificado."""
    result, issues = [], []
    if key[2] is None:
        return result, issues
    for group in segmentar_activaciones(burs, cfg.rafaga_gap_ms):
        if len(group) < cfg.min_activaciones:
            continue
        if len({e["t"] for e in group}) != len(group):
            issues.append({"tipo": "rafaga_con_marcas_empatadas", "source": key[0], "account": key[1],
                           "zone": key[2], "identities": [e["identity"] for e in group]})
            continue
        bases = {e["time_basis"] for e in group}
        comparable = len(bases) == 1 and "MARCA_NO_VERIFICADA" not in bases
        result.append({"source": key[0], "account": key[1], "zone": key[2],
                       "inicio": iso(group[0]["t"]), "fin": iso(group[-1]["t"]),
                       "activaciones": len(group), "intervalos": len(group) - 1,
                       "intervalos_marcas_registradas_ms": [
                           (b["t"] - a["t"]).total_seconds() * 1000 for a, b in zip(group, group[1:])],
                       "identities": [e["identity"] for e in group],
                       "base_temporal_comparable": comparable,
                       "limitacion": "Ráfaga de reportes; no demuestra rebote físico, causa ni sensor individual"
                       if comparable else "Marcas no verificadas o mixtas; patrón exploratorio, no duración comparable ni física"})
    return result, issues


def _incidencia_en_ventana(issue, recent_ids):
    if issue.get("vigente_al_corte"):
        return True
    references = issue["identities"] if "identities" in issue else [issue["identity"]]
    return any(tuple(identity) in recent_ids for identity in references)


def _salud_zona(key, seq, start, cov, complete, outside, pairs, short_pairs, observed_short, bursts, issues, cfg):
    red, yellow, unknown = [], [], []
    recent = [e for e in seq if e["t"] > start]
    flags = sorted({flag for e in recent for flag in e["quality_flags"]})
    baseline = bool(cov and cov["baseline_clear"] and cov["baseline_evidence"])
    if key[2] is None:
        unknown.append("Zona no identificada; no se atribuyen patrones ni salud a una zona real")
    else:
        if bursts:
            yellow.append("Ráfaga de activaciones BUR registradas; revisión técnica sugerida")
        if len(short_pairs) >= cfg.min_pulsos:
            yellow.append("Recurrencia de parejas breves BUR→RES entre marcas comparables")
        elif len(observed_short) >= cfg.min_pulsos:
            yellow.append("Recurrencia de intervalos registrados breves BUR→RES; revisión exploratoria con reloj no verificado")
        if cfg.min_pulsos_rojo is not None and len(short_pairs) >= cfg.min_pulsos_rojo:
            red.append("Recurrencia supera opción roja experimental explícita; revisión técnica prioritaria propuesta")
        if any(i["tipo"] in ("activacion_sin_restauracion_visible", "activacion_repetida_sin_restauracion_visible") for i in issues):
            yellow.append("Activación abierta o repetida sin restauración inequívoca visible")
    if not complete:
        unknown.append("Cobertura incompleta o no acreditada de la ventana")
    if outside:
        unknown.append("Eventos fuera del intervalo de cobertura declarado")
    if not baseline:
        unknown.append("Estado inicial de zona no confirmado con evidencia explícita")
    if not recent:
        unknown.append("Sin eventos recientes de la zona; no se certifica ausencia de anomalías")
    if flags:
        message = "Advertencias de calidad del adaptador: " + ", ".join(flags)
        if len(message) > 4096:
            message = "Advertencias de calidad del adaptador: consulte la lista de indicadores de calidad."
        unknown.append(message)
    bases = {e["time_basis"] for e in recent}
    if "MARCA_NO_VERIFICADA" in bases or len(bases) > 1:
        unknown.append("Semántica temporal no verificada o mixta; no equivale a duración física")
    if any(e["family"] == "unknown" for e in recent):
        unknown.append("Códigos sin homologar en la zona")
    if any(i["tipo"] in _INCIERTAS for i in issues):
        unknown.append("Secuencia incompleta o ambigua; consultar incidencias")
    reasons = list(dict.fromkeys(red + yellow + unknown))
    color = "ROJO" if red else "AMARILLO" if yellow else "SIN_DATOS" if unknown else "VERDE"
    return {"semaforo_mantenimiento": color,
            "motivos": reasons or ["Sin patrones configurados en la ventana observada"],
            "calidad_datos": "INSUFICIENTE" if unknown else "SUFICIENTE_PARA_REGLAS",
            "quality_flags": flags, "baseline_clear_acreditado": baseline,
            "regla_roja": "PROPUESTA_EXPLICITA_NO_APROBADA" if cfg.min_pulsos_rojo is not None else "DESACTIVADA_CRITERIO_PENDIENTE",
            "significado_verde": "Sin patrones configurados con evidencia suficiente; no certifica salud física",
            "accion_externa": False}


def analizar_zonas(events, as_of, config=None, coverage=None):
    cfg, end = config or ConfigZona(), fecha(as_of)
    start = end - timedelta(days=cfg.dias)
    ev, cover = _normalizar(events), _coverage(coverage or [])
    observed = [e for e in ev if e["t"] <= end]
    timeline = [_public_event(e, start, end) for e in ev]
    scoped, closures, device_closures = defaultdict(list), defaultdict(list), defaultdict(list)
    for e in observed:
        scoped[_scope(e)].append(e)
        if e["protocol"] == "SOFTGUARD" and e["code"] == "CLO":
            account = e["source"], e["account"]
            closures[account].append(e)
            device_closures[(*account, e["device"])].append(e)
    scopes = set(cover) | {_scope(e) for e in observed if e["family"] == "burglary"}
    rows, pairs, issues, alerts, energy, rafagas, observed_short_all = [], [], [], [], [], [], []
    for key in sorted(scopes, key=lambda k: (k[0], k[1], k[2] or "")):
        seq, cov = scoped[key], cover.get(key)
        outside_history = [e for e in seq if cov and not cov["from"] <= e["t"] <= cov["through"]]
        outside = [e["identity"] for e in outside_history if e["t"] > start]
        if outside_history:
            issues.append({"tipo": "eventos_fuera_de_cobertura_declarada",
                           "identities": [e["identity"] for e in outside_history]})
        if outside:
            cov = dict(cov, complete=False)
        burs = [e for e in seq if e["protocol"] == "SOFTGUARD" and e["code"] == "BUR"]
        current = [e for e in burs if start < e["t"] <= end]
        per_day = defaultdict(int)
        for e in current:
            per_day[e["t"].date().isoformat()] += 1
        issue_start = len(issues)
        if key[2] is None:
            local_pairs = []
            issues.append({"tipo": "zona_no_identificada", "source": key[0], "account": key[1],
                           "identities": [e["identity"] for e in seq]})
        else:
            local_pairs = _sequence(seq, "burglary", start, issues)
        recent_ids = {tuple(e["identity"]) for e in seq if e["t"] > start}
        # Las incidencias siguen en el historial. Las resueltas antes del inicio
        # de la ventana dejan de influir en la calidad y en el semáforo actual.
        local_issues = [issue for issue in issues[issue_start:]
                        if _incidencia_en_ventana(issue, recent_ids)]
        pairs.extend(local_pairs)
        devices = {e["device"] for e in seq if e["family"] == "burglary"}
        if None in devices and len(devices) > 1:
            issues.append({"tipo": "mezcla_identidad_equipo", "source": key[0], "account": key[1], "zone": key[2],
                           "explicacion": "No se emparejan eventos de equipos conocidos con device=null"})
        episodes = _episodios(burs, start, end, cfg.silencio_minutos, cov) if key[2] is not None else []
        complete = bool(cov and cov["complete"] and cov["from"] <= start and cov["through"] >= end)
        local_bursts, burst_issues = _rafagas_zona(current, key, cfg)
        rafagas.extend(local_bursts)
        issues.extend(burst_issues)
        short_pairs = [p for p in local_pairs if p["inicio_en_ventana"] and p["duracion_comparable"]
                       and cfg.pulso_min_ms <= p["duracion_entre_marcas_ms"] <= cfg.pulso_max_ms]
        observed_short = [p for p in local_pairs if p["inicio_en_ventana"] and p["misma_base_temporal"]
                          and cfg.pulso_min_ms <= p["separacion_marcas_registradas_ms"] <= cfg.pulso_max_ms]
        observed_short_all.extend(observed_short)
        health = _salud_zona(key, seq, start, cov, complete, outside, local_pairs,
                             short_pairs, observed_short, local_bursts, local_issues + burst_issues, cfg)
        rows.append({"source": key[0], "account": key[1], "zone": key[2],
                     "unidad": "CUENTA_ZONA_OBSERVADA", "activaciones_bur": len(current),
                     "pares_con_inicio_en_ventana": sum(p["inicio_en_ventana"] for p in local_pairs),
                     "pares_cruzando_inicio_ventana": sum(p["cruza_inicio_ventana"] for p in local_pairs),
                     "dias_utc_con_bur": len({e["t"].date() for e in current}),
                     "conteos_por_dia_utc": dict(sorted(per_day.items())),
                     "max_bur_por_dia_utc": max(per_day.values(), default=0),
                     "ultima_activacion_en_ventana": iso(current[-1]["t"]) if current else None,
                     "episodios_observados_con_bur_en_ventana": len(episodes) if cfg.silencio_minutos else None,
                     "episodios": episodes, "cobertura_completa_ventana": complete,
                     "calidad_conteo": "CONTEO_OBSERVADO_COBERTURA_DECLARADA" if complete else "CONTEO_PARCIAL_NO_EXTRAPOLAR",
                     "cobertura_evidencia": cov["evidence"] if cov else None,
                     "eventos_fuera_de_cobertura_declarada": outside,
                     "identidad_fisica_confirmada": False,
                     "rafagas_registradas": len(local_bursts),
                     "pulsos_breves_candidatos": len(short_pairs),
                     "recurrencia_pulsos_breves": len(short_pairs) >= cfg.min_pulsos,
                     "pares_intervalo_breve_observado": len(observed_short),
                     "recurrencia_intervalos_registrados_breves": len(observed_short) >= cfg.min_pulsos,
                     **health})
        for e in current:
            account = e["source"], e["account"]
            streams = [closures[account]] if e["device"] is None else [
                device_closures[(*account, e["device"])], device_closures[(*account, None)]]
            candidates = []
            for stream in streams:
                index = bisect_right(stream, e["t"], key=itemgetter("t"))
                if index:
                    candidates.append(stream[index - 1])
            last_clo = max(candidates, key=lambda c: (c["t"], c["partition"] or "", c["event_id"]), default=None)
            alerts.append({"identity": e["identity"], "source": e["source"], "account": e["account"],
                           "zone": e["zone"], "device": e["device"], "code": "BUR", "recorded_at": iso(e["t"]),
                           "accion": "Conservar atención conforme al protocolo vigente; observación local",
                           "segundos_desde_clo_observado": (e["t"] - last_clo["t"]).total_seconds() if last_clo else None,
                           "contexto_clo_ambiguo": bool(last_clo and (last_clo["t"] == e["t"] or last_clo["device"] is None or e["device"] is None)),
                           "clasificacion_falsa": None, "intrusion_confirmada": None})
    if cfg.incluir_candidatos_energia:
        # No se combinan equipos conocidos distintos; device ausente impide estado agregado.
        for key, seq in scoped.items():
            for family in ("battery", "ac"):
                applicable = [e for e in seq if e["family"] == family]
                if not applicable:
                    continue
                local = _sequence(seq, family, start, issues, known_only=True)
                energy.append({"source": key[0], "account": key[1], "zone": key[2], "family": family,
                               "estatus": "CANDIDATO_NO_VALIDADO", "pares_candidatos": local,
                               "inicios_en_ventana": sum(e["phase"] == "start" and start < e["t"] <= end for e in applicable),
                               "restauraciones_en_ventana": sum(e["phase"] == "restore" and start < e["t"] <= end for e in applicable),
                               "sin_equipo_identificado": sum(e["device"] is None for e in applicable),
                               "diagnostico_fisico": None})
    return {"version": VERSION, "modo": "OBSERVACION_LOCAL_SIN_ACCIONES", "fecha_corte": iso(end),
            "ventana": {"inicio_excluido": iso(start), "fin_incluido": iso(end), "dias_propuestos": cfg.dias},
            "parametros_propuestos_no_aprobados": vars(cfg), "timeline": timeline,
            "estados_zona": rows, "pares_candidatos": pairs, "incidencias": issues,
            "rafagas_registradas": rafagas,
            "pares_intervalo_breve_observado": observed_short_all,
            "alertas_observacion": alerts, "energia_candidata": energy,
            "kpis_pendientes": {"tasa_falsas_confirmadas": None, "porcentaje_revisado": None,
                                "motivo": "Faltan contrato de etiquetas humanas, criterio de denominador y evidencia de revisión"},
            "supervision_test": {"implementada": False,
                                 "motivo": "TST/NSR se conservan; faltan identidad física y configuración válida por equipo"},
            "limites": ["Contadores de registros observados; no tasa real de falla ni causalidad física",
                        "device=null no identifica sensor, panel ni cantidad de sensores de zona",
                        "Todas las filas válidas conservadas; ningún código desconocido se oculta",
                        "Recalcular el lote completo al incorporar eventos tardíos",
                        "No hay despacho, supresión, retraso, conexión ni escritura en servicios externos"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--events", required=True, type=Path)
    parser.add_argument("--coverage", type=Path)
    parser.add_argument("--as-of", required=True)
    parser.add_argument("--dias", type=int, default=7)
    parser.add_argument("--silencio-minutos", type=int)
    parser.add_argument("--incluir-candidatos-energia", action="store_true")
    parser.add_argument("--min-pulsos-rojo", type=int,
                        help="Regla experimental explícita; desactivada por defecto; no regla aprobada")
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    try:
        result = analizar_zonas(json.loads(args.events.read_text(encoding="utf-8")), args.as_of,
                                ConfigZona(args.dias, args.silencio_minutos, args.incluir_candidatos_energia,
                                           min_pulsos_rojo=args.min_pulsos_rojo),
                                json.loads(args.coverage.read_text(encoding="utf-8")) if args.coverage else None)
    except (ValueError, KeyError, TypeError) as error:
        parser.error(str(error))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
    print(f"Observación local escrita: {args.output}")


if __name__ == "__main__":
    main()
