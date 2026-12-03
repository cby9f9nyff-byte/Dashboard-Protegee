"""MAE1.Z01/B01: prioridad de revisión histórica, sin acciones externas.

Consume los conteos, calendario y calidad del motor 5.3 intacto. No vuelve a
implementar ráfagas, parejas, episodios, semáforo técnico ni los KPIs S6.
La maestra 1.0 y S7.02 §7 definen el criterio negativo conservador de siete días.
"""
from __future__ import annotations

import copy
from collections import defaultdict
from datetime import datetime, time, timedelta, timezone

from calendario_s6 import ConfigCalendario, resolver_calendario, fecha_local

VERSION = "0.1.1-experimental"
PARAMETERS = {"z01_yellow_min": 3, "z01_red_min": 6,
              "b01_yellow_min": 2, "b01_red_min": 3}
STATES = ("DESACTIVADA", "NO_EVALUABLE", "VERDE", "AMARILLO", "ROJO")


def instant(value):
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is None or dt.utcoffset() is None:
        raise ValueError("Marca con zona explícita requerida")
    return dt


def ref(event):
    return {k: event[k] for k in ("source", "partition", "event_id")}


def civil_day_start(cut, tz):
    """Primer instante real de la fecha civil, incluso si se omitió la medianoche."""
    local_date = cut.astimezone(tz).date()
    midnight = datetime.combine(local_date, time.min)
    candidates = sorted({midnight.replace(tzinfo=tz, fold=fold).astimezone(timezone.utc)
                         for fold in (0, 1)})
    for utc in candidates:
        if utc.astimezone(tz).replace(tzinfo=None) == midnight:
            return utc
    # Una transición adelanta el reloj a través de medianoche. Las dos
    # interpretaciones de la hora inexistente encierran el salto efectivo.
    before, after = candidates
    while after - before > timedelta(microseconds=1):
        middle = before + (after - before) // 2
        if middle.astimezone(tz).date() < local_date:
            before = middle
        else:
            after = middle
    return after


def _review(rule, value, negative, enabled, evidence, dates, period, coverage,
            structural_reason=None):
    if type(enabled) is not bool:
        raise ValueError("Habilitación booleana explícita requerida")
    if value is not None and (type(value) is not int or value < 0):
        raise ValueError("Conteo entero no negativo requerido; no sustituir ausente por cero")
    unit = (("reporte BUR" if value == 1 else "reportes BUR") + " hoy hasta el corte" if rule == "MAE1.Z01"
            else ("fecha civil con LOW" if value == 1 else "fechas civiles diferentes con LOW") + " en 7d")
    prefix = "z01" if rule == "MAE1.Z01" else "b01"
    warnings = list(coverage["flags"])
    if not negative:
        warnings.append("Evidencia negativa insuficiente: el nivel positivo es un mínimo observado; no descarta otros patrones.")
    if not enabled:
        state, reason = "DESACTIVADA", "Regla no habilitada; conteos y evidencia conservados."
    elif structural_reason:
        state, reason = "NO_EVALUABLE", structural_reason
    elif value >= PARAMETERS[prefix + "_red_min"]:
        state, reason = "ROJO", f"Revisión histórica prioritaria: {value} {unit}."
    elif value >= PARAMETERS[prefix + "_yellow_min"]:
        state, reason = "AMARILLO", f"Revisión histórica preventiva: {value} {unit}."
    elif negative:
        state, reason = "VERDE", f"Sin criterio de revisión activado: {value} {unit}; evidencia suficiente para esta regla."
    else:
        state, reason = "NO_EVALUABLE", f"{value} {unit}; datos insuficientes para sostener una clasificación negativa."
    return {
        "rule_id": rule, "execution": "IMPLEMENTADA" if enabled else "DESACTIVADA",
        "state": state, "observed_value": value, "negative_evaluable": bool(negative),
        "reasons": [reason, "Revisión de reportes; no confirma falsa alarma, intrusión ni falla física."],
        "evidence_refs": [ref(e) for e in evidence], "rule_version": VERSION,
        "window": "DIA_CIVIL" if rule == "MAE1.Z01" else "7d",
        "period": period, "evidence_dates": dates, "coverage": coverage,
        "assessment_complete": bool(negative), "warnings": warnings,
    }


