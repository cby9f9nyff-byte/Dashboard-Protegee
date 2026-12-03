"""Evaluación opcional MAE1 de un resultado P1 producido por el motor 5.3."""

from collections import defaultdict
from datetime import timedelta

from calendario_s6 import ConfigCalendario, fecha_local, resolver_calendario
from historicos_p1 import instant, ref
from zona_softguard import _coverage, iso

VERSION = "0.1.0-experimental"
LAYER_ID = "PROTEGE.MAE1.OPCIONALES"
Z02, Z03, AC02, RED02 = ("MAE1." + code for code in ("Z02", "Z03", "AC02", "RED02"))
PARAMETERS = {
    Z02: {"code": "BUR", "minutes": 60, "yellow_min": 2, "red_min": 3},
    Z03: {"code": "BUR", "yellow_min": 2, "red_min": 3},
    AC02: {"code": "POW", "yellow_min_7d": 1, "red_min_24h": 2, "red_min_7d": 3},
    RED02: {"code": "NSR", "yellow_min_7d": 1, "red_min_24h": 2, "red_min_7d": 3},
}
ACCOUNT_RULES = {"ac": AC02, "supervision": RED02}
PRIORITY_ORDER = ("ROJO", "AMARILLO", "NO_EVALUABLE", "VERDE")


def zone_key(scope):
    return scope["source"], scope["account"], scope["zone"]


def account_key(scope):
    return scope["source"], scope["account"]


def hour_peak(reports, start, duration):
    """reports contiene (marca, evento) en el orden estable del motor."""
    left = best_left = best_right = 0
    for right, (mark, _) in enumerate(reports):
        while reports[left][0] <= mark - duration:
            left += 1
        size = right + 1 - left
        if mark > start and size > best_right - best_left:
            best_left, best_right = left, right + 1
    if not best_right:
        return [], None
    end = reports[best_right - 1][0]
    return [event for _, event in reports[best_left:best_right]], {
        "start_excluded": iso(end - duration), "end_included": iso(end),
    }


def _calendar_dates(reports, tz):
    if tz is None:
        return None
    return sorted({fecha_local(instant(event["recorded_at"]), tz) for event in reports})


def _declaration(cov):
    if cov is None:
        return None
    return {
        "observed_from": iso(cov["from"]),
        "observed_through": iso(cov["through"]),
        "complete": cov["complete"],
        "evidence": cov["evidence"],
    }


def _zone_quality(row, period, cov=None, context=()):
    health = row["salud_s45"]
    complete = health["cobertura_completa_ventana"]
    flags = set(health["quality_flags"])
    negative = health["calidad_datos"] == "SUFICIENTE_PARA_REGLAS"
    if period["basis_window"] == "7d+60m":
        start = instant(period["required_from"])
        end = instant(period["required_through"])
        outside = bool(cov and any(not cov["from"] <= mark <= cov["through"] for mark, _ in context))
        complete = bool(complete and cov and cov["complete"] and cov["from"] <= start
                        and cov["through"] >= end and not outside)
        flags.update(flag for _, event in context for flag in event["quality_flags"])
        bases = {event["time_basis"] for _, event in context}
        if "MARCA_NO_VERIFICADA" in bases:
            flags.add("marca_temporal_no_verificada")
        if len(bases) > 1:
            flags.add("bases_temporales_mixtas")
        if any(event["family"] == "unknown" for _, event in context):
            flags.add("codigos_sin_homologar")
        if outside:
            flags.add("registros_fuera_cobertura_declarada")
    negative = bool(complete and negative and not flags and row["scope"]["zone"] is not None)
    return {
        **period, "complete_declared": complete, "negative_evaluable": negative,
        "quality_state": "SUFICIENTE_PARA_REGLAS" if negative else "INSUFICIENTE",
        "evidence": health["cobertura_evidencia"], "flags": sorted(flags),
    }


