using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Protege.ApiSql;

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record TableEvidence(string name, string time_type, byte time_scale);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record OwnershipWindow(string from_sql, string until_sql, TableEvidence[] tables,
    bool independent_partitions, string evidence);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record SourcePlanDocument(string plan_id, string status, string source, string time_field,
    string verified_at_utc, string valid_until_utc, string verified_by, string evidence, OwnershipWindow[] windows);

public sealed record SourceSlice(string Table, DateTime From, DateTime Until, string TimeType, byte TimeScale);
public sealed record SourcePlan(IReadOnlyList<SourceSlice> Slices, string Fingerprint, string Policy,
    bool EvidenceBound)
{
    public IReadOnlyList<string> Partitions => Slices.Select(s => s.Table).Distinct().Order(StringComparer.Ordinal).ToArray();

    // Compatibility for the original in-memory tests and Development fixtures only.
    public static SourcePlan ControlledLegacy(IReadOnlyList<string> partitions, DateTime from, DateTime until) =>
        new(partitions.Select(p => new SourceSlice(p, from, until, "datetime2", 6)).ToArray(),
            "CONTROLLED_LEGACY", "MONTHLY_ONLY", false);

    public bool Contains(RawEvent row, string field)
    {
        var stamp = Values.Key(row, field).Stamp;
        return Slices.Any(s => s.Table == row.partition && stamp >= s.From && stamp < s.Until);
    }
}

internal static class EvidenceJson
{
    public static JsonDocument Parse(byte[] bytes)
    {
        // Windows PowerShell 5.1 writes a UTF-8 BOM. Keep original bytes for evidence hashes.
        ReadOnlyMemory<byte> data = bytes;
        if (data.Span.StartsWith(Encoding.UTF8.Preamble))
            data = data[Encoding.UTF8.Preamble.Length..];
        return JsonDocument.Parse(data);
    }
}

public static class SourcePlanner
{
    public static bool IsSource(string? name) => name is not null && (name == "p_recepcion" || Values.IsPartition(name));

    public static SourcePlan Load(ExtractionSettings settings, DateTime from, DateTime until)
    {
        if (string.IsNullOrWhiteSpace(settings.SourcePlanPath))
            throw new ExtractionException("SOURCE_SELECTION_UNVERIFIED");
        var file = new FileInfo(settings.SourcePlanPath);
        if (!file.Exists || file.Length > 1024 * 1024)
            throw new ExtractionException("SOURCE_PLAN_UNAVAILABLE");
        var bytes = File.ReadAllBytes(file.FullName);
        if (bytes.Length > 1024 * 1024) throw new ExtractionException("SOURCE_PLAN_UNAVAILABLE");
        try
        {
            using var json = EvidenceJson.Parse(bytes);
            RejectDuplicateKeys(json.RootElement);
            var doc = json.Deserialize<SourcePlanDocument>() ?? throw new JsonException();
            return Select(doc, settings, from, until, Convert.ToHexString(SHA256.HashData(bytes)));
        }
        catch (JsonException) { throw new ExtractionException("INVALID_SOURCE_PLAN"); }
        catch (ExtractionException error) when (error.Code == "INVALID_SQL_TIMESTAMP")
        { throw new ExtractionException("INVALID_SOURCE_PLAN"); }
    }

    private static void RejectDuplicateKeys(JsonElement value)
    {
        if (value.ValueKind == JsonValueKind.Object)
        {
            var keys = new HashSet<string>(StringComparer.Ordinal);
            foreach (var p in value.EnumerateObject())
            {
                if (!keys.Add(p.Name)) throw new JsonException();
                RejectDuplicateKeys(p.Value);
            }
        }
        else if (value.ValueKind == JsonValueKind.Array)
            foreach (var item in value.EnumerateArray()) RejectDuplicateKeys(item);
    }

    private static bool Text(string? value) => !string.IsNullOrWhiteSpace(value) && value.Length <= 4096;

