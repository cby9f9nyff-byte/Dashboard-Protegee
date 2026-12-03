using Microsoft.Data.SqlClient;
using System.Globalization;
using System.Net;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Protege.ApiSql;

// Non-secret evidence, maintained by Engineering. It is not a credential or a
// cryptographic approval. File ACLs and the actual SQL grants remain authoritative.
public sealed record PilotAuthorization(string status, string authorization_id,
    string authorized_by, string authorized_at_utc, string valid_until_utc,
    string evidence, string server, string database, string sql_login,
    bool select_only_verified, string permission_review_reference);

public static class SqlTlsPolicy
{
    public static SqlConnectionStringBuilder Parse(ExtractionSettings settings)
    {
        if (string.IsNullOrWhiteSpace(settings.ConnectionString))
            throw new ExtractionException("SQL_NOT_CONFIGURED");
        try { return new SqlConnectionStringBuilder(settings.ConnectionString); }
        catch (ArgumentException) { throw new ExtractionException("SQL_CONFIGURATION_INVALID"); }
    }

    public static PilotAuthorization? Apply(ExtractionSettings settings, SqlConnectionStringBuilder options,
        string environment, IReadOnlyCollection<string> listenAddresses, DateTimeOffset now)
    {
        if (options.Encrypt != SqlConnectionEncryptOption.Mandatory && options.Encrypt != SqlConnectionEncryptOption.Strict)
            throw new ExtractionException("SQL_ENCRYPTION_REQUIRED");
        if (!string.IsNullOrWhiteSpace(options.ServerCertificate))
            throw new ExtractionException("SQL_CERTIFICATE_OVERRIDE_NOT_ALLOWED");
        if (settings.PilotEnabledText is not null && !bool.TryParse(settings.PilotEnabledText, out _))
            throw new ExtractionException("SQL_TLS_CONFIGURATION_INVALID");
        var enabled = bool.TryParse(settings.PilotEnabledText, out var flag) && flag;
        if (settings.TlsMode == "Normal")
        {
            if (enabled) throw new ExtractionException("SQL_TLS_CONFIGURATION_INVALID");
            if (options.TrustServerCertificate)
                throw new ExtractionException("SQL_CERTIFICATE_VALIDATION_REQUIRED");
            options.PersistSecurityInfo = false;
            return null;
        }
        if (settings.TlsMode != "PilotException") throw new ExtractionException("SQL_TLS_CONFIGURATION_INVALID");
        if (!enabled) throw new ExtractionException("SQL_PILOT_NOT_ENABLED");
        if (environment != "Development") throw new ExtractionException("SQL_PILOT_ENVIRONMENT_FORBIDDEN");
        if (settings.Synthetic) throw new ExtractionException("SQL_PILOT_REQUIRES_SQL_MODE");
        if (listenAddresses.Count == 0 || listenAddresses.Any(address => !IsLoopbackHttp(address)))
            throw new ExtractionException("SQL_PILOT_LOOPBACK_REQUIRED");
        if (!options.TrustServerCertificate || options.Encrypt != SqlConnectionEncryptOption.Mandatory)
            throw new ExtractionException("SQL_PILOT_REQUIRES_EXPLICIT_MANDATORY_TRUST");
        if (options.IntegratedSecurity || options.Authentication is not (SqlAuthenticationMethod.NotSpecified or SqlAuthenticationMethod.SqlPassword) ||
            string.IsNullOrWhiteSpace(options.UserID))
            throw new ExtractionException("SQL_PILOT_SQL_LOGIN_REQUIRED");
        var authorization = ReadAuthorization(settings.PilotAuthorizationPath);
        if (authorization.status != "AUTHORIZED") throw new ExtractionException("SQL_PILOT_NOT_AUTHORIZED");
        if (!Text(authorization.authorization_id, 128) || !Text(authorization.authorized_by) || !Text(authorization.evidence) ||
            !Text(authorization.permission_review_reference) || !authorization.select_only_verified ||
            !Text(authorization.server) || !Text(authorization.database) || !Text(authorization.sql_login, 128))
            throw new ExtractionException("SQL_PILOT_AUTHORIZATION_INVALID");
        if (!Utc(authorization.authorized_at_utc, out var issued) || !Utc(authorization.valid_until_utc, out var expires) ||
            issued > now || expires <= issued || expires - issued > TimeSpan.FromHours(24))
            throw new ExtractionException("SQL_PILOT_AUTHORIZATION_INVALID");
        if (expires <= now) throw new ExtractionException("SQL_PILOT_AUTHORIZATION_EXPIRED");
        if (!string.Equals(options.DataSource, authorization.server, StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(options.InitialCatalog, authorization.database, StringComparison.OrdinalIgnoreCase) ||
            options.UserID != authorization.sql_login || !string.IsNullOrWhiteSpace(options.FailoverPartner))
            throw new ExtractionException("SQL_PILOT_TARGET_MISMATCH");
        options.PersistSecurityInfo = false;
        options.Pooling = false; // No session pool survives temporary authorization.
        return authorization;
    }

    public static bool IsLoopbackHttp(string address) => Uri.TryCreate(address, UriKind.Absolute, out var uri) &&
        uri.Scheme == "http" && string.IsNullOrEmpty(uri.UserInfo) && IPAddress.TryParse(uri.Host.Trim('[', ']'), out var ip) &&
        IPAddress.IsLoopback(ip);

    private static bool Text(string? text, int max = 4096) => !string.IsNullOrWhiteSpace(text) && text.Length <= max;
    private static bool Utc(string? value, out DateTimeOffset result) => DateTimeOffset.TryParseExact(value,
        ["yyyy-MM-dd'T'HH:mm:ss'Z'", "yyyy-MM-dd'T'HH:mm:ss.FFFFFFF'Z'"], CultureInfo.InvariantCulture,
        DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out result);

    private static PilotAuthorization ReadAuthorization(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)) throw new ExtractionException("SQL_PILOT_AUTHORIZATION_REQUIRED");
        try
        {
            var file = new FileInfo(path);
            if (!file.Exists || file.Length > 65536) throw new ExtractionException("SQL_PILOT_AUTHORIZATION_UNAVAILABLE");
            var bytes = File.ReadAllBytes(file.FullName);
            if (bytes.Length > 65536) throw new ExtractionException("SQL_PILOT_AUTHORIZATION_INVALID");
            using var json = EvidenceJson.Parse(bytes);
            if (json.RootElement.ValueKind != JsonValueKind.Object) throw new JsonException();
            var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var item in json.RootElement.EnumerateObject())
                if (!names.Add(item.Name)) throw new JsonException();
            return json.Deserialize<PilotAuthorization>(new JsonSerializerOptions {
                UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow, RespectRequiredConstructorParameters = true
            }) ?? throw new JsonException();
        }
        catch (JsonException) { throw new ExtractionException("SQL_PILOT_AUTHORIZATION_INVALID"); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        { throw new ExtractionException("SQL_PILOT_AUTHORIZATION_UNAVAILABLE"); }
    }
}
