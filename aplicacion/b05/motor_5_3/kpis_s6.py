"""KPIs S6 descriptivos por familia; composición del analizador S4/S5 existente.

No conecta servicios, no diagnostica hardware y no modifica atención de alarmas.
Las reglas de revisión nuevas son experimentales y están desactivadas por defecto.
"""
from __future__ import annotations

import argparse
import copy
import json
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass, replace
from datetime import timedelta
from pathlib import Path

from calendario_s6 import ConfigCalendario, fecha_local, resolver_calendario
from zona_softguard import ConfigZona, analizar_zonas, fecha, iso, texto

VERSION = '5.3-kpis-s6'


@dataclass(frozen=True)
class ConfigKPIS6:
    calendario: ConfigCalendario | None = None
    habilitar_revision_bateria: bool = False
    dias_low_revision: int = 3
    habilitar_revision_bur: bool = False
    bur_dia_revision: int = 6

    def __post_init__(self):
        if self.calendario is not None and not isinstance(self.calendario, ConfigCalendario):
            raise ValueError('calendario: ConfigCalendario o null requerido')
        for name in ('habilitar_revision_bateria', 'habilitar_revision_bur'):
            if type(getattr(self, name)) is not bool:
                raise ValueError(f'{name}: booleano explícito requerido')
        for name in ('dias_low_revision', 'bur_dia_revision'):
            if type(getattr(self, name)) is not int or getattr(self, name) <= 0:
                raise ValueError(f'{name}: entero positivo requerido')


def _cobertura_cuentas(rows):
    if rows is None:
        return {}
    if not isinstance(rows, list):
        raise ValueError('coverage_accounts: lista explícita o null requerida')
    result = {}
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("Cada cobertura de cuenta debe ser un objeto")
        key = texto(row, 'source'), texto(row, 'account')
        if key in result:
            raise ValueError('Cobertura de cuenta repetida')
        if type(row.get('complete')) is not bool:
            raise ValueError('complete: booleano explícito requerido')
        first, last = fecha(texto(row, 'observed_from')), fecha(texto(row, 'observed_through'))
        if first > last:
            raise ValueError('Rango de cobertura de cuenta invertido')
        result[key] = {'from': first, 'through': last, 'complete': row['complete'],
                       'evidence': texto(row, 'evidence')}
    return result


def _ventana(seq, start, end):
    return [e for e in seq if start < e['_t'] <= end]


def _sg(seq, code):
    return [e for e in seq if e['protocol'] == 'SOFTGUARD' and e['code'] == code]


def _ref(e):
    return None if e is None else {'identity': list(e['identity']), 'code': e['code'],
                                   'recorded_at': e['recorded_at']}


def _ultima(seq):
    return iso(max(e['_t'] for e in seq)) if seq else None


def _por_dia(seq, tz):
    if tz is None:
        return None
    return dict(sorted(Counter(fecha_local(e['_t'], tz) for e in seq).items()))


def _calidad_ventana(seq, cov, start, end):
    flags = {flag for e in seq for flag in e['quality_flags']}
    outside = [list(e['identity']) for e in seq if cov and not cov['from'] <= e['_t'] <= cov['through']]
    if outside:
        flags.add('registros_fuera_cobertura_declarada')
    bases = {e['time_basis'] for e in seq}
    if 'MARCA_NO_VERIFICADA' in bases:
        flags.add('marca_temporal_no_verificada')
    if len(bases) > 1:
        flags.add('bases_temporales_mixtas')
    if any(e['family'] == 'unknown' for e in seq):
        flags.add('codigos_sin_homologar')
    complete = bool(cov and cov['complete'] and cov['from'] <= start and cov['through'] >= end and not outside)
    state = 'SIN_REGISTROS_OBSERVADOS' if not seq else 'DATOS_PARCIALES' if not complete else 'COBERTURA_DECLARADA_CON_ADVERTENCIAS' if flags else 'COBERTURA_DECLARADA'
    return {'inicio_excluido': iso(start), 'fin_incluido': iso(end),
            'registros_observados': len(seq), 'cobertura_completa_declarada': complete,
            'estado': state, 'flags': sorted(flags), 'registros_fuera_cobertura': outside,
            'evidencia_cobertura': cov['evidence'] if cov else None,
            'permite_evaluar_negativo': bool(seq and complete and not flags),
            'interpretacion_cero': 'Cero observado en el lote; no acredita ausencia física ni salud'}