def _review(rule, enabled, value, description, evidence, dates, period, quality, *,
            red, yellow, counts=None, winning_window=None, structural_reason=None):
    negative = quality["negative_evaluable"] and structural_reason is None
    quality = {**quality, "negative_evaluable": negative}
    if structural_reason:
        quality["quality_state"] = "INSUFICIENTE"
    warnings = list(quality["flags"])
    if quality["basis_window"] == "7d+60m" and not quality["complete_declared"]:
        warnings.append("Contexto horario incompleto o sin acreditar desde el inicio requerido.")
    if not negative:
        warnings.append("Evidencia insuficiente para descartar otros patrones. Un positivo indica el mínimo observado.")
    if not enabled:
        state, reason = "DESACTIVADA", "Regla no habilitada. Conteos y evidencia conservados."
    elif structural_reason:
        state, reason = "NO_EVALUABLE", structural_reason
    elif red:
        state, reason = "ROJO", f"Revisión prioritaria · {description}."
    elif yellow:
        state, reason = "AMARILLO", f"Revisión preventiva · {description}."
    elif negative:
        state, reason = "VERDE", f"Sin criterio de revisión activado · {description}."
    else:
        state, reason = "NO_EVALUABLE", f"{description}. Evidencia insuficiente para un negativo."
    return {
        "rule_id": rule,
        "execution": "IMPLEMENTADA" if enabled else "DESACTIVADA",
        "state": state,
        "observed_value": value,
        "negative_evaluable": negative,
        "reasons": [reason],
        "evidence_refs": [ref(event) for event in evidence],
        "rule_version": VERSION,
        "window": "60m/7d" if rule == Z02 else "7d",
        "period": period,
        "evidence_dates": dates,
        "coverage": quality,
        "assessment_complete": negative,
        "warnings": warnings,
        "counts": counts,
        "winning_window": winning_window,
    }


def _zone_priority(reviews):
    active = [review for review in reviews if review["execution"] == "IMPLEMENTADA"]
    state = next((state for state in PRIORITY_ORDER if any(r["state"] == state for r in active)),
                 "DESACTIVADA")
    return {
        "state": state,
        "assessment_complete": bool(active) and all(r["assessment_complete"] for r in active),
        "governing_rules": [r["rule_id"] for r in active if r["state"] == state],
    }


def _zone_result(row, reports, cov, start, cut, tz, period, flags):
    scope = row["scope"]
    duration = timedelta(minutes=PARAMETERS[Z02]["minutes"])
    context = [(mark, e) for mark, e in reports if start - duration < mark <= cut]
    identified = scope["zone"] is not None
    burs = [(mark, e) for mark, e in context if e["protocol"] == "SOFTGUARD" and e["code"] == "BUR"]
    peak, witness = hour_peak(burs, start, duration) if identified else ([], None)
    weekly = [e for mark, e in burs if identified and mark > start]
    dates = _calendar_dates(weekly, tz) if identified else None
    structural = None if identified else "Zona sin identificar. Reportes conservados en su ámbito de origen y cuenta."
    extended_quality = _zone_quality(row, {
        "basis_window": "7d+60m", "required_from": iso(start - duration), "required_through": iso(cut),
    }, cov, context)
    weekly_quality = _zone_quality(row, {
        "basis_window": "7d", "required_from": iso(start), "required_through": iso(cut),
    })
    maximum = len(peak)
    date_count = len(dates) if dates is not None else None
    rule_02 = _review(Z02, flags[Z02], maximum if identified else None,
                      f"máximo de {maximum} BUR en 60 minutos con final dentro de 7d",
                      peak, _calendar_dates(peak, tz) if identified else None, period, extended_quality,
                      red=maximum >= PARAMETERS[Z02]["red_min"],
                      yellow=maximum >= PARAMETERS[Z02]["yellow_min"],
                      winning_window=witness, structural_reason=structural)
    rule_03 = _review(Z03, flags[Z03], date_count, f"{date_count} fechas civiles con BUR en 7d",
                      weekly, dates, period, weekly_quality,
                      red=date_count is not None and date_count >= PARAMETERS[Z03]["red_min"],
                      yellow=date_count is not None and date_count >= PARAMETERS[Z03]["yellow_min"],
                      structural_reason=structural or ("Falta calendario civil explícito." if tz is None else None))
    return {
        "source_row_index": row["source_row_index"],
        "scope": scope.copy(),
        "coverage_declaration": _declaration(cov),
        "reviews": {Z02: rule_02, Z03: rule_03},
        "priority": _zone_priority([row["historical_review"], rule_02, rule_03]),
    }


