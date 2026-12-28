#import <Foundation/Foundation.h>
#import <Security/Security.h>

// The app's own signature, or nil if it cannot be read. A Developer ID build pins
// the code it trusts to the team found here, so no Team ID lives in the source.
// The information comes from the file on disk: it counts only if the running code
// validates as that exact file, or a swapped main executable could drop the team.
static NSDictionary *own_signature(void) {
    SecCodeRef code = NULL;
    CFDictionaryRef info = NULL;
    SecRequirementRef running = NULL;
    NSDictionary *own = nil;
    if (SecCodeCopySelf(0, &code) == errSecSuccess &&
        SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info) == errSecSuccess) {
        own = CFBridgingRelease(info);
        NSData *hash = own[(__bridge NSString *)kSecCodeInfoUnique];
        NSMutableString *rule = [NSMutableString stringWithString:@"cdhash H\""];
        for (NSUInteger i = 0; i < hash.length; i++)
            [rule appendFormat:@"%02x", ((const uint8_t *)hash.bytes)[i]];
        [rule appendString:@"\""];
        if (!hash.length || SecRequirementCreateWithString((__bridge CFStringRef)rule, 0, &running) ||
            SecCodeCheckValidity(code, 0, running))
            own = nil;
    }
    if (running) CFRelease(running);
    if (code) CFRelease(code);
    return own;
}

// Without a team, as in an ad hoc build, only the identifier is required.
static NSString *identity_rule(NSString *identity, NSString *team) {
    NSString *rule = [NSString stringWithFormat:@"identifier \"%@\"", identity];
    if (!team) return rule;
    if (!team.length ||
        [team rangeOfCharacterFromSet:NSCharacterSet.alphanumericCharacterSet.invertedSet].location != NSNotFound)
        return nil;
    return [rule stringByAppendingFormat:@" and anchor apple generic and "
        @"certificate 1[field.1.2.840.113635.100.6.2.6] exists and "
        @"certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"%@\"", team];
}

static SecRequirementRef requirement_from(NSString *rule) {
    SecRequirementRef requirement = NULL;
    if (rule) SecRequirementCreateWithString((__bridge CFStringRef)rule, 0, &requirement);
    return requirement;
}

static SecRequirementRef identity_requirement(NSString *identity, NSString *team) {
    return requirement_from(identity_rule(identity, team));
}