def _calidad_cuenta(seq7, seq24, cov, start7, start24, end):
    q7, q24 = _calidad_ventana(seq7, cov, start7, end), _calidad_ventana(seq24, cov, start24, end)
    return {'ventana_7d': q7, 'ventana_24h': q24, 'flags': sorted(set(q7['flags']) | set(q24['flags']))}


def _revision(enabled, threshold, value, negative_evaluable, motivo_no_evaluable=None):
    result = {'habilitada': enabled, 'umbral_experimental': threshold,
              'valor_observado': value, 'cumple_umbral': None, 'aprobada': False,
              'accion_externa': False}
    if not enabled:
        result.update(estado='DESACTIVADA', motivo='Regla experimental no habilitada; los conteos se conservan')
    elif value is None:
        result.update(estado='NO_EVALUABLE', motivo=motivo_no_evaluable or 'Falta calendario o alcance identificado')
    elif value >= threshold:
        result.update(estado='REVISION_EXPLORATORIA', cumple_umbral=True,
                      motivo='Umbral alcanzado en registros observados; no es diagnóstico ni cambio de prioridad')
    elif negative_evaluable:
        result.update(estado='NO_ACTIVADA_EN_DATOS_COMPLETOS', cumple_umbral=False,
                      motivo='No se alcanzó el umbral en datos declarados completos hasta el corte; no certifica salud ni predice eventos posteriores')
    else:
        result.update(estado='NO_EVALUABLE', motivo='No alcanzar el umbral con evidencia, contexto o calidad insuficientes no demuestra ausencia de recurrencia')
    return result


def _bloqueo(estado, motivo):
    return {'estado': estado, 'valor': None, 'motivo': motivo, 'aprobado': False}


def _actividad_nsr(seq, nsrs):
    # seq sólo contiene datos conocidos al corte. Un NSR no prueba recepción.
    result = []
    tests = (e for e in seq if e['protocol'] == 'SOFTGUARD' and e['code'] == 'TST')
    signals = (e for e in seq if e['protocol'] == 'SOFTGUARD' and e['code'] not in ('TST', 'NSR'))
    tst, other = next(tests, None), next(signals, None)
    for nsr in nsrs:
        while tst is not None and tst['_t'] <= nsr['_t']:
            tst = next(tests, None)
        while other is not None and other['_t'] <= nsr['_t']:
            other = next(signals, None)
        result.append({'identity_nsr': list(nsr['identity']), 'recorded_at_nsr': nsr['recorded_at'],
                       'tst_posterior_observado': _ref(tst), 'otra_senal_posterior_observada': _ref(other),
                       'estado': 'ACTIVIDAD_POSTERIOR_OBSERVADA' if tst or other else 'NO_LOCALIZADA_EN_HISTORIA_AL_CORTE',
                       'restauracion_confirmada': None,
                       'limite': 'Posterioridad de marcas, no restauración de red/vía ni secuencia física confirmada'})
    return result


def _totales(cuentas, start_code, restore_code):
    result = {}
    for code in (start_code, restore_code):
        for win in ('24h', '7d'):
            field = f'reportes_{code}_{win}'
            result[field] = sum(r[field] for r in cuentas)
            result[f'cuentas_con_{code}_{win}'] = sum(r[field] > 0 for r in cuentas)
    result['unidad_cuenta'] = 'Clave source+account; no dispositivo individual'
    return result


