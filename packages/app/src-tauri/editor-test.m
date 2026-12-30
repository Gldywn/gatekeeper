// Uses the real command field with a pointer and a keyboard, in a window nobody sees, presses Save
// and prints the lines it sent. usage: editor-test <font> <saved command> <text to add at the end>
#import <AppKit/AppKit.h>
#import "editor.h"

// An app in the background has no key window, and Save works only in one.
@interface TestWindow : NSWindow
@end
@implementation TestWindow
- (BOOL)isKeyWindow { return YES; }
- (BOOL)canBecomeKeyWindow { return YES; }
@end

// Otherwise the window spends the press on activation instead of dispatching it.
@interface TestApplication : NSApplication
@end
@implementation TestApplication
- (BOOL)isActive { return YES; }
@end

static NSWindow *window;
static WKWebView *web;
static NSData *font;
static NSDictionary *saved;
static int failures;

static void receive(const void *bytes,size_t size) {
    NSDictionary *message = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:bytes length:size] options:0 error:NULL];
    if ([message[@"action"] isEqual:@"save"]) saved = message;
}

static GKLine *line(void) { return controls.lines.firstObject; }
static CGFloat left(void) { return line().visibleRect.origin.x; }

static void check(BOOL ok,NSString *what) {
    if (ok) return;
    failures++;
    fprintf(stderr,"%s: selected %s of %lu, text shown from %.0f\n",what.UTF8String,
        NSStringFromRange(line().selectedRange).UTF8String,line().string.length,left());
}

static BOOL wait_for(BOOL (^done)(void)) {
    for (int i=0;i<250 && !done();i++)
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
    return done();
}

static void layout(NSDictionary *more) {
    NSMutableDictionary *form = [@{@"session":@"test",@"editId":NSNull.null,@"attempt":NSNull.null,@"offer":NSNull.null} mutableCopy];
    [form addEntriesFromDictionary:more];
    NSData *data = [NSJSONSerialization dataWithJSONObject:form options:0 error:NULL];
    layout_controls((__bridge void *)web,data.bytes,data.length,font.bytes,font.length,"",0,receive);
}

