using Microsoft.Data.SqlClient;
using System.ComponentModel;

namespace Protege.ApiSql;

public static class SqlFailureCodes
{
    // SEC_E_UNTRUSTED_ROOT (the observed 0x80090325), CERT_E_UNTRUSTEDROOT,
    // SEC_E_WRONG_PRINCIPAL, CERT_E_CN_NO_MATCH and CERT_E_EXPIRED.
    private static readonly HashSet<int> CertificateCodes =
        [unchecked((int)0x80090325), unchecked((int)0x800B0109), unchecked((int)0x80090322),
         unchecked((int)0x800B010F), unchecked((int)0x800B0101)];

    public static string Map(Exception error)
    {
        for (Exception? current = error; current is not null; current = current.InnerException)
        {
            if (current is Win32Exception native && CertificateCodes.Contains(native.NativeErrorCode) ||
                current is SqlException sql && sql.Errors.Cast<SqlError>().Any(e => CertificateCodes.Contains(e.Number)))
                return "SQL_CERTIFICATE_VALIDATION_FAILED";
        }
        if (error is SqlException failure)
            foreach (SqlError detail in failure.Errors)
                if (MapNumber(detail.Number) is string code) return code;
        return "SOURCE_UNAVAILABLE";
    }
    // Fixed categories only. Provider text and connection details never escape.
    public static string? MapNumber(int number) => number switch
    {
        18456 => "SQL_AUTHENTICATION_FAILED",
        4060 => "SQL_DATABASE_UNAVAILABLE",
        229 or 230 => "SQL_READ_PERMISSION_DENIED",
        207 or 208 => "SQL_SOURCE_SCHEMA_INVALID",
        -2 => "SQL_QUERY_TIMEOUT",
        _ => null
    };
}

