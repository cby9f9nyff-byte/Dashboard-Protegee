using Microsoft.Data.SqlClient;
using Microsoft.AspNetCore.RateLimiting;
using Protege.ApiSql;
using System.Security.Cryptography;
using System.Text;
using System.Threading.RateLimiting;
using System.Net;

var preflight = args.Contains("--protege-preflight", StringComparer.Ordinal);
var builder = WebApplication.CreateBuilder(args.Where(a => a != "--protege-preflight").ToArray());
builder.WebHost.UseUrls("http://127.0.0.1:18782");
// A signed cursor can contain the bounded plan of up to 240 monthly tables.
builder.WebHost.ConfigureKestrel(options =>
{
    // Replace configuration-backed endpoint loading. URLs, HTTP_PORTS and
    // Kestrel:Endpoints cannot add an external listener to the pilot.
    options.Configure(new ConfigurationBuilder().Build());
    options.Listen(IPAddress.Loopback, 18782);
    options.Limits.MaxRequestLineSize = 32768;
});
// Errors are mapped to stable codes. Request URLs, SQL exceptions and connection strings are not logged.
builder.Logging.ClearProviders();
builder.Services.AddScoped<ExtractionSettings>();
builder.Services.AddScoped<CursorCodec>();
builder.Services.AddScoped<SqlConnectionFactory>();
builder.Services.AddScoped<SqlReadStage>();
builder.Services.AddScoped<IReceptionRepository>(services =>
{
    var settings = services.GetRequiredService<ExtractionSettings>();
    if (settings.Mode == "Controlled")
    {
        if (!builder.Environment.IsDevelopment()) throw new ExtractionException("CONTROLLED_MODE_REQUIRES_DEVELOPMENT");
        return new ControlledReceptionRepository(settings);
    }
    return new SqlReceptionRepository(services.GetRequiredService<SqlConnectionFactory>(), settings,
        services.GetRequiredService<SqlReadStage>());
});
builder.Services.AddScoped<ExtractionService>();
builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.AddConcurrencyLimiter("extraction", limiter =>
    {
        limiter.PermitLimit = 4;
        limiter.QueueLimit = 0;
        limiter.QueueProcessingOrder = QueueProcessingOrder.OldestFirst;
    });
});
var app = builder.Build();
// Validate activation before listening; validate again against actual server
// addresses and fresh authorization evidence on every SQL connection.
var startupSettings = new ExtractionSettings(builder.Configuration);
if (preflight || startupSettings.TlsMode != "Normal" ||
    startupSettings.PilotEnabledText is not null && !string.Equals(startupSettings.PilotEnabledText, "false", StringComparison.OrdinalIgnoreCase))
{
    try
    {
        var options = SqlTlsPolicy.Parse(startupSettings);
        SqlTlsPolicy.Apply(startupSettings, options, builder.Environment.EnvironmentName,
            ["http://127.0.0.1:18782"], DateTimeOffset.UtcNow);
        SqlConnectionFactory.RequireExistingTarget(options);
        if (preflight)
        {
            startupSettings.Validate();
            startupSettings.Clock();
            var window = startupSettings.SessionWindow() ?? throw new ExtractionException("INVALID_CONFIGURATION");
            var plan = SourcePlanner.Load(startupSettings, window.From, window.Until);
            Console.WriteLine(System.Text.Json.JsonSerializer.Serialize(new {
                status = "configuration_valid", version = "0.2.4", revision = "RC2-P3", tls_mode = startupSettings.TlsMode,
                source_plan_fingerprint = plan.Fingerprint, sql_verified = false
            }));
            return;
        }
    }
    catch (ExtractionException error)
    {
        Console.Error.WriteLine("STARTUP_REJECTED:" + error.Code);
        Environment.ExitCode = 2;
        return;
    }
    catch (Exception)
    {
        Console.Error.WriteLine("STARTUP_REJECTED:INVALID_CONFIGURATION");
        Environment.ExitCode = 2;
        return;
    }
}
app.Use(async (http, next) =>
{
    http.Response.Headers.CacheControl = "no-store";
    http.Response.Headers.XContentTypeOptions = "nosniff";
    try { await next(http); }
    catch (OperationCanceledException) when (http.RequestAborted.IsCancellationRequested)
    {
        if (!http.Response.HasStarted) http.Response.StatusCode = 499;
    }
    catch (OperationCanceledException) when (http.RequestServices.GetRequiredService<ExtractionSettings>().TlsMode == "PilotException")
    {
        if (!http.Response.HasStarted) await Results.Json(new { error = "SQL_PILOT_AUTHORIZATION_EXPIRED" }, statusCode: 503).ExecuteAsync(http);
    }
    catch (ExtractionException error)
    {
        var status = error.Code is "INVALID_SQL_TIMESTAMP" or "INVALID_WINDOW_OR_PAGE_SIZE" or "INVALID_CURSOR" ? 400 : 503;
        if (!http.Response.HasStarted) await Results.Json(new { error = error.Code }, statusCode: status).ExecuteAsync(http);
    }
    catch (SqlException error)
    {
        if (!http.Response.HasStarted) await SourceError(http, SqlFailureCodes.Map(error));
    }
    catch (Exception error) when (error is InvalidOperationException or System.Data.DataException or FormatException or OverflowException or IOException or System.Text.Json.JsonException
        || error is InvalidCastException && http.RequestServices.GetRequiredService<SqlReadStage>().Current is not null)
    {
        if (!http.Response.HasStarted) await SourceError(http, "SOURCE_UNAVAILABLE");
    }
    catch (Exception)
    {
        if (!http.Response.HasStarted) await Results.Json(new { error = "INTERNAL_ERROR" }, statusCode: 500).ExecuteAsync(http);
    }
});
app.UseRateLimiter();
app.MapGet("/health", () => Results.Ok(new { service = "PROTEGE_API_SQL", version = "0.2.4", revision = "RC2-P3", status = "running", sql_verified = false }));
app.MapGet("/api/v2/recepciones", async Task<IResult> (HttpContext http, ExtractionSettings settings, CancellationToken cancellation) =>
{
    var token = settings.Token;
    if (token is null || Encoding.UTF8.GetByteCount(token) < 32)
        return Results.Json(new { error = "API_TOKEN_NOT_CONFIGURED" }, statusCode: 503);
    var supplied = http.Request.Headers["X-PROTEGE-TOKEN"];
    if (supplied.Count != 1 || supplied[0] is not string candidate || candidate.Length > 512 ||
        !CryptographicOperations.FixedTimeEquals(SHA256.HashData(Encoding.UTF8.GetBytes(token)), SHA256.HashData(Encoding.UTF8.GetBytes(candidate))))
        return Results.Unauthorized();
    var allowed = new HashSet<string> { "desde_sql", "hasta_sql", "page_size", "cursor" };
    if (http.Request.Query.Any(pair => !allowed.Contains(pair.Key) || pair.Value.Count != 1))
        return Results.BadRequest(new { error = "INVALID_QUERY" });
    var from = http.Request.Query["desde_sql"].ToString();
    var until = http.Request.Query["hasta_sql"].ToString();
    var sizeText = http.Request.Query["page_size"].ToString();
    var size = string.IsNullOrEmpty(sizeText) ? 1000 : int.TryParse(sizeText, out var parsed) ? parsed : 0;
    var cursor = http.Request.Query["cursor"].ToString();
    var service = http.RequestServices.GetRequiredService<ExtractionService>();
    var result = await service.ReadAsync(from, until, size, string.IsNullOrEmpty(cursor) ? null : cursor, cancellation);
    http.Response.Headers["X-PROTEGE-Quality"] = "SELECTED_NULL_UNLOCATABLE;COVERAGE_UNVERIFIED";
    http.Response.Headers["X-PROTEGE-Source-Plan"] = result.SourcePlanFingerprint;
    return Results.Ok(result);
}).RequireRateLimiting("extraction");
app.Run();

// Keep the public JSON and HTTP status compatible. The optional stage is
// useful only when the provider has no more specific shareable error code.
static Task SourceError(HttpContext http, string code)
{
    if (code == "SOURCE_UNAVAILABLE" && http.RequestServices.GetRequiredService<SqlReadStage>().Current is string stage)
        http.Response.Headers["X-PROTEGE-SQL-Stage"] = stage;
    return Results.Json(new { error = code }, statusCode: 503).ExecuteAsync(http);
}

public partial class Program { }