// The pinned code hash alone fixes every sealed file. The team rule also refuses a pin
// that names code this app's owner did not sign.
static SecRequirementRef helper_requirement(const char *cdhash) {
    NSDictionary *own = own_signature();
    NSString *team = own[(__bridge NSString *)kSecCodeInfoTeamIdentifier];
    NSString *identifier = own[(__bridge NSString *)kSecCodeInfoIdentifier];
    NSString *hash = [NSString stringWithUTF8String:cdhash];
    NSCharacterSet *hex = [NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdef"];
    if (hash.length != 40 || [hash rangeOfCharacterFromSet:hex.invertedSet].location != NSNotFound) return NULL;
    NSString *rule = [NSString stringWithFormat:@"cdhash H\"%@\"", hash];
#ifdef ADHOC_HELPER
    // Only debug builds contain this. check-bundle.mjs looks for the text in a release.
    if (own && !team) {
        static const char mark[] __attribute__((used)) = "ad hoc helper accepted";
        return requirement_from(rule);
    }
#endif
    NSString *signer = team && identifier ?
        identity_rule([identifier stringByAppendingString:@".kev"], team) : nil;
    return signer ? requirement_from([rule stringByAppendingFormat:@" and %@", signer]) : NULL;
}

// In a Developer ID build, require the app's team and its own identifier plus suffix.
// Ad hoc builds have no team and get no requirement. An unreadable signature fails.
static bool team_requirement(NSString *suffix, SecRequirementRef *requirement) {
    NSDictionary *own = own_signature();
    NSString *team = own[(__bridge NSString *)kSecCodeInfoTeamIdentifier];
    NSString *identifier = own[(__bridge NSString *)kSecCodeInfoIdentifier];
    *requirement = team && identifier ?
        identity_requirement([identifier stringByAppendingString:suffix], team) : NULL;
    return own && (!team || *requirement);
}

static OSStatus check_bundle(const char *path, SecRequirementRef requirement) {
    SecStaticCodeRef bundle = NULL;
    NSURL *url = [NSURL fileURLWithPath:[NSString stringWithUTF8String:path]];
    OSStatus status = SecStaticCodeCreateWithPath((__bridge CFURLRef)url, 0, &bundle);
    if (!status) status = SecStaticCodeCheckValidity(bundle, kSecCSCheckAllArchitectures |
        kSecCSCheckNestedCode | kSecCSStrictValidate | kSecCSNoNetworkAccess, requirement);
    if (bundle) CFRelease(bundle);
    return status;
}

OSStatus check_helper(const char *path, const char *identity, const char *teamID) {
    @autoreleasepool {
        SecRequirementRef requirement = identity_requirement([NSString stringWithUTF8String:identity],
            teamID ? [NSString stringWithUTF8String:teamID] : nil);
        if (!requirement) return errSecParam;
        OSStatus status = check_bundle(path, requirement);
        CFRelease(requirement);
        return status;
    }
}

bool helper_valid(const char *path, const char *cdhash) {
    @autoreleasepool {
        SecRequirementRef requirement = helper_requirement(cdhash);
        bool valid = requirement && check_bundle(path, requirement) == errSecSuccess;
        if (requirement) CFRelease(requirement);
        return valid;
    }
}

// The caller owns this child and has not reaped it, so its PID cannot name another process.
bool helper_running(pid_t pid, const char *cdhash) {
    @autoreleasepool {
        NSDictionary *attributes = @{(__bridge NSString *)kSecGuestAttributePid: @(pid)};
        SecRequirementRef requirement = helper_requirement(cdhash);
        SecCodeRef code = NULL;
        bool valid = requirement &&
            SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes, 0, &code) == errSecSuccess &&
            SecCodeCheckValidity(code, 0, requirement) == errSecSuccess;
        if (code) CFRelease(code);
        if (requirement) CFRelease(requirement);
        return valid;
    }
}

// The folder shared with the sandboxed helper, named like the group sign.sh gives both.
bool model_container(char *path, size_t size) {
    @autoreleasepool {
        NSDictionary *own = own_signature();
        NSString *team = own[(__bridge NSString *)kSecCodeInfoTeamIdentifier];
        NSString *identifier = own[(__bridge NSString *)kSecCodeInfoIdentifier];
        if (!team || !identifier) return false;
        NSURL *url = [NSFileManager.defaultManager containerURLForSecurityApplicationGroupIdentifier:
            [NSString stringWithFormat:@"%@.%@.models", team, identifier]];
        return [url getFileSystemRepresentation:path maxLength:size];
    }
}

// Reads back the rule a helper or an update must satisfy, so a test can pin every clause.
bool requirement_text(const char *identity, const char *teamID, char *text, size_t size) {
    @autoreleasepool {
        SecRequirementRef requirement = identity_requirement([NSString stringWithUTF8String:identity],
            teamID ? [NSString stringWithUTF8String:teamID] : nil);
        CFStringRef rule = NULL;
        bool copied = requirement &&
            SecRequirementCopyString(requirement, kSecCSDefaultFlags, &rule) == errSecSuccess &&
            CFStringGetCString(rule, text, (CFIndex)size, kCFStringEncodingUTF8);
        if (rule) CFRelease(rule);
        if (requirement) CFRelease(requirement);
        return copied;
    }
}

// An update must carry this app's own team and identifier. An ad hoc build has no
// team to require, so it never checks for updates.
bool update_team(void) {
    @autoreleasepool {
        return own_signature()[(__bridge NSString *)kSecCodeInfoTeamIdentifier] != nil;
    }
}

