// Launcher helper for Windows PowerShell 5.1 (C# 5). No SQL or application code.
using System;
using System.Collections.Specialized;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Protege.Win51.RC1
{
    public static class ProtegePilotJob
    {
        [StructLayout(LayoutKind.Sequential)]
        struct BasicLimits
        {
            public long ProcessTime, JobTime;
            public uint Flags;
            public UIntPtr MinWorkingSet, MaxWorkingSet;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint Priority, Scheduling;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct ExtendedLimits
        {
            public BasicLimits Basic;
            public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
            public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct SecurityAttributes
        {
            public int Length;
            public IntPtr Descriptor;
            public int InheritHandle;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct StartupInfo
        {
            public int Size;
            public IntPtr Reserved, Desktop, Title;
            public uint X, Y, Width, Height, XChars, YChars, Fill, Flags;
            public ushort ShowWindow, ReservedSize;
            public IntPtr Reserved2, StdIn, StdOut, StdErr;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct StartupInfoEx { public StartupInfo Basic; public IntPtr Attributes; }
        [StructLayout(LayoutKind.Sequential)]
        struct ProcessInfo { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }

        const uint KillOnJobClose = 0x2000, StartUseStdHandles = 0x100;
        const uint Suspended = 0x4, UnicodeEnvironment = 0x400, ExtendedStartup = 0x80000, NoWindow = 0x08000000;
        const int JobListAttribute = 0x2000D, HandleListAttribute = 0x20002;
        const uint WaitObject = 0, WaitTimeout = 258;

        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern SafeFileHandle CreateJobObject(IntPtr security, string name);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool SetInformationJobObject(SafeFileHandle job, int type, ref ExtendedLimits info, uint size);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool IsProcessInJob(IntPtr process, SafeFileHandle job, out bool member);
        [DllImport("kernel32.dll", SetLastError=true, EntryPoint="IsProcessInJob")]
        static extern bool IsInAnyJob(IntPtr process, IntPtr nullJob, out bool member);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr attribute, IntPtr value,
            IntPtr size, IntPtr previous, IntPtr returnSize);
        [DllImport("kernel32.dll")]
        static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern SafeFileHandle CreateFile(string name, uint access, uint sharing, ref SecurityAttributes security,
            uint disposition, uint attributes, IntPtr template);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
        static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processAttributes,
            IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory,
            ref StartupInfoEx startup, out ProcessInfo process);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern uint ResumeThread(SafeFileHandle thread);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern uint WaitForSingleObject(SafeFileHandle handle, uint milliseconds);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool GetExitCodeProcess(SafeFileHandle process, out uint code);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool TerminateProcess(SafeFileHandle process, uint exitCode);

        static void CheckRole(string role)
        {
            if (role != "API" && role != "BRIDGE") throw new InvalidOperationException("JOB_INVALID_ROLE");
        }
        static Exception NativeError(string role, string stage, int code)
        {
            return new InvalidOperationException("JOB_" + role + "_" + stage + "_WIN32_" +
                unchecked((uint)code).ToString(CultureInfo.InvariantCulture));
        }

        public static SafeFileHandle Create()
        {
            SafeFileHandle job = CreateJobObject(IntPtr.Zero, null);
            if (job.IsInvalid) {
                int code = Marshal.GetLastWin32Error();
                job.Dispose();
                throw NativeError("SESSION", "CREATE", code);
            }
            ExtendedLimits limits = new ExtendedLimits();
            limits.Basic.Flags = KillOnJobClose;
            if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits)))) {
                int code = Marshal.GetLastWin32Error();
                job.Dispose();
                throw NativeError("SESSION", "CONFIG", code);
            }
            return job;
        }

        // Instrumented version of the original post-start call. Only the native
        // comparison test uses this path. Never retry assignment after failure.
        public static void Add(SafeFileHandle job, IntPtr process, string role)
        {
            CheckRole(role);
            if (!AssignProcessToJobObject(job, process)) {
                int code = Marshal.GetLastWin32Error();
                throw NativeError(role, "ASSIGN", code);
            }
        }
        public static bool Contains(SafeFileHandle job, IntPtr process, string role)
        {
            CheckRole(role);
            bool member;
            if (!IsProcessInJob(process, job, out member))
                throw NativeError(role, "MEMBERSHIP", Marshal.GetLastWin32Error());
            return member;
        }
        public static bool InAnyJob(IntPtr process, string role)
        {
            CheckRole(role);
            bool member;
            if (!IsInAnyJob(process, IntPtr.Zero, out member))
                throw NativeError(role, "MEMBERSHIP", Marshal.GetLastWin32Error());
            return member;
        }

        // Only the allowlisted ProcessStartInfo environment is copied. Windows
        // expects sorted UTF-16 name=value strings followed by a second NUL.
        internal static char[] BuildEnvironment(StringDictionary values)
        {
            string[] keys = new string[values.Count];
            values.Keys.CopyTo(keys, 0);
            Array.Sort(keys, StringComparer.OrdinalIgnoreCase);
            int length = 1;
            foreach (string key in keys) {
                string value = values[key];
                if (key.Length == 0 || key.IndexOfAny(new char[] { '=', '\0' }) >= 0 ||
                    value == null || value.IndexOf('\0') >= 0)
                    throw new InvalidOperationException("JOB_ENVIRONMENT_INVALID");
                length = checked(length + key.Length + value.Length + 2);
            }
            char[] block = new char[Math.Max(2, length)];
            int pos = 0;
            foreach (string key in keys) {
                key.CopyTo(0, block, pos, key.Length);
                pos += key.Length;
                block[pos++] = '=';
                string value = values[key];
                value.CopyTo(0, block, pos, value.Length);
                pos += value.Length + 1;
            }
            return block;
        }

        // Use job membership at creation on Windows 10+. No application code
        // runs until the exact job has been verified. The job handle is never
        // inherited. NUL is the only handle in the explicit inheritance list.
        public static Child Start(SafeFileHandle job, ProcessStartInfo info, string role)
        {
            CheckRole(role);
            if (!Path.IsPathRooted(info.FileName) || info.FileName.IndexOf('"') >= 0)
                throw new InvalidOperationException("JOB_EXECUTABLE_INVALID");
            SecurityAttributes security = new SecurityAttributes();
            security.Length = Marshal.SizeOf(typeof(SecurityAttributes));
            security.InheritHandle = 1;
            using (SafeFileHandle nullIO = CreateFile("NUL", 0xC0000000u, 3, ref security, 3, 0x80, IntPtr.Zero)) {
                if (nullIO.IsInvalid) throw NativeError(role, "STDIO", Marshal.GetLastWin32Error());
                IntPtr bytes = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref bytes);
                int probeCode = Marshal.GetLastWin32Error();
                if (probeCode != 122 || bytes.ToInt64() <= 0) throw NativeError(role, "SIZE", probeCode);

                bool initialized = false, jobReferenced = false;
                IntPtr attrs = IntPtr.Zero, handles = IntPtr.Zero;
                char[] block = null;
                GCHandle pinned = default(GCHandle);
                try {
                    attrs = Marshal.AllocHGlobal(bytes);
                    if (!InitializeProcThreadAttributeList(attrs, 2, 0, ref bytes))
                        throw NativeError(role, "INIT", Marshal.GetLastWin32Error());
                    initialized = true;
                    job.DangerousAddRef(ref jobReferenced);
                    handles = Marshal.AllocHGlobal(2 * IntPtr.Size);
                    IntPtr nullSlot = IntPtr.Add(handles, IntPtr.Size);
                    Marshal.WriteIntPtr(handles, job.DangerousGetHandle());
                    Marshal.WriteIntPtr(nullSlot, nullIO.DangerousGetHandle());
                    if (!UpdateProcThreadAttribute(attrs, 0, (IntPtr)JobListAttribute, handles, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
                        throw NativeError(role, "JOB_LIST", Marshal.GetLastWin32Error());
                    if (!UpdateProcThreadAttribute(attrs, 0, (IntPtr)HandleListAttribute, nullSlot, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
                        throw NativeError(role, "HANDLE_LIST", Marshal.GetLastWin32Error());

                    var startup = new StartupInfoEx();
                    startup.Basic.Size = Marshal.SizeOf(typeof(StartupInfoEx));
                    startup.Basic.Flags = StartUseStdHandles;
                    startup.Basic.StdIn = startup.Basic.StdOut = startup.Basic.StdErr = nullIO.DangerousGetHandle();
                    startup.Attributes = attrs;
                    block = BuildEnvironment(info.EnvironmentVariables);
                    pinned = GCHandle.Alloc(block, GCHandleType.Pinned);
                    var command = new StringBuilder("\"" + info.FileName + "\" " + info.Arguments);
                    ProcessInfo pi;
                    if (!CreateProcessW(info.FileName, command, IntPtr.Zero, IntPtr.Zero, true,
                        ExtendedStartup | UnicodeEnvironment | NoWindow | Suspended, pinned.AddrOfPinnedObject(),
                        info.WorkingDirectory, ref startup, out pi))
                        throw NativeError(role, "CREATE_PROCESS", Marshal.GetLastWin32Error());

                    var child = new Child(pi.Process, pi.ProcessId, role);
                    using (var thread = new SafeFileHandle(pi.Thread, true)) {
                        try {
                            if (!Contains(job, pi.Process, role))
                                throw new InvalidOperationException("JOB_" + role + "_NOT_MEMBER");
                            if (ResumeThread(thread) == UInt32.MaxValue)
                                throw NativeError(role, "RESUME", Marshal.GetLastWin32Error());
                            return child;
                        } catch {
                            // Preserve the original failure. The caller closes the
                            // job as the independent final owner on every exit.
                            TerminateProcess(child.NativeHandle, 2);
                            child.Dispose();
                            throw;
                        }
                    }
                } finally {
                    if (block != null) Array.Clear(block, 0, block.Length);
                    if (pinned.IsAllocated) pinned.Free();
                    if (initialized) DeleteProcThreadAttributeList(attrs);
                    if (attrs != IntPtr.Zero) Marshal.FreeHGlobal(attrs);
                    if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
                    if (jobReferenced) job.DangerousRelease();
                }
            }
        }

        public sealed class Child : IDisposable
        {
            internal readonly SafeFileHandle NativeHandle;
            readonly string role;
            public int Id { get; private set; }
            internal Child(IntPtr handle, uint id, string roleName) {
                Id = unchecked((int)id);
                NativeHandle = new SafeFileHandle(handle, true);
                role = roleName;
            }
            public IntPtr Handle { get { return NativeHandle.DangerousGetHandle(); } }
            public bool WaitForExit(int milliseconds) {
                if (milliseconds < 0) throw new ArgumentOutOfRangeException("milliseconds");
                uint result = WaitForSingleObject(NativeHandle, (uint)milliseconds);
                if (result == WaitObject) return true;
                if (result == WaitTimeout) return false;
                throw NativeError(role, "WAIT", Marshal.GetLastWin32Error());
            }
            public bool HasExited { get { return WaitForExit(0); } }
            public int ExitCode {
                get {
                    uint code;
                    if (!GetExitCodeProcess(NativeHandle, out code))
                        throw NativeError(role, "EXIT_CODE", Marshal.GetLastWin32Error());
                    return unchecked((int)code);
                }
            }
            public void Kill() {
                if (!TerminateProcess(NativeHandle, 2)) {
                    int code = Marshal.GetLastWin32Error();
                    if (!HasExited) throw NativeError(role, "STOP", code);
                }
            }
            public void Dispose() { NativeHandle.Dispose(); }
        }
    }
}
