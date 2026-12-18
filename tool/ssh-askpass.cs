using System;
using System.Text;

internal static class CodexSshAskPass
{
    private static int Main(string[] arguments)
    {
        if (arguments.Length != 1 || !arguments[0].TrimEnd().EndsWith("password:", StringComparison.OrdinalIgnoreCase))
            return 1;

        string password = Environment.GetEnvironmentVariable("CODEXCH_SSH_PASSWORD");
        if (String.IsNullOrEmpty(password)) return 1;
        byte[] response = Encoding.UTF8.GetBytes(password + "\n");
        using (var output = Console.OpenStandardOutput())
            output.Write(response, 0, response.Length);
        return 0;
    }
}
