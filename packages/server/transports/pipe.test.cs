using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;

// Inspect the live listener from a separate client, independent of how it was created.
static class PipeAccessTest {
    static int Main(string[] args) {
        var user = WindowsIdentity.GetCurrent().User;
        using (var client = new NamedPipeClientStream(".", args[0], PipeDirection.InOut)) {
            client.Connect(3000);
            var acl = client.GetAccessControl();
            var rules = acl.GetAccessRules(true, true, typeof(SecurityIdentifier));
            if (!user.Equals(acl.GetOwner(typeof(SecurityIdentifier))) || rules.Count != 1)
                return 1;
            var rule = (PipeAccessRule)rules[0];
            return user.Equals(rule.IdentityReference) && rule.AccessControlType == AccessControlType.Allow
                ? 0 : 1;
        }
    }
}
