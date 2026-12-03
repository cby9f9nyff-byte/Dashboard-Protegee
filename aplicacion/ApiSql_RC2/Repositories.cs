using Microsoft.Data.SqlClient;
using System.Data;
using System.Globalization;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;

namespace Protege.ApiSql;

public interface IReceptionRepository
{
    Task<IReadOnlyList<string>> PartitionsAsync(CancellationToken cancellation);
    Task<IReadOnlyList<RawEvent>> ReadAsync(ReadRequest request, CancellationToken cancellation);
    async Task<SourcePlan> PlanAsync(DateTime from, DateTime until, CancellationToken cancellation) =>
        SourcePlan.ControlledLegacy(await PartitionsAsync(cancellation), from, until);
}

public sealed class SqlConnectionFactory(ExtractionSettings settings, IHostEnvironment? environment = null,
    IServer? server = null, TimeProvider? clock = null)
{
    private PilotAuthorization? Validate(SqlConnectionStringBuilder options) => SqlTlsPolicy.Apply(settings, options,
        environment?.EnvironmentName ?? "Production",
        server?.Features.Get<IServerAddressesFeature>()?.Addresses.ToArray() ?? [],
        (clock ?? TimeProvider.System).GetUtcNow());

    public SqlConnection Create()
    {
        var options = SqlTlsPolicy.Parse(settings);
        Validate(options);
        RequireExistingTarget(options);
        // ReadOnly is routing intent; fixed SELECTs and scoped source checks enforce the pilot extraction policy.
        options.ApplicationIntent = ApplicationIntent.ReadOnly;
        return new SqlConnection(options.ConnectionString);
    }

    public static void RequireExistingTarget(SqlConnectionStringBuilder options)
    {
        if (string.IsNullOrWhiteSpace(options.DataSource) || string.IsNullOrWhiteSpace(options.InitialCatalog))
            throw new ExtractionException("SQL_TARGET_NOT_CONFIGURED");
        if (!string.IsNullOrWhiteSpace(options.AttachDBFilename) || options.UserInstance)
            throw new ExtractionException("SQL_EXISTING_DATABASE_REQUIRED");
    }

    public CancellationTokenSource BeginOperation(CancellationToken caller)
    {
        var authorization = Validate(SqlTlsPolicy.Parse(settings));
        var lease = CancellationTokenSource.CreateLinkedTokenSource(caller);
        if (authorization is not null)
        {
            var expires = DateTimeOffset.Parse(authorization.valid_until_utc, CultureInfo.InvariantCulture);
            var remaining = expires - (clock ?? TimeProvider.System).GetUtcNow();
            if (remaining <= TimeSpan.Zero) { lease.Dispose(); throw new ExtractionException("SQL_PILOT_AUTHORIZATION_EXPIRED"); }
            lease.CancelAfter(remaining);
        }
        return lease;
    }

    public async Task VerifyPilotAccessAsync(SqlConnection connection, SourcePlan plan, CancellationToken cancellation)
    {
        // Re-read evidence after OpenAsync and on every catalog/page connection.
        // Expiry/revocation is checked before any customer-data SELECT.
        var authorization = Validate(SqlTlsPolicy.Parse(settings));
        if (authorization is null) return;
        await using var command = SqlPilotAccessPolicy.BuildCommand(plan, settings.CommandTimeout, connection);
        command.CommandTimeout = settings.CommandTimeout;
        try
        {
            await using var reader = await command.ExecuteReaderAsync(cancellation);
            await SqlPilotAccessPolicy.DemandAsync(authorization.sql_login, plan, reader, cancellation);
        }
        catch (SqlException error)
        {
            var code = SqlFailureCodes.Map(error);
            throw new ExtractionException(code == "SOURCE_UNAVAILABLE" ? "SQL_PILOT_PERMISSION_CHECK_FAILED" : code);
        }
        Validate(SqlTlsPolicy.Parse(settings));
    }
}

// One progress object per request. Only these constant labels reach response headers.
public sealed class SqlReadStage
{
    public string? Current { get; private set; }
    public void Opening() => Current = "CONNECTION_OPEN";
    public void CheckingPermissions() => Current = "PERMISSION_CHECK";
    public void ReadingCatalog() => Current = "CATALOG_READ";
    public void ReadingPage() => Current = "PAGE_READ";
    public void Clear() => Current = null;
}