bool usage_release(void) {
    @autoreleasepool {
        SecRequirementRef requirement = NULL;
        if (!team_requirement(@"", &requirement) || !requirement) return false;
        SecCodeRef code = NULL;
        bool valid = !SecCodeCopySelf(0, &code) && !SecCodeCheckValidity(code, 0, requirement);
        if (code) CFRelease(code);
        CFRelease(requirement);
        return valid;
    }
}

bool update_signature(const char *path) {
    @autoreleasepool {
        NSDictionary *own = own_signature();
        NSString *team = own[(__bridge NSString *)kSecCodeInfoTeamIdentifier];
        NSString *identifier = own[(__bridge NSString *)kSecCodeInfoIdentifier];
        return team && identifier && check_helper(path, identifier.UTF8String, team.UTF8String) == errSecSuccess;
    }
}

bool should_notify(uint64_t count, bool granted, bool focused) {
    return count && granted && !focused;
}

void *begin_query_activity(void) {
    @autoreleasepool {
        return (__bridge_retained void *)[NSProcessInfo.processInfo
            beginActivityWithOptions:NSActivityUserInitiated reason:@"Running"];
    }
}

void end_query_activity(void *token) {
    @autoreleasepool {
        [NSProcessInfo.processInfo endActivity:(__bridge_transfer id)token];
    }
}
#ifndef PROOF
#import "desktop.h"
#import <ServiceManagement/ServiceManagement.h>

int login_item(int action) {
    @autoreleasepool {
        SMAppService *service = SMAppService.mainAppService;
        if (action == 1 && service.status == SMAppServiceStatusNotRegistered &&
            ![service registerAndReturnError:nil]) return -1;
        if (action == 2 && service.status != SMAppServiceStatusNotRegistered &&
            ![service unregisterAndReturnError:nil]) return -1;
        if (action == 3) dispatch_async(dispatch_get_main_queue(), ^{
            [SMAppService openSystemSettingsLoginItems];
        });
        return (int)service.status;
    }
}
#endif
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#include <spawn.h>
#include <fcntl.h>

// Keep even non-CLOEXEC descriptors from libraries and concurrent launches private.
static pid_t spawn_private(const char *dir, char *const argv[], char *const env[],
                           pid_t group, int input, int out, int err, int control) {
    posix_spawnattr_t attr;
    posix_spawn_file_actions_t actions;
    if (posix_spawnattr_init(&attr)) return -1;
    pid_t pid = -1;
    if (!posix_spawn_file_actions_init(&actions)) {
        sigset_t empty = 0, defaults = 0;
        sigaddset(&defaults, SIGPIPE);
        if (!posix_spawnattr_setflags(&attr, POSIX_SPAWN_CLOEXEC_DEFAULT | (group < 0 ? 0 : POSIX_SPAWN_SETPGROUP) |
                                      POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF) &&
            (group < 0 || !posix_spawnattr_setpgroup(&attr, group)) &&
            !posix_spawnattr_setsigmask(&attr, &empty) &&
            !posix_spawnattr_setsigdefault(&attr, &defaults) &&
            !posix_spawn_file_actions_addchdir_np(&actions, dir) &&
            // The input socket may itself be descriptor 3.
            !(input < 0 ? posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
                        : posix_spawn_file_actions_adddup2(&actions, input, 0)) &&
            (control < 0 || !(control == 3 ? posix_spawn_file_actions_addinherit_np(&actions, 3)
                                         : posix_spawn_file_actions_adddup2(&actions, control, 3))) &&
            !(out < 0 ? posix_spawn_file_actions_addopen(&actions, 1, "/dev/null", O_WRONLY, 0)
                      : posix_spawn_file_actions_adddup2(&actions, out, 1)) &&
            !(err < 0 ? posix_spawn_file_actions_addopen(&actions, 2, "/dev/null", O_WRONLY, 0)
                      : posix_spawn_file_actions_adddup2(&actions, err, 2))) {
            if (posix_spawn(&pid, argv[0], &actions, &attr, argv, env)) pid = -1;
        }
        posix_spawn_file_actions_destroy(&actions);
    }
    posix_spawnattr_destroy(&attr);
    return pid;
}

