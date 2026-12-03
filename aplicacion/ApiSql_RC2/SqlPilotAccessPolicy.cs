using System.Data;
using System.Data.Common;
using Microsoft.Data.SqlClient;

namespace Protege.ApiSql;

// Scope: the authorized PilotException extraction, not a certificate that the
// login has no other capabilities. No unrelated object or user module is called.
public static class SqlPilotAccessPolicy
{
    public const string Query = """
        SELECT ORIGINAL_LOGIN(), SUSER_SNAME(),
            ISNULL(IS_SRVROLEMEMBER(N'sysadmin'), 1),
            ISNULL(IS_MEMBER(N'db_owner'), 1),
            ISNULL(IS_MEMBER(N'db_datawriter'), 1),
            CASE WHEN ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, N'CONTROL SERVER'), 1) <> 0
                OR ISNULL(HAS_PERMS_BY_NAME(DB_NAME(), N'DATABASE', N'CONTROL'), 1) <> 0
                OR ISNULL(IS_SRVROLEMEMBER(N'securityadmin'), 1) <> 0
                OR ISNULL(IS_SRVROLEMEMBER(N'serveradmin'), 1) <> 0
                OR ISNULL(IS_SRVROLEMEMBER(N'dbcreator'), 1) <> 0
                OR ISNULL(IS_MEMBER(N'db_securityadmin'), 1) <> 0
                OR ISNULL(IS_MEMBER(N'db_ddladmin'), 1) <> 0
                THEN 1 ELSE 0 END;
        """;

    private const string Columns = "N'rec_iid', N'rec_iidcuenta', N'rec_czona', N'rec_calarma', N'rec_tfechahora', N'rec_tFechaRecepcion'";

    private static void ValidatePlan(SourcePlan plan)
    {
        if (!plan.EvidenceBound || plan.Slices.Count is < 1 or > 240 ||
            plan.Partitions.Any(name => !SourcePlanner.IsSource(name)))
            throw new ExtractionException("INVALID_PARTITION_PLAN");
    }

    public static SqlCommand BuildCommand(SourcePlan plan, int commandTimeout, SqlConnection? connection = null)
    {
        ValidatePlan(plan);
        if (commandTimeout is < 1 or > 120) throw new ExtractionException("INVALID_CONFIGURATION");
        var command = new SqlCommand { Connection = connection, CommandTimeout = commandTimeout };
        var rows = new List<string>();
        for (var i = 0; i < plan.Partitions.Count; i++)
        {
            // Only names accepted by SourcePlanner can be bound here. They remain
            // parameter values; neither identifiers nor caller SQL are interpolated.
            command.Parameters.Add("@name" + i, SqlDbType.NVarChar, 128).Value = plan.Partitions[i];
            command.Parameters.Add("@object" + i, SqlDbType.NVarChar, 128).Value = "[dbo].[" + plan.Partitions[i] + "]";
            rows.Add($"""
                SELECT @name{i} AS source_name,
                    CASE WHEN (SELECT COUNT(*) FROM sys.columns AS c
                        WHERE c.object_id = OBJECT_ID(@object{i}, N'U') AND c.name IN ({Columns})) = 6
                        AND NOT EXISTS (SELECT 1 FROM sys.columns AS c
                            WHERE c.object_id = OBJECT_ID(@object{i}, N'U') AND c.name IN ({Columns})
                            AND ISNULL(HAS_PERMS_BY_NAME(@object{i}, N'OBJECT', N'SELECT', c.name, N'COLUMN'), 0) <> 1)
                        THEN 1 ELSE 0 END AS readable,
                    CASE WHEN ISNULL(HAS_PERMS_BY_NAME(@object{i}, N'OBJECT', N'INSERT'), 1) <> 0
                        OR ISNULL(HAS_PERMS_BY_NAME(@object{i}, N'OBJECT', N'UPDATE'), 1) <> 0
                        OR ISNULL(HAS_PERMS_BY_NAME(@object{i}, N'OBJECT', N'DELETE'), 1) <> 0
                        OR ISNULL(HAS_PERMS_BY_NAME(@object{i}, N'OBJECT', N'ALTER'), 1) <> 0
                        OR ISNULL(HAS_PERMS_BY_NAME(@object{i}, N'OBJECT', N'CONTROL'), 1) <> 0
                        OR ISNULL(HAS_PERMS_BY_NAME(@object{i}, N'OBJECT', N'TAKE OWNERSHIP'), 1) <> 0
                        OR EXISTS (SELECT 1 FROM sys.fn_my_permissions(@object{i}, N'OBJECT')
                        WHERE permission_name IS NULL OR permission_name IN (N'INSERT', N'UPDATE', N'DELETE', N'ALTER', N'CONTROL', N'TAKE OWNERSHIP'))
                        THEN 1 ELSE 0 END AS writable,
                    CASE WHEN EXISTS (SELECT 1 FROM sys.tables AS t
                            WHERE t.object_id = OBJECT_ID(@object{i}, N'U') AND t.is_ms_shipped = 0)
                        AND (SELECT COUNT(*) FROM sys.columns AS c
                            WHERE c.object_id = OBJECT_ID(@object{i}, N'U') AND c.name IN ({Columns})) = 6
                        AND NOT EXISTS (SELECT 1 FROM sys.columns AS c
                            WHERE c.object_id = OBJECT_ID(@object{i}, N'U') AND c.name IN ({Columns}) AND c.is_computed = 1)
                        THEN 1 ELSE 0 END AS safe_shape
                """);
        }
        // fn_my_permissions includes subentity (column) rights. Deliberately no
        // subentity filter: a column UPDATE must also reject the source.
        command.CommandText = Query + "\n" + string.Join("\nUNION ALL\n", rows) + ";";
        return command;
    }

