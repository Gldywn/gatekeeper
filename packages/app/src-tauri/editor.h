#import <CoreText/CoreText.h>
#import <WebKit/WebKit.h>
#import <QuartzCore/QuartzCore.h>

static const CGFloat CURSOR_ROOM = 2;

// The WebView supplies layout and ordinary connection fields. Each line and
// every change to the list stay here, including when a draft is cancelled.
@interface GKLine : NSTextView
@property(nonatomic) NSString *raw;
@property NSArray<NSTextCheckingResult *> *markers;
@property NSRect field;
@end

@implementation GKLine
- (void)setRaw:(NSString *)raw {
    _raw = [raw copy];
    static NSRegularExpression *hidden;
    if (!hidden) hidden = [NSRegularExpression regularExpressionWithPattern:
        @"(?! )[\\p{Cc}\\p{Z}\\p{Default_Ignorable_Code_Point}\\u2800\\uFFF9-\\uFFFC\\x{13430}-\\x{13442}\\x{16FE4}\\x{1D159}]"
        options:0 error:NULL];
    self.markers = [hidden matchesInString:raw options:0 range:NSMakeRange(0,raw.length)];
    NSMutableString *shown = [raw mutableCopy];
    for (NSTextCheckingResult *match in self.markers.reverseObjectEnumerator) {
        NSRange range = match.range;
        unichar first = [raw characterAtIndex:range.location];
        UTF32Char point = range.length == 1 ? first :
            CFStringGetLongCharacterForSurrogatePair(first,[raw characterAtIndex:range.location + 1]);
        [shown replaceCharactersInRange:range withString:[NSString stringWithFormat:@"[U+%04X]",point]];
    }
    self.string = shown;
}

- (NSUInteger)position:(NSUInteger)offset display:(BOOL)display {
    NSUInteger delta = 0;
    for (NSTextCheckingResult *match in self.markers) {
        NSRange range = match.range;
        NSUInteger start = range.location + (display ? 0 : delta);
        if (offset <= start) break;
        // Supplementary controls in the display pattern have five hex digits.
        NSUInteger length = 7 + range.length;
        if (!display && offset < start + length) return NSNotFound;
        delta += length - range.length;
    }
    return display ? offset + delta : offset - delta;
}

- (void)drawRect:(NSRect)dirty {
    [super drawRect:dirty];
    if (!self.string.length) [@"access check" drawAtPoint:NSMakePoint(CURSOR_ROOM,0)
        withAttributes:@{NSFontAttributeName:self.font,NSForegroundColorAttributeName:NSColor.placeholderTextColor}];
}

- (BOOL)resignFirstResponder {
    // Changing the selection after AppKit hides the caret brings it back on the old line.
    self.selectedRange = NSMakeRange(0,0);
    [self scrollRangeToVisible:self.selectedRange];
    return [super resignFirstResponder];
}

- (void)mouseDown:(NSEvent *)event {
    NSPoint point = [self convertPoint:event.locationInWindow fromView:nil];
    if (NSPointInRect(point,self.visibleRect)) {
        [super mouseDown:event];
        return;
    }
    // Outside the text view AppKit treats a press as a drag past the line.
    point.y = NSMidY(self.bounds);
    self.selectedRange = NSMakeRange([self characterIndexForInsertionAtPoint:point],0);
    [self scrollRangeToVisible:self.selectedRange];
}

// Home and End would leave the cursor out of sight: these scroll without moving it.
- (void)scrollToBeginningOfDocument:(id)sender { [self moveToBeginningOfDocument:sender]; }
- (void)scrollToEndOfDocument:(id)sender { [self moveToEndOfDocument:sender]; }

- (void)doCommandBySelector:(SEL)selector {
    NSRange before = self.selectedRange;
    [super doCommandBySelector:selector];
    NSRange after = self.selectedRange;
    // AppKit can show the wrong end of a selection wider than the field.
    if (after.length && !NSEqualRanges(before,after))
        [self scrollRangeToVisible:NSMakeRange(before.location == after.location ? NSMaxRange(after) : after.location,0)];
}

// One selection, as in the other fields: a cut could not give several parts back.
- (void)setSelectedRanges:(NSArray<NSValue *> *)ranges affinity:(NSSelectionAffinity)affinity stillSelecting:(BOOL)selecting {
    [super setSelectedRanges:@[ranges.firstObject] affinity:affinity stillSelecting:selecting];
}

