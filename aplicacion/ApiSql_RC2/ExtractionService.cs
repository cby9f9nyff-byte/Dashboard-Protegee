namespace Protege.ApiSql;

public sealed class ExtractionService(IReceptionRepository repository, ExtractionSettings settings, CursorCodec cursors)
{
    public static Position Key(RawEvent row, string timeField)
    {
        return Values.Key(row, timeField);
    }

    public async Task<RawPage> ReadAsync(string fromText, string untilText, int pageSize,
        string? cursor, CancellationToken cancellation)
    {
        settings.Validate();
        var clock = settings.Clock();
        cursors.CheckConfiguration();
        var from = Values.ParseStamp(fromText);
        var until = Values.ParseStamp(untilText);
        var session = settings.SessionWindow();
        settings.ValidateDuration(from, until);
        if (session is { } bounds && (from < bounds.From || until > bounds.Until) ||
            pageSize < 1 || pageSize > settings.MaxPageSize)
            throw new ExtractionException("INVALID_WINDOW_OR_PAGE_SIZE");
        var plan = await repository.PlanAsync(from, until, cancellation);
        if (!settings.Synthetic && !plan.EvidenceBound)
            throw new ExtractionException("SOURCE_SELECTION_UNVERIFIED");
        var partitions = plan.Partitions;
        if (partitions.Count == 0 || partitions.Count > settings.MaxPartitions ||
            partitions.Distinct(StringComparer.Ordinal).Count() != partitions.Count ||
            partitions.Any(name => !SourcePlanner.IsSource(name)) ||
            !partitions.SequenceEqual(partitions.Order(StringComparer.Ordinal)))
            throw new ExtractionException("INVALID_PARTITION_PLAN");
        var request = cursor is null
            ? new ReadRequest(from, until, pageSize, Guid.NewGuid().ToString("N"), partitions, null, plan)
            : cursors.Decode(cursor, from, until, pageSize, partitions, plan);
        var rows = await repository.ReadAsync(request, cancellation);
        if (rows.Count > pageSize + 1) throw new ExtractionException("INVALID_REPOSITORY_PAGE");
        var identities = new HashSet<(string, string)>();
        Position? previous = request.After;
        foreach (var row in rows)
        {
            var key = Key(row, settings.TimeField);
            if (!partitions.Contains(row.partition) || !plan.Contains(row, settings.TimeField) || key.Stamp < from || key.Stamp >= until ||
                previous is not null && Values.Compare(key, previous) <= 0 ||
                !identities.Add((row.partition, row.rec_iid)))
                throw new ExtractionException("INVALID_REPOSITORY_PAGE");
            previous = key;
        }
        var more = rows.Count > pageSize;
        var visible = rows.Take(pageSize).ToArray();
        var next = more ? cursors.Encode(request, Key(visible[^1], settings.TimeField)) : null;
        return new RawPage("PROTEGE.SQL.RAW", plan.Policy == "MONTHLY_ONLY" ? "0.2.0" : "0.2.1", settings.Source, settings.Synthetic,
            request.ExtractionId, plan.Policy, settings.TimeField, clock,
            new ExtractionWindow(Values.Stamp(from), Values.Stamp(until)), partitions,
            visible, new PageInfo(pageSize, more, next), !more, false,
            "BEST_EFFORT_READ_COMMITTED", "REEXTRACT_OVERLAP_AND_RECALCULATE")
            { SourcePlanFingerprint = plan.Fingerprint };
    }
}
