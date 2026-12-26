#import <AppKit/AppKit.h>
#import <UserNotifications/UserNotifications.h>

void usage_command(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        [NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:@"https://github.com/Gldywn/gatekeeper/blob/main/docs/USAGE-DATA.md#stop-the-daily-ping"]];
    });
}

void open_repository(bool releases) {
    dispatch_async(dispatch_get_main_queue(), ^{
        [NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:releases ? @"https://github.com/Gldywn/gatekeeper/releases" : @"https://github.com/Gldywn/gatekeeper"]];
    });
}

bool open_issue(const char *link) {
    __block BOOL opened = NO;
    dispatch_sync(dispatch_get_main_queue(), ^{
        NSURL *url = [NSURL URLWithString:[NSString stringWithUTF8String:link]];
        if (url) opened = [NSWorkspace.sharedWorkspace openURL:url];
    });
    return opened;
}

static NSString *const reminder = @"A query is waiting for your approval";
static NSString *const reviewId = @"gatekeeper.review";

@interface GKDesktop : NSObject <UNUserNotificationCenterDelegate>
@property NSStatusItem *item;
@property NSMenuItem *count;
@property void (*invoke)(int, const char *);
@property BOOL requesting;
@property BOOL soundBlocked;
@property NSUInteger waiting;
@property NSString *request;
@property BOOL updates;
@end

static GKDesktop *desktop;
static NSString *const muteKey = @"muteReviewSound";

bool alert_sound(bool *blocked) {
    if (blocked) *blocked = desktop.soundBlocked;
    return ![NSUserDefaults.standardUserDefaults boolForKey:muteKey];
}

void set_alert_sound(bool enabled) {
    [NSUserDefaults.standardUserDefaults setBool:!enabled forKey:muteKey];
}

UNNotificationSound *review_sound(bool enabled) {
    return enabled ? UNNotificationSound.defaultSound : nil;
}

bool review_sound_blocked(UNAuthorizationStatus status, UNNotificationSetting sound) {
    return status == UNAuthorizationStatusDenied ||
        (status != UNAuthorizationStatusNotDetermined && sound != UNNotificationSettingEnabled);
}

@implementation GKDesktop
// An external termination can reach applicationWillTerminate without Tauri's
// ExitRequested. Only request the menu action, never confirm it for the user.
- (void)requestQuit:(NSNotification *)notification {
    self.invoke(6, NULL);
}

- (void)perform:(NSMenuItem *)item {
    self.invoke((int)item.tag, NULL);
}

- (NSMenuItem *)item:(NSString *)title key:(NSString *)key tag:(int)tag {
    NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:title action:@selector(perform:) keyEquivalent:key];
    item.target = self;
    item.tag = tag;
    return item;
}

// macOS won't repeat the first prompt for an existing banner-only grant.
- (void)refreshSound:(NSNotification *)notification {
    [UNUserNotificationCenter.currentNotificationCenter getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        self.soundBlocked = review_sound_blocked(settings.authorizationStatus, settings.soundSetting);
    }];
}