    public static SourcePlan Select(SourcePlanDocument doc, ExtractionSettings settings, DateTime from,
        DateTime until, string documentHash)
    {
        if (doc.status != "AUTHORIZED_EVIDENCE" && !(settings.Synthetic && doc.status == "SYNTHETIC_TEST_ONLY"))
            throw new ExtractionException("SOURCE_SELECTION_UNVERIFIED");
        if (!Text(doc.plan_id) || !Text(doc.evidence) || !Text(doc.verified_by) ||
            doc.source != settings.Source || doc.time_field != settings.TimeField || doc.windows is null ||
            doc.windows.Length is < 1 or > 1000 || until <= from)
            throw new ExtractionException("INVALID_SOURCE_PLAN");
        if (!DateTimeOffset.TryParse(doc.verified_at_utc, out var verified) ||
            !DateTimeOffset.TryParse(doc.valid_until_utc, out var expires) ||
            !doc.verified_at_utc.EndsWith('Z') || !doc.valid_until_utc.EndsWith('Z') ||
            verified > DateTimeOffset.UtcNow || expires <= verified || expires <= DateTimeOffset.UtcNow)
            throw new ExtractionException("SOURCE_PLAN_EXPIRED_OR_UNDATED");

        var all = new List<(DateTime From, DateTime Until, OwnershipWindow Window)>();
        DateTime? previous = null;
        var types = new Dictionary<string, TableEvidence>(StringComparer.Ordinal);
        foreach (var w in doc.windows)
        {
            if (w is null || !Text(w.from_sql) || !Text(w.until_sql) || !Text(w.evidence) || w.tables is null || w.tables.Length is < 1 or > 240)
                throw new ExtractionException("INVALID_SOURCE_PLAN");
            var start = Values.ParseStamp(w.from_sql);
            var end = Values.ParseStamp(w.until_sql);
            if (end <= start || previous is not null && start < previous)
                throw new ExtractionException("SOURCE_OWNERSHIP_OVERLAP");
            previous = end;
            if (w.tables.Any(t => t is null || !IsSource(t.name) ||
                t.time_type is not ("datetime" or "datetime2") || t.time_scale > 7 ||
                t.time_type == "datetime" && t.time_scale != 3) ||
                w.tables.Select(t => t.name).Distinct().Count() != w.tables.Length)
                throw new ExtractionException("INVALID_SOURCE_PLAN");
            // General/monthly overlap is deliberately unsupported without a verified identity reconciliation.
            if (w.tables.Any(t => t.name == "p_recepcion") && w.tables.Length != 1)
                throw new ExtractionException("GENERAL_MONTHLY_RECONCILIATION_REQUIRED");
            if (w.tables.Length > 1 && !w.independent_partitions)
                throw new ExtractionException("PARTITION_IDENTITY_UNVERIFIED");
            foreach (var t in w.tables)
            {
                if (types.TryGetValue(t.name, out var old) && old != t)
                    throw new ExtractionException("SOURCE_TYPE_CONFLICT");
                types[t.name] = t;
            }
            all.Add((start, end, w));
        }

        var selected = new List<SourceSlice>();
        var coveredThrough = from;
        foreach (var w in all.Where(w => w.From < until && w.Until > from))
        {
            var start = w.From < from ? from : w.From;
            var end = w.Until > until ? until : w.Until;
            if (start != coveredThrough) throw new ExtractionException("SOURCE_WINDOW_NOT_ATTESTED");
            if (w.Window.tables.Length > 240 - selected.Count)
                throw new ExtractionException("SELECTED_SOURCE_LIMIT_EXCEEDED");
            foreach (var t in w.Window.tables) selected.Add(new(t.name, start, end, t.time_type, t.time_scale));
            coveredThrough = end;
        }
        if (coveredThrough != until || selected.Count == 0)
            throw new ExtractionException("SOURCE_WINDOW_NOT_ATTESTED");
        if (selected.Select(s => s.Table).Distinct(StringComparer.Ordinal).Count() > settings.MaxPartitions)
            throw new ExtractionException("SELECTED_SOURCE_LIMIT_EXCEEDED");
        var general = selected.Any(s => s.Table == "p_recepcion");
        var monthly = selected.Any(s => s.Table != "p_recepcion");
        var policy = general ? monthly ? "VERIFIED_DISJOINT_INTERVALS" : "GENERAL_ONLY" : "MONTHLY_ONLY";
        var fingerprint = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(documentHash +
            JsonSerializer.Serialize(selected) + policy + settings.TimeField)));
        return new SourcePlan(selected, fingerprint, policy, true);
    }

    public static void VerifyCatalog(SourcePlan plan, IReadOnlyDictionary<string, (string Type, byte Scale)> catalog)
    {
        foreach (var slice in plan.Slices)
            if (!catalog.TryGetValue(slice.Table, out var type))
                throw new ExtractionException("SELECTED_SOURCE_MISSING");
            else if (type.Type != slice.TimeType || type.Scale != slice.TimeScale)
                throw new ExtractionException("SOURCE_SCHEMA_CHANGED");
    }
}
