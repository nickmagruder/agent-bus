<#
  agent-bus Job Object helper (#175, D-C). `spawn.ts` runs it as
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File job-spawn.ps1 <spec>
  where <spec> is base64 of the JSON { file, args, cwd, envNames }.

  It creates the worker suspended, assigns it to a Job Object whose only
  limit is KILL_ON_JOB_CLOSE, resumes it, waits, and exits with the worker's
  exit code. When this process ends, however it ends, the job handle closes
  and every process left in the job dies.

  The worker inherits only this process's three std handles (a
  PROC_THREAD_ATTRIBUTE_HANDLE_LIST), so stdio is the broker's pipes with no
  relay, and no other handle leaks. Its environment holds exactly `envNames`,
  with values copied from this process's own environment (which `spawn.ts`
  set to the worker's), so nothing PowerShell adds, such as PSModulePath,
  passes on.

  stdout belongs to the worker: every PowerShell stream is kept off it, and
  errors go to stderr only, as `job-spawn: <step> failed <win32 error>`.
  Exit codes (spawn.ts HELPER_EXIT): 71 job setup failed, 72 CreateProcessW
  failed, 73 AssignProcessToJobObject failed (worker terminated first), 74
  ResumeThread failed (job terminated first); otherwise the worker's code.

  -FailAssignForTest skips AssignProcessToJobObject and takes its error path.
  It exists for tests/win/job-spawn.win.ts only; spawn.ts never passes it.
#>
param(
  [Parameter(Mandatory = $true, Position = 0)][string]$Spec,
  [switch]$FailAssignForTest
)