def calculate(raw, enable_z01=True, enable_b01=True):
    """Devuelve resultados nuevos sin mutar raw. La entrada ya pasó por 5.3.

    Los refs Z01 son sólo los BUR del día evaluado. B01 conserva todos los LOW
    incluidos en 7d, aunque haya varios en una fecha. El historial completo está
    en engine_payload y nunca se elimina al clasificar.
    """
    if raw["version"] != "5.3-kpis-s6" or raw["accion_externa"] is not False:
        raise ValueError("Salida 5.3 local requerida")
    cfg = raw["calendario"]["configuracion"]
    tz = resolver_calendario(ConfigCalendario(**cfg)) if cfg is not None else None
    cut = instant(raw["fecha_corte"])
    day = fecha_local(cut, tz)
    midnight = civil_day_start(cut, tz).isoformat() if tz is not None else None
    start7 = instant(raw["ventanas"]["7d"]["inicio_excluido"])
    timeline = raw["familias"]["zonas"]["analisis_s45_7d"]["timeline"]
    daily_bur = defaultdict(list)
    weekly_low = defaultdict(list)
    for event in timeline:
        stamp = instant(event["recorded_at"])
        if event["protocol"] == "SOFTGUARD" and start7 < stamp <= cut:
            account = (event["source"], event["account"])
            if event["code"] == "LOW":
                weekly_low[account].append(event)
            elif (event["code"] == "BUR" and event["zone"] is not None
                  and tz is not None and fecha_local(stamp, tz) == day):
                daily_bur[(*account, event["zone"])].append(event)
    zones, accounts = [], []
    for r in raw["familias"]["zonas"]["zonas"]:
        health = r["salud_s45"]
        negative = bool(r["zone"] is not None and r["bur_dia_local_actual"] is not None
                        and health["cobertura_completa_ventana"]
                        and health["calidad_datos"] == "SUFICIENTE_PARA_REGLAS")
        evidence = daily_bur[(r["source"], r["account"], r["zone"])]
        structural = ("Falta zona textual identificada; BUR conservados sin atribución zonal."
                      if r["zone"] is None else "Falta calendario civil explícito."
                      if tz is None else None)
        if structural is None and len(evidence) != r["bur_dia_local_actual"]:
            raise ValueError("Z01: evidencia distinta del conteo del motor")
        coverage = {"basis_window": "7d", "complete_declared": health["cobertura_completa_ventana"],
                    "negative_evaluable": negative, "quality_state": health["calidad_datos"],
                    "evidence": health["cobertura_evidencia"], "flags": list(health["quality_flags"])}
        period = {"start": midnight, "end": raw["fecha_corte"], "start_included": True,
                  "calendar": copy.deepcopy(cfg), "cut_local_date": day, "day_is_partial": True}
        zones.append(_review("MAE1.Z01", r["bur_dia_local_actual"], negative,
                             enable_z01, evidence, [day] if evidence else [] if tz else None,
                             period, coverage, structural))
    for r in raw["familias"]["bateria"]["cuentas"]:
        q = r["calidad"]["ventana_7d"]
        negative = bool(r["dias_distintos_low_7d"] is not None and q["permite_evaluar_negativo"])
        evidence = weekly_low[(r["source"], r["account"])]
        dates = sorted({fecha_local(instant(e["recorded_at"]), tz) for e in evidence}) if tz else None
        if tz and len(dates) != r["dias_distintos_low_7d"]:
            raise ValueError("B01: fechas distintas del conteo del motor")
        coverage = {"basis_window": "7d", "complete_declared": q["cobertura_completa_declarada"],
                    "negative_evaluable": negative, "quality_state": q["estado"],
                    "evidence": q["evidencia_cobertura"], "flags": list(q["flags"])}
        period = {"start": raw["ventanas"]["7d"]["inicio_excluido"], "end": raw["fecha_corte"],
                  "start_included": False, "calendar": copy.deepcopy(cfg),
                  "cut_local_date": day, "day_is_partial": None}
        accounts.append(_review("MAE1.B01", r["dias_distintos_low_7d"], negative,
                                enable_b01, evidence, dates, period, coverage,
                                "Falta calendario para contar fechas civiles LOW." if tz is None else None))
    return {"zones": zones, "bateria": accounts}
