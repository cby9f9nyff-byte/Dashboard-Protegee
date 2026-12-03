using System.Globalization;
using System.Text.RegularExpressions;

namespace Protege.ApiSql;

public sealed class ExtractionException(string code) : Exception(code)
{
    public string Code { get; } = code;
}

public sealed record RawEvent(string partition, string rec_iid, string rec_iidcuenta,
    string? rec_czona, string rec_calarma, string? rec_tfechahora, string? rec_tFechaRecepcion);
public sealed record ExtractionWindow(string from_sql, string until_sql,
    bool start_included = true, bool end_included = false);
public sealed record SqlClock(string kind, int normalization_offset_minutes,
    string evidence, string time_basis = "MARCA_NO_VERIFICADA");
public sealed record PageInfo(int size, bool has_more, string? next_cursor);
public sealed record RawPage(string contract_id, string contract_version, string source,
    bool synthetic, string extraction_id, string partition_policy, string time_field, SqlClock sql_clock,
    ExtractionWindow window, IReadOnlyList<string> partitions, IReadOnlyList<RawEvent> rows,
    PageInfo page, bool extraction_complete, bool analytical_coverage_complete,
    string consistency, string late_events_policy)
{
    [System.Text.Json.Serialization.JsonIgnore]
    public string? SourcePlanFingerprint { get; init; }
}
public sealed record Position(DateTime Stamp, string Partition, long EventId);
public sealed record ReadRequest(DateTime From, DateTime Until, int PageSize,
    string ExtractionId, IReadOnlyList<string> Partitions, Position? After, SourcePlan? Plan = null);

public static partial class Values
{
    [GeneratedRegex(@"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$", RegexOptions.CultureInvariant)]
    private static partial Regex TimestampPattern();
    [GeneratedRegex(@"^p_recepcion\d{6}$", RegexOptions.CultureInvariant)]
    private static partial Regex PartitionPattern();

    public static DateTime ParseStamp(string text)
    {
        if (!TimestampPattern().IsMatch(text) || !DateTime.TryParseExact(text,
                ["yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm:ss.FFFFFF"],
                CultureInfo.InvariantCulture, DateTimeStyles.None, out var value))
            throw new ExtractionException("INVALID_SQL_TIMESTAMP");
        return DateTime.SpecifyKind(value, DateTimeKind.Unspecified);
    }

    public static string Stamp(DateTime value)
    {
        if (value.Ticks % 10 != 0)
            throw new ExtractionException("UNSUPPORTED_SUBMICROSECOND_PRECISION");
        return value.ToString("yyyy-MM-dd'T'HH:mm:ss.ffffff", CultureInfo.InvariantCulture);
    }

    public static bool IsPartition(string text) => PartitionPattern().IsMatch(text) &&
        DateTime.TryParseExact(text[11..], "yyyyMM", CultureInfo.InvariantCulture, DateTimeStyles.None, out _);

    public static Position Key(RawEvent row, string timeField = "rec_tfechahora")
    {
        if (!SourcePlanner.IsSource(row.partition) || !long.TryParse(row.rec_iid, NumberStyles.None,
            CultureInfo.InvariantCulture, out var id) || id < 0 ||
            !long.TryParse(row.rec_iidcuenta, NumberStyles.None, CultureInfo.InvariantCulture, out var account) || account < 0 ||
            string.IsNullOrWhiteSpace(row.rec_calarma) || row.rec_calarma.Length > 128 ||
            row.rec_czona is { Length: > 128 })
            throw new ExtractionException("INVALID_SOURCE_ROW");
        if (row.rec_tfechahora is not null) ParseStamp(row.rec_tfechahora);
        if (row.rec_tFechaRecepcion is not null) ParseStamp(row.rec_tFechaRecepcion);
        var selected = timeField == "rec_tfechahora" ? row.rec_tfechahora : row.rec_tFechaRecepcion;
        if (selected is null) throw new ExtractionException("MISSING_SELECTED_TIMESTAMP");
        return new Position(ParseStamp(selected), row.partition, id);
    }

    public static int Compare(Position left, Position right)
    {
        var comparison = left.Stamp.CompareTo(right.Stamp);
        if (comparison != 0) return comparison;
        comparison = StringComparer.Ordinal.Compare(left.Partition, right.Partition);
        return comparison != 0 ? comparison : left.EventId.CompareTo(right.EventId);
    }
}