// A copy takes the command itself, not the marks that stand for its hidden characters.
- (BOOL)writeSelectionToPasteboard:(NSPasteboard *)board type:(NSPasteboardType)type {
    NSUInteger start = [self position:self.selectedRange.location display:NO];
    NSUInteger end = [self position:NSMaxRange(self.selectedRange) display:NO];
    if (start == NSNotFound || end == NSNotFound) return NO;
    return [board setString:[self.raw substringWithRange:NSMakeRange(start,end-start)] forType:type];
}

- (void)scrollWheel:(NSEvent *)event {
    [self.nextResponder scrollWheel:event];
}
@end

// The renderer positions these controls, so it must not be able to put a
// transparent Test, Save or Retry over a different visible action.
@interface GKAction : NSButton
@property NSFont *labelFont;
@end

@implementation GKAction
- (void)mouseEntered:(NSEvent *)event { self.needsDisplay = YES; }
- (void)mouseExited:(NSEvent *)event { self.needsDisplay = YES; }

- (void)drawRect:(NSRect)dirty {
    if (!self.enabled) return;
    BOOL save = [self.identifier isEqual:@"save"];
    BOOL test = [self.identifier isEqual:@"test"];
    BOOL tlsRetry = test && (self.tag == 1 || self.tag == 2);
    BOOL retry = [self.identifier isEqual:@"retry"];
    BOOL trust = [self.identifier isEqual:@"trust"];
    BOOL footer = save || (test && !tlsRetry);
    NSColor *(^color)(int) = ^NSColor *(int rgb) {
        return [NSColor colorWithSRGBRed:(rgb>>16)/255.0 green:((rgb>>8)&255)/255.0 blue:(rgb&255)/255.0 alpha:1];
    };
    // Even the corners must cover the page. These are the composited
    // backgrounds of the footer, TLS warning, opening banner, certificate card and bare form.
    [color(tlsRetry ? 0x231f24 : trust ? (self.tag ? 0x17181d : 0x23242a) : footer ? (save ? 0x16171c : 0x18181e) : 0x222329) setFill];
    NSRectFill(self.bounds);
    if (footer || retry) {
        CGFloat radius = retry ? 7 : 8;
        NSBezierPath *path = [NSBezierPath bezierPathWithRoundedRect:self.bounds xRadius:radius yRadius:radius];
        BOOL hover = save && [self mouse:[self convertPoint:self.window.mouseLocationOutsideOfEventStream fromView:nil]
                                  inRect:self.bounds];
        NSColor *top = color(save ? (hover ? 0xffe1a3 : 0xffda90) : retry ? 0x393a40 : 0x303136);
        NSColor *bottom = color(save ? (hover ? 0xf8c46a : 0xf2b95b) : retry ? 0x303137 : 0x26272c);
        NSGradient *fill = [[NSGradient alloc] initWithStartingColor:top endingColor:bottom];
        [fill drawInBezierPath:path angle:self.isFlipped ? 90 : -90];
        [NSGraphicsContext saveGraphicsState];
        [path addClip];
        [[NSColor.whiteColor colorWithAlphaComponent:save ? 0.6 : 0.086] setFill];
        NSRect highlight = NSMakeRect(0,self.isFlipped ? 0 : NSHeight(self.bounds)-1,NSWidth(self.bounds),1);
        NSRectFillUsingOperation(highlight, NSCompositingOperationSourceOver);
        [NSGraphicsContext restoreGraphicsState];
    }
    NSString *label = self.accessibilityLabel;
    NSDictionary *style = @{
        NSFontAttributeName: self.labelFont,
        NSKernAttributeName: @(-0.01 * self.labelFont.pointSize),
        NSForegroundColorAttributeName: color(save ? 0x281c0b : tlsRetry || retry ? 0xf4f3f1 : test ? 0xf1f1f4 : 0xffd17d)
    };
    NSSize size = [label sizeWithAttributes:style];
    [label drawAtPoint:NSMakePoint(round(NSMidX(self.bounds)-size.width/2),
                                  round(NSMidY(self.bounds)-size.height/2)) withAttributes:style];
}
@end

@interface GKControls : NSView <NSTextViewDelegate>
@property void (*invoke)(const void *,size_t);
@property NSMutableArray<GKLine *> *lines;
@property NSMutableArray<NSNumber *> *choices;
@property NSMutableDictionary<NSString *, NSButton *> *buttons;
@property NSFont *mono;
@property NSFont *footerFont;
@property NSFont *actionFont;
@property NSFont *trustFont;
@property NSScrollView *output;
@property id edit;
@property id attempt;
@property id offer;
@property id session;
@property(weak) WKWebView *web;
@property NSInteger menuIndex;
@property(weak) GKLine *focus;
@end

