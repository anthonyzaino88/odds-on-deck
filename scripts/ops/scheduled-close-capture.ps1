#requires -Version 5.1
<#
.SYNOPSIS
  One NFL and NHL close-capture pass for the Windows ops laptop.

.DESCRIPTION
  Runs from the repo root. Skips ET minutes 05-15 unless
  -NflKickoffOverride is set. The old Sunday/Saturday/weekday hour
  grid is replaced by a start-times gate: run only if a game in
  -StartTimesPath starts within the next 40 minutes. A missing,
  unreadable, or stale-day start-times file is START_TIMES_MISSING
  and the run continues.

  Holds a file lock so two runs cannot overlap. A node PID stored in
  that lock is stopped if it is still alive, and the Node child is
  placed in a kill-on-close job so an orphan dies with this process.
  The child is also killed at :04:50 ET, before the quiet window, and
  that deadline is passed to Node.

  Dry-runs first. Applies at most once, with --max-calls at most 10
  and --max-credits 150. Never retries.

  Daily usage defaults to admin\inbox\capture-usage-YYYY-MM-DD.txt
  (ET). Line 1 is calls used. Line 2 is cap=N (default -BaseCap 20).
  When remaining is 0 and an apply is needed, the cap goes up by 20
  if a game starts within 40 minutes (or an NFL game is in the
  20:11-20:20 ET window in override mode). No ceiling. If no game is
  close, log CAP_EXHAUSTED_NO_RAISE and exit 0. An empty or corrupt
  usage file is an error. Writes go to a temp file and rename into
  place. A YYYY-MM-DD.pending marker is written under the repo, or
  %LOCALAPPDATA%\OddsOnDeck when that write fails, immediately before
  the apply. It is removed when that apply is verified, and also on
  any exit that made no paid call. Later runs make no calls while
  either pending marker exists. The run exits non-zero even when both
  marker writes fail.

  CLI (PowerShell 5.1):
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ops/scheduled-close-capture.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ops/scheduled-close-capture.ps1 -DryRun
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ops/scheduled-close-capture.ps1 -NflKickoffOverride
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ops/scheduled-close-capture.ps1 -AdminRoot "C:\Users\joann\Desktop\odds on deck admin"

.PARAMETER DryRun
  Stop after the dry run. Does not apply, raise the cap, or change usage.
.PARAMETER DryRunOnly
  Alias of -DryRun.
.PARAMETER NflKickoffOverride
  Lift the :05-:15 ET skip. Run only if an NFL game starts 20:11-20:20
  ET today, and pass --nfl-kickoff-quiet-override to Node.
.PARAMETER AdminRoot
  Admin folder (inbox/ and logs/). Default:
  C:\Users\joann\Desktop\odds on deck admin
.PARAMETER NowOverride
  ISO timestamp used as "now" (tests). Skips the local TZ check.
#>
# Arguments are parsed by hand so an unexpected value is never echoed.
$DryRun = $false
$DryRunOnly = $false
$NflKickoffOverride = $false
$AdminRoot = 'C:\Users\joann\Desktop\odds on deck admin'
$StartTimesPath = $null
$StatusPath = $null
$UsagePath = $null
$RunLogDir = $null
$BaseCap = 20
$NodeCommand = 'node'
$NowOverride = $null
$badArgs = $false
$argList = @($args)
$argIndex = 0
while ($argIndex -lt $argList.Count) {
  $arg = [string]$argList[$argIndex]
  if ($arg -eq '-DryRun' -or $arg -eq '-DryRunOnly') {
    $DryRun = $true
    $DryRunOnly = $true
    $argIndex++
    continue
  }
  if ($arg -eq '-NflKickoffOverride') {
    $NflKickoffOverride = $true
    $argIndex++
    continue
  }
  if ($arg -eq '-AdminRoot' -and ($argIndex + 1) -lt $argList.Count) {
    $AdminRoot = [string]$argList[$argIndex + 1]
    $argIndex += 2
    continue
  }
  if ($arg -eq '-StartTimesPath' -and ($argIndex + 1) -lt $argList.Count) {
    $StartTimesPath = [string]$argList[$argIndex + 1]
    $argIndex += 2
    continue
  }
  if ($arg -eq '-StatusPath' -and ($argIndex + 1) -lt $argList.Count) {
    $StatusPath = [string]$argList[$argIndex + 1]
    $argIndex += 2
    continue
  }
  if ($arg -eq '-UsagePath' -and ($argIndex + 1) -lt $argList.Count) {
    $UsagePath = [string]$argList[$argIndex + 1]
    $argIndex += 2
    continue
  }
  if ($arg -eq '-RunLogDir' -and ($argIndex + 1) -lt $argList.Count) {
    $RunLogDir = [string]$argList[$argIndex + 1]
    $argIndex += 2
    continue
  }
  if ($arg -eq '-BaseCap' -and ($argIndex + 1) -lt $argList.Count) {
    $capRaw = [string]$argList[$argIndex + 1]
    if ($capRaw -notmatch '^\d+$') {
      $badArgs = $true
      $argIndex += 2
      continue
    }
    $BaseCap = [int]$capRaw
    $argIndex += 2
    continue
  }
  if ($arg -eq '-NodeCommand' -and ($argIndex + 1) -lt $argList.Count) {
    $NodeCommand = [string]$argList[$argIndex + 1]
    $argIndex += 2
    continue
  }
  if ($arg -eq '-NowOverride' -and ($argIndex + 1) -lt $argList.Count) {
    $NowOverride = [string]$argList[$argIndex + 1]
    $argIndex += 2
    continue
  }
  $badArgs = $true
  $argIndex++
}

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location -LiteralPath $repoRoot
$helper = Join-Path $PSScriptRoot 'close-capture-summary.mjs'
$utf8 = New-Object System.Text.UTF8Encoding $false