pid_t spawn_setup(const char *dir, char *const argv[], char *const env[], pid_t group, int input, int out, int err) {
    return spawn_private(dir, argv, env, group, input, out, err, -1);
}

pid_t spawn_service(const char *dir, char *const argv[], char *const env[], int input, int control) {
    return spawn_private(dir, argv, env, -1, input, -1, -1, control);
}

// The executor inherits both ends of its stdio from a socketpair created
// before spawn. Authenticate its actual parent, not a connecting relay.
bool executor_parent(void) {
    @autoreleasepool {
        pid_t parent = getppid();
        if (parent <= 1) return false;
        NSDictionary *attributes = @{(__bridge NSString *)kSecGuestAttributePid: @(parent)};
        SecCodeRef host = NULL, driver = NULL;
        SecRequirementRef requirement = NULL;
        CFDictionaryRef hostInfo = NULL, driverInfo = NULL;
        CFURLRef hostPath = NULL, driverPath = NULL;
        bool valid =
            team_requirement(@"", &requirement) &&
            SecCodeCopySelf(0, &driver) == errSecSuccess &&
            SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes, 0, &host) == errSecSuccess &&
            SecCodeCheckValidity(host, 0, requirement) == errSecSuccess &&
            SecCodeCheckValidity(driver, 0, NULL) == errSecSuccess &&
            SecCodeCopyPath(host, 0, &hostPath) == errSecSuccess &&
            SecCodeCopyPath(driver, 0, &driverPath) == errSecSuccess &&
            CFEqual(hostPath, driverPath) &&
            SecCodeCopySigningInformation(host, kSecCSDynamicInformation, &hostInfo) == errSecSuccess &&
            SecCodeCopySigningInformation(driver, kSecCSDynamicInformation, &driverInfo) == errSecSuccess;
        if (valid) {
            NSString *key = (__bridge NSString *)kSecCodeInfoUnique;
            valid = [((__bridge NSDictionary *)hostInfo)[key] isEqual:((__bridge NSDictionary *)driverInfo)[key]];
        }
        if (requirement) CFRelease(requirement);
        if (host) CFRelease(host);
        if (driver) CFRelease(driver);
        if (hostPath) CFRelease(hostPath);
        if (driverPath) CFRelease(driverPath);
        if (hostInfo) CFRelease(hostInfo);
        if (driverInfo) CFRelease(driverInfo);
        return valid && getppid() == parent;
    }
}

// Check the process that connected, including its PID generation. A path or
// identifier alone cannot authenticate an ad hoc build.
bool relay_peer(int fd, const char *path) {
    @autoreleasepool {
        audit_token_t token;
        socklen_t size = sizeof(token);
        if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &size) || size != sizeof(token))
            return false;
        NSDictionary *attributes = @{(__bridge NSString *)kSecGuestAttributeAudit:
            [NSData dataWithBytes:&token length:size]};
        NSURL *url = [NSURL fileURLWithPath:[NSString stringWithUTF8String:path]];
        SecCodeRef guest = NULL;
        SecStaticCodeRef expected = NULL;
        SecRequirementRef requirement = NULL;
        CFURLRef actual = NULL;
        CFDictionaryRef liveInfo = NULL, diskInfo = NULL;
        bool valid =
            team_requirement(@".relay", &requirement) &&
            SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes, 0, &guest) == errSecSuccess &&
            SecCodeCheckValidity(guest, 0, requirement) == errSecSuccess &&
            SecCodeCopyPath(guest, 0, &actual) == errSecSuccess &&
            [[(__bridge NSURL *)actual path] isEqualToString:url.path] &&
            SecStaticCodeCreateWithPath((__bridge CFURLRef)url, 0, &expected) == errSecSuccess &&
            SecStaticCodeCheckValidity(expected, kSecCSStrictValidate, NULL) == errSecSuccess &&
            SecCodeCopySigningInformation(guest, kSecCSDynamicInformation, &liveInfo) == errSecSuccess &&
            SecCodeCopySigningInformation(expected, kSecCSSigningInformation, &diskInfo) == errSecSuccess;
        if (valid) {
            NSString *key = (__bridge NSString *)kSecCodeInfoUnique;
            valid = [((__bridge NSDictionary *)liveInfo)[key] isEqual:((__bridge NSDictionary *)diskInfo)[key]];
        }
        if (requirement) CFRelease(requirement);
        if (guest) CFRelease(guest);
        if (expected) CFRelease(expected);
        if (actual) CFRelease(actual);
        if (liveInfo) CFRelease(liveInfo);
        if (diskInfo) CFRelease(diskInfo);
        return valid;
    }
}