static void press(unichar character,NSEventModifierFlags flags) {
    NSString *text = [NSString stringWithCharacters:&character length:1];
    if (character >= 0xF700) flags |= NSEventModifierFlagFunction;
    [NSApp postEvent:[NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint modifierFlags:flags timestamp:0
        windowNumber:window.windowNumber context:nil characters:text charactersIgnoringModifiers:text isARepeat:NO
        keyCode:0] atStart:YES];
    // AppKit reads the current event, so the key goes through the queue.
    [window.firstResponder keyDown:[NSApp nextEventMatchingMask:NSEventMaskKeyDown untilDate:NSDate.distantFuture
        inMode:NSDefaultRunLoopMode dequeue:YES]];
    // AppKit scrolls to the cursor on the next turn of the loop.
    [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
}

static NSEvent *mouse(NSEventType type,CGFloat x,CGFloat y,NSInteger clicks) {
    return [NSEvent mouseEventWithType:type location:[controls convertPoint:NSMakePoint(x,y) toView:nil] modifierFlags:0
        timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber context:nil eventNumber:0 clickCount:clicks pressure:1];
}

// Presses at one place and holds the button at another, on whatever view is under the pointer.
static void drag(CGFloat from,CGFloat to,double seconds,NSInteger clicks,CGFloat y) {
    NSEvent *up = mouse(NSEventTypeLeftMouseUp,to,y,clicks);
    [NSApp postEvent:mouse(NSEventTypeLeftMouseDown,from,y,clicks) atStart:YES];
    if (from != to) [NSApp postEvent:mouse(NSEventTypeLeftMouseDragged,to,y,clicks) atStart:NO];
    if (!seconds) [NSApp postEvent:up atStart:NO];
    else dispatch_after(dispatch_time(DISPATCH_TIME_NOW,seconds*NSEC_PER_SEC),dispatch_get_global_queue(0,0),^{
        [NSApp postEvent:up atStart:NO];
    });
    [window sendEvent:[NSApp nextEventMatchingMask:NSEventMaskLeftMouseDown untilDate:NSDate.distantFuture
        inMode:NSDefaultRunLoopMode dequeue:YES]];
    // The WebView leaves the release in the queue, while text selection consumes it.
    NSEvent *release = [NSApp nextEventMatchingMask:NSEventMaskLeftMouseUp untilDate:NSDate.distantPast
        inMode:NSDefaultRunLoopMode dequeue:YES];
    if (release) [window sendEvent:release];
}

static void click(CGFloat x,CGFloat y) { drag(x,x,0,1,y); }

static BOOL cursor_at(NSUInteger offset);

static BOOL indicator(NSView *view) {
    if (@available(macOS 14.0, *)) {
        if ([view isKindOfClass:NSTextInsertionIndicator.class])
            return !view.hiddenOrHasHiddenAncestor && ((NSTextInsertionIndicator *)view).displayMode != NSTextInsertionIndicatorDisplayModeHidden;
        for (NSView *child in view.subviews) if (indicator(child)) return YES;
    }
    return NO;
}

static void switch_lines(void) {
    NSDictionary *field1 = @{@"kind":@"terminal",@"index":@0,@"rect":@[@11,@8,@128,@32]};
    NSDictionary *field2 = @{@"kind":@"terminal",@"index":@1,@"rect":@[@11,@49,@128,@32]};
    NSDictionary *first = @{@"kind":@"line",@"index":@0,@"rect":@[@40,@14.5,@92,@19]};
    NSDictionary *second = @{@"kind":@"line",@"index":@1,@"rect":@[@40,@55.5,@92,@19]};
    NSDictionary *add = @{@"kind":@"add",@"index":@0,@"rect":@[@300,@88,@90,@26]};
    NSDictionary *both = @{@"areas":@[field1,first,field2,second,add]};
    layout(@{@"rows":@[],@"areas":@[add]});
    click(50,105);
    click(330,102);
    layout(@{@"areas":@[field1,first,add]});
    for (unichar c='a';c<='f';c++) press(c,0);
    check([line().raw isEqual:@"abcdef"],@"type in first");
    click(330,102);
    drag(330,330,0,2,102);
    layout(both);
    GKLine *lower = controls.lines[1];
    check(controls.lines.count == 2 && window.firstResponder == lower,@"added field");
    if (@available(macOS 14.0, *)) check(indicator(lower) && !indicator(line()),@"caret after add");
    click(56,24);
    check(window.firstResponder == line() && cursor_at(2),@"upper middle");
    if (@available(macOS 14.0, *)) check(!indicator(lower) && indicator(line()),@"caret in first");
    click(85,65);
    check(window.firstResponder == lower,@"lower middle");
    if (@available(macOS 14.0, *)) check(indicator(lower) && !indicator(line()),@"caret in second");
    press('x',0);
    press('y',0);
    press('z',0);
    check([line().raw isEqual:@"abcdef"] && [lower.raw isEqual:@"xyz"],@"type in second");
    for (NSNumber *y in @[@65,@51,@79]) {
        click(56,24);
        click(48,y.doubleValue);
        check(window.firstResponder == lower,@"vertical padding focus");
        check(NSEqualRanges(lower.selectedRange,NSMakeRange(1,0)),@"vertical padding position");
    }
    click(22,24);
    check(window.firstResponder == line() && cursor_at(0),@"icon");
    click(137,65);
    check(window.firstResponder == lower && NSEqualRanges(lower.selectedRange,NSMakeRange(3,0)),@"trailing padding");
    press('w',0);
    check([line().raw isEqual:@"abcdef"] && [lower.raw isEqual:@"xyzw"],@"type after padding click");
    drag(48,48,0,2,51);
    check(NSEqualRanges(lower.selectedRange,NSMakeRange(1,0)),@"second press in padding");
    click(56,24);
    NSPasteboard *board = [NSPasteboard pasteboardWithUniqueName];
    [board setString:@"h\ni" forType:NSPasteboardTypeString];
    [line() readSelectionFromPasteboard:board];
    [board releaseGlobally];
    check(controls.lines.count == 3,@"paste adds row");
    NSDictionary *mask = @{@"kind":@"mask",@"rect":@[@0,@0,@440,@45]};
    layout(@{@"areas":@[mask,field1,first,field2,second]});
    check(window.firstResponder == line(),@"paste leaves first active while second is clipped");
    click(48,24);
    layout(both);
    check(window.firstResponder == line() && cursor_at(1),@"click before scroll");
    press('q',0);
    check([line().raw isEqual:@"aqbh"] && [controls.lines[1].raw isEqual:@"icdef"] &&
        [lower.raw isEqual:@"xyzw"],@"type after scroll");
    press('\t',0);
    check(window.firstResponder == window && [line().raw isEqual:@"aqbh"],@"Tab leaves the field");
    click(48,24);
    [line() insertText:@"p\nr" replacementRange:line().selectedRange];
    layout(@{@"areas":@[mask,field1,first,field2,second]});
    press('\t',0);
    NSResponder *next = window.firstResponder;
    layout(both);
    check(next != line() && window.firstResponder == next,@"Tab before scroll");

    NSDictionary *menu = @{@"kind":@"menu",@"index":@0,@"rect":@[@380,@8,@26,@26]};
    NSDictionary *down = @{@"kind":@"down",@"index":@0,@"rect":@[@380,@49,@40,@26]};
    layout(@{@"editId":@"edit",@"rows":@[@{@"line":@"ab",@"keep":@NO},@{@"line":@"cd",@"keep":@YES}],
        @"areas":@[field1,first,field2,second,menu,down]});
    [controls.buttons[@"menu-0"] performClick:nil];
    [controls.buttons[@"down-0"] performClick:nil];
    layout(@{@"editId":@"edit",@"areas":@[field1,first,field2,second]});
    click(48,79);
    press('z',0);
    check([line().raw isEqual:@"cd"] && [controls.lines[1].raw isEqual:@"azb"] &&
        controls.choices[0].boolValue && !controls.choices[1].boolValue,@"type after moving a saved command");
    layout(@{@"editId":@"edit",@"areas":@[mask,field1,first,field2,second]});
    click(56,24);
    click(22,65);
    check(window.firstResponder == web,@"clipped command");
}

// Two fingers to the left on a trackpad.
static void swipe(void) {
    for (int i=0;i<8;i++) {
        CGEventRef event = CGEventCreateScrollWheelEvent(NULL,kCGScrollEventUnitPixel,2,0,-30);
        CGEventSetIntegerValueField(event,kCGScrollWheelEventScrollPhase,i ? (i == 7 ? kCGScrollPhaseEnded : kCGScrollPhaseChanged) : kCGScrollPhaseBegan);
        [line() scrollWheel:[NSEvent eventWithCGEvent:event]];
        CFRelease(event);
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
    }
}

// The cursor is drawn around its position, so it needs room on both sides.
static BOOL cursor_at(NSUInteger offset) {
    NSRange selected = line().selectedRange;
    CGFloat x = [line().layoutManager boundingRectForGlyphRange:NSMakeRange(0,offset) inTextContainer:line().textContainer].size.width
        + line().textContainer.lineFragmentPadding;
    NSRect seen = line().visibleRect;
    return selected.location == offset && !selected.length && x-1 >= NSMinX(seen) && x+1 <= NSMaxX(seen);
}

int main(int argc,char **argv) {
    @autoreleasepool {
        font = [NSData dataWithContentsOfFile:@(argv[1])];
        NSString *command = @(argv[2]), *added = @(argv[3]);
        [TestApplication sharedApplication];
        NSApp.activationPolicy = NSApplicationActivationPolicyProhibited;
        window = [[TestWindow alloc] initWithContentRect:NSMakeRect(0,0,440,120) styleMask:NSWindowStyleMaskBorderless
            backing:NSBackingStoreBuffered defer:NO];
        window.alphaValue = 0;
        window.ignoresMouseEvents = YES;
        web = [[WKWebView alloc] initWithFrame:window.contentView.bounds];
        [window.contentView addSubview:web];
        [web loadHTMLString:@"<script>window.connectionDraft = async () => '{}'</script>" baseURL:nil];
        [window orderBack:nil];

        check(wait_for(^{ return (BOOL)!web.loading; }),@"page");
        switch_lines();
        layout(@{@"action":@"editor",@"areas":@[],@"rows":@[@{@"line":command,@"keep":@NO}]});
        NSDictionary *form = @{@"action":@"layout",@"areas":@[
            @{@"kind":@"line",@"index":@0,@"disabled":@NO,@"rect":@[@40,@20,@320,@19]},
            @{@"kind":@"save",@"index":@0,@"disabled":@NO,@"rect":@[@300,@80,@60,@30]}]};
        layout(form);

        NSUInteger end = line().string.length;
        [window makeFirstResponder:web];
        click(200,30);
        NSUInteger middle = line().selectedRange.location;
        check(middle > 0 && cursor_at(middle),@"click in the middle");
        drag(100,430,4,1,30);
        check(NSMaxRange(line().selectedRange) == end && line().selectedRange.location > 0,@"drag past the right edge");
        press(NSRightArrowFunctionKey,0);
        drag(350,5,4,1,30);
        check(!line().selectedRange.location && line().selectedRange.length > end/2,@"drag back past the left edge");
        drag(200,200,0,2,30);
        check(line().selectedRange.length > 0 && line().selectedRange.length < end,@"double click");
        drag(200,200,0,3,30);
        check(NSEqualRanges(line().selectedRange,NSMakeRange(0,end)),@"triple click");

        line().selectedRanges = @[[NSValue valueWithRange:NSMakeRange(0,2)],[NSValue valueWithRange:NSMakeRange(4,2)]];
        check(line().selectedRanges.count == 1,@"one selection");
        swipe();
        check(wait_for(^{ return (BOOL)(left() > 0); }),@"two fingers");

        press(NSRightArrowFunctionKey,NSEventModifierFlagCommand);
        check(cursor_at(end),@"Command Right");
        layout(form);
        check(cursor_at(end),@"layout while the end is shown");
        press(NSLeftArrowFunctionKey,NSEventModifierFlagCommand);
        check(cursor_at(0),@"Command Left");
        press(NSEndFunctionKey,0);
        check(cursor_at(end),@"End");
        press(NSHomeFunctionKey,0);
        check(cursor_at(0),@"Home");
        for (NSUInteger i=1;i<=end;i++) {
            press(NSRightArrowFunctionKey,0);
            if (!cursor_at(i)) { check(NO,@"Right"); break; }
        }
        for (int i=0;i<3;i++) press(NSLeftArrowFunctionKey,NSEventModifierFlagOption);
        check(cursor_at(line().selectedRange.location) && line().selectedRange.location < end,@"Option Left");
        press(NSRightArrowFunctionKey,NSEventModifierFlagCommand);
        press(NSLeftArrowFunctionKey,NSEventModifierFlagCommand | NSEventModifierFlagShift);
        check(NSEqualRanges(line().selectedRange,NSMakeRange(0,end)) && !left(),@"Shift Command Left");
        NSPasteboard *board = [NSPasteboard pasteboardWithUniqueName];
        [line() writeSelectionToPasteboard:board types:line().writablePasteboardTypes];
        check([[board stringForType:NSPasteboardTypeString] isEqual:command],@"copy");
        [line() readSelectionFromPasteboard:board];
        [board releaseGlobally];
        layout(form);
        check(cursor_at(end),@"paste");
        for (NSUInteger i=0;i<added.length;i++) press([added characterAtIndex:i],0);
        check(cursor_at(end+added.length),@"type at the end");

        [window makeFirstResponder:web];
        check(!left(),@"leave the field");

        [controls.buttons[@"save-0"] performClick:nil];
        check(wait_for(^{ return (BOOL)(saved != nil); }),@"Save");
        if (saved) puts([[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:saved[@"rows"] options:0 error:NULL]
            encoding:NSUTF8StringEncoding].UTF8String);
    }
    return failures ? 1 : 0;
}