    public static void Demand(string expected, string originalLogin, string currentLogin,
        bool sysadmin, bool dbOwner, bool dbWriter, bool adminCapability)
    {
        if (string.IsNullOrWhiteSpace(expected) || originalLogin != expected || currentLogin != expected)
            throw new ExtractionException("SQL_PILOT_IDENTITY_MISMATCH");
        if (sysadmin || dbOwner || dbWriter || adminCapability)
            throw new ExtractionException("SQL_PILOT_PRIVILEGED_IDENTITY");
    }

    public static async Task DemandAsync(string expected, SourcePlan plan, DbDataReader reader, CancellationToken cancellation)
    {
        ValidatePlan(plan);
        if (!await reader.ReadAsync(cancellation) || reader.FieldCount != 6 ||
            reader.GetValue(0) is not string original || reader.GetValue(1) is not string current)
            throw new ExtractionException("SQL_PILOT_PERMISSION_CHECK_FAILED");
        Demand(expected, original, current, Flag(reader, 2), Flag(reader, 3), Flag(reader, 4), Flag(reader, 5));
        if (await reader.ReadAsync(cancellation) || !await reader.NextResultAsync(cancellation) || reader.FieldCount != 4)
            throw new ExtractionException("SQL_PILOT_PERMISSION_CHECK_FAILED");
        var remaining = plan.Partitions.ToHashSet(StringComparer.Ordinal);
        while (await reader.ReadAsync(cancellation))
        {
            if (reader.GetValue(0) is not string source || !remaining.Remove(source))
                throw new ExtractionException("SQL_PILOT_PERMISSION_CHECK_FAILED");
            var readable = Flag(reader, 1);
            var writable = Flag(reader, 2);
            var safeShape = Flag(reader, 3);
            if (!safeShape) throw new ExtractionException("SQL_PILOT_SOURCE_SCHEMA_UNSAFE");
            if (!readable) throw new ExtractionException("SQL_PILOT_SOURCE_SELECT_REQUIRED");
            if (writable) throw new ExtractionException("SQL_PILOT_SOURCE_WRITE_FORBIDDEN");
        }
        if (remaining.Count != 0 || await reader.NextResultAsync(cancellation))
            throw new ExtractionException("SQL_PILOT_PERMISSION_CHECK_FAILED");
    }

    private static bool Flag(DbDataReader reader, int column) => reader.GetValue(column) switch
    {
        int value when value == 0 => false,
        int value when value == 1 => true,
        _ => throw new ExtractionException("SQL_PILOT_PERMISSION_CHECK_FAILED")
    };
}