def analizar_kpis_s6(events, as_of, config=None, coverage_accounts=None,
                      coverage_zones=None, zone_config=None):
    if not isinstance(events, list):
        raise ValueError('events: lista de eventos normalizados requerida')
    cfg = ConfigKPIS6() if config is None else config
    if not isinstance(cfg, ConfigKPIS6):
        raise ValueError('config: ConfigKPIS6 requerido')
    zcfg = ConfigZona() if zone_config is None else zone_config
    if not isinstance(zcfg, ConfigZona):
        raise ValueError('zone_config: ConfigZona requerido')
    end = fecha(as_of)
    start7, start24 = end - timedelta(days=7), end - timedelta(hours=24)
    tz = resolver_calendario(cfg.calendario)
    # Las máquinas S4/S5 permanecen intactas. Sólo se selecciona su ventana.
    zones7 = analizar_zonas(events, as_of, replace(zcfg, dias=7), coverage_zones)
    zones24 = analizar_zonas(events, as_of, replace(zcfg, dias=1), coverage_zones)
    observed = [{**e, '_t': fecha(e['recorded_at'])} for e in zones7['timeline'] if not e['futuro_al_corte']]
    account_cov = _cobertura_cuentas(coverage_accounts)
    by_account, by_zone = defaultdict(list), defaultdict(list)
    for e in observed:
        account = e['source'], e['account']
        by_account[account].append(e)
        by_zone[(*account, e['zone'])].append(e)
    account_keys = sorted(set(by_account) | set(account_cov))
    batteries, acs, supervision = [], [], []
    day_at_cut = fecha_local(end, tz)
    for key in account_keys:
        seq = by_account[key]
        seq7, seq24 = _ventana(seq, start7, end), _ventana(seq, start24, end)
        quality = _calidad_cuenta(seq7, seq24, account_cov.get(key), start7, start24, end)
        low, btr, pow_, pwr = (_sg(seq7, c) for c in ('LOW', 'BTR', 'POW', 'PWR'))
        low_days, pow_days = _por_dia(low, tz), _por_dia(pow_, tz)
        base = {'source': key[0], 'account': key[1], 'unidad': 'CUENTA_OBSERVADA', 'calidad': quality,
                'estado_indicador': 'DESCRIPTIVO', 'accion_externa': False}
        battery = {**copy.deepcopy(base), 'reportes_low_7d': len(low), 'reportes_btr_7d': len(btr),
                   'reportes_low_24h': len(_sg(seq24, 'LOW')), 'reportes_btr_24h': len(_sg(seq24, 'BTR')),
                   'dias_distintos_low_7d': len(low_days) if low_days is not None else None,
                   'fechas_locales_low_7d': list(low_days) if low_days is not None else None,
                   'low_por_fecha_local_7d': low_days, 'ultima_marca_low_7d': _ultima(low),
                   'ultima_marca_btr_7d': _ultima(btr),
                   'revision_experimental': _revision(cfg.habilitar_revision_bateria, cfg.dias_low_revision,
                       len(low_days) if low_days is not None else None, quality['ventana_7d']['permite_evaluar_negativo']),
                   'persistencia': _bloqueo('NO_EVALUABLE', 'Faltan identidad de batería/equipo e historia/estado inicial suficientes; LOW/BTR son reportes de cuenta'),
                   'evidencias_low': [_ref(e) for e in low], 'evidencias_btr': [_ref(e) for e in btr]}
        batteries.append(battery)
        acs.append({**copy.deepcopy(base), 'reportes_pow_7d': len(pow_), 'reportes_pwr_7d': len(pwr),
                    'reportes_pow_24h': len(_sg(seq24, 'POW')), 'reportes_pwr_24h': len(_sg(seq24, 'PWR')),
                    'dias_distintos_pow_7d': len(pow_days) if pow_days is not None else None,
                    'fechas_locales_pow_7d': list(pow_days) if pow_days is not None else None,
                    'pow_por_fecha_local_7d': pow_days, 'ultima_marca_pow_7d': _ultima(pow_),
                    'ultima_marca_pwr_7d': _ultima(pwr), 'evidencias_pow': [_ref(e) for e in pow_],
                    'evidencias_pwr': [_ref(e) for e in pwr],
                    'duracion_fisica_corte': _bloqueo('NO_CALCULABLE', 'Las marcas y los conteos no acreditan duración física ni parejas de equipo'),
                    'porcentaje_restaurado': _bloqueo('NO_CALCULABLE', 'Los totales POW/PWR no constituyen un denominador de incidentes emparejados')})
        tst, nsr = _sg(seq7, 'TST'), _sg(seq7, 'NSR')
        nsr_days = _por_dia(nsr, tz)
        activity = _actividad_nsr(seq, nsr)
        supervision.append({**copy.deepcopy(base), 'reportes_tst_7d': len(tst), 'reportes_nsr_7d': len(nsr),
            'reportes_tst_24h': len(_sg(seq24, 'TST')), 'reportes_nsr_24h': len(_sg(seq24, 'NSR')),
            'dias_distintos_nsr_7d': len(nsr_days) if nsr_days is not None else None,
            'fechas_locales_nsr_7d': list(nsr_days) if nsr_days is not None else None,
            'ultima_marca_tst_7d': _ultima(tst), 'ultima_marca_nsr_7d': _ultima(nsr),
            'actividad_posterior_nsr': activity,
            'nsr_con_tst_posterior_observado': sum(a['tst_posterior_observado'] is not None for a in activity),
            'nsr_con_otra_senal_posterior_observada': sum(a['otra_senal_posterior_observada'] is not None for a in activity),
            'cumplimiento_test': _bloqueo('NO_CALCULABLE', 'Falta programación/frecuencia/vigencia y alcance de TEST esperado por cuenta/vía'),
            'estado_red': _bloqueo('NO_EVALUABLE', 'TST, NSR o actividad posterior no prueban estado físico de red o canal')})
    row24 = {(r['source'], r['account'], r['zone']): r for r in zones24['estados_zona']}
    zone_rows = []
    for row in zones7['estados_zona']:
        key = row['source'], row['account'], row['zone']
        seq = by_zone[key]
        burs = _sg(_ventana(seq, start7, end), 'BUR')
        per_day = _por_dia(burs, tz) if key[2] is not None else None
        daily_count = per_day.get(day_at_cut, 0) if per_day is not None else None
        r24 = row24.get(key)
        q7 = {'cobertura_completa_declarada': row['cobertura_completa_ventana'], 'estado': row['calidad_datos'],
              'registros_bur_observados': row['activaciones_bur'], 'flags': list(row['quality_flags'])}
        q24 = {'cobertura_completa_declarada': r24['cobertura_completa_ventana'] if r24 else False,
               'estado': r24['calidad_datos'] if r24 else 'SIN_DATOS',
               'registros_bur_observados': r24['activaciones_bur'] if r24 else 0,
               'flags': list(r24['quality_flags']) if r24 else []}
        can_negative = bool(key[2] is not None and row['cobertura_completa_ventana'] and row['calidad_datos'] == 'SUFICIENTE_PARA_REGLAS')
        zone_rows.append({'source': key[0], 'account': key[1], 'zone': key[2],
            'unidad': 'CUENTA_ZONA' if key[2] is not None else 'REGISTROS_SIN_ZONA_IDENTIFICADA',
            'bur_7d': row['activaciones_bur'], 'bur_24h': r24['activaciones_bur'] if r24 else 0,
            'bur_dia_local_actual': daily_count, 'fecha_local_corte': day_at_cut,
            'alcance_frecuencia_diaria': 'DIA_LOCAL_DEL_CORTE_HASTA_CORTE', 'dia_civil_completo': False,
            'bur_por_fecha_local_7d': per_day, 'dias_locales_con_bur_7d': len(per_day) if per_day is not None else None,
            'max_bur_por_dia_local_7d': max(per_day.values(), default=0) if per_day is not None else None,
            'revision_experimental': _revision(cfg.habilitar_revision_bur, cfg.bur_dia_revision,
                daily_count, can_negative, 'Falta calendario o zona identificada para evaluar frecuencia diaria'),
            'calidad': {'ventana_7d': q7, 'ventana_24h': q24,
                        'flags': sorted(set(q7['flags']) | set(q24['flags']))},
            'salud_s45': copy.deepcopy(row), 'accion_externa': False})
    red_totals = _totales(supervision, 'tst', 'nsr')
    red_totals.update(nsr_con_tst_posterior_observado=sum(r['nsr_con_tst_posterior_observado'] for r in supervision),
        nsr_con_otra_senal_posterior_observada=sum(r['nsr_con_otra_senal_posterior_observada'] for r in supervision),
        cuentas_nsr_con_tst_posterior_observado=sum(r['nsr_con_tst_posterior_observado'] > 0 for r in supervision),
        cuentas_nsr_con_otra_senal_posterior_observada=sum(r['nsr_con_otra_senal_posterior_observada'] > 0 for r in supervision),
        clases_posteriores_solapables=True)
    return {'version': VERSION, 'modo': 'OBSERVACION_LOCAL_SIN_ACCIONES', 'fecha_corte': iso(end),
        'calendario': {'configuracion': asdict(cfg.calendario) if cfg.calendario else None,
                       'estado': 'DECLARADO_EXPLICITAMENTE' if tz is not None else 'NO_CONFIGURADO',
                       'fecha_local_corte': day_at_cut},
        'ventanas': {'24h': {'inicio_excluido': iso(start24), 'fin_incluido': iso(end)},
                     '7d': {'inicio_excluido': iso(start7), 'fin_incluido': iso(end)}},
        'configuracion_experimental': asdict(cfg), 'alternativa': 'B_FAMILIAS_SEPARADAS',
        'familias': {'bateria': {'unidad': 'CUENTA', 'cuentas': batteries, 'totales': _totales(batteries, 'low', 'btr')},
                    'ac': {'unidad': 'CUENTA', 'cuentas': acs, 'totales': _totales(acs, 'pow', 'pwr')},
                    'supervision': {'unidad': 'CUENTA', 'cuentas': supervision, 'totales': red_totals},
                    'zonas': {'unidad': 'CUENTA_ZONA', 'zonas': zone_rows,
                              'analisis_s45_7d': zones7, 'analisis_s45_24h': zones24}},
        'bloqueados': {
            'falsas_confirmadas': _bloqueo('NO_CALCULABLE', 'Faltan rúbrica, episodios elegibles, relación atención-evento y evidencia humana verificable'),
            'proporcion_administrativa': _bloqueo('PENDIENTE_CONTRATO', 'No hay fuente normalizada completa de resolución/catálogo y correspondencia UI-SQL validada'),
            'cobertura_comentarios': _bloqueo('PENDIENTE_CONTRATO', 'Campos completos, privacidad y relación con evento/atención no verificados'),
            'indice_global': _bloqueo('NO_DEFINIDO', 'Alternativa B mantiene familias separadas; no existe regla de agregación aprobada')},
        'accion_externa': False, 'reglas_aprobadas': False,
        'limites': ['Sólo reportes observados, no diagnósticos físicos ni falsas alarmas confirmadas',
                    'Ventana móvil de siete días puede intersectar ocho fechas civiles parciales',
                    'BUR_24h y BUR del día civil local son métricas diferentes',
                    'Recalcular lote completo cuando se incorporen señales tardías',
                    'Ningún indicador suprime, oculta o retrasa alarmas ni genera servicios']}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--events', required=True, type=Path)
    p.add_argument('--as-of', required=True)
    p.add_argument('--config', type=Path)
    p.add_argument('--coverage-accounts', type=Path)
    p.add_argument('--coverage-zones', type=Path)
    p.add_argument('--output', required=True, type=Path)
    args = p.parse_args()
    try:
        raw_cfg = json.loads(args.config.read_text(encoding='utf-8')) if args.config else {}
        if not isinstance(raw_cfg, dict):
            raise ValueError('El archivo de configuración debe contener un objeto')
        if raw_cfg.get('calendario') is not None:
            raw_cfg['calendario'] = ConfigCalendario(**raw_cfg['calendario'])
        result = analizar_kpis_s6(json.loads(args.events.read_text(encoding='utf-8')), args.as_of,
            ConfigKPIS6(**raw_cfg),
            json.loads(args.coverage_accounts.read_text(encoding='utf-8')) if args.coverage_accounts else None,
            json.loads(args.coverage_zones.read_text(encoding='utf-8')) if args.coverage_zones else None)
    except (ValueError, TypeError, KeyError) as ex:
        p.error(str(ex))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False)+'\n', encoding='utf-8')
    print(f'KPIs descriptivos guardados: {args.output}')


if __name__ == '__main__':
    main()