#import <AppKit/AppKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import "editor.h"

// The page cannot post to this content world or synthesize a trusted click.
@interface GKGesture : NSObject <WKScriptMessageHandler>
@property void (*accept)(const void *,size_t);
@end
@implementation GKGesture
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    WKWebView *web = message.webView;
    if (!message.frameInfo.mainFrame || ![web.URL.absoluteString isEqual:@"tauri://localhost/"] ||
        !web.window.keyWindow || !web.window.visible || ![message.body isKindOfClass:NSString.class]) return;
    NSData *data = [message.body dataUsingEncoding:NSUTF8StringEncoding];
    // A question can contain 40,000 UTF-16 code units, six bytes each when JSON escapes them.
    if (!data.length || data.length > 256 * 1024) return;
    self.accept(data.bytes, data.length);
}
@end

void bind_gestures(void *ptr,void (*accept)(const void *,size_t),bool proof,const char *script) {
    WKWebView *web = (__bridge WKWebView *)ptr;
    WKContentWorld *world = [WKContentWorld worldWithName:@"GatekeeperActions"];
    WKUserContentController *controller = web.configuration.userContentController;
    GKGesture *handler = [GKGesture new];
    handler.accept = accept;
    [controller addScriptMessageHandler:handler contentWorld:world name:@"gesture"];
    NSString *source = [NSString stringWithFormat:@"window.proof = %@; %s",
        proof ? @"true" : @"false", script];
    [controller addUserScript:[[WKUserScript alloc] initWithSource:source
        injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES inContentWorld:world]];
    [web evaluateJavaScript:source inFrame:nil inContentWorld:world completionHandler:nil];
}

static NSURL *save_url(NSString *name, int *result) {
    __block NSURL *url = nil;
    dispatch_sync(dispatch_get_main_queue(), ^{
        NSSavePanel *panel = [NSSavePanel savePanel];
        panel.allowedContentTypes = @[[UTType typeWithFilenameExtension:name.pathExtension]];
        panel.nameFieldStringValue = name;
        if ([panel runModal] == NSModalResponseCancel) {
            *result = 0;
        } else if (panel.URL.isFileURL) {
            url = panel.URL;
        }
    });
    return url;
}

int save_result(const char *format, const void *bytes, size_t count) {
    @autoreleasepool {
        int result = -1;
        NSString *extension = [NSString stringWithUTF8String:format];
        NSURL *url = save_url([@"gatekeeper-result" stringByAppendingPathExtension:extension], &result);
        if (url && [[NSData dataWithBytes:bytes length:count] writeToURL:url options:NSDataWritingAtomic error:nil])
            return 1;
        return result;
    }
}

int audit_path(const char *name, char **path) {
    @autoreleasepool {
        int result = -1;
        NSURL *url = save_url([NSString stringWithUTF8String:name], &result);
        if (url.fileSystemRepresentation && (*path = strdup(url.fileSystemRepresentation))) return 1;
        return result;
    }
}

