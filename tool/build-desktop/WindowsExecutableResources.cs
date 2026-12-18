using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class CodexDesktopResources
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr BeginUpdateResource(string file, bool removeExisting);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool UpdateResource(IntPtr handle, IntPtr type, IntPtr name, ushort language, byte[] data, uint length);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool EndUpdateResource(IntPtr handle, bool discard);

    public static void Install(string file, byte[] icon, string version, string description)
    {
        byte[] group = new byte[] { 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 1, 0 };
        Buffer.BlockCopy(BitConverter.GetBytes(icon.Length), 0, group, 14, 4);
        byte[] versionInfo = CreateVersionInfo(version, description);

        IntPtr update = BeginUpdateResource(file, false);
        if (update == IntPtr.Zero) throw new Win32Exception();
        bool ready = false;
        try
        {
            if (!UpdateResource(update, (IntPtr)3, (IntPtr)1, 0, icon, (uint)icon.Length) ||
                !UpdateResource(update, (IntPtr)14, (IntPtr)1, 0, group, (uint)group.Length) ||
                !UpdateResource(update, (IntPtr)16, (IntPtr)1, 0x0409, versionInfo, (uint)versionInfo.Length))
                throw new Win32Exception();
            ready = true;
        }
        finally
        {
            if (!EndUpdateResource(update, !ready) && ready) throw new Win32Exception();
        }
    }

    private static byte[] CreateVersionInfo(string version, string description)
    {
        Version number = Version.Parse(version.Split('-', '+')[0]);
        uint versionHigh = VersionWord(number.Major, number.Minor);
        uint versionLow = VersionWord(Math.Max(0, number.Build), Math.Max(0, number.Revision));
        uint[] fixedInfo = { 0xFEEF04BD, 0x00010000, versionHigh, versionLow, versionHigh, versionLow,
            0x3F, 0, 0x00040004, 1, 0, 0, 0 };
        byte[] fixedBytes = new byte[fixedInfo.Length * sizeof(uint)];
        Buffer.BlockCopy(fixedInfo, 0, fixedBytes, 0, fixedBytes.Length);

        // The string table and its Translation entry use en-US and Unicode (code page 1200).
        byte[] table = Block("040904B0", 1, new byte[0],
            Text("FileDescription", description), Text("FileVersion", version),
            Text("ProductName", "CodexCH"), Text("ProductVersion", version));
        byte[] translation = Block("Translation", 0, new byte[] { 0x09, 0x04, 0xB0, 0x04 });
        return Block("VS_VERSION_INFO", 0, fixedBytes,
            Block("StringFileInfo", 1, new byte[0], table), Block("VarFileInfo", 1, new byte[0], translation));
    }

    private static uint VersionWord(int high, int low)
    {
        return ((uint)checked((ushort)high) << 16) | checked((ushort)low);
    }

    private static byte[] Text(string key, string value)
    {
        return Block(key, 1, Encoding.Unicode.GetBytes(value + "\0"));
    }

    private static byte[] Block(string key, ushort type, byte[] value, params byte[][] children)
    {
        using (var data = new MemoryStream())
        using (var writer = new BinaryWriter(data))
        {
            writer.Write((ushort)0);
            writer.Write(checked((ushort)(type == 1 ? value.Length / 2 : value.Length)));
            writer.Write(type);
            writer.Write(Encoding.Unicode.GetBytes(key + "\0"));
            Pad(writer);
            writer.Write(value);
            foreach (byte[] child in children)
            {
                Pad(writer);
                writer.Write(child);
            }
            ushort length = checked((ushort)data.Length);
            data.Position = 0;
            writer.Write(length);
            return data.ToArray();
        }
    }

    private static void Pad(BinaryWriter writer)
    {
        while (writer.BaseStream.Position % 4 != 0) writer.Write((byte)0);
    }
}