- (void)install {
    [NSDistributedNotificationCenter.defaultCenter addObserver:self selector:@selector(requestQuit:)
        name:@"dev.trygatekeeper.desktop.requestQuit" object:@(NSProcessInfo.processInfo.processIdentifier).stringValue
        suspensionBehavior:NSNotificationSuspensionBehaviorDrop];
    NSMenu *app = NSApp.mainMenu.itemArray.firstObject.submenu;
    [app removeAllItems];
    [app addItem:[self item:@"About Gatekeeper" key:@"" tag:1]];
    if (self.updates) [app addItem:[self item:@"Check for Updates…" key:@"" tag:8]];
    [app addItem:NSMenuItem.separatorItem];
    [app addItem:[self item:@"Settings…" key:@"," tag:2]];
    [app addItem:[self item:@"Connect an Agent…" key:@"" tag:3]];
    NSMenuItem *access = [self item:@"Agent Access…" key:@"a" tag:4];
    access.keyEquivalentModifierMask = NSEventModifierFlagShift | NSEventModifierFlagCommand;
    [app addItem:access];
    [app addItem:[self item:@"Restart Service…" key:@"" tag:5]];
    [app addItem:NSMenuItem.separatorItem];
    NSMenu *services = [[NSMenu alloc] initWithTitle:@"Services"];
    [app addItemWithTitle:@"Services" action:nil keyEquivalent:@""].submenu = services;
    NSApp.servicesMenu = services;
    [app addItem:NSMenuItem.separatorItem];
    [app addItemWithTitle:@"Hide Gatekeeper" action:@selector(hide:) keyEquivalent:@"h"];
    [app addItemWithTitle:@"Hide Others" action:@selector(hideOtherApplications:) keyEquivalent:@"h"].keyEquivalentModifierMask = NSEventModifierFlagOption | NSEventModifierFlagCommand;
    [app addItemWithTitle:@"Show All" action:@selector(unhideAllApplications:) keyEquivalent:@""];
    [app addItem:NSMenuItem.separatorItem];
    [app addItem:[self item:@"Quit Gatekeeper" key:@"q" tag:6]];
    NSMenu *tray = [[NSMenu alloc] initWithTitle:@"Gatekeeper"];
    self.count = [self item:@"" key:@"" tag:7];
    self.count.hidden = YES;
    [tray addItem:self.count];
    [tray addItem:[self item:@"Show Gatekeeper" key:@"1" tag:0]];
    [NSApp.windowsMenu addItem:[self item:@"Show Gatekeeper" key:@"1" tag:0]];
    [tray addItem:[self item:@"Settings…" key:@"," tag:2]];
    [tray addItem:NSMenuItem.separatorItem];
    [tray addItem:[self item:@"Quit Gatekeeper" key:@"q" tag:6]];
    self.item = [NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
    self.item.button.image = [NSImage imageWithSystemSymbolName:@"shield" accessibilityDescription:@"Gatekeeper"];
    self.item.button.imagePosition = NSImageLeft;
    self.item.menu = tray;
    UNUserNotificationCenter.currentNotificationCenter.delegate = self;
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(refreshSound:) name:NSApplicationDidBecomeActiveNotification object:nil];
    [self refreshSound:nil];
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
 didReceiveNotificationResponse:(UNNotificationResponse *)response
          withCompletionHandler:(void (^)(void))completionHandler {
    if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier] &&
        [response.notification.request.identifier isEqualToString:reviewId])
        dispatch_async(dispatch_get_main_queue(), ^{
            self.invoke(7, [response.notification.request.content.userInfo[@"request"] UTF8String]);
        });
    completionHandler();
}

- (void)notify {
    if (self.requesting || NSApp.keyWindow.isVisible || !self.waiting) return;
    self.requesting = YES;
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound) completionHandler:^(BOOL granted, NSError *error) {
        [self refreshSound:nil];
        dispatch_async(dispatch_get_main_queue(), ^{
            self.requesting = NO;
            if (!should_notify(self.waiting, granted && !error, NSApp.keyWindow.isVisible)) return;
            UNMutableNotificationContent *content = [UNMutableNotificationContent new];
            content.title = @"Gatekeeper";
            content.body = reminder;
            content.sound = review_sound(alert_sound(NULL));
            content.userInfo = @{@"request": self.request};
            [center addNotificationRequest:[UNNotificationRequest requestWithIdentifier:reviewId content:content trigger:nil] withCompletionHandler:nil];
        });
    }];
}

- (void)update:(NSUInteger)count alert:(NSString *)request {
    self.waiting = count;
    self.item.button.title = count ? [NSString stringWithFormat:@" %lu", (unsigned long)count] : @"";
    self.count.hidden = !count;
    self.count.title = count == 1 ? reminder : [NSString stringWithFormat:@"%lu requests need review", (unsigned long)count];
    if (!count) {
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
        [center removePendingNotificationRequestsWithIdentifiers:@[reviewId]];
        [center removeDeliveredNotificationsWithIdentifiers:@[reviewId]];
    } else if (request) {
        self.request = request;
        [self notify];
    }
}
@end

// Runs during setup on the main thread, before the window exists.
bool keychain_retry(void) {
    [NSApp activateIgnoringOtherApps:YES];
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"Gatekeeper needs Keychain access.";
    [alert addButtonWithTitle:@"Try again"];
    [alert addButtonWithTitle:@"Quit"];
    return [alert runModal] == NSAlertFirstButtonReturn;
}

void start_desktop(void (*invoke)(int, const char *), bool updates) {
    desktop = [GKDesktop new];
    desktop.invoke = invoke;
    desktop.updates = updates;
    [desktop install];
}

// `request` is the one to ring for. NULL keeps quiet.
void review_count(uint64_t count, const char *request) {
    NSString *alert = request ? @(request) : nil;
    dispatch_async(dispatch_get_main_queue(), ^{ [desktop update:count alert:alert]; });
}
