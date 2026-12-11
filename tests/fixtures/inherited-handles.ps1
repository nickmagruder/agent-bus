<#
  Builds the worker for the Job Object helper's "no stray handles" test
  (#175, Task 4b): `powershell.exe -NoProfile -NonInteractive -File
  inherited-handles.ps1 <OutputExe>` compiles a small console program, in-box
  with Add-Type, to OutputExe. The test builds it into a temp folder, so no
  binary is checked in. PowerShell itself makes inheritable handles, which
  would hide a leak, so the probe is its own program.

  Run as `<OutputExe> <OutFile>`, the program counts its handles: it writes
  its three std handles, and every handle it holds that is marked inheritable
  (HANDLE_FLAG_INHERIT) with its kernel object type, to OutFile as JSON. An
  inherited handle keeps that flag. The .NET runtime marks one Event and one
  File handle of its own inheritable before Main runs (measured 2026-12-11),
  so the test compares counts rather than expecting none.
#>
param([Parameter(Mandatory = $true)][string]$OutputExe)

$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

Add-Type -OutputType ConsoleApplication -OutputAssembly $OutputExe -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class HandleProbe {
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetHandleInformation(IntPtr handle, out uint flags);

  [DllImport("kernel32.dll")]
  static extern IntPtr GetStdHandle(int which);

  [DllImport("ntdll.dll")]
  static extern int NtQueryObject(IntPtr handle, int infoClass, IntPtr info, int length, out int returned);

  /** The kernel object type's name ("File", "Event", ...), or "?". */
  static string TypeOf(IntPtr handle) {
    IntPtr buffer = Marshal.AllocHGlobal(4096);
    try {
      int returned;
      if (NtQueryObject(handle, 2, buffer, 4096, out returned) != 0) return "?";
      // OBJECT_TYPE_INFORMATION starts with the UNICODE_STRING TypeName.
      int length = Marshal.ReadInt16(buffer);
      IntPtr text = Marshal.ReadIntPtr(buffer, IntPtr.Size);
      return Marshal.PtrToStringUni(text, length / 2);
    } finally {
      Marshal.FreeHGlobal(buffer);
    }
  }

  public static void Main(string[] args) {
    var inheritable = new StringBuilder();
    for (long value = 4; value < 0x100000; value += 4) {
      uint flags;
      if (GetHandleInformation(new IntPtr(value), out flags) && (flags & 1) != 0) {
        inheritable.Append(inheritable.Length == 0 ? "" : ",")
          .Append("{\"value\":").Append(value)
          .Append(",\"type\":\"").Append(TypeOf(new IntPtr(value))).Append("\"}");
      }
    }
    string std = GetStdHandle(-10).ToInt64() + "," + GetStdHandle(-11).ToInt64() + "," +
      GetStdHandle(-12).ToInt64();
    File.WriteAllText(args[0], "{\"std\":[" + std + "],\"inheritable\":[" + inheritable + "]}");
  }
}
'@