$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$VerbosePreference = 'SilentlyContinue'
$InformationPreference = 'SilentlyContinue'
$DebugPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$source = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace AgentBus {
  public sealed class HelperFailure : Exception {
    public readonly int Code;
    public readonly string Step;
    public readonly int Win32Error;
    /** A second `job-spawn:` line, when cleaning up after the failure failed too. */
    public string Also;

    public HelperFailure(int code, string step, int win32Error) : base(step) {
      Code = code;
      Step = step;
      Win32Error = win32Error;
    }
  }

  public static class JobSpawn {
    const int JobSetup = 71;
    const int CreateProcessFailed = 72;
    const int AssignFailed = 73;
    const int ResumeFailed = 74;

    const int JobObjectExtendedLimitInformation = 9;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const uint CREATE_SUSPENDED = 0x4;
    const uint CREATE_UNICODE_ENVIRONMENT = 0x400;
    const uint EXTENDED_STARTUPINFO_PRESENT = 0x80000;
    const int STARTF_USESTDHANDLES = 0x100;
    const uint HANDLE_FLAG_INHERIT = 0x1;
    const uint INFINITE = 0xFFFFFFFF;
    static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = new IntPtr(0x20002);

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
      public long PerProcessUserTimeLimit;
      public long PerJobUserTimeLimit;
      public uint LimitFlags;
      public UIntPtr MinimumWorkingSetSize;
      public UIntPtr MaximumWorkingSetSize;
      public uint ActiveProcessLimit;
      public UIntPtr Affinity;
      public uint PriorityClass;
      public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS {
      public ulong ReadOperationCount;
      public ulong WriteOperationCount;
      public ulong OtherOperationCount;
      public ulong ReadTransferCount;
      public ulong WriteTransferCount;
      public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
      public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
      public IO_COUNTERS IoInfo;
      public UIntPtr ProcessMemoryLimit;
      public UIntPtr JobMemoryLimit;
      public UIntPtr PeakProcessMemoryUsed;
      public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct STARTUPINFO {
      public int cb;
      public IntPtr lpReserved;
      public IntPtr lpDesktop;
      public IntPtr lpTitle;
      public int dwX;
      public int dwY;
      public int dwXSize;
      public int dwYSize;
      public int dwXCountChars;
      public int dwYCountChars;
      public int dwFillAttribute;
      public int dwFlags;
      public short wShowWindow;
      public short cbReserved2;
      public IntPtr lpReserved2;
      public IntPtr hStdInput;
      public IntPtr hStdOutput;
      public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct STARTUPINFOEX {
      public STARTUPINFO StartupInfo;
      public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION {
      public IntPtr hProcess;
      public IntPtr hThread;
      public int dwProcessId;
      public int dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(
      IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int length);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GetStdHandle(int which);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(
      IntPtr list, int count, int flags, ref IntPtr size);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(
      IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size,
      IntPtr previousValue, IntPtr returnSize);

    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr list);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(
      string applicationName, StringBuilder commandLine, IntPtr processAttributes,
      IntPtr threadAttributes, bool inheritHandles, uint creationFlags, IntPtr environment,
      string currentDirectory, ref STARTUPINFOEX startupInfo, out PROCESS_INFORMATION info);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr process, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    static HelperFailure Fail(int code, string step) {
      return new HelperFailure(code, step, Marshal.GetLastWin32Error());
    }

    /** One argument, quoted by the rules MSVCRT (and Node) parse argv with. */
    public static string QuoteArg(string arg) {
      if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return arg;
      var quoted = new StringBuilder("\"");
      int backslashes = 0;
      foreach (char c in arg) {
        if (c == '\\') {
          backslashes++;
        } else if (c == '"') {
          quoted.Append('\\', backslashes * 2 + 1).Append('"');
          backslashes = 0;
        } else {
          quoted.Append('\\', backslashes).Append(c);
          backslashes = 0;
        }
      }
      return quoted.Append('\\', backslashes * 2).Append('"').ToString();
    }

    /** argv[0] is parsed without escapes, so it is only quoted. */
    static string CommandLine(string file, string[] args) {
      var line = new StringBuilder("\"").Append(file).Append('"');
      foreach (string arg in args) line.Append(' ').Append(QuoteArg(arg));
      return line.ToString();
    }

    /** Exactly `names`, with this process's values, as a sorted Unicode block. */
    static string EnvironmentBlock(string[] names) {
      var values = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
      foreach (string name in names) {
        if (name.Length == 0 || name.IndexOf('=') >= 0 || name.IndexOf('\0') >= 0) {
          throw new HelperFailure(JobSetup, "environment", 0);
        }
        string value = Environment.GetEnvironmentVariable(name);
        if (value != null) values[name] = value;
      }
      var block = new StringBuilder();
      foreach (var entry in values) block.Append(entry.Key).Append('=').Append(entry.Value).Append('\0');
      if (block.Length == 0) block.Append('\0');
      return block.Append('\0').ToString();
    }

    /** The three std handles, inheritable and without duplicates. */
    static IntPtr[] StdHandles() {
      var handles = new List<IntPtr>();
      foreach (int which in new[] { -10, -11, -12 }) {
        IntPtr handle = GetStdHandle(which);
        if (handle == IntPtr.Zero || handle == new IntPtr(-1)) throw Fail(JobSetup, "GetStdHandle");
        if (!SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) {
          throw Fail(JobSetup, "SetHandleInformation");
        }
        if (!handles.Contains(handle)) handles.Add(handle);
      }
      return handles.ToArray();
    }

    public static int Run(string file, string[] args, string cwd, string[] envNames, bool failAssign) {
      IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
      if (job == IntPtr.Zero) throw Fail(JobSetup, "CreateJobObject");
      var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits,
          Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)))) {
        throw Fail(JobSetup, "SetInformationJobObject");
      }

      IntPtr[] std = StdHandles();
      IntPtr handleList = IntPtr.Zero;
      IntPtr attributes = IntPtr.Zero;
      IntPtr environment = IntPtr.Zero;
      bool attributesReady = false;
      try {
        handleList = Marshal.AllocHGlobal(IntPtr.Size * std.Length);
        for (int i = 0; i < std.Length; i++) Marshal.WriteIntPtr(handleList, i * IntPtr.Size, std[i]);
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        attributes = Marshal.AllocHGlobal(size);
        if (!InitializeProcThreadAttributeList(attributes, 1, 0, ref size)) {
          throw Fail(JobSetup, "InitializeProcThreadAttributeList");
        }
        attributesReady = true;
        if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handleList,
            new IntPtr(IntPtr.Size * std.Length), IntPtr.Zero, IntPtr.Zero)) {
          throw Fail(JobSetup, "UpdateProcThreadAttribute");
        }
        environment = Marshal.StringToHGlobalUni(EnvironmentBlock(envNames));

        var startup = new STARTUPINFOEX();
        startup.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = GetStdHandle(-10);
        startup.StartupInfo.hStdOutput = GetStdHandle(-11);
        startup.StartupInfo.hStdError = GetStdHandle(-12);
        startup.lpAttributeList = attributes;

        PROCESS_INFORMATION worker;
        if (!CreateProcessW(file, new StringBuilder(CommandLine(file, args)), IntPtr.Zero, IntPtr.Zero,
            true, CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
            environment, string.IsNullOrEmpty(cwd) ? null : cwd, ref startup, out worker)) {
          throw Fail(CreateProcessFailed, "CreateProcess");
        }

        // Assigned through CreateProcessW's own handle (full access), never by pid.
        if (failAssign || !AssignProcessToJobObject(job, worker.hProcess)) {
          HelperFailure failure = failAssign
            ? new HelperFailure(AssignFailed, "AssignProcessToJobObject", 0)
            : Fail(AssignFailed, "AssignProcessToJobObject");
          if (!TerminateProcess(worker.hProcess, (uint)AssignFailed)) {
            failure.Also = "TerminateProcess failed " + Marshal.GetLastWin32Error();
          }
          WaitForSingleObject(worker.hProcess, 5000);
          CloseHandle(worker.hThread);
          CloseHandle(worker.hProcess);
          throw failure;
        }
        if (ResumeThread(worker.hThread) == 0xFFFFFFFF) {
          HelperFailure failure = Fail(ResumeFailed, "ResumeThread");
          if (!TerminateJobObject(job, (uint)ResumeFailed)) {
            failure.Also = "TerminateJobObject failed " + Marshal.GetLastWin32Error();
          }
          CloseHandle(worker.hThread);
          CloseHandle(worker.hProcess);
          throw failure;
        }
        CloseHandle(worker.hThread);
        WaitForSingleObject(worker.hProcess, INFINITE);
        uint code;
        if (!GetExitCodeProcess(worker.hProcess, out code)) code = 1;
        CloseHandle(worker.hProcess);
        // The job handle stays open until this process exits: closing it then
        // kills whatever the worker left behind.
        return unchecked((int)code);
      } finally {
        if (attributesReady) DeleteProcThreadAttributeList(attributes);
        if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
        if (handleList != IntPtr.Zero) Marshal.FreeHGlobal(handleList);
        if (environment != IntPtr.Zero) Marshal.FreeHGlobal(environment);
      }
    }
  }
}
'@

