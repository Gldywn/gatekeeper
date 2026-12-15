using System;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

// The parent's stdin pipe closes if Node exits.
static class PrivatePipe {
    static readonly SecurityIdentifier User = WindowsIdentity.GetCurrent().User;
    static readonly SemaphoreSlim Slots = new SemaphoreSlim(128);

    [StructLayout(LayoutKind.Sequential)]
    struct SecurityAttributes {
        public int Length;
        public IntPtr Descriptor;
        public int Inherit;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafePipeHandle CreateNamedPipe(string path, int mode, int flags, int instances,
        int outputBuffer, int inputBuffer, int timeout, ref SecurityAttributes attributes);

    // NamedPipeServerStream only requests first-instance exclusivity for single
    // client pipes. A listener must reject a taken name and still allow many clients.
    static NamedPipeServerStream Listen(string id, bool first) {
        const int Duplex = 3, Overlapped = 0x40000000, FirstInstance = 0x80000, RejectRemote = 8;
        var security = new PipeSecurity();
        security.SetOwner(User);
        security.SetAccessRuleProtection(true, false);
        security.AddAccessRule(new PipeAccessRule(User, PipeAccessRights.FullControl, AccessControlType.Allow));
        var descriptor = GCHandle.Alloc(security.GetSecurityDescriptorBinaryForm(), GCHandleType.Pinned);
        try {
            var attributes = new SecurityAttributes {
                Length = Marshal.SizeOf(typeof(SecurityAttributes)), Descriptor = descriptor.AddrOfPinnedObject()
            };
            var handle = CreateNamedPipe(@"\\.\pipe\gatekeeper-" + id,
                Duplex | Overlapped | (first ? FirstInstance : 0), RejectRemote, 255, 0, 0, 0, ref attributes);
            if (handle.IsInvalid) throw new Win32Exception();
            var pipe = new NamedPipeServerStream(PipeDirection.InOut, true, false, handle);
            var acl = pipe.GetAccessControl();
            var rules = acl.GetAccessRules(true, true, typeof(SecurityIdentifier));
            if (!User.Equals(acl.GetOwner(typeof(SecurityIdentifier))) || rules.Count != 1 ||
                !User.Equals(rules[0].IdentityReference))
                throw new UnauthorizedAccessException();
            return pipe;
        } finally {
            descriptor.Free();
        }
    }

    // One pipe back to Node per relay. The names travel only
    // over the helper's inherited stdout. Neither side shares a byte stream.
    static async Task Forward(NamedPipeServerStream relay) {
        try {
            using (relay) {
                var name = Guid.NewGuid().ToString("N");
                using (var service = Listen(name, true)) {
                    Console.WriteLine(name);
                    var connected = service.WaitForConnectionAsync();
                    if (await Task.WhenAny(connected, Task.Delay(5000)) != connected) return;
                    await connected;
                    await Task.WhenAny(relay.CopyToAsync(service), service.CopyToAsync(relay));
                }
            }
        } catch (IOException) {
            // A disconnected relay affects only its own stream.
        } finally {
            Slots.Release();
        }
    }

    static void Main(string[] args) {
        var watch = new Thread(() => { Console.Read(); Environment.Exit(0); });
        watch.IsBackground = true;
        watch.Start();
        NamedPipeServerStream next;
        try {
            next = Listen(args[0], true);
        } catch (Win32Exception) {
            // Another service can already hold this name.
            Environment.ExitCode = 1;
            return;
        }
        Console.WriteLine("ready");
        while (true) {
            Slots.Wait();
            var relay = next;
            try {
                relay.WaitForConnection();
            } catch (IOException) {
                // A client may close before ConnectNamedPipe runs. Keep the name
                // reserved until its replacement has been created.
                next = Listen(args[0], false);
                relay.Dispose();
                Slots.Release();
                continue;
            }
            next = Listen(args[0], false);
            Forward(relay).ContinueWith(t => Environment.Exit(1), TaskContinuationOptions.OnlyOnFaulted);
        }
    }
}