static GKControls *controls;

static NSMenu *behavior_menu(id target,NSInteger row,NSNumber *current) {
    NSMenu *menu = [NSMenu new];
    for (NSString *title in @[@"Wait until it finishes",@"Keep running"]) {
        // A boxed comparison is an int: JSON would carry 0 or 1, which the host refuses.
        NSNumber *keep = menu.numberOfItems ? @YES : @NO;
        NSMenuItem *item = [menu addItemWithTitle:title action:@selector(choose:) keyEquivalent:@""];
        item.target = target;
        item.tag = row;
        item.representedObject = keep;
        item.state = [current isEqual:keep];
    }
    return menu;
}

// Encodes the value behind a real menu entry the way send: does, so a test can
// hand it to the host. The views need the main thread, which tests do not have.
bool behavior_choice(size_t entry,char *text,size_t size) {
    @autoreleasepool {
        NSMenuItem *item = behavior_menu(nil,0,@NO).itemArray[entry];
        NSData *data = [NSJSONSerialization dataWithJSONObject:@[item.representedObject] options:0 error:NULL];
        return [[[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding]
            getCString:text maxLength:size encoding:NSUTF8StringEncoding];
    }
}

@implementation GKControls
- (BOOL)isFlipped { return YES; }
- (NSView *)hitTest:(NSPoint)point {
    NSView *hit = [super hitTest:point];
    if ((hit == self || [hit isKindOfClass:GKLine.class]) && NSApp.currentEvent.type == NSEventTypeLeftMouseDown) {
        // A click supersedes a pending Add or paste, even in the already active line.
        self.focus = nil;
        if (hit == self) {
            point = [self convertPoint:point fromView:self.superview];
            for (GKLine *line in self.lines)
                if (line.editable && !line.enclosingScrollView.hidden && NSPointInRect(point,line.field)) return line;
        }
    }
    return hit == self ? nil : hit;
}

- (BOOL)textView:(NSTextView *)view doCommandBySelector:(SEL)selector {
    // Keyboard navigation also supersedes deferred focus.
    self.focus = nil;
    return NO;
}

- (void)send:(NSDictionary *)message {
    NSData *data = [NSJSONSerialization dataWithJSONObject:message options:0 error:NULL];
    if (data) self.invoke(data.bytes,data.length);
}

- (void)publish {
    BOOL valid = YES;
    for (GKLine *line in self.lines) {
        if (![line.raw stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet].length ||
            [line.raw lengthOfBytesUsingEncoding:NSUTF8StringEncoding] > 65536) valid = NO;
    }
    [self send:@{@"choices":self.choices,@"menu":@(self.menuIndex),@"valid":@(valid),@"editId":self.edit,@"session":self.session}];
}

- (GKLine *)insert:(NSString *)raw keep:(BOOL)keep at:(NSUInteger)index {
    GKLine *line = [[GKLine alloc] initWithFrame:NSMakeRect(0,0,240,20)];
    line.fieldEditor = YES;
    line.richText = NO;
    line.importsGraphics = NO;
    line.allowsUndo = NO;
    line.automaticQuoteSubstitutionEnabled = NO;
    line.automaticDashSubstitutionEnabled = NO;
    line.automaticTextReplacementEnabled = NO;
    line.continuousSpellCheckingEnabled = NO;
    line.automaticSpellingCorrectionEnabled = NO;
    line.automaticLinkDetectionEnabled = NO;
    line.automaticDataDetectionEnabled = NO;
    line.drawsBackground = NO;
    line.textContainer.lineFragmentPadding = CURSOR_ROOM;
    line.textContainer.widthTracksTextView = NO;
    line.textContainer.containerSize = NSMakeSize(2000000,80);
    line.horizontallyResizable = YES;
    line.verticallyResizable = NO;
    line.font = self.mono;
    line.textColor = [NSColor colorWithWhite:0.91 alpha:1];
    line.insertionPointColor = NSColor.whiteColor;
    line.accessibilityLabel = @"Command line";
    line.raw = raw;
    line.selectedRange = NSMakeRange(0,0);
    line.delegate = self;
    NSScrollView *scroll = [[NSScrollView alloc] initWithFrame:line.frame];
    scroll.drawsBackground = NO;
    scroll.automaticallyAdjustsContentInsets = NO;
    scroll.documentView = line;
    scroll.hidden = YES;
    [self addSubview:scroll];
    [self.lines insertObject:line atIndex:index];
    [self.choices insertObject:@(keep) atIndex:index];
    return line;
}

- (BOOL)textView:(NSTextView *)view shouldChangeTextInRange:(NSRange)range replacementString:(NSString *)string {
    GKLine *line = (GKLine *)view;
    NSUInteger index = [self.lines indexOfObjectIdenticalTo:line];
    if (!string || index == NSNotFound || !line.editable) return NO;
    NSUInteger start = [line position:range.location display:NO];
    NSUInteger end = [line position:NSMaxRange(range) display:NO];
    if (start == NSNotFound || end == NSNotFound) return NO;
    NSString *clean = [string stringByReplacingOccurrencesOfString:@"\0" withString:@""];
    NSArray *parts = [clean componentsSeparatedByCharactersInSet:NSCharacterSet.newlineCharacterSet];
    NSString *prefix = [line.raw substringToIndex:start];
    NSString *suffix = [line.raw substringFromIndex:end];
    if (parts.count > 1) {
        NSMutableArray *nonempty = [NSMutableArray new];
        for (NSString *part in parts)
            if ([part stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet].length)
                [nonempty addObject:part];
        if (!nonempty.count) return NO;
        parts = nonempty;
        self.choices[index] = @NO;
    }
    line.raw = [prefix stringByAppendingString:parts.firstObject];
    for (NSUInteger i=1;i<parts.count;i++)
        line = [self insert:parts[i] keep:NO at:index+i];
    NSUInteger cursor = line.string.length;
    line.raw = [line.raw stringByAppendingString:suffix];
    [line setSelectedRange:NSMakeRange(cursor,0)];
    [line scrollRangeToVisible:line.selectedRange];
    NSClipView *clip = line.enclosingScrollView.contentView;
    [clip scrollToPoint:NSMakePoint(clip.bounds.origin.x,NSMinY(line.frame))];
    self.focus = parts.count>1 ? line : nil;
    self.menuIndex = -1;
    [self publish];
    return NO;
}

- (void)choose:(NSMenuItem *)item {
    if (item.tag >= self.choices.count) return;
    self.choices[item.tag] = item.representedObject;
    [self publish];
}

- (void)press:(NSButton *)button {
    // These controls sit above the WebView, outside its click guard.
    NSEvent *event = NSApp.currentEvent;
    if ((event.type == NSEventTypeLeftMouseDown || event.type == NSEventTypeLeftMouseUp)
        && event.clickCount > 1) return;
    NSString *kind = button.identifier;
    NSInteger i = button.tag;
    if (button.hidden || !button.enabled || !self.window.isKeyWindow) return;
    if ([button isKindOfClass:GKAction.class]) {
        for (NSView *other in self.subviews)
            if (other != button && !other.hidden && NSIntersectsRect(button.frame,other.frame)) return;
    }
    if ([kind isEqual:@"retry"] || [kind isEqual:@"output"] || [kind isEqual:@"disconnect"]) {
        [self send:@{@"action":kind,@"attempt":self.attempt}];
        return;
    }
    if ([@[@"save",@"test",@"trust"] containsObject:kind]) {
        if (![self.session isKindOfClass:NSString.class]) return;
        id session = self.session, edit = self.edit, offer = self.offer ?: NSNull.null;
        NSMutableArray *steps = [NSMutableArray new];
        for (NSUInteger j=0;j<self.lines.count;j++)
            [steps addObject:@{@"line":self.lines[j].raw,@"keep":self.choices[j]}];
        [self.web callAsyncJavaScript:@"return await window.connectionDraft(session, action, index)"
            arguments:@{@"session":session,@"action":kind,@"index":@(i)}
            inFrame:nil inContentWorld:WKContentWorld.pageWorld
            completionHandler:^(id reply, NSError *error) {
                if (![self.session isEqual:session] || ![self.edit isEqual:edit]) return;
                if (!error && ![reply isKindOfClass:NSString.class]) return;
                NSData *data = error ? nil : [reply dataUsingEncoding:NSUTF8StringEncoding];
                id draft = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL] : nil;
                [self send:@{@"action":kind,@"editId":edit,@"session":session,@"offer":offer,
                    @"draft":[draft isKindOfClass:NSDictionary.class] ? draft : @{},@"rows":steps}];
            }];
        return;
    }
    NSInteger previous = self.menuIndex;
    self.menuIndex = -1;
    if ([kind isEqual:@"add"]) {
        self.focus = [self insert:@"" keep:NO at:self.lines.count];
    } else if (i>=self.lines.count) return;
    else if ([kind isEqual:@"choice"]) {
        [behavior_menu(self,i,self.choices[i]) popUpMenuPositioningItem:nil atLocation:NSZeroPoint inView:button];
    } else if ([kind isEqual:@"menu"]) {
        if (previous != i) self.menuIndex = i;
    } else if (previous == i) {
        if ([kind isEqual:@"remove"]) {
            [self.lines[i].enclosingScrollView removeFromSuperview];
            [self.lines removeObjectAtIndex:i];
            [self.choices removeObjectAtIndex:i];
        } else {
            NSInteger target = i+([kind isEqual:@"up"] ? -1 : 1);
            if (target>=0 && target<self.lines.count) {
                [self.lines exchangeObjectAtIndex:i withObjectAtIndex:target];
                [self.choices exchangeObjectAtIndex:i withObjectAtIndex:target];
            }
        }
    }
    [self publish];
}

