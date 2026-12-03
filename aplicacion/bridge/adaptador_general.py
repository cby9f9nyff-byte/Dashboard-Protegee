"""Extensión de transporte para p_recepcion; no modifica el adaptador B0.5.

La validación RAW anterior limita identidad, códigos y fechas. Se reutiliza el
parser temporal original y se conserva el nombre real de tabla como partición.
No reconcilia copias, no inventa meses ni calcula reglas analíticas.
"""
from datetime import timedelta, timezone


def normalize_general(rows, *, source, field, offset, synthetic):
    from adaptador_sql import _fecha_sql
    result = []
    for row in rows:
        if row['partition'] != 'p_recepcion':
            raise ValueError('El adaptador general no recibe otras tablas')
        zone = row['rec_czona'].strip() if row['rec_czona'] is not None else None
        zone = zone or None
        flags = ['zona_ausente'] if zone is None else []
        flags.append('cuenta_catalogo_no_suministrado')
        if zone is not None:
            flags.append('zona_catalogo_no_suministrado')
        if not synthetic:
            flags.append('marca_temporal_no_verificada')
        result.append({'source': source, 'partition': 'p_recepcion', 'event_id': row['rec_iid'],
                       'account': row['rec_iidcuenta'], 'zone': zone, 'device': None,
                       'protocol': 'SOFTGUARD', 'code': row['rec_calarma'].strip(),
                       'recorded_at': _fecha_sql(row[field]).replace(tzinfo=timezone(timedelta(minutes=offset))).astimezone(timezone.utc).isoformat(),
                       'time_basis': 'SINTETICO' if synthetic else 'MARCA_NO_VERIFICADA',
                       'quality_flags': flags})
    return result