def _account_result(row, reports, start, cut, tz, period, flags):
    rule = ACCOUNT_RULES[row["family"]]
    params = PARAMETERS[rule]
    code = params["code"]
    reports = [e for mark, e in reports if start < mark <= cut and e["protocol"] == "SOFTGUARD" and e["code"] == code]
    count24 = row["metrics"][f"reportes_{code.lower()}_24h"]["value"]
    count7 = row["metrics"][f"reportes_{code.lower()}_7d"]["value"]
    if len(reports) != count7:
        raise ValueError(f"{rule}: conteo semanal distinto del motor")
    base_quality = row["quality"]["ventana_7d"]
    quality = {
        "basis_window": "7d", "required_from": iso(start), "required_through": iso(cut),
        "complete_declared": base_quality["cobertura_completa_declarada"],
        "negative_evaluable": base_quality["permite_evaluar_negativo"],
        "quality_state": base_quality["estado"],
        "evidence": base_quality["evidencia_cobertura"],
        "flags": list(base_quality["flags"]),
    }
    review = _review(rule, flags[rule], count7, f"{count24} {code} en 24h y {count7} en 7d",
                     reports, _calendar_dates(reports, tz), period, quality,
                     red=count24 >= params["red_min_24h"] or count7 >= params["red_min_7d"],
                     yellow=count7 >= params["yellow_min_7d"],
                     counts={"reports_24h": count24, "reports_7d": count7})
    return {"family": row["family"], "source_row_index": row["source_row_index"],
            "scope": row["scope"].copy(), "review": review}


def calculate(base, coverage_zones, enabled):
    """Proyecta prioridades desde P1 y declaraciones ya validadas por 5.3."""
    if base.get("contract_version") != "0.2.0" or base.get("synthetic") is not True:
        raise ValueError("Se requiere un resultado sintético P1")
    if set(enabled) != set(PARAMETERS) or any(type(value) is not bool for value in enabled.values()):
        raise ValueError("Habilitación explícita booleana de las cuatro reglas opcionales requerida")
    raw = base["engine_payload"]
    cut = instant(raw["fecha_corte"])
    start = instant(raw["ventanas"]["7d"]["inicio_excluido"])
    cfg = raw["calendario"]["configuracion"]
    tz = resolver_calendario(ConfigCalendario(**cfg)) if cfg is not None else None
    period = {
        "start": iso(start), "end": iso(cut), "start_included": False,
        "calendar": cfg, "cut_local_date": raw["calendario"]["fecha_local_corte"],
        "day_is_partial": None,
    }
    # La cobertura utiliza exactamente la normalización zonal del motor preservado.
    declared = _coverage(coverage_zones)
    by_zone, by_account = defaultdict(list), defaultdict(list)
    for event in raw["familias"]["zonas"]["analisis_s45_7d"]["timeline"]:
        item = instant(event["recorded_at"]), event
        by_zone[zone_key(event)].append(item)
        by_account[account_key(event)].append(item)
    zones = []
    for row in base["zones"]:
        key = zone_key(row["scope"])
        zones.append(_zone_result(row, by_zone[key], declared.get(key), start, cut, tz, period, enabled))
    accounts = [
        _account_result(row, by_account[account_key(row["scope"])], start, cut, tz, period, enabled)
        for row in base["accounts"] if row["family"] in ACCOUNT_RULES
    ]
    return {"zones": zones, "accounts": accounts}