- (void)layoutForm:(NSDictionary *)form {
    if (form[@"rows"]) {
        self.session = form[@"session"];
        self.edit = form[@"editId"];
    }
    if ([form[@"rows"] isKindOfClass:NSArray.class]) {
        for (GKLine *line in self.lines) [line.enclosingScrollView removeFromSuperview];
        self.lines = [NSMutableArray new];
        self.choices = [NSMutableArray new];
        self.menuIndex = -1;
        self.focus = nil;
        for (NSDictionary *row in form[@"rows"])
            [self insert:row[@"line"] keep:[row[@"keep"] boolValue] at:self.lines.count];
    }
    if (form[@"rows"]) [self publish];
    if (![self.attempt isEqual:form[@"attempt"]]) {
        [self.output removeFromSuperview];
        self.output = nil;
    }
    self.attempt = form[@"attempt"];
    self.offer = form[@"offer"];
    BOOL revealed = NO;
    if (![form[@"session"] isEqual:self.session] && form[@"session"] != NSNull.null) return;
    NSMutableSet *unused = [NSMutableSet setWithArray:self.buttons.allKeys];
    NSMutableSet *shown = [NSMutableSet new];
    NSRect field = NSZeroRect;
    NSInteger fieldIndex = -1;
    NSRect clip = self.bounds;
    for (NSDictionary *item in form[@"areas"]) {
        NSArray *r = item[@"rect"];
        NSRect rect = NSMakeRect([r[0] doubleValue],[r[1] doubleValue],[r[2] doubleValue],[r[3] doubleValue]);
        NSString *kind = item[@"kind"];
        NSInteger i = [item[@"index"] integerValue];
        if ([kind isEqual:@"mask"]) {clip = NSIntersectionRect(rect,self.bounds); continue;}
        if ([kind isEqual:@"terminal"]) {
            field = NSIntersectionRect(clip,rect);
            fieldIndex = i;
            continue;
        }
        // Room for the cursor at both ends of a line, whose text stays on its box.
        if ([kind isEqual:@"line"]) rect = NSInsetRect(rect,-CURSOR_ROOM,0);
        if (NSIsEmptyRect(rect) || !NSContainsRect(clip,rect)) continue;
        if ([kind isEqual:@"tail"]) {
            revealed = YES;
            self.output.frame = NSInsetRect(rect,12,10);
            NSTextView *text = self.output.documentView;
            if (text) {
                text.minSize = self.output.contentSize;
                [text setFrameSize:self.output.contentSize];
                [text setFrameOrigin:NSZeroPoint];
                [text scrollRangeToVisible:NSMakeRange(text.string.length,0)];
                self.output.hidden = NO;
            }
            continue;
        }
        if ([kind isEqual:@"line"]) {
            if (i>=self.lines.count || ![form[@"editId"] isEqual:self.edit]) continue;
            GKLine *line = self.lines[i];
            line.field = i == fieldIndex && NSContainsRect(field,rect) ? NSIntersectionRect(clip,field) : NSZeroRect;
            NSScrollView *scroll = line.enclosingScrollView;
            scroll.frame = rect;
            line.minSize = NSMakeSize(rect.size.width,rect.size.height);
            line.maxSize = NSMakeSize(2000000,rect.size.height);
            [line setFrameSize:NSMakeSize(line.frame.size.width,rect.size.height)];
            [line sizeToFit];
            [line setFrameOrigin:NSZeroPoint];
            [scroll.contentView scrollToPoint:NSMakePoint(scroll.contentView.bounds.origin.x,NSMinY(line.frame))];
            scroll.hidden = NO;
            line.editable = ![item[@"disabled"] boolValue];
            [shown addObject:line];
            if (line == self.focus) {
                [self.window makeFirstResponder:line];
                [line scrollRangeToVisible:line.selectedRange];
                self.focus = nil;
            }
            continue;
        }
        NSString *key = [NSString stringWithFormat:@"%@-%ld",kind,(long)i];
        if (rect.size.width > 240 || rect.size.height > 64) continue;
        NSButton *btn = self.buttons[key];
        if (!btn) {
            BOOL native = [@[@"test",@"trust",@"save",@"retry",@"output"] containsObject:kind];
            btn = [(native ? GKAction.class : NSButton.class) buttonWithTitle:@"" target:self action:@selector(press:)];
            btn.transparent = !native;
            btn.identifier = kind;
            if ([kind isEqual:@"save"]) {
                [btn addTrackingArea:[[NSTrackingArea alloc] initWithRect:NSZeroRect
                    options:NSTrackingMouseEnteredAndExited | NSTrackingActiveInKeyWindow | NSTrackingInVisibleRect
                    owner:btn userInfo:nil]];
            }
            btn.tag = i;
            NSDictionary *labels = @{@"save":@"Save",@"test":@"Test connection",@"trust":@"Check and trust",@"retry":@"Try again",
                @"output":@"Show output",@"disconnect":@"Disconnect",@"choice":@"Command behavior",
                @"add":@"Add command",@"menu":@"Command actions",@"up":@"Move up",@"down":@"Move down",@"remove":@"Remove"};
            btn.accessibilityLabel = labels[kind];
            if ([kind isEqual:@"test"] && i == 1) btn.accessibilityLabel = @"Turn off TLS and retry";
            if ([kind isEqual:@"test"] && i == 2) btn.accessibilityLabel = @"Use require instead";
            if ([kind isEqual:@"output"]) btn.toolTip=@"Output may contain secrets.";
            if ([kind isEqual:@"disconnect"]) btn.toolTip=@"Disconnect";
            self.buttons[key] = btn;
            [self addSubview:btn];
        }
        [unused removeObject:key];
        btn.enabled = ![item[@"disabled"] boolValue];
        if ([btn isKindOfClass:GKAction.class]) {
            ((GKAction *)btn).labelFont = ([kind isEqual:@"test"] && !i) || [kind isEqual:@"save"]
                ? self.footerFont : [kind isEqual:@"trust"] ? self.trustFont : self.actionFont;
            if (rect.size.height < 16 || rect.size.width < btn.accessibilityLabel.length * 5) btn.enabled = NO;
            btn.needsDisplay = YES;
        }
        btn.frame = rect;
    }
    if (!revealed && !self.output.hidden) {
        [self.output removeFromSuperview];
        self.output = nil;
    }
    // Named once the text is gone or stays, or the button would offer to hide what just closed.
    self.buttons[@"output-0"].accessibilityLabel = self.output ? @"Hide output" : @"Show output";
    for (NSString *key in unused) {
        [self.buttons[key] removeFromSuperview];
        [self.buttons removeObjectForKey:key];
    }
    for (GKLine *line in self.lines) line.enclosingScrollView.hidden = ![shown containsObject:line];
}
@end