public sealed class SqlReceptionRepository(SqlConnectionFactory factory, ExtractionSettings settings,
    SqlReadStage? stage = null) : IReceptionRepository
{
    public Task<IReadOnlyList<string>> PartitionsAsync(CancellationToken cancellation) =>
        throw new ExtractionException("SOURCE_PLAN_REQUIRES_WINDOW");

    public async Task<SourcePlan> PlanAsync(DateTime from, DateTime until, CancellationToken cancellation)
    {
        // Fail before opening SQL if an evidence-bound selection is unavailable.
        var plan = SourcePlanner.Load(settings, from, until);
        using var lease = factory.BeginOperation(cancellation);
        cancellation = lease.Token;
        await using var connection = factory.Create();
        stage?.Opening();
        await connection.OpenAsync(cancellation);
        stage?.CheckingPermissions();
        await factory.VerifyPilotAccessAsync(connection, plan, cancellation);
        stage?.ReadingCatalog();
        await using var command = new SqlCommand(CatalogQuery(plan), connection);
        command.CommandTimeout = settings.CommandTimeout;
        command.Parameters.Add("@field", SqlDbType.NVarChar, 128).Value = settings.TimeField;
        for (var i = 0; i < plan.Partitions.Count; i++)
            command.Parameters.Add("@name" + i, SqlDbType.NVarChar, 128).Value = plan.Partitions[i];
        var catalog = new Dictionary<string, (string, byte)>(StringComparer.Ordinal);
        await using var reader = await command.ExecuteReaderAsync(cancellation);
        while (await reader.ReadAsync(cancellation))
            catalog.Add(reader.GetString(0), (reader.GetString(1), reader.GetByte(2)));
        SourcePlanner.VerifyCatalog(plan, catalog);
        stage?.Clear();
        return plan;
    }

    public static string CatalogQuery(SourcePlan plan) => $"""
        SELECT t.name, ty.name, c.scale
        FROM sys.tables AS t
        INNER JOIN sys.columns AS c ON c.object_id = t.object_id
        INNER JOIN sys.types AS ty ON ty.user_type_id = c.user_type_id
        WHERE t.schema_id = SCHEMA_ID(N'dbo') AND c.name = @field
            AND ty.is_user_defined = 0
            AND t.name IN ({string.Join(",", Enumerable.Range(0, plan.Partitions.Count).Select(i => "@name" + i))});
        """;

    // Ceil on parameters, never on the indexed column. A canonical SQL DATETIME
    // value is its ISO representation (.000/.003/.007), not its implicit datetime2 cast.
    public static DateTime NativeCeiling(DateTime value, string type, byte scale)
    {
        if (type == "datetime")
        {
            if (value < System.Data.SqlTypes.SqlDateTime.MinValue.Value ||
                value > System.Data.SqlTypes.SqlDateTime.MaxValue.Value)
                throw new ExtractionException("SQL_NATIVE_BOUNDARY_UNREPRESENTABLE");
            var sql = new System.Data.SqlTypes.SqlDateTime(value);
            if (sql.Value < value)
            {
                var day = sql.DayTicks;
                var time = sql.TimeTicks + 1;
                if (time == 86400 * 300) { day++; time = 0; }
                sql = new System.Data.SqlTypes.SqlDateTime(day, time);
            }
            return DateTime.SpecifyKind(sql.Value, DateTimeKind.Unspecified);
        }
        if (type != "datetime2" || scale > 7) throw new ExtractionException("SOURCE_SCHEMA_CHANGED");
        var quantum = (long)Math.Pow(10, 7 - scale);
        var remainder = value.Ticks % quantum;
        if (remainder == 0) return value;
        if (DateTime.MaxValue.Ticks - value.Ticks < quantum - remainder)
            throw new ExtractionException("SQL_NATIVE_BOUNDARY_UNREPRESENTABLE");
        return value.AddTicks(quantum - remainder);
    }

    private static void AddTime(SqlCommand command, string name, SourceSlice slice, DateTime value)
    {
        var parameter = command.Parameters.Add(name, slice.TimeType == "datetime" ? SqlDbType.DateTime : SqlDbType.DateTime2);
        parameter.Scale = slice.TimeScale;
        parameter.Value = NativeCeiling(value, slice.TimeType, slice.TimeScale);
    }

    public static SqlCommand BuildCommand(ReadRequest request, string field, SqlConnection? connection = null)
    {
        if (field is not ("rec_tfechahora" or "rec_tFechaRecepcion"))
            throw new ExtractionException("INVALID_PARTITION_PLAN");
        var plan = request.Plan ?? SourcePlan.ControlledLegacy(request.Partitions, request.From, request.Until);
        if (plan.Slices.Count is < 1 or > 240 || plan.Slices.Any(s => !SourcePlanner.IsSource(s.Table)) ||
            !plan.Partitions.SequenceEqual(request.Partitions))
            throw new ExtractionException("INVALID_PARTITION_PLAN");
        var command = new SqlCommand { Connection = connection };
        command.Parameters.Add("@limit", SqlDbType.Int).Value = request.PageSize + 1;
        if (request.After is not null)
            command.Parameters.Add("@after_id", SqlDbType.BigInt).Value = request.After.EventId;
        var arms = new List<string>();
        for (var i = 0; i < plan.Slices.Count; i++)
        {
            var slice = plan.Slices[i];
            if (request.After is not null && request.After.Stamp >= slice.Until) continue;
            AddTime(command, "@from" + i, slice, slice.From);
            AddTime(command, "@until" + i, slice, slice.Until);
            var after = "";
            if (request.After is not null && request.After.Stamp >= slice.From)
            {
                AddTime(command, "@after" + i, slice, request.After.Stamp);
                // Different temporal scales: equality may not be representable in
                // this source. Ceil gives the next value, which must be included.
                var ceil = NativeCeiling(request.After.Stamp, slice.TimeType, slice.TimeScale);
                var compare = StringComparer.Ordinal.Compare(slice.Table, request.After.Partition);
                after = ceil > request.After.Stamp || compare > 0
                    ? $"AND r.[{field}] >= @after{i}"
                    : compare < 0 ? $"AND r.[{field}] > @after{i}"
                    : $"AND (r.[{field}] > @after{i} OR (r.[{field}] = @after{i} AND r.rec_iid > @after_id))";
            }
            arms.Add($"""
                SELECT * FROM (
                    SELECT TOP (@limit) N'{slice.Table}' COLLATE Latin1_General_100_BIN2 AS partition,
                        r.rec_iid, r.rec_iidcuenta, r.rec_czona, r.rec_calarma,
                        CONVERT(varchar(33), r.rec_tfechahora, 126) AS rec_tfechahora,
                        CONVERT(varchar(33), r.rec_tFechaRecepcion, 126) AS rec_tFechaRecepcion,
                        CONVERT(datetime2(7), CONVERT(varchar(33), r.[{field}], 126)) AS sort_stamp
                    FROM [dbo].[{slice.Table}] AS r
                    WHERE r.[{field}] >= @from{i} AND r.[{field}] < @until{i}
                        {after}
                    ORDER BY r.[{field}], r.rec_iid
                ) AS slice_{i}
                """);
        }
        command.CommandText = $"""
            SELECT TOP (@limit) partition, rec_iid, rec_iidcuenta, rec_czona, rec_calarma,
                rec_tfechahora, rec_tFechaRecepcion, sort_stamp
            FROM ({string.Join("\nUNION ALL\n", arms)}) AS original
            ORDER BY sort_stamp, partition, rec_iid;
            """;
        return command;
    }

    public static string Query(ReadRequest request, string field)
    {
        using var command = BuildCommand(request, field);
        return command.CommandText;
    }

    // SQL datetime must be compared with the same displayed precision used in its
    // raw representation. Its implicit conversion to datetime2 may add 7th digits.
    public static string ReadSqlStamp(string value)
    {
        var dot = value.IndexOf('.');
        if (dot >= 0 && value.Length - dot - 1 == 7)
        {
            if (value[^1] != '0') throw new ExtractionException("UNSUPPORTED_SUBMICROSECOND_PRECISION");
            value = value[..^1];
        }
        return Values.Stamp(Values.ParseStamp(value));
    }

    public static string Identifier(object value) => value switch
    {
        byte n => n.ToString(CultureInfo.InvariantCulture),
        short n => n.ToString(CultureInfo.InvariantCulture),
        int n => n.ToString(CultureInfo.InvariantCulture),
        long n => n.ToString(CultureInfo.InvariantCulture),
        _ => throw new ExtractionException("UNSUPPORTED_IDENTIFIER_TYPE"),
    };

    public async Task<IReadOnlyList<RawEvent>> ReadAsync(ReadRequest request, CancellationToken cancellation)
    {
        if (request.Plan is not { EvidenceBound: true })
            throw new ExtractionException("SOURCE_SELECTION_UNVERIFIED");
        await using var command = BuildCommand(request, settings.TimeField);
        command.CommandTimeout = settings.CommandTimeout;
        using var lease = factory.BeginOperation(cancellation);
        cancellation = lease.Token;
        await using var connection = factory.Create();
        stage?.Opening();
        await connection.OpenAsync(cancellation);
        stage?.CheckingPermissions();
        await factory.VerifyPilotAccessAsync(connection, request.Plan, cancellation);
        stage?.ReadingPage();
        command.Connection = connection;
        var rows = new List<RawEvent>();
        await using var reader = await command.ExecuteReaderAsync(CommandBehavior.SingleResult, cancellation);
        while (await reader.ReadAsync(cancellation))
        {
            if (reader.IsDBNull(1) || reader.IsDBNull(2) || reader.IsDBNull(4))
                throw new ExtractionException("INVALID_SOURCE_ROW");
            var partition = reader.GetString(0);
            var id = Identifier(reader.GetValue(1));
            var account = Identifier(reader.GetValue(2));
            var zone = reader.IsDBNull(3) ? null : reader.GetString(3);
            var code = reader.GetString(4);
            var stamp = reader.IsDBNull(5) ? null : ReadSqlStamp(reader.GetString(5));
            var reception = reader.IsDBNull(6) ? null : ReadSqlStamp(reader.GetString(6));
            rows.Add(new RawEvent(partition, id, account, zone, code, stamp, reception));
        }
        stage?.Clear();
        return rows;
    }
}