void system_version(size_t *major, size_t *minor, size_t *patch) {
    NSOperatingSystemVersion version = NSProcessInfo.processInfo.operatingSystemVersion;
    *major = version.majorVersion;
    *minor = version.minorVersion;
    *patch = version.patchVersion;
}

bool copy_result(const void *bytes, size_t count) {
    @autoreleasepool {
        NSString *text = [[NSString alloc] initWithBytes:bytes length:count encoding:NSUTF8StringEncoding];
        if (!text) return false;
        #ifdef PROOF
        NSPasteboard *board = [NSPasteboard pasteboardWithUniqueName];
        #else
        NSPasteboard *board = NSPasteboard.generalPasteboard;
        #endif
        [board clearContents];
        bool success = [board setString:text forType:NSPasteboardTypeString];
        #ifdef PROOF
        success &= [[board stringForType:NSPasteboardTypeString] isEqualToString:text];
        [board releaseGlobally];
        #endif
        return success;
    }
}

static NSAttributedString *connection_line(NSString *name, NSString *tag, NSColor *tone) {
    NSFont *font = [NSFont boldSystemFontOfSize:15];
    NSMutableAttributedString *line = [[NSMutableAttributedString alloc] initWithString:name
        attributes:@{NSFontAttributeName:font, NSForegroundColorAttributeName:tone}];
    NSAttributedString *punctuation = [[NSAttributedString alloc] initWithString:@"?"
        attributes:@{NSFontAttributeName:font, NSForegroundColorAttributeName:NSColor.labelColor}];
    if (tag.length) {
        NSAttributedString *title = [[NSAttributedString alloc] initWithString:tag
            attributes:@{NSFontAttributeName:[NSFont systemFontOfSize:12 weight:NSFontWeightSemibold],
                         NSForegroundColorAttributeName:tone}];
        CGFloat end = 3 + ceil(punctuation.size.width);
        NSSize size = NSMakeSize(ceil(title.size.width) + 12 + end, ceil(title.size.height) + 4);
        // TextKit fits the entire suffix against the last line, including for shaped text.
        NSTextAttachment *suffix = [NSTextAttachment new];
        suffix.image = [NSImage imageWithSize:size flipped:NO drawingHandler:^BOOL(NSRect rect) {
            NSRect badge = NSMakeRect(0, 0, size.width - end, size.height);
            NSBezierPath *path = [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(badge, 0.5, 0.5) xRadius:5 yRadius:5];
            [[tone colorWithAlphaComponent:0.14] setFill];
            [[tone colorWithAlphaComponent:0.24] setStroke];
            [path fill];
            [path stroke];
            [title drawAtPoint:NSMakePoint(6, 2)];
            [punctuation drawAtPoint:NSMakePoint(NSMaxX(badge) + 3, round((size.height - punctuation.size.height) / 2))];
            return YES;
        }];
        suffix.bounds = NSMakeRect(0, round((font.capHeight - size.height) / 2), size.width, size.height);
        [line appendAttributedString:[[NSAttributedString alloc] initWithString:@" "
            attributes:@{NSFontAttributeName:font, NSKernAttributeName:@2}]];
        [line appendAttributedString:[NSAttributedString attributedStringWithAttachment:suffix]];
    } else {
        [line addAttribute:NSKernAttributeName value:@3 range:[name rangeOfComposedCharacterSequenceAtIndex:name.length - 1]];
        [line appendAttributedString:punctuation];
    }
    return line;
}