void layout_controls(void *ptr,const void *bytes,size_t size,const void *font,size_t len,const void *uiFont,size_t uiLen,void (*invoke)(const void *,size_t)) {
    @autoreleasepool {
        NSDictionary *form = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:bytes length:size] options:0 error:NULL];
        WKWebView *web = (__bridge WKWebView *)ptr;
        NSView *root = web.window.contentView;
        if (!root) return;
        {
            if (!controls) {
                controls = [[GKControls alloc] initWithFrame:root.bounds];
                controls.invoke = invoke;
                controls.wantsLayer = YES;
                controls.buttons = [NSMutableDictionary new];
                controls.autoresizingMask = NSViewWidthSizable|NSViewHeightSizable;
                controls.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
                NSData *data = [NSData dataWithBytes:font length:len];
                CTFontDescriptorRef descriptor = CTFontManagerCreateFontDescriptorFromData((__bridge CFDataRef)data);
                if (descriptor) {
                    controls.mono = CFBridgingRelease(CTFontCreateWithFontDescriptor(descriptor,13,NULL));
                    CFRelease(descriptor);
                }
                if (!controls.mono) controls.mono = [NSFont monospacedSystemFontOfSize:13 weight:NSFontWeightRegular];
                NSData *ui = [NSData dataWithBytes:uiFont length:uiLen];
                CTFontDescriptorRef face = CTFontManagerCreateFontDescriptorFromData((__bridge CFDataRef)ui);
                NSFont *(^labelFont)(CGFloat,int) = ^NSFont *(CGFloat size,int weight) {
                    if (!face) return [NSFont systemFontOfSize:size weight:weight > 600 ? NSFontWeightSemibold : NSFontWeightMedium];
                    CTFontDescriptorRef drawn = CTFontDescriptorCreateCopyWithVariation(face,(__bridge CFNumberRef)@('wght'),weight);
                    NSFont *result = CFBridgingRelease(CTFontCreateWithFontDescriptor(drawn,size,NULL));
                    CFRelease(drawn);
                    return result;
                };
                controls.footerFont = labelFont(12.5,540);
                controls.actionFont = labelFont(12,540);
                controls.trustFont = labelFont(12.5,630);
                if (face) CFRelease(face);
                [root addSubview:controls];
                void (^clear)(NSNotification *) = ^(NSNotification *note) {
                    [controls.output removeFromSuperview];
                    controls.output = nil;
                    [controls send:@{@"action":@"clear"}];
                };
                for (NSString *name in @[NSWorkspaceScreensDidSleepNotification,NSWorkspaceSessionDidResignActiveNotification])
                    [NSWorkspace.sharedWorkspace.notificationCenter addObserverForName:name object:nil queue:NSOperationQueue.mainQueue usingBlock:clear];
                [NSDistributedNotificationCenter.defaultCenter addObserverForName:@"com.apple.screenIsLocked" object:nil queue:NSOperationQueue.mainQueue usingBlock:clear];
            }
            controls.web = web;
            [controls layoutForm:form];
        }
    }
}

