"""Segmentación pura compartida de activaciones; sin semántica física u operativa."""


def segmentar_activaciones(activaciones, gap_ms):
    """Agrupa entradas ordenadas por `t` con separación consecutiva <= gap_ms.

    No cuenta sensores, ciclos ni causas. El llamador decide cómo tratar empates
    y qué clase de eventos representan las entradas. Un cambio de mes no divide.
    """
    if type(gap_ms) is not int or gap_ms <= 0:
        raise ValueError("gap_ms: entero positivo requerido")
    grupos = []
    for evento in activaciones:
        if grupos:
            delta = (evento["t"] - grupos[-1][-1]["t"]).total_seconds() * 1000
            if delta < 0:
                raise ValueError("Activaciones deben estar ordenadas por marca temporal")
        else:
            delta = None
        if not grupos or delta > gap_ms:
            grupos.append([evento])
        else:
            grupos[-1].append(evento)
    return grupos