static NSTextView *access_label(NSAttributedString *value, CGFloat limit) {
    // Use the same TextKit layout to measure and draw, without a selectable field editor.
    NSTextView *label = [[NSTextView alloc] initWithFrame:NSMakeRect(0, 0, limit, 18)];
    label.editable = NO;
    label.selectable = NO;
    label.drawsBackground = NO;
    NSLayoutManager *layout = label.layoutManager;
    label.textContainer.lineFragmentPadding = 2;
    label.textContainer.containerSize = NSMakeSize(limit, CGFLOAT_MAX);
    [label.textStorage setAttributedString:value];
    [layout ensureLayoutForTextContainer:label.textContainer];
    NSSize size = [layout usedRectForTextContainer:label.textContainer].size;
    label.frameSize = NSMakeSize(MIN(limit, ceil(size.width) + 4), ceil(size.height));
    return label;
}

static NSView *connection_accessory(NSString *name, uint32_t rgb, NSString *question,
                                    NSString *tag, bool readOnly) {
    NSColor *base = [NSColor colorWithSRGBRed:(rgb >> 16) / 255.0 green:((rgb >> 8) & 255) / 255.0
                                      blue:(rgb & 255) / 255.0 alpha:1];
    // Profile colours come from the dark dashboard. The native alert follows the system.
    NSColor *tone = [NSColor colorWithName:nil dynamicProvider:^NSColor *(NSAppearance *appearance) {
        NSString *match = [appearance bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]];
        return [match isEqual:NSAppearanceNameAqua] ? [base blendedColorWithFraction:0.55 ofColor:NSColor.blackColor] : base;
    }];
    NSString *initial = [name substringWithRange:[name rangeOfComposedCharacterSequenceAtIndex:0]].uppercaseString;
    NSImage *mark = [NSImage imageWithSize:NSMakeSize(16, 18) flipped:NO drawingHandler:^BOOL(NSRect rect) {
        NSBezierPath *path = [NSBezierPath bezierPath];
        [path moveToPoint:NSMakePoint(8, 0.5)];
        [path lineToPoint:NSMakePoint(15.5, 4.7)];
        [path lineToPoint:NSMakePoint(15.5, 13.3)];
        [path lineToPoint:NSMakePoint(8, 17.5)];
        [path lineToPoint:NSMakePoint(0.5, 13.3)];
        [path lineToPoint:NSMakePoint(0.5, 4.7)];
        [path closePath];
        path.lineJoinStyle = NSLineJoinStyleRound;
        [[tone colorWithAlphaComponent:0.15] setFill];
        [[tone colorWithAlphaComponent:0.85] setStroke];
        [path fill];
        [path stroke];
        NSDictionary *style = @{ NSFontAttributeName: [NSFont boldSystemFontOfSize:9], NSForegroundColorAttributeName: tone };
        NSSize size = [initial sizeWithAttributes:style];
        [initial drawAtPoint:NSMakePoint((16 - size.width) / 2, (18 - size.height) / 2) withAttributes:style];
        return YES;
    }];
    const CGFloat available = 252;
    CGFloat leading = readOnly ? 5 : 0;
    CGFloat inset = leading + mark.size.width + 5;
    NSAttributedString *line = connection_line(name, tag, tone);
    NSTextView *label = access_label(line, available - inset);
    CGFloat height = MAX(18, label.frame.size.height) + (readOnly ? 2 : 0);
    NSView *view = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, available, height)];
    CGFloat x = floor((available - inset - label.frame.size.width) / 2);
    label.frameOrigin = NSMakePoint(x + inset, 0);
    [view addSubview:label];
    NSImageView *image = [NSImageView imageViewWithImage:mark];
    image.frame = NSMakeRect(x + leading, NSMaxY(label.frame) - 18, 16, 18);
    [view addSubview:image];
    if (readOnly) {
        NSImageView *lock = [NSImageView imageViewWithImage:[NSImage imageWithSystemSymbolName:@"lock" accessibilityDescription:nil]];
        lock.frame = NSMakeRect(x, NSMaxY(image.frame) - 10, 12, 12);
        lock.wantsLayer = YES;
        lock.layer.backgroundColor = NSColor.windowBackgroundColor.CGColor;
        lock.layer.cornerRadius = 6;
        [view addSubview:lock];
    }
    // The mark and the visual line break must not split the spoken question.
    view.accessibilityElement = YES;
    view.accessibilityRole = NSAccessibilityStaticTextRole;
    view.accessibilityLabel = question;
    view.accessibilityChildren = @[];
    return view;
}