$script:JobTypeReady = $false
$script:IsWindowsOs = ($env:OS -eq 'Windows_NT')
if ($script:IsWindowsOs -and -not ('CloseCaptureJob' -as [type])) {
  try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CloseCaptureJob {
    const int JobObjectExtendedLimitInformation = 9;
    const uint KillOnJobClose = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    const uint CREATE_SUSPENDED = 0x00000004;
    const uint CREATE_NO_WINDOW = 0x08000000;
    const uint STARTF_USESTDHANDLES = 0x00000100;
    const uint GENERIC_WRITE = 0x40000000;
    const uint CREATE_ALWAYS = 2;
    const uint FILE_ATTRIBUTE_NORMAL = 0x80;
    const uint FILE_SHARE_READ = 0x00000001;
    static readonly System.IntPtr InvalidHandle = new System.IntPtr(-1);
    [StructLayout(LayoutKind.Explicit)]
    struct Limits {
        [FieldOffset(0)] public long PerProcessUserTimeLimit;
        [FieldOffset(8)] public long PerJobUserTimeLimit;
        [FieldOffset(16)] public uint LimitFlags;
        [FieldOffset(24)] public System.UIntPtr MinimumWorkingSetSize;
        [FieldOffset(32)] public System.UIntPtr MaximumWorkingSetSize;
        [FieldOffset(40)] public uint ActiveProcessLimit;
        [FieldOffset(48)] public System.UIntPtr Affinity;
        [FieldOffset(56)] public uint PriorityClass;
        [FieldOffset(60)] public uint SchedulingClass;
        [FieldOffset(64)] public ulong ReadOperationCount;
        [FieldOffset(72)] public ulong WriteOperationCount;
        [FieldOffset(80)] public ulong OtherOperationCount;
        [FieldOffset(88)] public ulong ReadTransferCount;
        [FieldOffset(96)] public ulong WriteTransferCount;
        [FieldOffset(104)] public ulong OtherTransferCount;
        [FieldOffset(112)] public System.UIntPtr ProcessMemoryLimit;
        [FieldOffset(120)] public System.UIntPtr JobMemoryLimit;
        [FieldOffset(128)] public System.UIntPtr PeakProcessMemoryUsed;
        [FieldOffset(136)] public System.UIntPtr PeakJobMemoryUsed;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern System.IntPtr CreateJobObject(System.IntPtr a, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(System.IntPtr job, int cls, System.IntPtr info, uint len);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(System.IntPtr job, System.IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(System.IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string app, string cmd, System.IntPtr pa, System.IntPtr ta, bool inherit, uint flags, System.IntPtr env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern System.IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disp, uint flags, System.IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(System.IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(System.IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(System.IntPtr handle, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(System.IntPtr process, out uint code);
    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_ATTRIBUTES {
        public int nLength;
        public System.IntPtr lpSecurityDescriptor;
        public int bInheritHandle;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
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
        public System.IntPtr lpReserved2;
        public System.IntPtr hStdInput;
        public System.IntPtr hStdOutput;
        public System.IntPtr hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION {
        public System.IntPtr hProcess;
        public System.IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }
    public sealed class SuspendedProcess {
        public System.IntPtr ProcessHandle;
        public System.IntPtr ThreadHandle;
        public int Pid;
        public bool Ok;
    }
    public static System.IntPtr CreateKillOnCloseJob() {
        if (System.IntPtr.Size != 8) return System.IntPtr.Zero;
        System.IntPtr handle = CreateJobObject(System.IntPtr.Zero, null);
        if (handle == System.IntPtr.Zero) return handle;
        Limits info = new Limits();
        info.LimitFlags = KillOnJobClose;
        int size = System.Runtime.InteropServices.Marshal.SizeOf(typeof(Limits));
        System.IntPtr ptr = System.Runtime.InteropServices.Marshal.AllocHGlobal(size);
        try {
            System.Runtime.InteropServices.Marshal.StructureToPtr(info, ptr, false);
            if (!SetInformationJobObject(handle, JobObjectExtendedLimitInformation, ptr, (uint)size)) {
                CloseHandle(handle);
                return System.IntPtr.Zero;
            }
        } finally {
            System.Runtime.InteropServices.Marshal.FreeHGlobal(ptr);
        }
        return handle;
    }
    public static bool Assign(System.IntPtr job, System.IntPtr process) {
        if (job == System.IntPtr.Zero || process == System.IntPtr.Zero) return false;
        return AssignProcessToJobObject(job, process);
    }
    public static SuspendedProcess StartSuspended(string application, string commandLine, string workingDirectory, string stdoutPath, string stderrPath) {
        var result = new SuspendedProcess();
        var sa = new SECURITY_ATTRIBUTES();
        sa.nLength = System.Runtime.InteropServices.Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
        sa.bInheritHandle = 1;
        System.IntPtr stdout = CreateFileW(stdoutPath, GENERIC_WRITE, FILE_SHARE_READ, ref sa, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, System.IntPtr.Zero);
        System.IntPtr stderr = CreateFileW(stderrPath, GENERIC_WRITE, FILE_SHARE_READ, ref sa, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, System.IntPtr.Zero);
        if (stdout == InvalidHandle || stderr == InvalidHandle || stdout == System.IntPtr.Zero || stderr == System.IntPtr.Zero) {
            if (stdout != InvalidHandle && stdout != System.IntPtr.Zero) CloseHandle(stdout);
            if (stderr != InvalidHandle && stderr != System.IntPtr.Zero) CloseHandle(stderr);
            return result;
        }
        var si = new STARTUPINFO();
        si.cb = System.Runtime.InteropServices.Marshal.SizeOf(typeof(STARTUPINFO));
        si.dwFlags = (int)STARTF_USESTDHANDLES;
        si.hStdInput = System.IntPtr.Zero;
        si.hStdOutput = stdout;
        si.hStdError = stderr;
        PROCESS_INFORMATION pi;
        bool created = CreateProcessW(application, commandLine, System.IntPtr.Zero, System.IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_NO_WINDOW, System.IntPtr.Zero, workingDirectory, ref si, out pi);
        CloseHandle(stdout);
        CloseHandle(stderr);
        if (!created) return result;
        result.ProcessHandle = pi.hProcess;
        result.ThreadHandle = pi.hThread;
        result.Pid = pi.dwProcessId;
        result.Ok = pi.dwProcessId > 0 && pi.hProcess != System.IntPtr.Zero && pi.hThread != System.IntPtr.Zero;
        return result;
    }
    public static bool Resume(System.IntPtr thread) {
        if (thread == System.IntPtr.Zero) return false;
        uint previous = ResumeThread(thread);
        return previous != 0xFFFFFFFFu;
    }
    public static bool Kill(System.IntPtr process) {
        if (process == System.IntPtr.Zero) return false;
        return TerminateProcess(process, 1);
    }
    public static uint Wait(System.IntPtr process, int milliseconds) {
        if (process == System.IntPtr.Zero || milliseconds < 0) return 0xFFFFFFFFu;
        return WaitForSingleObject(process, (uint)milliseconds);
    }
    public static int ExitCode(System.IntPtr process) {
        uint code;
        if (!GetExitCodeProcess(process, out code)) return 1;
        return unchecked((int)code);
    }
    public static void Release(SuspendedProcess proc) {
        if (proc == null) return;
        if (proc.ThreadHandle != System.IntPtr.Zero) {
            CloseHandle(proc.ThreadHandle);
            proc.ThreadHandle = System.IntPtr.Zero;
        }
        if (proc.ProcessHandle != System.IntPtr.Zero) {
            CloseHandle(proc.ProcessHandle);
            proc.ProcessHandle = System.IntPtr.Zero;
        }
    }
}
'@
    $script:JobTypeReady = $true
  } catch {
    $script:JobTypeReady = $false
  }
} elseif ($script:IsWindowsOs -and ('CloseCaptureJob' -as [type])) {
  $script:JobTypeReady = $true
}

function Write-CloseLog {
  param(
    [string]$Line,
    [string]$Day
  )
  if (-not $Line) { return }
  $dir = Join-Path $repoRoot '.local\logs'
  if (-not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Path $dir | Out-Null
  }
  $name = if ($Day) { "close-capture-$Day.log" } else { 'close-capture-unknown.log' }
  $path = Join-Path $dir $name
  [System.IO.File]::AppendAllText($path, ($Line + "`r`n"), $utf8)
  Write-Output $Line
}

function Invoke-Helper {
  param(
    [string[]]$HelperArgs,
    [string]$StdinText
  )
  $preference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $code = -999
  $raw = $null
  try {
    if ($null -eq $StdinText) {
      $global:LASTEXITCODE = -999
      $raw = & node $helper @HelperArgs 2>$null
    } else {
      $global:LASTEXITCODE = -999
      $raw = $StdinText | & node $helper @HelperArgs 2>$null
    }
    if ($global:LASTEXITCODE -ne 0) {
      $code = -999
      if ($null -ne $global:LASTEXITCODE) { $code = $global:LASTEXITCODE }
    } else {
      $code = 0
    }
  } finally {
    $ErrorActionPreference = $preference
  }
  return @{
    Code = $code
    Text = (($raw | Out-String).Trim())
  }
}

function Write-BlockedMarker {
  param(
    [string]$MarkerPath,
    [string]$Body = "usage-blocked`r`n"
  )
  $dir = Split-Path -Parent $MarkerPath
  $tmp = Join-Path $dir ('.blocked.' + [guid]::NewGuid().ToString('n') + '.tmp')
  try {
    [System.IO.File]::WriteAllText($tmp, $Body, $utf8)
    if (Test-Path -LiteralPath $MarkerPath) {
      Remove-Item -LiteralPath $tmp -Force
      return
    }
    [System.IO.File]::Move($tmp, $MarkerPath)
  } catch {
    if (Test-Path -LiteralPath $tmp) {
      Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
    throw
  }
}

function Write-MarkerLog {
  param([string]$Line)
  $logged = $false
  try {
    Write-CloseLog -Line $Line -Day $day | Out-Null
    $logged = $true
  } catch {
    $script:markerLogFailed = $_.Exception.Message
    $logged = $false
  }
  return $logged
}

function Save-MarkerPair {
  param(
    [string]$Primary,
    [string]$Fallback,
    [string]$Body,
    [string]$Label
  )
  $landed = $false
  try {
    Write-BlockedMarker -MarkerPath $Primary -Body $Body
    if (Test-Path -LiteralPath $Primary) { $landed = $true }
  } catch {
    $primaryError = $_.Exception.Message
    if (-not $primaryError) { $primaryError = 'marker write failed' }
    Write-MarkerLog -Line ("CLOSE_CAPTURE_STATUS=failed reason=usage-blocked marker=$Label-primary detail=" + ($primaryError -replace '[\r\n]+', ' ')) | Out-Null
  }
  if (-not $landed -and $Fallback) {
    try {
      $fallbackDir = Split-Path -Parent $Fallback
      if (-not (Test-Path -LiteralPath $fallbackDir)) {
        New-Item -ItemType Directory -Path $fallbackDir | Out-Null
      }
      Write-BlockedMarker -MarkerPath $Fallback -Body $Body
      if (Test-Path -LiteralPath $Fallback) { $landed = $true }
    } catch {
      $fallbackError = $_.Exception.Message
      if (-not $fallbackError) { $fallbackError = 'marker write failed' }
      Write-MarkerLog -Line ("CLOSE_CAPTURE_STATUS=failed reason=usage-blocked marker=$Label-fallback detail=" + ($fallbackError -replace '[\r\n]+', ' ')) | Out-Null
    }
  }
  return $landed
}

function Remove-PendingMarker {
  foreach ($path in @($pendingMarker, $fallbackPending)) {
    if ($path -and (Test-Path -LiteralPath $path)) {
      Remove-Item -LiteralPath $path -Force
    }
  }
}

function Test-UsageFile {
  param(
    [string]$File,
    [string]$Calls,
    [string]$Cap,
    [string]$Day,
    [string]$RunId
  )
  $checked = Convert-HelperJson (Invoke-Helper -HelperArgs @(
    'confirm-usage', '--file', $File,
    '--calls', $Calls,
    '--cap', $Cap,
    '--day', $Day,
    '--run', $RunId
  ))
  return [bool]($checked -and $checked.ok)
}

function Convert-HelperJson {
  param($Result)
  if (-not $Result -or $Result.Code -ne 0 -or -not $Result.Text) { return $null }
  try {
    return ($Result.Text | ConvertFrom-Json)
  } catch {
    return $null
  }
}

function Read-LockText {
  param($Lock)
  $len = [int]$Lock.Length
  if ($len -le 0) { return '' }
  $buf = New-Object byte[] $len
  $Lock.Position = 0
  [void]$Lock.Read($buf, 0, $len)
  return $utf8.GetString($buf)
}

function Write-LockPid {
  param($Lock, [int]$ProcessId, [string]$StartTicks)
  $bytes = $utf8.GetBytes("pid=$ProcessId`r`nstartTicks=$StartTicks`r`n")
  $Lock.SetLength(0)
  $Lock.Position = 0
  $Lock.Write($bytes, 0, $bytes.Length)
  $Lock.Flush()
}

function Clear-LockPid {
  param($Lock)
  if (-not $Lock) { return }
  $Lock.SetLength(0)
  $Lock.Flush()
}

function Stop-OrphanedNode {
  [CmdletBinding(SupportsShouldProcess = $true)]
  param($Lock)
  $text = Read-LockText -Lock $Lock
  $pidMatch = [regex]::Match($text, '(?m)^pid=(\d+)\s*$')
  $tickMatch = [regex]::Match($text, '(?m)^startTicks=(\d+)\s*$')
  if (-not $pidMatch.Success -or -not $tickMatch.Success) { return }
  $oldId = [int]$pidMatch.Groups[1].Value
  if ($oldId -le 0 -or $oldId -eq $PID) { return }
  $proc = Get-Process -Id $oldId -ErrorAction SilentlyContinue
  if (-not $proc -or $proc.ProcessName -ne 'node') { return }
  $actualTicks = [string]$proc.StartTime.ToUniversalTime().Ticks
  $decision = Convert-HelperJson (Invoke-Helper -HelperArgs @(
    'orphan-match', '--pid', ([string]$oldId), '--start-ticks', $actualTicks
  ) -StdinText $text)
  if ($decision -and $decision.kill -and $PSCmdlet.ShouldProcess("pid=$oldId", 'Stop orphaned node')) {
    Stop-Process -Id $oldId -Force -ErrorAction SilentlyContinue
  }
}

function Get-CallCeiling {
  $raw = [string]$env:CLOSE_CAPTURE_CALL_CEILING
  if ([string]::IsNullOrWhiteSpace($raw)) { return '80' }
  if ($raw -notmatch '^\d+$') { return $null }
  return $raw
}

function Format-ProcessArgument {
  param([string]$Text)
  if ($Text -notmatch '[\s"]') { return $Text }
  return '"' + ($Text -replace '"', '\"') + '"'
}

function Get-EasternTimeZone {
  try {
    return [System.TimeZoneInfo]::FindSystemTimeZoneById('Eastern Standard Time')
  } catch {
    return [System.TimeZoneInfo]::FindSystemTimeZoneById('America/New_York')
  }
}

function Get-UtcNowDate {
  if ($NowOverride) {
    try {
      $parsed = [datetimeoffset]::Parse($NowOverride)
      return $parsed.UtcDateTime
    } catch {
      return $null
    }
  }
  return [datetime]::UtcNow
}

function Get-EasternClock {
  $tz = Get-EasternTimeZone
  $utc = Get-UtcNowDate
  if ($null -eq $utc) { return $null }
  if ($utc.Kind -ne [datetimekind]::Utc) {
    $utc = [datetime]::SpecifyKind($utc, [datetimekind]::Utc)
  }
  $et = [System.TimeZoneInfo]::ConvertTimeFromUtc($utc, $tz)
  $minute = [int]$et.Minute
  $quiet = $false
  if ($minute -ge 5 -and $minute -le 15) { $quiet = $true }
  return @{
    Utc = $utc
    Et = $et
    date = $et.ToString('yyyy-MM-dd')
    hour = [int]$et.Hour
    minute = $minute
    second = [int]$et.Second
    quiet = $quiet
    stamp = $et.ToString('yyyy-MM-dd HH:mm:ss') + ' ET'
  }
}

function Write-AtomicText {
  param(
    [string]$Path,
    [string]$Text
  )
  $dir = Split-Path -Parent $Path
  if ($dir -and -not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Path $dir | Out-Null
  }
  $tmp = Join-Path $dir ('.' + [guid]::NewGuid().ToString('n') + '.tmp')
  try {
    [System.IO.File]::WriteAllText($tmp, $Text, $utf8)
    if (Test-Path -LiteralPath $Path) {
      Remove-Item -LiteralPath $Path -Force
    }
    [System.IO.File]::Move($tmp, $Path)
  } catch {
    if (Test-Path -LiteralPath $tmp) {
      Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
    throw
  }
}

function ConvertTo-RunJson {
  param($Record)
  return (($Record | ConvertTo-Json -Compress -Depth 6) + '')
}

function Write-RunRecord {
  param(
    $Record,
    [string]$Day
  )
  $json = ConvertTo-RunJson -Record $Record
  if ($script:StatusPathResolved) {
    try {
      Write-AtomicText -Path $script:StatusPathResolved -Text ($json + "`n")
    } catch {
      Write-CloseLog -Line ('STATUS_WRITE_FAILED reason=' + ($_.Exception.Message -replace '[\r\n]+', ' ')) -Day $Day | Out-Null
    }
  }
  if ($script:RunLogDirResolved) {
    try {
      if (-not (Test-Path -LiteralPath $script:RunLogDirResolved)) {
        New-Item -ItemType Directory -Path $script:RunLogDirResolved | Out-Null
      }
      $jsonl = Join-Path $script:RunLogDirResolved ('close-capture-runs-' + $Day + '.jsonl')
      [System.IO.File]::AppendAllText($jsonl, ($json.Trim() + "`n"), $utf8)
    } catch {
      Write-CloseLog -Line ('RUNLOG_WRITE_FAILED reason=' + ($_.Exception.Message -replace '[\r\n]+', ' ')) -Day $Day | Out-Null
    }
  }
}

function New-RunRecord {
  param(
    [string]$Mode,
    [string]$Reason,
    [string]$Status = 'skipped',
    [int]$PlannedCalls = 0,
    [int]$CallsUsed = 0,
    [int]$UsedToday = 0,
    [int]$Cap = 0,
    [bool]$CapRaised = $false,
    [int]$CapFrom = 0,
    [int]$CapTo = 0,
    [int]$Captured = 0,
    [int]$GameLineInserted = 0,
    [int]$GameLineSkipped = 0,
    [int]$GameLineFailed = 0,
    [int]$Credits = 0,
    [string]$Alerts = '',
    [int]$ProcessExit = 0
  )
  $finished = (Get-UtcNowDate)
  if ($null -eq $finished) { $finished = [datetime]::UtcNow }
  $record = New-Object PSObject
  $record | Add-Member -NotePropertyName runStartedAt -NotePropertyValue $script:RunStartedAtIso
  $record | Add-Member -NotePropertyName runFinishedAt -NotePropertyValue $finished.ToString('o')
  $record | Add-Member -NotePropertyName mode -NotePropertyValue $Mode
  $record | Add-Member -NotePropertyName reason -NotePropertyValue $Reason
  $record | Add-Member -NotePropertyName plannedCalls -NotePropertyValue $PlannedCalls
  $record | Add-Member -NotePropertyName callsUsed -NotePropertyValue $CallsUsed
  $record | Add-Member -NotePropertyName usedToday -NotePropertyValue $UsedToday
  $record | Add-Member -NotePropertyName cap -NotePropertyValue $Cap
  $record | Add-Member -NotePropertyName capRaised -NotePropertyValue ([bool]$CapRaised)
  $record | Add-Member -NotePropertyName capRaisedFrom -NotePropertyValue $CapFrom
  $record | Add-Member -NotePropertyName capRaisedTo -NotePropertyValue $CapTo
  $record | Add-Member -NotePropertyName captured -NotePropertyValue $Captured
  $record | Add-Member -NotePropertyName gameLineInserted -NotePropertyValue $GameLineInserted
  $record | Add-Member -NotePropertyName gameLineSkipped -NotePropertyValue $GameLineSkipped
  $record | Add-Member -NotePropertyName gameLineFailed -NotePropertyValue $GameLineFailed
  $record | Add-Member -NotePropertyName credits -NotePropertyValue $Credits
  $record | Add-Member -NotePropertyName alerts -NotePropertyValue $Alerts
  $record | Add-Member -NotePropertyName processExit -NotePropertyValue $ProcessExit
  $record | Add-Member -NotePropertyName status -NotePropertyValue $Status
  return $record
}

function Read-FooterInt {
  param(
    [string]$Text,
    [string]$Name
  )
  $pattern = '(?m)(?:^|[\r\n])' + [regex]::Escape($Name) + '=(\d+)'
  $match = [regex]::Match([string]$Text, $pattern)
  if (-not $match.Success) { return 0 }
  return [int]$match.Groups[1].Value
}

function Read-FooterAlerts {
  param([string]$Text)
  $match = [regex]::Match([string]$Text, '(?m)^CLOSE_CAPTURE_ALERTS\s+(.+)$')
  if ($match.Success) { return $match.Groups[1].Value.Trim() }
  return ''
}

function Read-GameLineTotals {
  param([string]$Text)
  $inserted = 0
  $skipped = 0
  $failed = 0
  $re = [regex]'(?m)^\s*game-line\s+\S.*\bproposed=\d+\s+inserted=(\d+)\s+skipped=(\d+)\s+failed=(\d+)'
  foreach ($match in $re.Matches([string]$Text)) {
    $inserted += [int]$match.Groups[1].Value
    $skipped += [int]$match.Groups[2].Value
    $failed += [int]$match.Groups[3].Value
  }
  if ($inserted -eq 0) { $inserted = Read-FooterInt -Text $Text -Name 'game_line_inserted' }
  if ($skipped -eq 0) { $skipped = Read-FooterInt -Text $Text -Name 'game_line_skipped' }
  if ($failed -eq 0) { $failed = Read-FooterInt -Text $Text -Name 'game_line_failed' }
  return @{
    Inserted = $inserted
    Skipped = $skipped
    Failed = $failed
  }
}

function Get-StartTimesDecision {
  param(
    [string]$Path,
    [datetime]$NowUtc,
    [string]$Day,
    [bool]$Override
  )
  $missing = $false
  $doc = $null
  if (-not $Path -or -not (Test-Path -LiteralPath $Path)) {
    $missing = $true
  } else {
    try {
      $raw = [System.IO.File]::ReadAllText($Path)
      $doc = $raw | ConvertFrom-Json
      if (-not $doc -or [string]$doc.dayKey -ne $Day) {
        $missing = $true
      }
    } catch {
      $missing = $true
    }
  }
  if ($missing) {
    return @{
      Missing = $true
      Run = $true
      SoonCount = 0
      NflWindowCount = 0
      Reason = 'START_TIMES_MISSING'
    }
  }
  $games = @()
  if ($doc.games) { $games = @($doc.games) }
  $soon = 0
  $nflWindow = 0
  $horizon = $NowUtc.AddMinutes(40)
  foreach ($game in $games) {
    if (-not $game.startET) { continue }
    $start = $null
    try {
      $start = [datetimeoffset]::Parse([string]$game.startET)
    } catch {
      continue
    }
    $startUtc = $start.UtcDateTime
    if ($startUtc -gt $NowUtc -and $startUtc -le $horizon) {
      $soon++
    }
    $sport = [string]$game.sport
    $startEt = [System.TimeZoneInfo]::ConvertTimeFromUtc($startUtc, (Get-EasternTimeZone))
    if ($sport.ToLower() -eq 'nfl' -and $startEt.ToString('yyyy-MM-dd') -eq $Day) {
      $hm = ($startEt.Hour * 60) + $startEt.Minute
      if ($hm -ge ((20 * 60) + 11) -and $hm -le ((20 * 60) + 20)) {
        $nflWindow++
      }
    }
  }
  if ($Override) {
    return @{
      Missing = $false
      Run = ($nflWindow -gt 0)
      SoonCount = $soon
      NflWindowCount = $nflWindow
      Reason = $(if ($nflWindow -gt 0) { 'nfl-window' } else { 'SKIP_NO_GAME_SOON' })
    }
  }
  return @{
    Missing = $false
    Run = ($soon -gt 0)
    SoonCount = $soon
    NflWindowCount = $nflWindow
    Reason = $(if ($soon -gt 0) { 'game-soon' } else { 'SKIP_NO_GAME_SOON' })
  }
}

function Test-UseJobObjects {
  if (-not $script:JobTypeReady) { return $false }
  if (-not $script:IsWindowsOs) { return $false }
  if ($NowOverride) { return $false }
  if ($NodeCommand -ne 'node') { return $false }
  return $true
}

function Resolve-NodeExecutable {
  if ([string]::IsNullOrWhiteSpace($NodeCommand)) {
    throw 'node command missing'
  }
  if (Test-Path -LiteralPath $NodeCommand) {
    return (Resolve-Path -LiteralPath $NodeCommand).Path
  }
  $cmd = Get-Command $NodeCommand -ErrorAction Stop
  return $cmd.Source
}

function Invoke-NodeCaptureDirect {
  param(
    [string[]]$NodeArgs,
    [string]$DeadlineIso
  )
  $argList = @($NodeArgs) + @('--deadline', $DeadlineIso)
  $exe = $null
  if ($NodeCommand -match '\.(js|mjs)$') {
    $exe = (Get-Command node -ErrorAction Stop).Source
    $argList = @($NodeCommand) + $argList
  } else {
    $exe = Resolve-NodeExecutable
  }
  $preference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $code = 1
  $raw = $null
  try {
    $global:LASTEXITCODE = -999
    $raw = & $exe @argList 2>&1
    if ($null -ne $global:LASTEXITCODE) {
      $code = $global:LASTEXITCODE
    } else {
      $code = -999
    }
  } finally {
    $ErrorActionPreference = $preference
  }
  return @{
    Code = $code
    Text = (($raw | Out-String))
    TimedOut = $false
    Aborted = $false
    ReadFailed = $false
  }
}

function Get-DeadlineRemaining {
  param([string]$DeadlineIso)
  $left = Convert-HelperJson (Invoke-Helper -HelperArgs @('remaining', '--deadline', $DeadlineIso))
  if (-not $left -or -not $left.ok) { return [int64]0 }
  return [int64]$left.remainingMs
}

function Wait-CapturedExit {
  param($Started)
  if (-not $Started -or $Started.ProcessHandle -eq [IntPtr]::Zero) { return $false }
  [CloseCaptureJob]::Kill($Started.ProcessHandle) | Out-Null
  if ($Started.Pid -gt 0) {
    Stop-Process -Id $Started.Pid -Force -ErrorAction SilentlyContinue
  }
  return ([CloseCaptureJob]::Wait($Started.ProcessHandle, 30000) -eq 0)
}

function Invoke-NodeCapture {
  param(
    [string[]]$NodeArgs,
    [string]$DeadlineIso,
    $Lock,
    [IntPtr]$JobHandle
  )
  if (-not (Test-UseJobObjects)) {
    return Invoke-NodeCaptureDirect -NodeArgs $NodeArgs -DeadlineIso $DeadlineIso
  }
  $outFile = Join-Path $repoRoot ('.local\logs\close-capture-node-{0}.out' -f ([guid]::NewGuid().ToString('n')))
  $errFile = Join-Path $repoRoot ('.local\logs\close-capture-node-{0}.err' -f ([guid]::NewGuid().ToString('n')))
  $argList = @($NodeArgs) + @('--deadline', $DeadlineIso)
  $timedOut = $false
  $aborted = $false
  $code = 1
  $text = ''
  $started = $null
  $recorded = $false
  $storedTicks = ''
  $readFailed = $false
  $exitConfirmed = $false
  try {
    if ($JobHandle -eq [IntPtr]::Zero) {
      return @{ Code = 1; Text = ''; TimedOut = $false; Aborted = $true }
    }
    $beforeStart = Get-DeadlineRemaining -DeadlineIso $DeadlineIso
    if ($beforeStart -le 0) {
      return @{ Code = 1; Text = ''; TimedOut = $true; Aborted = $false }
    }
    $nodeExe = Resolve-NodeExecutable
    $command = ((@($nodeExe) + $argList) | ForEach-Object { Format-ProcessArgument $_ }) -join ' '
    # Same order as containCapturedChild: suspended, assign, record, resume.
    $started = [CloseCaptureJob]::StartSuspended($nodeExe, $command, $repoRoot, $outFile, $errFile)
    if (-not $started.Ok) {
      return @{ Code = 1; Text = ''; TimedOut = $false; Aborted = $true }
    }
    $assigned = [CloseCaptureJob]::Assign($JobHandle, $started.ProcessHandle)
    if (-not $assigned) {
      $exitConfirmed = Wait-CapturedExit -Started $started
      $aborted = $true
      return @{ Code = 1; Text = ''; TimedOut = $false; Aborted = $true; ReadFailed = $true }
    }
    $live = Get-Process -Id $started.Pid -ErrorAction SilentlyContinue
    if (-not $live -or $live.ProcessName -ne 'node') {
      $exitConfirmed = Wait-CapturedExit -Started $started
      $aborted = $true
      return @{ Code = 1; Text = ''; TimedOut = $false; Aborted = $true; ReadFailed = $true }
    }
    $storedTicks = [string]$live.StartTime.ToUniversalTime().Ticks
    Write-LockPid -Lock $Lock -ProcessId $started.Pid -StartTicks $storedTicks
    $recorded = $true
    $resumed = [CloseCaptureJob]::Resume($started.ThreadHandle)
    if (-not $resumed) {
      $exitConfirmed = Wait-CapturedExit -Started $started
      $aborted = $true
      return @{ Code = 1; Text = ''; TimedOut = $false; Aborted = $true; ReadFailed = $true }
    }
    $remaining = Get-DeadlineRemaining -DeadlineIso $DeadlineIso
    if ($remaining -le 0) {
      $timedOut = $true
      $code = 1
      $exitConfirmed = Wait-CapturedExit -Started $started
    } else {
      $waitMs = [int][Math]::Min(2147483647, $remaining)
      $wait = [CloseCaptureJob]::Wait($started.ProcessHandle, $waitMs)
      if ($wait -ne 0) {
        $timedOut = $true
        $code = 1
        # Same order as settleCapturedChild: kill, confirm exit, then read.
        $exitConfirmed = Wait-CapturedExit -Started $started
      } else {
        $code = [CloseCaptureJob]::ExitCode($started.ProcessHandle)
        $exitConfirmed = $true
      }
    }
    if ($exitConfirmed) {
      try {
        $stdout = ''
        $stderr = ''
        if (Test-Path -LiteralPath $outFile) { $stdout = [System.IO.File]::ReadAllText($outFile) }
        if (Test-Path -LiteralPath $errFile) { $stderr = [System.IO.File]::ReadAllText($errFile) }
        $text = $stdout + $stderr
      } catch {
        $readFailed = $true
        $text = ''
      }
    } else {
      $readFailed = $true
      $text = ''
    }
  } finally {
    # Ownership and handles are dropped only after the exit is confirmed
    # and the output read above has finished.
    if ($exitConfirmed) {
      if ($recorded) { Clear-LockPid -Lock $Lock }
      if ($started) { [CloseCaptureJob]::Release($started) }
      if (Test-Path -LiteralPath $outFile) { Remove-Item -LiteralPath $outFile -Force -ErrorAction SilentlyContinue }
      if (Test-Path -LiteralPath $errFile) { Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue }
    }
  }
  return @{ Code = $code; Text = $text; TimedOut = $timedOut; Aborted = $aborted; ReadFailed = $readFailed }
}

$script:RunStartedAtIso = [datetime]::UtcNow.ToString('o')
$clock = Get-EasternClock
if (-not $clock) {
  Write-CloseLog -Line 'CLOSE_CAPTURE_STATUS=failed reason=clock errors=1' -Day 'unknown'
  exit 0
}
$day = [string]$clock.date
$script:RunStartedAtIso = $clock.Utc.ToString('o')

if (-not $StartTimesPath) { $StartTimesPath = Join-Path $AdminRoot 'inbox\start-times.json' }
if (-not $StatusPath) { $StatusPath = Join-Path $AdminRoot 'inbox\capture-status.json' }
if (-not $UsagePath) { $UsagePath = Join-Path $AdminRoot ('inbox\capture-usage-' + $day + '.txt') }
if (-not $RunLogDir) { $RunLogDir = Join-Path $AdminRoot 'logs' }
$script:StatusPathResolved = $StatusPath
$script:RunLogDirResolved = $RunLogDir

function Complete-Skip {
  param(
    [string]$Reason,
    [string]$LogLine,
    [string]$Status = 'skipped',
    [int]$ExitCode = 0,
    [int]$Cap = 0,
    [int]$UsedToday = 0
  )
  if ($LogLine) {
    Write-CloseLog -Line $LogLine -Day $day
  }
  $mode = 'skip'
  $record = New-RunRecord -Mode $mode -Reason $Reason -Status $Status -Cap $Cap -UsedToday $UsedToday -CapFrom $Cap -CapTo $Cap -ProcessExit $ExitCode
  Write-RunRecord -Record $record -Day $day
  exit $ExitCode
}

$checkLocalTz = $script:IsWindowsOs -and -not $NowOverride
if ($checkLocalTz -and [System.TimeZoneInfo]::Local.Id -ne 'Eastern Standard Time') {
  $badTz = Invoke-Helper -HelperArgs @('line', '--reason', 'timezone', '--status', 'failed')
  Complete-Skip -Reason 'timezone' -LogLine $badTz.Text -Status 'failed'
}

if ($badArgs) {
  $failed = Invoke-Helper -HelperArgs @('line', '--reason', 'bad-args')
  Complete-Skip -Reason 'bad-args' -LogLine $failed.Text
}

if ($checkLocalTz) {
  $tz = Convert-HelperJson (Invoke-Helper -HelperArgs @('assert-tz', '--id', [System.TimeZoneInfo]::Local.Id))
  if (-not $tz -or -not $tz.ok) {
    $badTz = Invoke-Helper -HelperArgs @('line', '--reason', 'timezone', '--status', 'failed')
    Complete-Skip -Reason 'timezone' -LogLine $badTz.Text -Status 'failed'
  }
}

if ($clock.quiet -and -not $NflKickoffOverride) {
  $quietLine = Invoke-Helper -HelperArgs @('line', '--reason', 'quiet')
  Complete-Skip -Reason 'quiet' -LogLine $quietLine.Text
}

$startTimes = Get-StartTimesDecision -Path $StartTimesPath -NowUtc $clock.Utc -Day $day -Override $NflKickoffOverride
if ($startTimes.Missing) {
  Write-CloseLog -Line 'START_TIMES_MISSING' -Day $day
} elseif (-not $startTimes.Run) {
  Write-CloseLog -Line 'SKIP_NO_GAME_SOON' -Day $day
  Complete-Skip -Reason 'SKIP_NO_GAME_SOON' -LogLine $null
}

$ceiling = Get-CallCeiling
if ($null -eq $ceiling) { $ceiling = '999999' }

$deadlineIso = ''
if ($NowOverride) {
  $deadlineIso = $clock.Utc.AddHours(1).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss") + 'Z'
} else {
  $deadline = Convert-HelperJson (Invoke-Helper -HelperArgs @('deadline'))
  if ($deadline) { $deadlineIso = [string]$deadline.iso }
}
if (-not $NowOverride -and (-not $deadlineIso -or (Get-DeadlineRemaining -DeadlineIso $deadlineIso) -le 0)) {
  $due = Invoke-Helper -HelperArgs @('line', '--reason', 'deadline', '--status', 'failed')
  Complete-Skip -Reason 'deadline' -LogLine $due.Text -Status 'failed'
}

$usageDir = Join-Path $repoRoot '.local\clv-capture-calls'
if (-not (Test-Path -LiteralPath $usageDir)) {
  New-Item -ItemType Directory -Path $usageDir | Out-Null
}
$logDir = Join-Path $repoRoot '.local\logs'
if (-not (Test-Path -LiteralPath $logDir)) {
  New-Item -ItemType Directory -Path $logDir | Out-Null
}
$usageFile = $UsagePath
$usageInboxDir = Split-Path -Parent $usageFile
if ($usageInboxDir -and -not (Test-Path -LiteralPath $usageInboxDir)) {
  New-Item -ItemType Directory -Path $usageInboxDir | Out-Null
}
$blockedMarker = Join-Path $usageDir ($day + '.blocked')
$pendingMarker = Join-Path $usageDir ($day + '.pending')
$fallbackRoot = $env:LOCALAPPDATA
if (-not $fallbackRoot) { $fallbackRoot = [Environment]::GetFolderPath('LocalApplicationData') }
$fallbackMarker = ''
$fallbackPending = ''
if ($fallbackRoot) {
  $fallbackDir = Join-Path $fallbackRoot 'OddsOnDeck'
  $fallbackMarker = Join-Path $fallbackDir ($day + '.blocked')
  $fallbackPending = Join-Path $fallbackDir ($day + '.pending')
}
$runId = [guid]::NewGuid().ToString('n')
$lockPath = Join-Path $usageDir 'close-capture.lock'
$lock = $null
$jobHandle = [IntPtr]::Zero
try {
  $lock = [System.IO.File]::Open(
    $lockPath,
    [System.IO.FileMode]::OpenOrCreate,
    [System.IO.FileAccess]::ReadWrite,
    [System.IO.FileShare]::None
  )
} catch {
  $locked = Invoke-Helper -HelperArgs @('line', '--reason', 'locked')
  Complete-Skip -Reason 'locked' -LogLine $locked.Text
}

try {
  $dayBlocked = $false
  foreach ($markerPath in @($blockedMarker, $fallbackMarker, $pendingMarker, $fallbackPending)) {
    if ($markerPath -and (Test-Path -LiteralPath $markerPath)) { $dayBlocked = $true }
  }
  if ($dayBlocked) {
    $blockedLine = Invoke-Helper -HelperArgs @('line', '--reason', 'usage-blocked', '--status', 'failed')
    Complete-Skip -Reason 'usage-blocked' -LogLine $blockedLine.Text -Status 'failed' -ExitCode 1
  }
  Stop-OrphanedNode -Lock $lock
  if (Test-UseJobObjects) {
    $jobHandle = [CloseCaptureJob]::CreateKillOnCloseJob()
    if ($jobHandle -eq [IntPtr]::Zero) {
      $noJob = Invoke-Helper -HelperArgs @('line', '--reason', 'job', '--status', 'failed')
      Complete-Skip -Reason 'job' -LogLine $noJob.Text -Status 'failed'
    }
  }

  $usage = Convert-HelperJson (Invoke-Helper -HelperArgs @('read-usage', '--file', $usageFile))
  if (-not $usage -or -not $usage.ok) {
    $badUsage = Invoke-Helper -HelperArgs @('line', '--reason', 'usage-unreadable', '--status', 'failed')
    Complete-Skip -Reason 'usage-unreadable' -LogLine $badUsage.Text -Status 'failed'
  }
  $usedToday = [int]$usage.callsUsed
  $currentCap = [int]$usage.cap
  if ($usage.missing) {
    $usedToday = 0
    $currentCap = [int]$BaseCap
    try {
      Write-AtomicText -Path $usageFile -Text ("0`ncap=" + $currentCap + "`n")
    } catch {
      $writeFailed = Invoke-Helper -HelperArgs @('line', '--reason', 'summary-failed', '--status', 'failed')
      Complete-Skip -Reason 'summary-failed' -LogLine $writeFailed.Text -Status 'failed'
    }
  }

  $dryNodeArgs = @(
    'scripts/capture-published-closes.js', '--nfl-all', '--nhl-all', '--game-lines', '--spreads', '--dry-run'
  )
  if ($NflKickoffOverride) { $dryNodeArgs += '--nfl-kickoff-quiet-override' }
  $dry = Invoke-NodeCapture -NodeArgs $dryNodeArgs -DeadlineIso $deadlineIso -Lock $lock -JobHandle $jobHandle
  if ($dry.Aborted) {
    $aborted = Invoke-Helper -HelperArgs @('line', '--reason', 'job', '--status', 'failed')
    Complete-Skip -Reason 'job' -LogLine $aborted.Text -Status 'failed'
  }
  if ($dry.TimedOut) {
    $killed = Invoke-Helper -HelperArgs @('line', '--reason', 'deadline', '--status', 'failed')
    Complete-Skip -Reason 'deadline' -LogLine $killed.Text -Status 'failed'
  }
  if ($dry.ReadFailed -or $dry.Code -ne 0) {
    $crashed = Invoke-Helper -HelperArgs @('line', '--reason', 'plan-unknown', '--status', 'failed')
    Complete-Skip -Reason 'plan-unknown' -LogLine $crashed.Text -Status 'failed'
  }

  $planArgs = @(
    'plan',
    '--calls-used', [string]$usedToday,
    '--cap', [string]$currentCap,
    '--ceiling', [string]$currentCap,
    '--dry-run-only'
  )
  $plan = Convert-HelperJson (Invoke-Helper -HelperArgs $planArgs -StdinText $dry.Text)
  if (-not $plan) {
    $unparsed = Invoke-Helper -HelperArgs @('line', '--reason', 'plan-unknown', '--status', 'failed')
    Complete-Skip -Reason 'plan-unknown' -LogLine $unparsed.Text -Status 'failed'
  }

  $raisedBy = 0
  $capRaised = $false
  $capFrom = $currentCap
  $nextCap = $currentCap
  $plannedCalls = 0
  if ($null -ne $plan.planned) { $plannedCalls = [int]$plan.planned }
  $plannedText = [string]$plannedCalls
  $footerStatus = 'ok'
  $statusMatch = [regex]::Match([string]$dry.Text, 'CLOSE_CAPTURE_STATUS=(ok|partial|failed)')
  if ($statusMatch.Success) { $footerStatus = $statusMatch.Groups[1].Value }
  $runMode = 'dry_run'
  if ($NflKickoffOverride) { $runMode = 'nfl_override' }

  function Write-CaptureRecord {
    param(
      [string]$Mode,
      [string]$Reason,
      [string]$Status,
      [int]$PlannedCalls,
      [int]$CallsUsed,
      [int]$UsedToday,
      [int]$Cap,
      [bool]$CapRaised,
      [int]$CapFrom,
      [int]$CapTo,
      [string]$Raw,
      [int]$ProcessExit
    )
    $lines = Read-GameLineTotals -Text $Raw
    $credits = Read-FooterInt -Text $Raw -Name 'CREDITS_USED'
    if ($credits -eq 0) { $credits = Read-FooterInt -Text $Raw -Name 'CLOSE_CAPTURE_CREDITS' }
    $record = New-RunRecord -Mode $Mode -Reason $Reason -Status $Status -PlannedCalls $PlannedCalls -CallsUsed $CallsUsed -UsedToday $UsedToday -Cap $Cap -CapRaised $CapRaised -CapFrom $CapFrom -CapTo $CapTo -Captured (Read-FooterInt -Text $Raw -Name 'CLOSE_CAPTURE_CAPTURED') -GameLineInserted $lines.Inserted -GameLineSkipped $lines.Skipped -GameLineFailed $lines.Failed -Credits $credits -Alerts (Read-FooterAlerts -Text $Raw) -ProcessExit $ProcessExit
    Write-RunRecord -Record $record -Day $day
  }

  $action = 'apply'
  $reason = [string]$plan.reason
  if ($plannedCalls -eq 0) {
    $action = 'exit'
    $reason = 'nothing-planned'
  } elseif ($DryRunOnly) {
    $action = 'dry-run-only'
    $reason = 'dry-run-only'
  }

  $remaining = $nextCap - $usedToday
  if ($remaining -lt 0) { $remaining = 0 }
  if ($action -eq 'apply' -and $remaining -le 0) {
    $raiseCount = [int]$startTimes.SoonCount
    if ($NflKickoffOverride -and [int]$startTimes.NflWindowCount -gt $raiseCount) {
      $raiseCount = [int]$startTimes.NflWindowCount
    }
    if ($startTimes.Missing) { $raiseCount = 0 }
    if ($raiseCount -gt 0) {
      $capFrom = $nextCap
      $nextCap = $nextCap + 20
      $raisedBy = 20
      $capRaised = $true
      $raised = Invoke-Helper -HelperArgs @(
        'write-usage', '--file', $usageFile,
        '--calls', [string]$usedToday,
        '--cap', [string]$nextCap,
        '--day', $day,
        '--run', $runId
      )
      if ($raised.Code -ne 0 -or -not (Test-UsageFile -File $usageFile -Calls ([string]$usedToday) -Cap ([string]$nextCap) -Day $day -RunId $runId)) {
        $writeFailed = Invoke-Helper -HelperArgs @('line', '--reason', 'summary-failed', '--status', 'failed')
        Complete-Skip -Reason 'summary-failed' -LogLine $writeFailed.Text -Status 'failed' -Cap $capFrom -UsedToday $usedToday
      }
      Write-CloseLog -Line ('CAP_RAISED from=' + $capFrom + ' to=' + $nextCap + ' reason=' + $raiseCount + ' games within 40m') -Day $day
      $remaining = $nextCap - $usedToday
    } else {
      Write-CloseLog -Line 'CAP_EXHAUSTED_NO_RAISE' -Day $day
      Write-CaptureRecord -Mode 'skip' -Reason 'CAP_EXHAUSTED_NO_RAISE' -Status 'skipped' -PlannedCalls $plannedCalls -CallsUsed 0 -UsedToday $usedToday -Cap $nextCap -CapRaised $false -CapFrom $nextCap -CapTo $nextCap -Raw $dry.Text -ProcessExit 0
      exit 0
    }
  }

  $maxCalls = 10
  if ($remaining -lt $maxCalls) { $maxCalls = $remaining }
  $plan | Add-Member -NotePropertyName maxCalls -NotePropertyValue $maxCalls -Force
  $plan | Add-Member -NotePropertyName maxCredits -NotePropertyValue 150 -Force
  if ($action -eq 'apply') { $reason = '' }

  $ceilingHit = @()
  if ($action -ne 'apply') {
    Remove-PendingMarker
    $finishArgs = @(
      'finalize',
      '--cap', [string]$nextCap,
      '--ceiling', $ceiling,
      '--raised-by', [string]$raisedBy,
      '--planned', $plannedText,
      '--reason', $reason
    ) + $ceilingHit
    if ($DryRunOnly) { $finishArgs += '--dry-run-only' }
    $finished = Invoke-Helper -HelperArgs $finishArgs -StdinText $dry.Text
    if ($finished.Code -ne 0 -or -not $finished.Text) {
      $finished = Invoke-Helper -HelperArgs @('line', '--reason', 'summary-failed', '--status', 'failed')
    }
    Write-CloseLog -Line $finished.Text -Day $day
    $outMode = 'skip'
    $outStatus = 'skipped'
    if ($DryRunOnly) {
      $outMode = 'dry_run'
      $outStatus = $footerStatus
      if ($NflKickoffOverride) { $outMode = 'nfl_override' }
    }
    Write-CaptureRecord -Mode $outMode -Reason $reason -Status $outStatus -PlannedCalls $plannedCalls -CallsUsed 0 -UsedToday $usedToday -Cap $nextCap -CapRaised $false -CapFrom $capFrom -CapTo $nextCap -Raw $dry.Text -ProcessExit 0
    exit 0
  }

  $stillLeft = Get-DeadlineRemaining -DeadlineIso $deadlineIso
  if ($stillLeft -le 0) {
    Remove-PendingMarker
    $dueArgs = @('line', '--reason', 'deadline', '--status', 'failed', '--ceiling', $ceiling) + $ceilingHit
    $due = Invoke-Helper -HelperArgs $dueArgs
    Write-CloseLog -Line $due.Text -Day $day
    Write-CaptureRecord -Mode 'skip' -Reason 'deadline' -Status 'failed' -PlannedCalls $plannedCalls -CallsUsed 0 -UsedToday $usedToday -Cap $nextCap -CapRaised $capRaised -CapFrom $capFrom -CapTo $nextCap -Raw $dry.Text -ProcessExit 1
    exit 0
  }
  $pendingLanded = Save-MarkerPair -Primary $pendingMarker -Fallback $fallbackPending -Body ("pending`r`nrun=" + $runId + "`r`n") -Label 'pending'
  if (-not $pendingLanded) {
    $pendingFailed = Invoke-Helper -HelperArgs @('line', '--reason', 'usage-blocked', '--status', 'failed')
    Write-CloseLog -Line $pendingFailed.Text -Day $day
    Write-CaptureRecord -Mode 'skip' -Reason 'usage-blocked' -Status 'failed' -PlannedCalls $plannedCalls -CallsUsed 0 -UsedToday $usedToday -Cap $nextCap -CapRaised $capRaised -CapFrom $capFrom -CapTo $nextCap -Raw $dry.Text -ProcessExit 1
    exit 1
  }
  $applyNodeArgs = @(
    'scripts/capture-published-closes.js', '--nfl-all', '--nhl-all', '--game-lines', '--spreads', '--apply',
    '--max-calls', ([string]([int]$plan.maxCalls)),
    '--max-credits', ([string]([int]$plan.maxCredits))
  )
  if ($NflKickoffOverride) { $applyNodeArgs += '--nfl-kickoff-quiet-override' }
  $apply = Invoke-NodeCapture -NodeArgs $applyNodeArgs -DeadlineIso $deadlineIso -Lock $lock -JobHandle $jobHandle
  if ($apply.Aborted) {
    Remove-PendingMarker
    $applyAborted = Invoke-Helper -HelperArgs @('line', '--reason', 'job', '--status', 'failed')
    Write-CloseLog -Line $applyAborted.Text -Day $day
    Write-CaptureRecord -Mode 'skip' -Reason 'job' -Status 'failed' -PlannedCalls $plannedCalls -CallsUsed 0 -UsedToday $usedToday -Cap $nextCap -CapRaised $capRaised -CapFrom $capFrom -CapTo $nextCap -Raw $dry.Text -ProcessExit 1
    exit 0
  }
  $extraErrors = '0'
  $reasonArgs = @()
  $readArgs = @()
  if ($apply.TimedOut -or $apply.Code -ne 0 -or $apply.ReadFailed) {
    $extraErrors = '1'
    if ($apply.TimedOut) { $reasonArgs = @('--reason', 'deadline') }
  }
  if ($apply.ReadFailed) {
    $readArgs = @('--read-failed', '--reserved-calls', ([string]([int]$plan.maxCalls)))
  }
  $finalArgs = @(
    'finalize',
    '--cap', [string]$nextCap,
    '--ceiling', $ceiling,
    '--raised-by', [string]$raisedBy,
    '--planned', $plannedText,
    '--calls-used', [string]([int]$usage.callsUsed),
    '--usage-file', $usageFile,
    '--extra-errors', $extraErrors,
    '--record-calls',
    '--day', $day,
    '--run', $runId
  ) + $ceilingHit + $reasonArgs + $readArgs
  $recordArgs = @(
    'recorded-calls',
    '--calls-used', ([string]([int]$usage.callsUsed)),
    '--planned', $plannedText,
    '--reserved-calls', ([string]([int]$plan.maxCalls))
  )
  if ($apply.ReadFailed) { $recordArgs += '--read-failed' }
  $recorded = Convert-HelperJson (Invoke-Helper -HelperArgs $recordArgs -StdinText $apply.Text)
  $expectedCalls = -1
  if ($recorded -and $null -ne $recorded.total) { $expectedCalls = [int]$recorded.total }
  $final = Invoke-Helper -HelperArgs $finalArgs -StdinText $apply.Text
  $precise = $false
  if ($final.Code -eq 0 -and $final.Text -and $expectedCalls -ge 0) {
    if (Test-UsageFile -File $usageFile -Calls ([string]$expectedCalls) -Cap ([string]$nextCap) -Day $day -RunId $runId) {
      $precise = $true
      Remove-PendingMarker
    }
  }
  if (-not $precise) {
    $fallbackUsed = [int]$usage.callsUsed + [int]$plan.maxCalls
    $fallbackWrite = Invoke-Helper -HelperArgs @(
      'write-usage', '--file', $usageFile,
      '--calls', [string]$fallbackUsed,
      '--cap', [string]$nextCap,
      '--day', $day,
      '--run', $runId
    )
    if ($fallbackWrite.Code -ne 0 -or -not (Test-UsageFile -File $usageFile -Calls ([string]$fallbackUsed) -Cap ([string]$nextCap) -Day $day -RunId $runId)) {
      Save-MarkerPair -Primary $blockedMarker -Fallback $fallbackMarker -Body "usage-blocked`r`n" -Label 'blocked' | Out-Null
      $final = Invoke-Helper -HelperArgs @('line', '--reason', 'usage-blocked', '--status', 'failed')
      Write-CloseLog -Line $final.Text -Day $day
      Write-CaptureRecord -Mode 'skip' -Reason 'usage-blocked' -Status 'failed' -PlannedCalls $plannedCalls -CallsUsed 0 -UsedToday $usedToday -Cap $nextCap -CapRaised $capRaised -CapFrom $capFrom -CapTo $nextCap -Raw $apply.Text -ProcessExit 1
      exit 1
    }
    Remove-PendingMarker
    $final = Invoke-Helper -HelperArgs @('line', '--reason', 'summary-failed', '--status', 'failed')
  }
  Write-CloseLog -Line $final.Text -Day $day
  $applyCalls = Read-FooterInt -Text $apply.Text -Name 'CALLS_USED'
  $applyStatus = $footerStatus
  $applyStatusMatch = [regex]::Match([string]$apply.Text, 'CLOSE_CAPTURE_STATUS=(ok|partial|failed)')
  if ($applyStatusMatch.Success) { $applyStatus = $applyStatusMatch.Groups[1].Value }
  $afterUsed = $usedToday + $applyCalls
  if ($expectedCalls -ge 0) { $afterUsed = $expectedCalls }
  $outMode = 'apply'
  if ($NflKickoffOverride) { $outMode = 'nfl_override' }
  Write-CaptureRecord -Mode $outMode -Reason $reason -Status $applyStatus -PlannedCalls $plannedCalls -CallsUsed $applyCalls -UsedToday $afterUsed -Cap $nextCap -CapRaised $capRaised -CapFrom $capFrom -CapTo $nextCap -Raw $apply.Text -ProcessExit $apply.Code
  exit 0
} finally {
  if ($script:JobTypeReady -and $jobHandle -ne [IntPtr]::Zero) {
    [CloseCaptureJob]::CloseHandle($jobHandle) | Out-Null
  }
  if ($lock) { $lock.Dispose() }
}
