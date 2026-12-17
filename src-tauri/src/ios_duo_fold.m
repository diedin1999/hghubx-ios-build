#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>

#if __IPHONE_OS_VERSION_MAX_ALLOWED >= 270100
API_AVAILABLE(ios(27.1))
@interface HGDuoFoldObserver : UIView
@property (nonatomic, weak) WKWebView *webView;
@property (nonatomic, copy) NSString *lastSnapshot;
- (void)publishFold:(BOOL)refresh;
@end

@implementation HGDuoFoldObserver

- (void)updateConstraints {
    // UIKit invalidates constraints when the reserved regions read here change,
    // even if the hinge moves without changing the view's bounds.
    [self publishFold:NO];
    [super updateConstraints];
}

- (void)layoutSubviews {
    [super layoutSubviews];
    [self publishFold:NO];
}

- (void)publishFold:(BOOL)refresh {
    NSArray<UIViewReservedRegion *> *regions =
        [self reservedRegionsOfKind:UIViewReservedRegionKind.divisionRegionKind];
    if (!self.window || CGRectIsEmpty(self.bounds)) return;

    CGRect bounds = self.bounds;
    CGRect fold = CGRectNull;
    for (UIViewReservedRegion *region in regions) {
        CGRect inside = CGRectIntersection(bounds, region.frame);
        if (CGRectIsEmpty(inside)) continue;
        BOOL horizontal = CGRectGetWidth(region.frame) > CGRectGetHeight(region.frame);
        // Ignore a crease clipped at the edge of a multitasking window.
        BOOL separates = horizontal
            ? CGRectGetWidth(inside) >= CGRectGetWidth(bounds) - 1
                && CGRectGetMinY(inside) > CGRectGetMinY(bounds)
                && CGRectGetMaxY(inside) < CGRectGetMaxY(bounds)
            : CGRectGetHeight(inside) >= CGRectGetHeight(bounds) - 1
                && CGRectGetMinX(inside) > CGRectGetMinX(bounds)
                && CGRectGetMaxX(inside) < CGRectGetMaxX(bounds);
        if (separates) {
            fold = inside;
            break;
        }
    }

    NSString *snapshot = @"null";
    if (!CGRectIsNull(fold)) {
        BOOL horizontal = CGRectGetWidth(fold) > CGRectGetHeight(fold);
        CGFloat extent = horizontal ? CGRectGetHeight(bounds) : CGRectGetWidth(bounds);
        CGFloat origin = horizontal ? CGRectGetMinY(bounds) : CGRectGetMinX(bounds);
        CGFloat before = (horizontal ? CGRectGetMinY(fold) : CGRectGetMinX(fold)) - origin;
        CGFloat after = (horizontal ? CGRectGetMaxY(fold) : CGRectGetMaxX(fold)) - origin;
        snapshot = [NSString stringWithFormat:@"{axis:'%@',before:%.6f,after:%.6f}",
                    horizontal ? @"horizontal" : @"vertical", before / extent, after / extent];
    }
    if (!refresh && [snapshot isEqualToString:self.lastSnapshot]) return;
    self.lastSnapshot = snapshot;

    // Publish after UIKit finishes layout. Read the latest snapshot so queued
    // callbacks cannot reapply an older crease during a fast fold or rotation.
    __weak HGDuoFoldObserver *observer = self;
    dispatch_async(dispatch_get_main_queue(), ^{
        HGDuoFoldObserver *current = observer;
        if (!current.window) return;
        NSString *script = [NSString stringWithFormat:
            @"if(document.documentElement){window.__HG_IOS_DUO_FOLD__=%@;"
             "window.dispatchEvent(new Event('hg:ios-duo-metrics'));}", current.lastSnapshot];
        [current.webView evaluateJavaScript:script completionHandler:nil];
    });
}

@end
#endif

void hghubx_observe_duo_fold(void *webview, int refresh) {
#if __IPHONE_OS_VERSION_MAX_ALLOWED >= 270100
    if (@available(iOS 27.1, *)) {
        WKWebView *view = (__bridge WKWebView *)webview;
        if (!view.window || view.traitCollection.userInterfaceIdiom != UIUserInterfaceIdiomPhone) return;
        for (UIView *child in view.subviews) {
            if ([child isKindOfClass:HGDuoFoldObserver.class]) {
                [(HGDuoFoldObserver *)child publishFold:refresh != 0];
                return;
            }
        }

        HGDuoFoldObserver *observer = [[HGDuoFoldObserver alloc] initWithFrame:view.bounds];
        observer.webView = view;
        observer.userInteractionEnabled = NO;
        observer.accessibilityElementsHidden = YES;
        observer.translatesAutoresizingMaskIntoConstraints = NO;
        [view addSubview:observer];
        [NSLayoutConstraint activateConstraints:@[
            [observer.topAnchor constraintEqualToAnchor:view.topAnchor],
            [observer.bottomAnchor constraintEqualToAnchor:view.bottomAnchor],
            [observer.leadingAnchor constraintEqualToAnchor:view.leadingAnchor],
            [observer.trailingAnchor constraintEqualToAnchor:view.trailingAnchor],
        ]];
        [observer setNeedsUpdateConstraints];
        [observer publishFold:YES];
    }
#else
    (void)webview;
    (void)refresh;
#endif
}
