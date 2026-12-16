#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <sys/socket.h>
#include <sys/un.h>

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
        CFURLRef actual = NULL;
        CFDictionaryRef liveInfo = NULL, diskInfo = NULL;
        bool valid =
            SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes, 0, &guest) == errSecSuccess &&
            SecCodeCheckValidity(guest, 0, NULL) == errSecSuccess &&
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
        if (guest) CFRelease(guest);
        if (expected) CFRelease(expected);
        if (actual) CFRelease(actual);
        if (liveInfo) CFRelease(liveInfo);
        if (diskInfo) CFRelease(diskInfo);
        return valid;
    }
}