$code = 71
try {
  try {
    $json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Spec))
    $request = ConvertFrom-Json -InputObject $json
    $file = $request.file
    $cwd = $request.cwd
    $workerArgs = @($request.args)
    $envNames = @($request.envNames)
    if (-not ($file -is [string]) -or $file.Length -eq 0 -or -not ($cwd -is [string])) { throw 'spec' }
    foreach ($item in $workerArgs + $envNames) { if (-not ($item -is [string])) { throw 'spec' } }
  } catch {
    [Console]::Error.WriteLine('job-spawn: spec failed 0')
    [Environment]::Exit(71)
  }
  try {
    Add-Type -TypeDefinition $source -Language CSharp
  } catch {
    # The helper's types never loaded, so the catch below can't name them.
    [Console]::Error.WriteLine('job-spawn: Add-Type failed 0')
    [Environment]::Exit(71)
  }
  $code = [AgentBus.JobSpawn]::Run($file, [string[]]$workerArgs, $cwd, [string[]]$envNames, $FailAssignForTest.IsPresent)
} catch {
  $failure = $_.Exception
  # Matched by name, which needs no loaded type.
  while ($null -ne $failure -and $failure.GetType().FullName -ne 'AgentBus.HelperFailure') { $failure = $failure.InnerException }
  if ($null -ne $failure) {
    [Console]::Error.WriteLine("job-spawn: $($failure.Step) failed $($failure.Win32Error)")
    if ($null -ne $failure.Also) { [Console]::Error.WriteLine("job-spawn: $($failure.Also)") }
    $code = $failure.Code
  } else {
    [Console]::Error.WriteLine("job-spawn: setup failed $($_.Exception.GetType().Name)")
    $code = 71
  }
}
[Environment]::Exit($code)
