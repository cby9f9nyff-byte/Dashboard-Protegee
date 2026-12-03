using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Protege.ApiSql;

public sealed record CursorState(string ExtractionId, string Source, string From, string Until,
    int PageSize, string ClockFingerprint, string[] Partitions, string LastStamp, string LastPartition, long LastId, long ExpiresAt,
    string PlanFingerprint = "LEGACY_CONTROLLED");

public sealed class CursorCodec(ExtractionSettings settings)
{
    private byte[] Key()
    {
        var secret = settings.CursorKey;
        if (secret is null || Encoding.UTF8.GetByteCount(secret) < 32)
            throw new ExtractionException("CURSOR_KEY_NOT_CONFIGURED");
        return SHA256.HashData(Encoding.UTF8.GetBytes(secret));
    }

    public string Encode(ReadRequest request, Position last)
    {
        var value = new CursorState(request.ExtractionId, settings.Source, Values.Stamp(request.From),
            Values.Stamp(request.Until), request.PageSize, Fingerprint(), request.Partitions.ToArray(),
            Values.Stamp(last.Stamp), last.Partition, last.EventId,
            DateTimeOffset.UtcNow.AddMinutes(30).ToUnixTimeSeconds(), request.Plan?.Fingerprint ?? "LEGACY_CONTROLLED");
        var bytes = JsonSerializer.SerializeToUtf8Bytes(value);
        return Base64(bytes) + "." + Base64(HMACSHA256.HashData(Key(), bytes));
    }

    public ReadRequest Decode(string token, DateTime from, DateTime until, int pageSize, IReadOnlyList<string> partitions, SourcePlan? plan = null)
    {
        if (token.Length > 16384) throw new ExtractionException("INVALID_CURSOR");
        try
        {
            var pieces = token.Split('.');
            if (pieces.Length != 2) throw new FormatException();
            var bytes = Unbase64(pieces[0]);
            var signature = Unbase64(pieces[1]);
            if (!CryptographicOperations.FixedTimeEquals(HMACSHA256.HashData(Key(), bytes), signature))
                throw new FormatException();
            var value = JsonSerializer.Deserialize<CursorState>(bytes) ?? throw new FormatException();
            var expected = partitions;
            if (value.Source != settings.Source || value.From != Values.Stamp(from) || value.Until != Values.Stamp(until) ||
                value.PageSize != pageSize || value.ClockFingerprint != Fingerprint() || value.ExpiresAt < DateTimeOffset.UtcNow.ToUnixTimeSeconds() ||
                value.PlanFingerprint != (plan?.Fingerprint ?? "LEGACY_CONTROLLED") ||
                !value.Partitions.SequenceEqual(expected) || !expected.Contains(value.LastPartition) || value.LastId < 0 ||
                !Guid.TryParseExact(value.ExtractionId, "N", out _) ||
                Values.ParseStamp(value.LastStamp) < from || Values.ParseStamp(value.LastStamp) >= until)
                throw new FormatException();
            return new ReadRequest(from, until, pageSize, value.ExtractionId, value.Partitions,
                new Position(Values.ParseStamp(value.LastStamp), value.LastPartition, value.LastId), plan);
        }
        catch (Exception error) when (error is FormatException or JsonException or ArgumentException or NullReferenceException)
        {
            throw new ExtractionException("INVALID_CURSOR");
        }
    }

    private string Fingerprint() => Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(new {
        settings.Mode, settings.TimeField, clock = settings.Clock(), target = settings.TargetFingerprint
    })));

    public void CheckConfiguration() => _ = Key();
    private static string Base64(byte[] value) => Convert.ToBase64String(value).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    private static byte[] Unbase64(string value)
    {
        var text = value.Replace('-', '+').Replace('_', '/');
        return Convert.FromBase64String(text.PadRight((text.Length + 3) / 4 * 4, '='));
    }
}
