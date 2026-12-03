"""Calendario civil explícito para agregaciones S6 de instantes ya normalizados.

No determina la zona de una marca SQL ni usa la configuración horaria del host.
La ausencia de calendario conserva los indicadores locales como no evaluables.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone, tzinfo
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


def _texto(value, campo):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{campo}: texto no vacío requerido")
    return value.strip()


@dataclass(frozen=True)
class ConfigCalendario:
    zona_iana: str | None = None
    offset_minutos: int | None = None
    evidencia: str | None = None

    def __post_init__(self):
        tiene_zona = self.zona_iana is not None
        tiene_offset = self.offset_minutos is not None
        if tiene_zona and tiene_offset:
            raise ValueError("Configurar zona_iana u offset_minutos, nunca ambos")
        if tiene_zona:
            object.__setattr__(self, "zona_iana", _texto(self.zona_iana, "zona_iana"))
        if tiene_offset and (
                type(self.offset_minutos) is not int
                or not -840 <= self.offset_minutos <= 840):
            raise ValueError("offset_minutos: entero explícito entre -840 y 840 requerido")
        if tiene_zona or tiene_offset:
            object.__setattr__(self, "evidencia", _texto(self.evidencia, "evidencia del calendario"))
        elif self.evidencia is not None:
            object.__setattr__(self, "evidencia", _texto(self.evidencia, "evidencia"))


def resolver_calendario(config: ConfigCalendario | None = None) -> tzinfo | None:
    """Resuelve sólo el calendario declarado; no aplica sustituciones automáticas.

    El offset fijo es una alternativa explícita. Si IANA no está disponible,
    se informa el error; nunca se cambia silenciosamente a UTC o al host.
    """
    if config is None:
        return None
    if not isinstance(config, ConfigCalendario):
        raise ValueError("config requiere ConfigCalendario o None")
    if config.zona_iana is not None:
        try:
            return ZoneInfo(config.zona_iana)
        except (ZoneInfoNotFoundError, ValueError) as error:
            raise ValueError(
                f"Calendario IANA no disponible o inválido: {config.zona_iana}; "
                "no se aplica fallback automático"
            ) from error
    if config.offset_minutos is not None:
        return timezone(timedelta(minutes=config.offset_minutos))
    return None


def fecha_local(instante: datetime, calendario: tzinfo | None) -> str | None:
    """Devuelve la fecha civil del instante, o None si no se configuró calendario.

    El instante debe tener zona explícita incluso si el calendario falta: aceptar
    una fecha ingenua aquí ocultaría un problema del contrato temporal anterior.
    """
    if not isinstance(instante, datetime) or instante.tzinfo is None or instante.utcoffset() is None:
        raise ValueError("instante: datetime con zona horaria explícita requerido")
    if calendario is None:
        return None
    if not isinstance(calendario, tzinfo):
        raise ValueError("calendario requiere tzinfo explícito o None")
    return instante.astimezone(calendario).date().isoformat()