// A controlled source is explicitly selected in Development and always declares synthetic=true.
public sealed class ControlledReceptionRepository(ExtractionSettings settings) : IReceptionRepository
{
    private async Task<List<RawEvent>> Load(CancellationToken cancellation)
    {
        if (string.IsNullOrWhiteSpace(settings.FixturePath)) throw new ExtractionException("FIXTURE_NOT_CONFIGURED");
        var file = new FileInfo(settings.FixturePath);
        if (!file.Exists || file.Length > 10 * 1024 * 1024) throw new ExtractionException("FIXTURE_UNAVAILABLE");
        await using var stream = file.OpenRead();
        return await JsonSerializer.DeserializeAsync<List<RawEvent>>(stream, cancellationToken: cancellation)
            ?? throw new ExtractionException("INVALID_SOURCE_ROW");
    }

    public async Task<IReadOnlyList<string>> PartitionsAsync(CancellationToken cancellation)
    {
        var rows = await Load(cancellation);
        var names = rows.Select(row => row.partition).Distinct().Order(StringComparer.Ordinal).ToArray();
        if (names.Length == 0 || names.Length > settings.MaxPartitions || names.Any(name => !Values.IsPartition(name)))
            throw new ExtractionException("INVALID_PARTITION_PLAN");
        return names;
    }