// The renderer only learns whether the person expanded the output.
bool reveal_tail(const char *identifier,const void *bytes,size_t len) {
    __block BOOL visible = NO;
    dispatch_sync(dispatch_get_main_queue(), ^{
        if (!controls.window.isKeyWindow || ![controls.attempt isEqual:[NSString stringWithUTF8String:identifier]]) return;
        if (controls.output) {
            [controls.output removeFromSuperview];
            controls.output = nil;
            return;
        }
        if (!len) return;
        NSTextView *text = [[NSTextView alloc] initWithFrame:NSMakeRect(0,0,320,57)];
        text.editable = NO;
        text.richText = NO;
        text.importsGraphics = NO;
        text.automaticLinkDetectionEnabled = NO;
        text.automaticDataDetectionEnabled = NO;
        text.drawsBackground = NO;
        text.textContainer.lineFragmentPadding = 0;
        text.autoresizingMask = NSViewWidthSizable;
        text.textContainer.widthTracksTextView = YES;
        text.verticallyResizable = YES;
        text.font = controls.mono;
        text.textColor = [NSColor colorWithWhite:0.87 alpha:1];
        NSString *output = [[NSString alloc] initWithBytes:bytes length:len encoding:NSUTF8StringEncoding];
        text.string = [output hasSuffix:@"\n"] ? [output substringToIndex:output.length-1] : output;
        NSScrollView *scroll = [[NSScrollView alloc] initWithFrame:text.frame];
        scroll.drawsBackground = NO;
        scroll.automaticallyAdjustsContentInsets = NO;
        scroll.hasVerticalScroller = YES;
        scroll.autohidesScrollers = YES;
        scroll.documentView = text;
        scroll.hidden = YES;
        controls.output = scroll;
        [controls addSubview:scroll];
        visible = YES;
    });
    return visible;
}

