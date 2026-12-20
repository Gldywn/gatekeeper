// Stand-in for the app in kev:check --signed, never shipped. It starts the helper the way the
// app will: directly, with its own end of a private socket on fd 3 and every other descriptor
// closed. Signed as the app with the model group, it also proves its own side of the boundary.
#import <Foundation/Foundation.h>
#include <arpa/inet.h>
#include <fcntl.h>
#include <spawn.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

static int fail(const char *what) {
    fprintf(stderr, "kev host: %s\n", what);
    return 70;
}

int main(int argc, char **argv) {
    if (argc < 4) return fail("usage: host <helper executable> <group> <host file> [argument...]");
    @autoreleasepool {
        NSURL *group = [NSFileManager.defaultManager
            containerURLForSecurityApplicationGroupIdentifier:@(argv[2])];
        if (!group) return fail("no group container");
        NSString *nonce = NSUUID.UUID.UUIDString;
        NSURL *file = [group URLByAppendingPathComponent:[@"kev-check-" stringByAppendingString:nonce]];
        if (![nonce writeToURL:file atomically:NO encoding:NSUTF8StringEncoding error:nil])
            return fail("cannot write in the group container");

        struct sockaddr_in loopback = {.sin_len = sizeof loopback, .sin_family = AF_INET,
                                       .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
        socklen_t length = sizeof loopback;
        int listener = socket(AF_INET, SOCK_STREAM, 0), client = socket(AF_INET, SOCK_STREAM, 0);
        if (listener < 0 || client < 0 || bind(listener, (struct sockaddr *)&loopback, length) ||
            listen(listener, 4) || getsockname(listener, (struct sockaddr *)&loopback, &length))
            return fail("cannot listen on loopback");
        // The same connection the helper attempts, from outside its sandbox.
        bool reachable = !connect(client, (struct sockaddr *)&loopback, length);

        int pair[2];
        if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair)) return fail("socketpair");
        posix_spawnattr_t attr;
        posix_spawn_file_actions_t actions;
        posix_spawnattr_init(&attr);
        posix_spawn_file_actions_init(&actions);
        posix_spawnattr_setflags(&attr, POSIX_SPAWN_CLOEXEC_DEFAULT);
        posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0);
        posix_spawn_file_actions_addinherit_np(&actions, 1);
        posix_spawn_file_actions_addinherit_np(&actions, 2);
        if (pair[1] == 3) posix_spawn_file_actions_addinherit_np(&actions, 3);
        else posix_spawn_file_actions_adddup2(&actions, pair[1], 3);
        char **args = calloc(argc - 2, sizeof *args);
        args[0] = argv[1];
        for (int i = 4; i < argc; i++) args[i - 3] = argv[i];
        extern char **environ;
        // dyld drops DYLD_ variables from this hardened host, so the check prefixes the ones
        // the helper itself must receive.
        size_t count = 0, prefix = strlen("KEV_CHILD_");
        while (environ[count]) count++;
        char **env = calloc(count + 1, sizeof *env);
        for (size_t i = 0; i < count; i++)
            env[i] = environ[i] + (strncmp(environ[i], "KEV_CHILD_", prefix) ? 0 : prefix);
        pid_t pid;
        // A launch constraint can refuse the helper here or kill it at exec; both are reported.
        int refused = posix_spawn(&pid, argv[1], &actions, &attr, args, env);
        close(pair[1]);
        NSMutableData *reply = [NSMutableData data];
        int status = 0;
        if (!refused) {
            NSDictionary *request = @{@"nonce": nonce, @"group": file.path, @"private": @(argv[3]),
                                      @"port": @(ntohs(loopback.sin_port))};
            NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:request options:0 error:nil] mutableCopy];
            [line appendBytes:"\n" length:1];
            // A helper that exits early leaves the request unread; that is its own failure.
            signal(SIGPIPE, SIG_IGN);
            write(pair[0], line.bytes, line.length);
            char buffer[4096];
            ssize_t n;
            while ((n = read(pair[0], buffer, sizeof buffer)) > 0) [reply appendBytes:buffer length:n];
            while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
            }
        }
        [NSFileManager.defaultManager removeItemAtURL:file error:nil];

        NSDictionary *result = @{
            @"spawn": refused ? @(strerror(refused)) : NSNull.null,
            @"exit": !refused && WIFEXITED(status) ? @(WEXITSTATUS(status)) : NSNull.null,
            @"signal": !refused && WIFSIGNALED(status) ? @(WTERMSIG(status)) : NSNull.null,
            @"reply": [[NSString alloc] initWithData:reply encoding:NSUTF8StringEncoding] ?: @"",
            @"nonce": nonce,
            @"loopback": @(reachable),
        };
        NSData *json = [NSJSONSerialization dataWithJSONObject:result options:NSJSONWritingSortedKeys error:nil];
        printf("%.*s\n", (int)json.length, (const char *)json.bytes);
    }
    return 0;
}