bool ask_access(const char *question, const char *connection, uint32_t rgb,
                const char *tagName, bool readOnly,
                const void *png, size_t length, const char *capture) {
    __block bool allowed = false;
    dispatch_sync(dispatch_get_main_queue(), ^{
        NSAlert *alert = [[NSAlert alloc] init];
        NSData *bytes = [NSData dataWithBytes:png length:length];
        NSImage *icon = [[NSImage alloc] initWithData:bytes];
        if (icon) {
            icon.size = NSMakeSize(64, 64);
            icon.template = YES;
            alert.icon = icon;
        }
        alert.messageText = [NSString stringWithUTF8String:question];
        NSString *name = [NSString stringWithUTF8String:connection];
        NSString *tag = [NSString stringWithUTF8String:tagName];
        NSString *sentence = [NSString stringWithFormat:@"%@ %@%@%@?", alert.messageText, name,
            tag.length ? [@", " stringByAppendingString:tag] : @"", readOnly ? @", Read-only connection" : @""];
        alert.accessoryView = connection_accessory(name, rgb, sentence, tag, readOnly);
        NSButton *decline = [alert addButtonWithTitle:@"Decline"];
        [alert addButtonWithTitle:@"Allow"];
        decline.keyEquivalent = @"\e";
        #ifdef PROOF
        NSString *file = [NSString stringWithUTF8String:capture];
        NSTimer *timer = [NSTimer timerWithTimeInterval:0.4 repeats:NO block:^(NSTimer *sender) {
            NSCAssert([alert.accessoryView.accessibilityLabel isEqualToString:sentence] &&
                      alert.accessoryView.isAccessibilityElement && [decline.keyEquivalent isEqualToString:@"\e"],
                      @"Expected the complete access question and the Decline shortcut");
            NSButton *allow = alert.buttons.lastObject;
            NSCAssert(alert.window.firstResponder != allow && alert.window.defaultButtonCell != allow.cell &&
                      !allow.keyEquivalent.length, @"Allow must require a deliberate choice");
            for (NSView *item in alert.accessoryView.subviews) {
                NSCAssert(NSContainsRect(alert.accessoryView.bounds, item.frame) &&
                          (![item isKindOfClass:NSTextView.class] || ![(NSTextView *)item isSelectable]),
                          @"Expected a visible static connection label");
            }
            NSString *sample = @"Billing and recurring customer payments";
            NSTextView *wrapped = access_label(connection_line(sample, @"Production", NSColor.labelColor), 226);
            NSRange last;
            [wrapped.layoutManager lineFragmentRectForGlyphAtIndex:wrapped.layoutManager.numberOfGlyphs - 1
                                                    effectiveRange:&last];
            NSCAssert(last.location && NSLocationInRange([wrapped.layoutManager glyphIndexForCharacterAtIndex:sample.length - 1], last) &&
                      [wrapped.textStorage attribute:NSAttachmentAttributeName atIndex:wrapped.string.length - 1 effectiveRange:NULL],
                      @"Expected the tag and question mark after the final word on the wrapped line");
            NSView *view = alert.window.contentView;
            NSBitmapImageRep *image = [view bitmapImageRepForCachingDisplayInRect:view.bounds];
            [view cacheDisplayInRect:view.bounds toBitmapImageRep:image];
            [[NSFileManager defaultManager] createFileAtPath:file contents:image.TIFFRepresentation attributes:@{NSFilePosixPermissions:@0600}];
            [alert.buttons.lastObject performClick:sender];
        }];
        [[NSRunLoop mainRunLoop] addTimer:timer forMode:NSModalPanelRunLoopMode];
        #endif
        allowed = [alert runModal] == NSAlertSecondButtonReturn;
    });
    return allowed;
}