bool confirm_setup(const void *bytes,size_t len) {
    __block BOOL yes = NO;
    @autoreleasepool {
        NSDictionary *input = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:bytes length:len] options:0 error:NULL];
        dispatch_sync(dispatch_get_main_queue(), ^{
            NSAlert *alert = [NSAlert new];
            NSDictionary *warning = input[@"warning"];
            BOOL weak = warning == (id)NSNull.null;
            if (weak) {
                alert.messageText = @"Use a weak password?";
                alert.informativeText = [NSString stringWithFormat:@"Someone who guesses it could connect as %@ and access the same data.",input[@"user"]];
            } else {
                alert.messageText = @"Save command changes?";
                NSMutableArray *lines = [NSMutableArray new];
                if ([warning[@"access"] boolValue]) [lines addObject:[NSString stringWithFormat:@"Agents will lose access to %@.",warning[@"name"]]];
                if ([warning[@"pending"] boolValue]) [lines addObject:@"Pending requests will be declined."];
                alert.informativeText = [lines componentsJoinedByString:@"\n"];
            }
            [alert addButtonWithTitle:weak ? @"Go back" : @"Cancel"].keyEquivalent = @"\e";
            [alert addButtonWithTitle:weak ? @"Use anyway" : @"Save"];
            #ifdef PROOF
            if (getenv("GATEKEEPER_TEST_COMMANDS")) {
                static BOOL confirm = NO;
                NSTimer *timer = [NSTimer timerWithTimeInterval:0.4 repeats:NO block:^(NSTimer *sender) {
                    NSView *view = alert.window.contentView;
                    NSBitmapImageRep *image = [view bitmapImageRepForCachingDisplayInRect:view.bounds];
                    [view cacheDisplayInRect:view.bounds toBitmapImageRep:image];
                    NSString *path = [[NSString stringWithUTF8String:getenv("GATEKEEPER_TEST_ROOT")] stringByAppendingPathComponent:@"warning.tiff"];
                    if (!confirm) [[NSFileManager defaultManager] createFileAtPath:path contents:image.TIFFRepresentation attributes:@{NSFilePosixPermissions:@0600}];
                    [alert.buttons[confirm?1:0] performClick:sender];
                    confirm = YES;
                }];
                [[NSRunLoop mainRunLoop] addTimer:timer forMode:NSModalPanelRunLoopMode];
            }
            #endif
            yes = [alert runModal] == NSAlertSecondButtonReturn;
        });
    }
    return yes;
}

