using Microsoft.Data.SqlClient;
using System.Security.Cryptography;
using System.Text.Json;

namespace Protege.ApiSql;

public sealed class ExtractionSettings
{
    private readonly IConfiguration configuration;
    public ExtractionSettings(IConfiguration live)
    {
        // One immutable configuration for authorization, catalog, rows and cursor.
        // Do not copy unrelated environment variables or expose any secrets.
        string[] keys = ["Extraction:Source", "Storage:Mode", "Extraction:TimeField", "Extraction:MaxPartitions",
            "Extraction:MaxHours", "Extraction:MaxPageSize", "Extraction:CommandTimeoutSeconds",
            "Api:Token", "Api:CursorKey", "ConnectionStrings:SqlServer", "Storage:FixturePath",
            "Extraction:SourcePlanPath", "SqlClock:NormalizationOffsetMinutes", "SqlClock:Evidence",
            "SqlTls:Mode", "SqlTls:Pilot:Enabled", "SqlTls:Pilot:AuthorizationPath",
            "Session:FromSql", "Session:UntilSql"];
        configuration = new ConfigurationBuilder().AddInMemoryCollection(keys.ToDictionary(k => k, k => live[k])).Build();
    }

    public string TargetFingerprint
    {
        get
        {
            if (Synthetic) return "CONTROLLED";
            if (string.IsNullOrWhiteSpace(ConnectionString)) return "SQL_UNCONFIGURED";
            try
            {
                var c = new SqlConnectionStringBuilder(ConnectionString);
                // Configured target and principal, not a verification of the actual SQL server.
                // Passwords, tokens, connection string text and host names never enter the cursor.
                return Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(new {
                    c.DataSource, c.InitialCatalog, c.UserID, c.IntegratedSecurity, Authentication = c.Authentication.ToString(),
                    c.AttachDBFilename, c.FailoverPartner
                })));
            }
            catch (ArgumentException) { throw new ExtractionException("SQL_CONFIGURATION_INVALID"); }
        }
    }
    public string Source => configuration["Extraction:Source"] ?? "PROTEGE_SQL";
    public string Mode => configuration["Storage:Mode"] ?? "Sql";
    public bool Synthetic => Mode == "Controlled";
    public string TimeField => configuration["Extraction:TimeField"] ?? "";
    public int MaxPartitions => configuration.GetValue("Extraction:MaxPartitions", 60);
    public int MaxHours => configuration.GetValue("Extraction:MaxHours", 192);
    public int MaxPageSize => configuration.GetValue("Extraction:MaxPageSize", 5000);
    public int CommandTimeout => configuration.GetValue("Extraction:CommandTimeoutSeconds", 30);
    public string? Token => configuration["Api:Token"];
    public string? CursorKey => configuration["Api:CursorKey"];
    public string? ConnectionString => configuration.GetConnectionString("SqlServer");
    public string? FixturePath => configuration["Storage:FixturePath"];
    public string? SourcePlanPath => configuration["Extraction:SourcePlanPath"];
    public string TlsMode => configuration["SqlTls:Mode"] ?? "Normal";
    public string? PilotEnabledText => configuration["SqlTls:Pilot:Enabled"];
    public string? PilotAuthorizationPath => configuration["SqlTls:Pilot:AuthorizationPath"];

    public SqlClock Clock()
    {
        var offset = configuration.GetValue<int?>("SqlClock:NormalizationOffsetMinutes");
        var evidence = configuration["SqlClock:Evidence"];
        if (offset is null || offset < -840 || offset > 840 || string.IsNullOrWhiteSpace(evidence) || evidence.Length > 4096)
            throw new ExtractionException("SQL_CLOCK_NOT_CONFIGURED");
        return new SqlClock("UNSPECIFIED_SQL", offset.Value, evidence);
    }

    public (DateTime From, DateTime Until)? SessionWindow()
    {
        var start = configuration["Session:FromSql"];
        var end = configuration["Session:UntilSql"];
        if (start is null && end is null && Synthetic) return null;
        if (string.IsNullOrWhiteSpace(start) || string.IsNullOrWhiteSpace(end))
            throw new ExtractionException("INVALID_CONFIGURATION");
        DateTime from, until;
        try { from = Values.ParseStamp(start); until = Values.ParseStamp(end); }
        catch (ExtractionException error) when (error.Code == "INVALID_SQL_TIMESTAMP")
        { throw new ExtractionException("INVALID_CONFIGURATION"); }
        ValidateDuration(from, until);
        return (from, until);
    }

    public void ValidateDuration(DateTime from, DateTime until)
    {
        if (until <= from || until - from > TimeSpan.FromHours(MaxHours))
            throw new ExtractionException("INVALID_WINDOW_OR_PAGE_SIZE");
    }

    public void Validate()
    {
        if (string.IsNullOrWhiteSpace(Source) || Source.Length > 128 || Source.Trim() != Source ||
            TimeField is not ("rec_tfechahora" or "rec_tFechaRecepcion") || MaxPartitions < 1 || MaxPartitions > 240 ||
            MaxHours < 1 || MaxHours > 744 || MaxPageSize < 1 || MaxPageSize > 10000 ||
            CommandTimeout < 1 || CommandTimeout > 120 || Mode is not ("Sql" or "Controlled"))
            throw new ExtractionException("INVALID_CONFIGURATION");
    }
}
