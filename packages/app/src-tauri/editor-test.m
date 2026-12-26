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

static NSEvent *mouse(NSEventType type,CGFloat x,NSInteger clicks) {
    return [NSEvent mouseEventWithType:type location:[controls convertPoint:NSMakePoint(x,30) toView:nil] modifierFlags:0
        timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber context:nil eventNumber:0 clickCount:clicks pressure:1];
}

// Presses at one place and holds the button at another, on whatever view is under the pointer.
static void drag(CGFloat from,CGFloat to,double seconds,NSInteger clicks) {
    NSEvent *down = mouse(NSEventTypeLeftMouseDown,from,clicks), *up = mouse(NSEventTypeLeftMouseUp,to,clicks);
    NSView *root = window.contentView, *hit = [root hitTest:[root.superview convertPoint:down.locationInWindow fromView:nil]];
    if (window.firstResponder != hit && hit.acceptsFirstResponder) [window makeFirstResponder:hit];
    if (from != to) [NSApp postEvent:mouse(NSEventTypeLeftMouseDragged,to,clicks) atStart:NO];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,seconds*NSEC_PER_SEC),dispatch_get_global_queue(0,0),^{
        [NSApp postEvent:up atStart:NO];
    });
    [hit mouseDown:down];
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
        [NSApplication sharedApplication];
        NSApp.activationPolicy = NSApplicationActivationPolicyProhibited;
        window = [[TestWindow alloc] initWithContentRect:NSMakeRect(0,0,440,120) styleMask:NSWindowStyleMaskBorderless
            backing:NSBackingStoreBuffered defer:NO];
        window.alphaValue = 0;
        window.ignoresMouseEvents = YES;
        web = [[WKWebView alloc] initWithFrame:window.contentView.bounds];
        [window.contentView addSubview:web];
        [web loadHTMLString:@"<script>window.connectionDraft = async () => '{}'</script>" baseURL:nil];
        [window orderBack:nil];

        layout(@{@"action":@"editor",@"areas":@[],@"rows":@[@{@"line":command,@"keep":@NO}]});
        NSDictionary *form = @{@"action":@"layout",@"areas":@[
            @{@"kind":@"line",@"index":@0,@"disabled":@NO,@"rect":@[@40,@20,@320,@19]},
            @{@"kind":@"save",@"index":@0,@"disabled":@NO,@"rect":@[@300,@80,@60,@30]}]};
        layout(form);

        NSUInteger end = line().string.length;
        check(wait_for(^{ return (BOOL)!web.loading; }),@"page");
        [window makeFirstResponder:web];
        drag(200,200,0,1);
        NSUInteger middle = line().selectedRange.location;
        check(middle > 0 && cursor_at(middle),@"click in the middle");
        drag(100,430,4,1);
        check(NSMaxRange(line().selectedRange) == end && line().selectedRange.location > 0,@"drag past the right edge");
        press(NSRightArrowFunctionKey,0);
        drag(350,5,4,1);
        check(!line().selectedRange.location && line().selectedRange.length > end/2,@"drag back past the left edge");
        drag(200,200,0,2);
        check(line().selectedRange.length > 0 && line().selectedRange.length < end,@"double click");
        drag(200,200,0,3);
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