#ifdef PROOF
void capture_controls(void *ptr) {
    if (!controls || (!controls.lines.count && !controls.output && !controls.buttons.count)) return;
    NSImage *base = (__bridge NSImage *)ptr;
    NSImageRep *src = base.representations.firstObject;
    NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL
        pixelsWide:src.pixelsWide pixelsHigh:src.pixelsHigh bitsPerSample:8 samplesPerPixel:4
        hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
    bitmap.size = base.size;
    [NSGraphicsContext saveGraphicsState];
    NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
    [base drawInRect:NSMakeRect(0,0,base.size.width,base.size.height)];
    CGContextRef ctx = NSGraphicsContext.currentContext.CGContext;
    CGContextTranslateCTM(ctx,0,base.size.height);
    CGContextScaleCTM(ctx,1,-1);
    [controls.layer renderInContext:ctx];
    [NSGraphicsContext restoreGraphicsState];
    for (NSImageRep *rep in base.representations) [base removeRepresentation:rep];
    [base addRepresentation:bitmap];
}

bool exercise_control(const char *action,uint16_t port) {
    __block BOOL ok = NO;
    dispatch_sync(dispatch_get_main_queue(), ^{
        NSString *key = [NSString stringWithUTF8String:action];
        NSInteger n = controls.lines.count;
        if ([key isEqual:@"inert"]) {
            NSTextView *text = controls.output.documentView;
            ok = text && !text.richText && !text.editable && !text.automaticLinkDetectionEnabled &&
                [[text.string stringByTrimmingCharactersInSet:NSCharacterSet.newlineCharacterSet] isEqual:@"Sign-in expired. Try again."];
        } else if ([key isEqual:@"paste"] && n==1) {
            NSString *lines = [NSString stringWithFormat:@"access login\r\n\naccess forward %d",port];
            [controls.lines[0] insertText:lines replacementRange:NSMakeRange(0,0)];
            ok = controls.lines.count == 2 && !controls.choices[0].boolValue && !controls.choices[1].boolValue;
        } else if ([key isEqual:@"keep"] && n==2) {
            [controls choose:behavior_menu(controls,1,controls.choices[1]).itemArray[1]];
            ok = YES;
        } else if ([key isEqual:@"check"] && n==3) {
            GKLine *line = controls.lines[2];
            [line insertText:@"access\0\u200B" replacementRange:NSMakeRange(0,0)];
            ok = [line.string isEqual:@"access[U+200B]"] && [line.raw isEqual:@"access\u200B"];
            [line insertText:@" check" replacementRange:NSMakeRange(6,8)];
            ok = ok && [line.raw isEqual:@"access check"];
        } else if ([key isEqual:@"pair"] && n==2) {
            ok = [controls.lines[0].raw isEqual:@"access login"] && controls.choices[1].boolValue &&
                [controls.lines[1].raw isEqual:[NSString stringWithFormat:@"access forward %d",port]];
            ok = ok && [controls.mono.fontName hasPrefix:@"GeistMono"];
        } else {
            NSButton *btn = controls.buttons[key];
            if (btn && btn.enabled && !btn.hidden && controls.window.isKeyWindow) {
                [btn performClick:nil];
                ok = YES;
            }
        }
    });
    return ok;
}
#endif