    public async Task<SourcePlan> PlanAsync(DateTime from, DateTime until, CancellationToken cancellation)
    {
        if (string.IsNullOrWhiteSpace(settings.SourcePlanPath))
            return SourcePlan.ControlledLegacy(await PartitionsAsync(cancellation), from, until);
        // The explicit fixture plan declares which tables exist, including those with zero rows.
        // ReadAsync still requires a readable fixture before it can return a page.
        return SourcePlanner.Load(settings, from, until);
    }

    public async Task<IReadOnlyList<RawEvent>> ReadAsync(ReadRequest request, CancellationToken cancellation)
    {
        var rows = await Load(cancellation);
        // Validate before paging. Malformed and duplicate fixture rows exercise fail-closed behavior.
        var keys = new HashSet<(string, string)>();
        foreach (var row in rows)
        {
            // A NULL selected mark cannot be assigned to a temporal range. Like
            // SQL range comparisons, omit it with coverage explicitly unverified.
            if ((settings.TimeField == "rec_tfechahora" ? row.rec_tfechahora : row.rec_tFechaRecepcion) is null) continue;
            if (request.Plan is not null && !request.Plan.Slices.Any(s => s.Table == row.partition)) continue;
            Values.Key(row, settings.TimeField);
            if (!keys.Add((row.partition, row.rec_iid))) throw new ExtractionException("DUPLICATE_SOURCE_IDENTITY");
        }
        return rows.Where(row =>
        {
            if ((settings.TimeField == "rec_tfechahora" ? row.rec_tfechahora : row.rec_tFechaRecepcion) is null) return false;
            if (request.Plan is not null && !request.Plan.Slices.Any(s => s.Table == row.partition)) return false;
            var key = ExtractionService.Key(row, settings.TimeField);
            return (request.Plan is null || request.Plan.Contains(row, settings.TimeField)) && key.Stamp >= request.From && key.Stamp < request.Until &&
                (request.After is null || Values.Compare(key, request.After) > 0);
        }).OrderBy(row => ExtractionService.Key(row, settings.TimeField).Stamp)
          .ThenBy(row => row.partition, StringComparer.Ordinal).ThenBy(row => long.Parse(row.rec_iid, CultureInfo.InvariantCulture))
          .Take(request.PageSize + 1).ToArray();
    }
}
