#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#include <stdint.h>

typedef void (*hghubx_ios_bf_cb)(void *ctx, const char *result_json_utf8);

static void hg_bf_invoke_json_cb(hghubx_ios_bf_cb cb, void *ctx, NSDictionary *dict) {
    if (cb == NULL) {
        return;
    }
    if (dict == nil) {
        cb(ctx, NULL);
        return;
    }
    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:dict options:0 error:&err];
    if (err != nil || data == nil) {
        cb(ctx, NULL);
        return;
    }
    NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    cb(ctx, json != nil ? [json UTF8String] : NULL);
    (void)json;
}

static BOOL hg_bf_is_blocked_host(NSString *rawHost) {
    if (rawHost.length == 0) return YES;
    NSString *host = [[rawHost lowercaseString]
        stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
    if (host.length == 0) return YES;
    if (![host containsString:@"."]) return YES;
    if ([host isEqualToString:@"localhost"] ||
        [host hasSuffix:@".localhost"] ||
        [host isEqualToString:@"local"] ||
        [host hasSuffix:@".local"] ||
        [host isEqualToString:@"internal"] ||
        [host hasSuffix:@".internal"] ||
        [host isEqualToString:@"home.arpa"] ||
        [host hasSuffix:@".home.arpa"] ||
        [host containsString:@":"] ||
        [host containsString:@"["] ||
        [host containsString:@"]"] ||
        [host containsString:@"\\"]) {
        return YES;
    }
    NSArray<NSString *> *parts = [host componentsSeparatedByString:@"."];
    if (parts.count == 4) {
        BOOL allDigits = YES;
        int octets[4] = {0, 0, 0, 0};
        for (NSUInteger i = 0; i < 4; i++) {
            NSString *p = parts[i];
            if (p.length == 0 || p.length > 3) {
                allDigits = NO;
                break;
            }
            if (p.length > 1 && [p hasPrefix:@"0"]) {
                return YES;
            }
            for (NSUInteger j = 0; j < p.length; j++) {
                unichar ch = [p characterAtIndex:j];
                if (ch < '0' || ch > '9') {
                    allDigits = NO;
                    break;
                }
            }
            if (!allDigits) break;
            octets[i] = [p intValue];
            if (octets[i] < 0 || octets[i] > 255) return YES;
        }
        if (allDigits) {
            if (octets[0] == 198 && (octets[1] == 18 || octets[1] == 19)) return NO;
            if (octets[0] == 0 || octets[0] == 10 || octets[0] == 127) return YES;
            if (octets[0] == 169 && octets[1] == 254) return YES;
            if (octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31) return YES;
            if (octets[0] == 192 && octets[1] == 168) return YES;
            if (octets[0] == 100 && octets[1] >= 64 && octets[1] <= 127) return YES;
            if (octets[0] >= 224) return YES;
        }
    }
    return NO;
}

static BOOL hg_bf_origin_matches(NSURL *target, NSString *entry) {
    NSString *trimmed = [entry stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    while ([trimmed hasSuffix:@"/"]) {
        trimmed = [trimmed substringToIndex:trimmed.length - 1];
    }
    if (trimmed.length == 0) return NO;
    NSString *lowerEntry = [trimmed lowercaseString];
    NSString *host = [[target.host ?: @"" lowercaseString]
        stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
    if (host.length == 0) return NO;
    if ([lowerEntry hasPrefix:@"https://*."]) {
        if (target.port != nil && [target.port intValue] != 443) return NO;
        NSString *baseDomain = [[lowerEntry substringFromIndex:10]
            stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
        if (baseDomain.length == 0) return NO;
        NSString *suffix = [@"." stringByAppendingString:baseDomain];
        if (host.length <= suffix.length || ![host hasSuffix:suffix]) return NO;
        NSString *sub = [host substringToIndex:host.length - suffix.length];
        return sub.length > 0 && ![sub hasPrefix:@"."] && ![sub hasSuffix:@"."];
    }
    NSURL *allowed = [NSURL URLWithString:trimmed];
    if (allowed == nil || allowed.host == nil) return NO;
    if (![[allowed.scheme ?: @"" lowercaseString] isEqualToString:@"https"]) return NO;
    NSString *allowedHost = [[allowed.host lowercaseString]
        stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
    if (![host isEqualToString:allowedHost]) return NO;
    int targetPort = target.port ? [target.port intValue] : 443;
    int allowedPort = allowed.port ? [allowed.port intValue] : 443;
    return targetPort == allowedPort;
}

static BOOL hg_bf_is_allowed_about(NSString *abs) {
    NSString *lower = [abs lowercaseString];
    if ([lower isEqualToString:@"about:blank"] ||
        [lower hasPrefix:@"about:blank#"] ||
        [lower hasPrefix:@"about:blank?"]) {
        return YES;
    }
    return [lower isEqualToString:@"about:srcdoc"] ||
        [lower hasPrefix:@"about:srcdoc#"] ||
        [lower hasPrefix:@"about:srcdoc?"];
}

static BOOL hg_bf_is_challenge_subframe_url(NSURL *url) {
    if (url.port != nil && [url.port intValue] != 443) return NO;
    NSString *lowerHost = [[url.host ?: @"" lowercaseString]
        stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
    if ([lowerHost isEqualToString:@"challenges.cloudflare.com"] ||
        [lowerHost hasSuffix:@".challenges.cloudflare.com"]) {
        return YES;
    }
    if ([lowerHost isEqualToString:@"newassets.hcaptcha.com"] ||
        [lowerHost isEqualToString:@"assets.hcaptcha.com"] ||
        [lowerHost isEqualToString:@"js.hcaptcha.com"] ||
        [lowerHost isEqualToString:@"hcaptcha.com"]) {
        return YES;
    }
    NSString *path = url.path ?: @"";
    if (([lowerHost isEqualToString:@"www.google.com"] ||
         [lowerHost isEqualToString:@"www.recaptcha.net"] ||
         [lowerHost isEqualToString:@"www.gstatic.com"]) &&
        ([path isEqualToString:@"/recaptcha"] || [path hasPrefix:@"/recaptcha/"])) {
        return YES;
    }
    return NO;
}

static BOOL hg_bf_url_allowed(
    NSURL *url,
    NSArray<NSString *> *allowedOrigins,
    BOOL isMainFrame,
    BOOL allowAnyHttpsNav
) {
    if (url == nil) return NO;
    NSString *abs = url.absoluteString ?: @"";
    if (hg_bf_is_allowed_about(abs)) return YES;
    NSString *scheme = [url.scheme ?: @"" lowercaseString];
    if (!isMainFrame && [scheme isEqualToString:@"blob"]) {
        NSString *innerStr = abs.length > 5 ? [abs substringFromIndex:5] : @"";
        if ([innerStr hasPrefix:@"null/"]) return YES;
        NSURL *innerUrl = [NSURL URLWithString:innerStr];
        if (innerUrl == nil || ![[innerUrl.scheme ?: @"" lowercaseString] isEqualToString:@"https"]) {
            return NO;
        }
        return hg_bf_url_allowed(innerUrl, allowedOrigins, NO, allowAnyHttpsNav);
    }
    if (![scheme isEqualToString:@"https"]) return NO;
    if (url.user != nil || url.password != nil) return NO;
    if (hg_bf_is_blocked_host(url.host)) return NO;
    if (allowAnyHttpsNav) {
        return YES;
    }
    if (!isMainFrame && hg_bf_is_challenge_subframe_url(url)) {
        return YES;
    }
    for (NSString *entry in allowedOrigins) {
        if (hg_bf_origin_matches(url, entry)) return YES;
    }
    return NO;
}

static NSString *hg_bf_safe_host(NSURL *url) {
    if (url == nil) return @"";
    NSString *scheme = [url.scheme ?: @"" lowercaseString];
    if (![scheme isEqualToString:@"https"] && ![scheme isEqualToString:@"http"]) return @"";
    return url.host ?: @"";
}

static BOOL hg_bf_cookie_path_matches(NSString *reqPath, NSString *cookiePath) {
    NSString *cp = cookiePath.length > 0 ? cookiePath : @"/";
    NSString *rp = reqPath.length > 0 ? reqPath : @"/";
    if ([cp isEqualToString:@"/"]) return YES;
    if ([rp isEqualToString:cp]) return YES;
    if (![rp hasPrefix:cp]) return NO;
    if ([cp hasSuffix:@"/"]) return YES;
    return rp.length > cp.length && [rp characterAtIndex:cp.length] == '/';
}

static UIWindow *hg_bf_key_window(void) {
    UIWindow *target = nil;
    for (UIScene *scene in [UIApplication sharedApplication].connectedScenes) {
        if (![scene isKindOfClass:[UIWindowScene class]]) continue;
        UIWindowScene *ws = (UIWindowScene *)scene;
        if (ws.activationState != UISceneActivationStateForegroundActive &&
            ws.activationState != UISceneActivationStateForegroundInactive) {
            continue;
        }
        for (UIWindow *win in ws.windows) {
            if (win.isKeyWindow) return win;
            if (target == nil && !win.isHidden) target = win;
        }
    }
    return target;
}

static UIViewController *hg_bf_top_presenter(void) {
    UIWindow *win = hg_bf_key_window();
    UIViewController *vc = win.rootViewController;
    while (vc.presentedViewController != nil && !vc.presentedViewController.isBeingDismissed) {
        vc = vc.presentedViewController;
    }
    return vc;
}

@interface HGBrowserFetchModalController : UIViewController
@property (nonatomic, copy) NSString *barTitle;
@property (nonatomic, copy) NSString *hostText;
@property (nonatomic, assign) BOOL darkTheme;
@property (nonatomic, assign) BOOL manualCapture;
@property (nonatomic, copy) NSString *saveLabel;
@property (nonatomic, copy) NSString *reloadLabel;
@property (nonatomic, copy) NSString *cancelLabel;
@property (nonatomic, strong) WKWebView *hostedWebView;
@property (nonatomic, copy) void (^onUserClose)(void);
@property (nonatomic, copy) void (^onUserConfirm)(void);
@property (nonatomic, copy) void (^onUserReload)(void);
@property (nonatomic, strong) UIView *cardView;
@property (nonatomic, strong) UIView *topBarView;
@property (nonatomic, strong) UIView *headerDivider;
@property (nonatomic, strong) UILabel *titleLabel;
@property (nonatomic, strong) UILabel *hostLabel;
@property (nonatomic, strong) UIButton *reloadButton;
@property (nonatomic, strong) UIButton *closeButton;
@property (nonatomic, strong) UIView *contentSlot;
@property (nonatomic, strong) UIView *webVeilView;
@property (nonatomic, strong) UIActivityIndicatorView *veilSpinner;
@property (nonatomic, strong) UIView *footerView;
@property (nonatomic, strong) UIView *footerDivider;
@property (nonatomic, strong) UIButton *footerCancelButton;
@property (nonatomic, strong) UIButton *footerSaveButton;
@property (nonatomic, strong) NSLayoutConstraint *cardHeightConstraint;
@property (nonatomic, strong) NSLayoutConstraint *cardMaxWidthConstraint;
- (void)updateBarTitle:(NSString *)title;
- (void)updateHostText:(NSString *)host;
- (void)configureManualCapture:(BOOL)manual
                     saveLabel:(NSString *)saveLabel
                   reloadLabel:(NSString *)reloadLabel
                   cancelLabel:(NSString *)cancelLabel;
- (void)applyThemeDark:(BOOL)dark;
- (void)showTransitionVeil;
@end

@implementation HGBrowserFetchModalController

- (UIStatusBarStyle)preferredStatusBarStyle {
    if (self.darkTheme) {
        return UIStatusBarStyleLightContent;
    }
    if (@available(iOS 13.0, *)) {
        return UIStatusBarStyleDarkContent;
    }
    return UIStatusBarStyleDefault;
}

- (void)updateBarTitle:(NSString *)title {
    self.barTitle = title ?: @"";
    if (self.titleLabel != nil) {
        self.titleLabel.text = self.barTitle;
    }
}

- (void)updateHostText:(NSString *)host {
    self.hostText = host ?: @"";
    if (self.hostLabel != nil) {
        self.hostLabel.text = self.hostText;
        self.hostLabel.hidden = (self.hostText.length == 0);
    }
}

- (void)configureManualCapture:(BOOL)manual
                     saveLabel:(NSString *)saveLabel
                   reloadLabel:(NSString *)reloadLabel
                   cancelLabel:(NSString *)cancelLabel {
    self.manualCapture = manual;
    self.saveLabel = saveLabel ?: @"";
    self.reloadLabel = reloadLabel ?: @"";
    self.cancelLabel = cancelLabel ?: @"";
    if (self.isViewLoaded) {
        self.footerView.hidden = !manual;
        NSString *saveText = self.saveLabel.length > 0 ? self.saveLabel : @"✓";
        NSString *cancelText = self.cancelLabel.length > 0 ? self.cancelLabel : @"✕";
        [self.footerSaveButton setTitle:saveText forState:UIControlStateNormal];
        [self.footerCancelButton setTitle:cancelText forState:UIControlStateNormal];
        if (self.reloadLabel.length > 0) {
            self.reloadButton.accessibilityLabel = self.reloadLabel;
        }
        if (self.cancelLabel.length > 0) {
            self.closeButton.accessibilityLabel = self.cancelLabel;
        }
        [self updateCardSizing];
    }
}

- (void)updateCardSizing {
    if (self.cardHeightConstraint == nil || self.cardMaxWidthConstraint == nil) return;
    CGSize bounds = self.view.bounds.size;
    CGFloat maxH = MAX(bounds.height - 80.0, 320.0);
    if (self.manualCapture) {
        self.cardMaxWidthConstraint.constant = 520.0;
        self.cardHeightConstraint.constant = MIN(maxH * 0.84, 620.0);
    } else {
        self.cardMaxWidthConstraint.constant = 400.0;
        self.cardHeightConstraint.constant = MIN(maxH * 0.58, 420.0);
    }
}

- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    [self updateCardSizing];
}

- (void)applyThemeDark:(BOOL)dark {
    self.darkTheme = dark;
    // Match HGhubX `--ios-scrim`, `--p-bg`, `--p-s2`, `--p-on`, `--p-mut`, `--ios-edge`.
    UIColor *scrim = dark
        ? [UIColor colorWithWhite:0.0 alpha:0.55]
        : [UIColor colorWithRed:(28.0 / 255.0) green:(27.0 / 255.0) blue:(24.0 / 255.0) alpha:0.32];
    UIColor *bg = dark
        ? [UIColor colorWithRed:(25.0 / 255.0) green:(25.0 / 255.0) blue:(25.0 / 255.0) alpha:1.0]
        : [UIColor colorWithRed:(238.0 / 255.0) green:(236.0 / 255.0) blue:(231.0 / 255.0) alpha:1.0];
    UIColor *surface2 = dark
        ? [UIColor colorWithRed:(42.0 / 255.0) green:(42.0 / 255.0) blue:(42.0 / 255.0) alpha:1.0]
        : [UIColor colorWithRed:(225.0 / 255.0) green:(222.0 / 255.0) blue:(215.0 / 255.0) alpha:1.0];
    UIColor *fg = dark
        ? [UIColor colorWithRed:(244.0 / 255.0) green:(241.0 / 255.0) blue:(235.0 / 255.0) alpha:1.0]
        : [UIColor colorWithRed:(37.0 / 255.0) green:(36.0 / 255.0) blue:(31.0 / 255.0) alpha:1.0];
    UIColor *mut = dark
        ? [UIColor colorWithRed:(158.0 / 255.0) green:(153.0 / 255.0) blue:(144.0 / 255.0) alpha:1.0]
        : [UIColor colorWithRed:(110.0 / 255.0) green:(106.0 / 255.0) blue:(98.0 / 255.0) alpha:1.0];
    UIColor *edge = dark
        ? [UIColor colorWithWhite:1.0 alpha:0.12]
        : [UIColor colorWithRed:(60.0 / 255.0) green:(56.0 / 255.0) blue:(48.0 / 255.0) alpha:0.12];
    if (@available(iOS 13.0, *)) {
        self.overrideUserInterfaceStyle = dark ? UIUserInterfaceStyleDark : UIUserInterfaceStyleLight;
    }
    if (self.isViewLoaded) {
        self.view.backgroundColor = scrim;
        self.cardView.backgroundColor = bg;
        self.cardView.layer.borderColor = edge.CGColor;
        self.topBarView.backgroundColor = bg;
        self.headerDivider.backgroundColor = edge;
        self.titleLabel.textColor = fg;
        self.hostLabel.textColor = mut;
        [self.reloadButton setTitleColor:mut forState:UIControlStateNormal];
        [self.closeButton setTitleColor:mut forState:UIControlStateNormal];
        self.contentSlot.backgroundColor = bg;
        self.webVeilView.backgroundColor = bg;
        self.veilSpinner.color = mut;
        self.footerView.backgroundColor = bg;
        self.footerDivider.backgroundColor = edge;
        self.footerCancelButton.backgroundColor = surface2;
        [self.footerCancelButton setTitleColor:fg forState:UIControlStateNormal];
        self.footerSaveButton.backgroundColor = fg;
        [self.footerSaveButton setTitleColor:bg forState:UIControlStateNormal];
        if (self.hostedWebView != nil) {
            self.hostedWebView.backgroundColor = bg;
            self.hostedWebView.scrollView.backgroundColor = bg;
        }
        [self setNeedsStatusBarAppearanceUpdate];
    }
}

- (void)showTransitionVeil {
    if (self.webVeilView != nil) {
        self.webVeilView.hidden = NO;
        [self.contentSlot bringSubviewToFront:self.webVeilView];
        [self.veilSpinner startAnimating];
    }
}

- (void)viewDidLoad {
    [super viewDidLoad];

    UIView *card = [[UIView alloc] init];
    card.translatesAutoresizingMaskIntoConstraints = NO;
    card.layer.cornerRadius = 22.0;
    card.layer.borderWidth = 1.0;
    card.clipsToBounds = YES;
    [self.view addSubview:card];
    self.cardView = card;

    UIView *topBar = [[UIView alloc] init];
    topBar.translatesAutoresizingMaskIntoConstraints = NO;
    [card addSubview:topBar];
    self.topBarView = topBar;

    UIView *divider = [[UIView alloc] init];
    divider.translatesAutoresizingMaskIntoConstraints = NO;
    [topBar addSubview:divider];
    self.headerDivider = divider;

    UIStackView *titleStack = [[UIStackView alloc] init];
    titleStack.translatesAutoresizingMaskIntoConstraints = NO;
    titleStack.axis = UILayoutConstraintAxisVertical;
    titleStack.spacing = 1.0;
    titleStack.alignment = UIStackViewAlignmentLeading;
    [topBar addSubview:titleStack];

    UILabel *titleLabel = [[UILabel alloc] init];
    titleLabel.text = self.barTitle ?: @"";
    titleLabel.font = [UIFont boldSystemFontOfSize:15.0];
    titleLabel.lineBreakMode = NSLineBreakByTruncatingTail;
    [titleStack addArrangedSubview:titleLabel];
    self.titleLabel = titleLabel;

    UILabel *hostLabel = [[UILabel alloc] init];
    hostLabel.text = self.hostText ?: @"";
    hostLabel.font = [UIFont systemFontOfSize:11.0];
    hostLabel.lineBreakMode = NSLineBreakByTruncatingTail;
    hostLabel.hidden = (self.hostText.length == 0);
    [titleStack addArrangedSubview:hostLabel];
    self.hostLabel = hostLabel;

    UIButton *reloadBtn = [UIButton buttonWithType:UIButtonTypeSystem];
    reloadBtn.translatesAutoresizingMaskIntoConstraints = NO;
    [reloadBtn setTitle:@"↻" forState:UIControlStateNormal];
    reloadBtn.titleLabel.font = [UIFont boldSystemFontOfSize:17.0];
    if (self.reloadLabel.length > 0) {
        reloadBtn.accessibilityLabel = self.reloadLabel;
    }
    [reloadBtn addTarget:self action:@selector(onTapReload) forControlEvents:UIControlEventTouchUpInside];
    [topBar addSubview:reloadBtn];
    self.reloadButton = reloadBtn;

    UIButton *closeBtn = [UIButton buttonWithType:UIButtonTypeSystem];
    closeBtn.translatesAutoresizingMaskIntoConstraints = NO;
    [closeBtn setTitle:@"✕" forState:UIControlStateNormal];
    closeBtn.titleLabel.font = [UIFont boldSystemFontOfSize:15.0];
    if (self.cancelLabel.length > 0) {
        closeBtn.accessibilityLabel = self.cancelLabel;
    }
    [closeBtn addTarget:self action:@selector(onTapClose) forControlEvents:UIControlEventTouchUpInside];
    [topBar addSubview:closeBtn];
    self.closeButton = closeBtn;

    UIStackView *bodyStack = [[UIStackView alloc] init];
    bodyStack.translatesAutoresizingMaskIntoConstraints = NO;
    bodyStack.axis = UILayoutConstraintAxisVertical;
    bodyStack.spacing = 0.0;
    [card addSubview:bodyStack];

    self.contentSlot = [[UIView alloc] init];
    self.contentSlot.translatesAutoresizingMaskIntoConstraints = NO;
    [bodyStack addArrangedSubview:self.contentSlot];

    UIView *veil = [[UIView alloc] init];
    veil.translatesAutoresizingMaskIntoConstraints = NO;
    veil.hidden = YES;
    UIActivityIndicatorView *spinner = [[UIActivityIndicatorView alloc] init];
    if (@available(iOS 13.0, *)) {
        spinner.activityIndicatorViewStyle = UIActivityIndicatorViewStyleMedium;
    }
    spinner.translatesAutoresizingMaskIntoConstraints = NO;
    [veil addSubview:spinner];
    [self.contentSlot addSubview:veil];
    self.webVeilView = veil;
    self.veilSpinner = spinner;

    UIView *footer = [[UIView alloc] init];
    footer.translatesAutoresizingMaskIntoConstraints = NO;
    footer.hidden = !self.manualCapture;
    [bodyStack addArrangedSubview:footer];
    self.footerView = footer;

    UIView *footerDiv = [[UIView alloc] init];
    footerDiv.translatesAutoresizingMaskIntoConstraints = NO;
    [footer addSubview:footerDiv];
    self.footerDivider = footerDiv;

    UIButton *cancelBtn = [UIButton buttonWithType:UIButtonTypeSystem];
    cancelBtn.translatesAutoresizingMaskIntoConstraints = NO;
    [cancelBtn setTitle:(self.cancelLabel.length > 0 ? self.cancelLabel : @"✕") forState:UIControlStateNormal];
    cancelBtn.titleLabel.font = [UIFont systemFontOfSize:14.0 weight:UIFontWeightMedium];
    cancelBtn.layer.cornerRadius = 12.0;
    cancelBtn.clipsToBounds = YES;
    cancelBtn.contentEdgeInsets = UIEdgeInsetsMake(0, 14, 0, 14);
    [cancelBtn addTarget:self action:@selector(onTapClose) forControlEvents:UIControlEventTouchUpInside];
    [footer addSubview:cancelBtn];
    self.footerCancelButton = cancelBtn;

    UIButton *saveBtn = [UIButton buttonWithType:UIButtonTypeSystem];
    saveBtn.translatesAutoresizingMaskIntoConstraints = NO;
    [saveBtn setTitle:(self.saveLabel.length > 0 ? self.saveLabel : @"✓") forState:UIControlStateNormal];
    saveBtn.titleLabel.font = [UIFont systemFontOfSize:14.0 weight:UIFontWeightSemibold];
    saveBtn.layer.cornerRadius = 12.0;
    saveBtn.clipsToBounds = YES;
    saveBtn.contentEdgeInsets = UIEdgeInsetsMake(0, 16, 0, 16);
    [saveBtn addTarget:self action:@selector(onTapConfirm) forControlEvents:UIControlEventTouchUpInside];
    [footer addSubview:saveBtn];
    self.footerSaveButton = saveBtn;

    [self applyThemeDark:self.darkTheme];

    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    NSLayoutConstraint *cardWidthFill = [card.widthAnchor constraintEqualToAnchor:safe.widthAnchor constant:-24.0];
    cardWidthFill.priority = UILayoutPriorityDefaultHigh;
    self.cardMaxWidthConstraint = [card.widthAnchor constraintLessThanOrEqualToConstant:self.manualCapture ? 520.0 : 400.0];
    self.cardHeightConstraint = [card.heightAnchor constraintEqualToConstant:self.manualCapture ? 520.0 : 400.0];
    self.cardHeightConstraint.priority = UILayoutPriorityDefaultHigh;

    [NSLayoutConstraint activateConstraints:@[
        [card.centerXAnchor constraintEqualToAnchor:safe.centerXAnchor],
        [card.centerYAnchor constraintEqualToAnchor:safe.centerYAnchor],
        cardWidthFill,
        self.cardMaxWidthConstraint,
        self.cardHeightConstraint,
        [card.topAnchor constraintGreaterThanOrEqualToAnchor:safe.topAnchor constant:12.0],
        [card.bottomAnchor constraintLessThanOrEqualToAnchor:safe.bottomAnchor constant:-12.0],

        [topBar.topAnchor constraintEqualToAnchor:card.topAnchor],
        [topBar.leadingAnchor constraintEqualToAnchor:card.leadingAnchor],
        [topBar.trailingAnchor constraintEqualToAnchor:card.trailingAnchor],
        [topBar.heightAnchor constraintEqualToConstant:52.0],

        [divider.leadingAnchor constraintEqualToAnchor:topBar.leadingAnchor],
        [divider.trailingAnchor constraintEqualToAnchor:topBar.trailingAnchor],
        [divider.bottomAnchor constraintEqualToAnchor:topBar.bottomAnchor],
        [divider.heightAnchor constraintEqualToConstant:0.5],

        [closeBtn.trailingAnchor constraintEqualToAnchor:topBar.trailingAnchor constant:-8.0],
        [closeBtn.centerYAnchor constraintEqualToAnchor:topBar.centerYAnchor],
        [closeBtn.widthAnchor constraintEqualToConstant:36.0],
        [closeBtn.heightAnchor constraintEqualToConstant:36.0],

        [reloadBtn.trailingAnchor constraintEqualToAnchor:closeBtn.leadingAnchor constant:-2.0],
        [reloadBtn.centerYAnchor constraintEqualToAnchor:topBar.centerYAnchor],
        [reloadBtn.widthAnchor constraintEqualToConstant:36.0],
        [reloadBtn.heightAnchor constraintEqualToConstant:36.0],

        [titleStack.leadingAnchor constraintEqualToAnchor:topBar.leadingAnchor constant:16.0],
        [titleStack.trailingAnchor constraintLessThanOrEqualToAnchor:reloadBtn.leadingAnchor constant:-8.0],
        [titleStack.centerYAnchor constraintEqualToAnchor:topBar.centerYAnchor],

        [bodyStack.topAnchor constraintEqualToAnchor:topBar.bottomAnchor],
        [bodyStack.leadingAnchor constraintEqualToAnchor:card.leadingAnchor],
        [bodyStack.trailingAnchor constraintEqualToAnchor:card.trailingAnchor],
        [bodyStack.bottomAnchor constraintEqualToAnchor:card.bottomAnchor],

        [footer.heightAnchor constraintEqualToConstant:62.0],
        [footerDiv.topAnchor constraintEqualToAnchor:footer.topAnchor],
        [footerDiv.leadingAnchor constraintEqualToAnchor:footer.leadingAnchor],
        [footerDiv.trailingAnchor constraintEqualToAnchor:footer.trailingAnchor],
        [footerDiv.heightAnchor constraintEqualToConstant:0.5],

        [cancelBtn.leadingAnchor constraintEqualToAnchor:footer.leadingAnchor constant:14.0],
        [cancelBtn.centerYAnchor constraintEqualToAnchor:footer.centerYAnchor],
        [cancelBtn.heightAnchor constraintEqualToConstant:40.0],

        [saveBtn.leadingAnchor constraintEqualToAnchor:cancelBtn.trailingAnchor constant:10.0],
        [saveBtn.trailingAnchor constraintEqualToAnchor:footer.trailingAnchor constant:-14.0],
        [saveBtn.centerYAnchor constraintEqualToAnchor:footer.centerYAnchor],
        [saveBtn.heightAnchor constraintEqualToConstant:40.0],
        [saveBtn.widthAnchor constraintGreaterThanOrEqualToAnchor:cancelBtn.widthAnchor multiplier:1.4],

        [veil.topAnchor constraintEqualToAnchor:self.contentSlot.topAnchor],
        [veil.leadingAnchor constraintEqualToAnchor:self.contentSlot.leadingAnchor],
        [veil.trailingAnchor constraintEqualToAnchor:self.contentSlot.trailingAnchor],
        [veil.bottomAnchor constraintEqualToAnchor:self.contentSlot.bottomAnchor],
        [spinner.centerXAnchor constraintEqualToAnchor:veil.centerXAnchor],
        [spinner.centerYAnchor constraintEqualToAnchor:veil.centerYAnchor],
    ]];

    if (self.hostedWebView != nil) {
        [self.hostedWebView removeFromSuperview];
        self.hostedWebView.translatesAutoresizingMaskIntoConstraints = NO;
        self.hostedWebView.hidden = NO;
        self.hostedWebView.alpha = 1.0;
        self.hostedWebView.userInteractionEnabled = YES;
        [self.contentSlot insertSubview:self.hostedWebView belowSubview:veil];
        [NSLayoutConstraint activateConstraints:@[
            [self.hostedWebView.topAnchor constraintEqualToAnchor:self.contentSlot.topAnchor],
            [self.hostedWebView.leadingAnchor constraintEqualToAnchor:self.contentSlot.leadingAnchor],
            [self.hostedWebView.trailingAnchor constraintEqualToAnchor:self.contentSlot.trailingAnchor],
            [self.hostedWebView.bottomAnchor constraintEqualToAnchor:self.contentSlot.bottomAnchor],
        ]];
    }
}

- (void)onTapReload {
    if (self.onUserReload != nil) {
        self.onUserReload();
    }
}

- (void)onTapConfirm {
    void (^cb)(void) = self.onUserConfirm;
    self.onUserConfirm = nil;
    self.onUserClose = nil;
    if (cb != nil) {
        cb();
    }
}

- (void)onTapClose {
    void (^cb)(void) = self.onUserClose;
    self.onUserClose = nil;
    self.onUserConfirm = nil;
    if (cb != nil) {
        cb();
    }
}

- (void)viewDidDisappear:(BOOL)animated {
    [super viewDidDisappear:animated];
    if (self.isBeingDismissed || self.presentingViewController == nil) {
        void (^cb)(void) = self.onUserClose;
        self.onUserClose = nil;
        self.onUserConfirm = nil;
        if (cb != nil) {
            cb();
        }
    }
}

@end

static void hg_bf_dismiss_modal_vc(
    HGBrowserFetchModalController *modal,
    BOOL animated,
    void (^completion)(void)
) {
    UIViewController *presenter = modal.presentingViewController;
    if (modal != nil && presenter != nil && !modal.isBeingDismissed) {
        id<UIViewControllerTransitionCoordinator> tc =
            modal.transitionCoordinator ?: presenter.transitionCoordinator;
        if (modal.isBeingPresented && tc != nil) {
            [tc animateAlongsideTransition:nil
                                completion:^(id<UIViewControllerTransitionCoordinatorContext> context) {
                (void)context;
                UIViewController *p = modal.presentingViewController;
                if (p != nil && !modal.isBeingDismissed) {
                    [p dismissViewControllerAnimated:animated completion:completion];
                } else if (completion != nil) {
                    completion();
                }
            }];
        } else {
            [presenter dismissViewControllerAnimated:animated completion:completion];
        }
    } else if (completion != nil) {
        completion();
    }
}

@interface HGBrowserFetchSession : NSObject <WKNavigationDelegate, WKUIDelegate>
@property (nonatomic, copy) NSString *sourceId;
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, copy) NSArray<NSString *> *allowedOrigins;
@property (nonatomic, assign) BOOL allowAnyHttpsNav;
@property (nonatomic, assign) BOOL manualCapture;
@property (nonatomic, strong) NSURL *initialURL;
@property (nonatomic, copy) NSString *barTitle;
@property (nonatomic, copy) NSString *saveLabel;
@property (nonatomic, copy) NSString *reloadLabel;
@property (nonatomic, copy) NSString *cancelLabel;
@property (nonatomic, assign) BOOL darkTheme;
@property (nonatomic, assign) NSInteger lastStatus;
@property (nonatomic, assign) uint64_t loadSeq;
@property (nonatomic, assign) uint64_t generation;
@property (nonatomic, assign) uint64_t presentGen;
@property (nonatomic, assign) BOOL userCancelled;
@property (nonatomic, assign) BOOL userConfirmed;
@property (nonatomic, assign) BOOL autoHiddenOnNav;
@property (nonatomic, copy) NSString *loadError;
@property (nonatomic, assign) BOOL modalShown;
@property (nonatomic, assign) BOOL pendingPresent;
@property (nonatomic, copy) void (^pendingPresentCancel)(void);
@property (nonatomic, weak) HGBrowserFetchModalController *modalVC;
@property (nonatomic, assign) NSUInteger inFlightOps;
@property (nonatomic, assign) BOOL navigationInFlight;
@property (nonatomic, assign) BOOL isHibernated;
@property (nonatomic, assign) uint64_t idleToken;
- (instancetype)initWithSourceId:(NSString *)sourceId;
- (void)navigateToURL:(NSURL *)url
       allowedOrigins:(NSArray<NSString *> *)origins
     allowAnyHttpsNav:(BOOL)allowAnyHttpsNav
              cookies:(NSDictionary *)cookies
                title:(NSString *)title
                  ctx:(void *)ctx
                   cb:(hghubx_ios_bf_cb)cb;
- (void)evalScript:(NSString *)script ctx:(void *)ctx cb:(hghubx_ios_bf_cb)cb;
- (void)showModalWithTitle:(NSString *)title
                      dark:(BOOL)dark
             manualCapture:(BOOL)manualCapture
                 saveLabel:(NSString *)saveLabel
               reloadLabel:(NSString *)reloadLabel
               cancelLabel:(NSString *)cancelLabel
                       ctx:(void *)ctx
                        cb:(hghubx_ios_bf_cb)cb;
- (void)dismissModalReattach:(BOOL)reattach
                    animated:(BOOL)animated
                  completion:(void (^)(void))completion;
- (void)getCookiesForTargetURL:(NSString *)targetUrlStr ctx:(void *)ctx cb:(hghubx_ios_bf_cb)cb;
- (void)hibernateHiddenIfIdleForce:(BOOL)force;
- (void)wipeAndDestroy;
@end

static const NSUInteger kHGBfMaxSessions = 4;
static const NSTimeInterval kHGBfIdleHibernateSec = 5.0;
static const NSTimeInterval kHGBfNavFallbackHibernateSec = 15.0;
static NSMutableDictionary<NSString *, HGBrowserFetchSession *> *gSessions = nil;
static NSMutableArray<NSString *> *gSessionOrder = nil;
static __weak HGBrowserFetchSession *gActiveModalSession = nil;
static id gBgLifecycleObserver = nil;

static void hg_bf_ensure_lifecycle_observer(void) {
    if (gBgLifecycleObserver != nil) return;
    gBgLifecycleObserver = [[NSNotificationCenter defaultCenter]
        addObserverForName:UIApplicationDidEnterBackgroundNotification
                    object:nil
                     queue:[NSOperationQueue mainQueue]
                usingBlock:^(NSNotification *note) {
        (void)note;
        if (gSessions == nil) return;
        for (HGBrowserFetchSession *session in [gSessions allValues]) {
            [session hibernateHiddenIfIdleForce:YES];
        }
    }];
}

static void hg_bf_touch_lru(NSString *sourceId) {
    if (sourceId.length == 0) return;
    if (gSessionOrder == nil) gSessionOrder = [NSMutableArray array];
    [gSessionOrder removeObject:sourceId];
    [gSessionOrder addObject:sourceId];
}

static void hg_bf_evict_overflow_if_needed(void) {
    if (gSessions == nil || gSessionOrder == nil) return;
    while (gSessions.count >= kHGBfMaxSessions) {
        NSString *victimId = nil;
        NSString *fallbackId = nil;
        for (NSString *sid in gSessionOrder) {
            HGBrowserFetchSession *s = gSessions[sid];
            if (s == nil) {
                victimId = sid;
                break;
            }
            if (s == gActiveModalSession || s.modalShown || s.pendingPresent) {
                continue;
            }
            if (fallbackId == nil) {
                fallbackId = sid;
            }
            if (s.inFlightOps == 0 && !s.navigationInFlight) {
                victimId = sid;
                break;
            }
        }
        NSString *targetId = victimId ?: fallbackId;
        if (targetId == nil) break;
        [gSessionOrder removeObject:targetId];
        HGBrowserFetchSession *victim = gSessions[targetId];
        [gSessions removeObjectForKey:targetId];
        if (victim != nil) {
            [victim wipeAndDestroy];
        }
    }
}

@implementation HGBrowserFetchSession

- (instancetype)initWithSourceId:(NSString *)sourceId {
    self = [super init];
    if (self) {
        _sourceId = [sourceId copy];
        WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
        cfg.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
        cfg.allowsInlineMediaPlayback = YES;
        _webView = [[WKWebView alloc] initWithFrame:CGRectZero configuration:cfg];
        _webView.navigationDelegate = self;
        _webView.UIDelegate = self;
        _webView.opaque = YES;
        _webView.backgroundColor = [UIColor colorWithRed:(25.0 / 255.0)
                                                   green:(25.0 / 255.0)
                                                    blue:(25.0 / 255.0)
                                                   alpha:1.0];
        [self attachHiddenWithFrame:CGRectZero hidden:YES];
    }
    return self;
}

- (void)attachHiddenWithFrame:(CGRect)frame hidden:(BOOL)hidden {
    UIWindow *win = hg_bf_key_window();
    if (self.webView == nil) return;
    if (win != nil && self.webView.superview != win) {
        [self.webView removeFromSuperview];
        self.webView.translatesAutoresizingMaskIntoConstraints = YES;
        [win insertSubview:self.webView atIndex:0];
    } else {
        self.webView.translatesAutoresizingMaskIntoConstraints = YES;
    }
    self.webView.frame = frame;
    self.webView.hidden = hidden;
    self.webView.alpha = hidden ? 0.0 : 0.01;
    self.webView.userInteractionEnabled = NO;
    self.isHibernated = hidden;
}

- (void)ensureAttachedHiddenActiveForNavigation:(BOOL)forNavigation {
    self.idleToken += 1;
    if (self.modalShown || self.modalVC != nil) {
        return;
    }
    CGRect targetFrame = forNavigation
        ? CGRectMake(0, 0, 390, 720)
        : (self.isHibernated ? CGRectMake(0, 0, 1, 1) : self.webView.frame);
    if (CGRectIsEmpty(targetFrame)) {
        targetFrame = forNavigation ? CGRectMake(0, 0, 390, 720) : CGRectMake(0, 0, 1, 1);
    }
    [self attachHiddenWithFrame:targetFrame hidden:NO];
}

- (void)hibernateHiddenIfIdleForce:(BOOL)force {
    if (self.modalShown || self.modalVC != nil || self.pendingPresent || self.webView == nil) {
        return;
    }
    if (!force && (self.inFlightOps > 0 || self.navigationInFlight)) {
        return;
    }
    self.idleToken += 1;
    [self attachHiddenWithFrame:CGRectZero hidden:YES];
}

- (void)scheduleIdleHibernateAfter:(NSTimeInterval)delay {
    if (self.modalShown || self.modalVC != nil || self.pendingPresent || self.webView == nil) {
        return;
    }
    self.idleToken += 1;
    uint64_t tok = self.idleToken;
    __weak typeof(self) weakSelf = self;
    dispatch_after(
        dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delay * (double)NSEC_PER_SEC)),
        dispatch_get_main_queue(),
        ^{
            __strong typeof(weakSelf) strongSelf = weakSelf;
            if (strongSelf == nil || strongSelf.idleToken != tok) return;
            [strongSelf hibernateHiddenIfIdleForce:NO];
        }
    );
}

- (void)dismissModalReattach:(BOOL)reattach
                    animated:(BOOL)animated
                  completion:(void (^)(void))completion {
    self.presentGen += 1;
    BOOL wasPending = self.pendingPresent;
    self.pendingPresent = NO;
    void (^cancelPending)(void) = self.pendingPresentCancel;
    self.pendingPresentCancel = nil;
    if (cancelPending) {
        cancelPending();
    }

    HGBrowserFetchModalController *modal = self.modalVC;
    BOOL wasShown = self.modalShown;
    self.modalShown = NO;
    self.modalVC = nil;
    if (gActiveModalSession == self) {
        gActiveModalSession = nil;
    }

    if (!wasShown && !wasPending && modal == nil) {
        if (completion != nil) {
            completion();
        }
        return;
    }

    if (modal != nil) {
        modal.onUserClose = nil;
        modal.onUserConfirm = nil;
        modal.onUserReload = nil;
        modal.hostedWebView = nil;
    }
    if (reattach) {
        [self attachHiddenWithFrame:CGRectMake(0, 0, 390, 720) hidden:NO];
        [self scheduleIdleHibernateAfter:kHGBfIdleHibernateSec];
    }
    hg_bf_dismiss_modal_vc(modal, animated, completion);
}

- (void)handleUserCloseForModal:(HGBrowserFetchModalController *)modal {
    self.userCancelled = YES;
    self.presentGen += 1;
    self.pendingPresent = NO;
    void (^cancelPending)(void) = self.pendingPresentCancel;
    self.pendingPresentCancel = nil;
    if (cancelPending) {
        cancelPending();
    }

    if (modal == nil || self.modalVC == modal) {
        self.modalShown = NO;
        self.modalVC = nil;
    }
    if (gActiveModalSession == self) {
        gActiveModalSession = nil;
    }
    if (modal != nil) {
        modal.onUserClose = nil;
        modal.onUserConfirm = nil;
        modal.onUserReload = nil;
        modal.hostedWebView = nil;
    }
    [self attachHiddenWithFrame:CGRectZero hidden:YES];
    hg_bf_dismiss_modal_vc(modal, YES, nil);
}

- (void)handleUserConfirmForModal:(HGBrowserFetchModalController *)modal {
    self.userConfirmed = YES;
    self.presentGen += 1;
    self.pendingPresent = NO;
    void (^cancelPending)(void) = self.pendingPresentCancel;
    self.pendingPresentCancel = nil;
    if (cancelPending) {
        cancelPending();
    }

    if (modal == nil || self.modalVC == modal) {
        self.modalShown = NO;
        self.modalVC = nil;
    }
    if (gActiveModalSession == self) {
        gActiveModalSession = nil;
    }
    if (modal != nil) {
        modal.onUserClose = nil;
        modal.onUserConfirm = nil;
        modal.onUserReload = nil;
        modal.hostedWebView = nil;
    }
    // Keep WebView alive (hidden) so Rust's immediate multi-origin get_cookies succeeds cleanly.
    [self attachHiddenWithFrame:CGRectMake(0, 0, 1, 1) hidden:NO];
    [self scheduleIdleHibernateAfter:kHGBfIdleHibernateSec];
    hg_bf_dismiss_modal_vc(modal, YES, nil);
}

- (void)handleUserReload {
    if (self.webView == nil) return;
    if (self.webView.URL != nil && ![self.webView.URL.absoluteString isEqualToString:@"about:blank"]) {
        [self.webView reload];
    } else if (self.initialURL != nil) {
        [self.webView loadRequest:[NSURLRequest requestWithURL:self.initialURL]];
    }
}

- (void)attemptPresentWithGeneration:(uint64_t)gen
                             attempt:(int)attempt
                              finish:(void (^)(NSDictionary *))finish {
    if (self.presentGen != gen || self.webView == nil) {
        finish(@{ @"ok": @NO, @"error": @"error.sourceBrowserFetchCancelled" });
        return;
    }

    UIViewController *vc = hg_bf_top_presenter();
    if (vc == nil) {
        self.pendingPresent = NO;
        self.pendingPresentCancel = nil;
        if (gActiveModalSession == self) {
            gActiveModalSession = nil;
        }
        finish(@{ @"ok": @NO, @"error": @"error.sourceBrowserFetchUnavailable" });
        return;
    }

    UIViewController *dismissingChild = vc.presentedViewController;
    BOOL busyDismissing =
        (dismissingChild != nil && dismissingChild.isBeingDismissed) || vc.isBeingDismissed;
    BOOL busyPresenting =
        vc.isBeingPresented || (dismissingChild != nil && dismissingChild.isBeingPresented);
    if (busyDismissing || busyPresenting) {
        if (attempt >= 12) {
            self.pendingPresent = NO;
            self.pendingPresentCancel = nil;
            if (gActiveModalSession == self) {
                gActiveModalSession = nil;
            }
            finish(@{ @"ok": @NO, @"error": @"error.sourceBrowserFetchUnavailable" });
            return;
        }
        id<UIViewControllerTransitionCoordinator> tc =
            dismissingChild.transitionCoordinator ?: vc.transitionCoordinator;
        __weak typeof(self) weakSelf = self;
        if (tc != nil) {
            [tc animateAlongsideTransition:nil
                                completion:^(id<UIViewControllerTransitionCoordinatorContext> context) {
                (void)context;
                dispatch_async(dispatch_get_main_queue(), ^{
                    __strong typeof(weakSelf) strongSelf = weakSelf;
                    if (strongSelf == nil) {
                        finish(@{ @"ok": @NO, @"error": @"error.sourceBrowserFetchCancelled" });
                        return;
                    }
                    [strongSelf attemptPresentWithGeneration:gen attempt:attempt + 1 finish:finish];
                });
            }];
        } else {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(50 * NSEC_PER_MSEC)),
                           dispatch_get_main_queue(), ^{
                __strong typeof(weakSelf) strongSelf = weakSelf;
                if (strongSelf == nil) {
                    finish(@{ @"ok": @NO, @"error": @"error.sourceBrowserFetchCancelled" });
                    return;
                }
                [strongSelf attemptPresentWithGeneration:gen attempt:attempt + 1 finish:finish];
            });
        }
        return;
    }

    self.pendingPresent = NO;
    self.pendingPresentCancel = nil;
    self.modalShown = YES;
    gActiveModalSession = self;

    HGBrowserFetchModalController *modal = [[HGBrowserFetchModalController alloc] init];
    modal.barTitle = self.barTitle;
    modal.hostText = hg_bf_safe_host(self.webView.URL ?: self.initialURL);
    modal.darkTheme = self.darkTheme;
    modal.manualCapture = self.manualCapture;
    modal.saveLabel = self.saveLabel;
    modal.reloadLabel = self.reloadLabel;
    modal.cancelLabel = self.cancelLabel;
    modal.hostedWebView = self.webView;
    modal.modalPresentationStyle = UIModalPresentationOverFullScreen;
    modal.modalTransitionStyle = UIModalTransitionStyleCrossDissolve;

    __weak typeof(self) weakSelf = self;
    __weak typeof(modal) weakModal = modal;
    modal.onUserClose = ^{
        __strong typeof(weakSelf) strongSelf = weakSelf;
        __strong typeof(weakModal) strongModal = weakModal;
        if (strongSelf != nil) {
            [strongSelf handleUserCloseForModal:strongModal];
        }
    };
    modal.onUserConfirm = ^{
        __strong typeof(weakSelf) strongSelf = weakSelf;
        __strong typeof(weakModal) strongModal = weakModal;
        if (strongSelf != nil) {
            [strongSelf handleUserConfirmForModal:strongModal];
        }
    };
    modal.onUserReload = ^{
        __strong typeof(weakSelf) strongSelf = weakSelf;
        if (strongSelf != nil) {
            [strongSelf handleUserReload];
        }
    };
    self.modalVC = modal;
    [vc presentViewController:modal animated:YES completion:nil];
    if (modal.presentingViewController == nil) {
        modal.onUserClose = nil;
        modal.onUserConfirm = nil;
        modal.onUserReload = nil;
        modal.hostedWebView = nil;
        self.modalShown = NO;
        self.modalVC = nil;
        if (gActiveModalSession == self) {
            gActiveModalSession = nil;
        }
        [self attachHiddenWithFrame:CGRectZero hidden:YES];
        finish(@{ @"ok": @NO, @"error": @"error.sourceBrowserFetchUnavailable" });
        return;
    }
    finish(@{ @"ok": @YES });
}

- (void)showModalWithTitle:(NSString *)title
                      dark:(BOOL)dark
             manualCapture:(BOOL)manualCapture
                 saveLabel:(NSString *)saveLabel
               reloadLabel:(NSString *)reloadLabel
               cancelLabel:(NSString *)cancelLabel
                       ctx:(void *)ctx
                        cb:(hghubx_ios_bf_cb)cb {
    __block BOOL cbFired = NO;
    void (^finish)(NSDictionary *) = ^(NSDictionary *dict) {
        if (cbFired) return;
        cbFired = YES;
        hg_bf_invoke_json_cb(cb, ctx, dict);
    };

    if (self.webView == nil) {
        finish(@{ @"ok": @NO, @"error": @"error.sourceBrowserFetchUnavailable" });
        return;
    }

    self.idleToken += 1;
    self.isHibernated = NO;
    self.webView.hidden = NO;

    if (title.length > 0) {
        self.barTitle = title;
    }
    self.darkTheme = dark;
    self.manualCapture = manualCapture;
    self.saveLabel = saveLabel ?: @"";
    self.reloadLabel = reloadLabel ?: @"";
    self.cancelLabel = cancelLabel ?: @"";

    if (self.modalShown && self.modalVC != nil && !self.modalVC.isBeingDismissed) {
        [self.modalVC updateBarTitle:self.barTitle];
        [self.modalVC updateHostText:hg_bf_safe_host(self.webView.URL ?: self.initialURL)];
        [self.modalVC configureManualCapture:manualCapture
                                   saveLabel:self.saveLabel
                                 reloadLabel:self.reloadLabel
                                 cancelLabel:self.cancelLabel];
        [self.modalVC applyThemeDark:dark];
        finish(@{ @"ok": @YES });
        return;
    }

    void (^prevCancel)(void) = self.pendingPresentCancel;
    self.pendingPresentCancel = nil;
    if (prevCancel) {
        prevCancel();
    }

    self.userCancelled = NO;
    self.userConfirmed = NO;
    self.autoHiddenOnNav = NO;
    self.presentGen += 1;
    uint64_t myGen = self.presentGen;
    self.pendingPresent = YES;
    self.pendingPresentCancel = ^{
        finish(@{ @"ok": @NO, @"error": @"error.sourceBrowserFetchCancelled" });
    };

    HGBrowserFetchSession *other = gActiveModalSession;
    gActiveModalSession = self;
    if (other != nil && other != self &&
        (other.modalShown || other.modalVC != nil || other.pendingPresent)) {
        other.userCancelled = YES;
        __weak typeof(self) weakSelf = self;
        [other dismissModalReattach:YES
                           animated:NO
                         completion:^{
            dispatch_async(dispatch_get_main_queue(), ^{
                __strong typeof(weakSelf) strongSelf = weakSelf;
                if (strongSelf == nil) {
                    finish(@{ @"ok": @NO, @"error": @"error.sourceBrowserFetchCancelled" });
                    return;
                }
                [strongSelf attemptPresentWithGeneration:myGen attempt:0 finish:finish];
            });
        }];
        return;
    }

    [self attemptPresentWithGeneration:myGen attempt:0 finish:finish];
}

- (void)navigateToURL:(NSURL *)url
       allowedOrigins:(NSArray<NSString *> *)origins
     allowAnyHttpsNav:(BOOL)allowAnyHttpsNav
              cookies:(NSDictionary *)cookies
                title:(NSString *)title
                  ctx:(void *)ctx
                   cb:(hghubx_ios_bf_cb)cb {
    self.generation += 1;
    uint64_t gen = self.generation;
    self.idleToken += 1;
    self.navigationInFlight = YES;
    self.userCancelled = NO;
    self.userConfirmed = NO;
    self.autoHiddenOnNav = NO;
    self.lastStatus = 0;
    self.loadError = nil;
    self.allowedOrigins = origins;
    self.allowAnyHttpsNav = allowAnyHttpsNav;
    self.initialURL = url;
    self.barTitle = title ?: @"";
    if (self.modalVC != nil) {
        [self.modalVC updateBarTitle:self.barTitle];
        [self.modalVC updateHostText:hg_bf_safe_host(url)];
    }

    __weak typeof(self) weakSelf = self;
    void (^beginLoad)(void) = ^{
        __strong typeof(weakSelf) strongSelf = weakSelf;
        if (strongSelf == nil || strongSelf.webView == nil || strongSelf.generation != gen) {
            if (strongSelf != nil && strongSelf.generation == gen) {
                strongSelf.navigationInFlight = NO;
                [strongSelf scheduleIdleHibernateAfter:kHGBfIdleHibernateSec];
            }
            hg_bf_invoke_json_cb(cb, ctx, @{
                @"nativeUrl": @"",
                @"status": @0,
                @"loadSeq": @(strongSelf != nil ? strongSelf.loadSeq : 0),
                @"loadError": @"error.sourceBrowserFetchCancelled",
            });
            return;
        }
        [strongSelf ensureAttachedHiddenActiveForNavigation:YES];
        [strongSelf.webView loadRequest:[NSURLRequest requestWithURL:url]];
        uint64_t navGen = gen;
        dispatch_after(
            dispatch_time(DISPATCH_TIME_NOW, (int64_t)(kHGBfNavFallbackHibernateSec * (double)NSEC_PER_SEC)),
            dispatch_get_main_queue(),
            ^{
                __strong typeof(weakSelf) later = weakSelf;
                if (later == nil || later.generation != navGen || !later.navigationInFlight) return;
                later.navigationInFlight = NO;
                [later hibernateHiddenIfIdleForce:NO];
            }
        );
        NSInteger clampedStatus =
            (strongSelf.lastStatus >= 0 && strongSelf.lastStatus <= 65535) ? strongSelf.lastStatus : 0;
        NSMutableDictionary *res = [NSMutableDictionary dictionaryWithDictionary:@{
            @"nativeUrl": strongSelf.webView.URL.absoluteString ?: @"",
            @"status": @(clampedStatus),
            @"loadSeq": @(strongSelf.loadSeq),
        }];
        if (strongSelf.loadError != nil) {
            res[@"loadError"] = strongSelf.loadError;
        }
        hg_bf_invoke_json_cb(cb, ctx, res);
    };

    NSString *cookieHost = [[url.host ?: @"" lowercaseString]
        stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
    WKHTTPCookieStore *store = self.webView.configuration.websiteDataStore.httpCookieStore;
    if (cookies.count > 0 && cookieHost.length > 0 && store != nil) {
        BOOL isHttps = [[url.scheme ?: @"" lowercaseString] isEqualToString:@"https"];
        NSMutableArray<NSHTTPCookie *> *toSet = [NSMutableArray arrayWithCapacity:cookies.count];
        for (id rawKey in cookies) {
            id rawVal = cookies[rawKey];
            if (![rawKey isKindOfClass:[NSString class]] || ![rawVal isKindOfClass:[NSString class]]) {
                continue;
            }
            NSString *k = (NSString *)rawKey;
            NSString *v = (NSString *)rawVal;
            if (k.length == 0) continue;
            NSHTTPCookie *cookie = [NSHTTPCookie cookieWithProperties:@{
                NSHTTPCookieDomain: cookieHost,
                NSHTTPCookiePath: @"/",
                NSHTTPCookieName: k,
                NSHTTPCookieValue: v,
                NSHTTPCookieSecure: isHttps ? @"TRUE" : @"FALSE",
            }];
            if (cookie != nil) {
                [toSet addObject:cookie];
            }
        }
        if (toSet.count > 0) {
            dispatch_group_t grp = dispatch_group_create();
            for (NSHTTPCookie *cookie in toSet) {
                dispatch_group_enter(grp);
                [store setCookie:cookie completionHandler:^{
                    dispatch_group_leave(grp);
                }];
            }
            dispatch_group_notify(grp, dispatch_get_main_queue(), beginLoad);
            return;
        }
    }

    beginLoad();
}

- (void)evalScript:(NSString *)script ctx:(void *)ctx cb:(hghubx_ios_bf_cb)cb {
    if (self.webView == nil) {
        NSInteger clampedStatus =
            (self.lastStatus >= 0 && self.lastStatus <= 65535) ? self.lastStatus : 0;
        hg_bf_invoke_json_cb(cb, ctx, @{
            @"nativeUrl": @"",
            @"status": @(clampedStatus),
            @"value": [NSNull null],
            @"loadSeq": @(self.loadSeq),
            @"userCancelled": @(self.userCancelled),
            @"userConfirmed": @(self.userConfirmed),
            @"loadError": self.loadError ?: @"error.sourceBrowserFetchUnavailable",
        });
        return;
    }

    if (self.userCancelled || self.userConfirmed) {
        NSInteger clampedStatus =
            (self.lastStatus >= 0 && self.lastStatus <= 65535) ? self.lastStatus : 0;
        hg_bf_invoke_json_cb(cb, ctx, @{
            @"nativeUrl": self.webView.URL.absoluteString ?: @"",
            @"status": @(clampedStatus),
            @"value": [NSNull null],
            @"loadSeq": @(self.loadSeq),
            @"userCancelled": @(self.userCancelled),
            @"userConfirmed": @(self.userConfirmed),
            @"hiddenOnNav": @(self.autoHiddenOnNav),
        });
        return;
    }

    [self ensureAttachedHiddenActiveForNavigation:NO];
    self.inFlightOps += 1;
    __weak typeof(self) weakSelf = self;
    [self.webView evaluateJavaScript:script completionHandler:^(id result, NSError *error) {
        __strong typeof(weakSelf) strongSelf = weakSelf;
        if (strongSelf == nil) {
            hg_bf_invoke_json_cb(cb, ctx, @{
                @"nativeUrl": @"",
                @"status": @0,
                @"value": [NSNull null],
                @"loadSeq": @0,
                @"userCancelled": @NO,
                @"userConfirmed": @NO,
                @"loadError": @"error.sourceBrowserFetchCancelled",
            });
            return;
        }
        if (strongSelf.inFlightOps > 0) {
            strongSelf.inFlightOps -= 1;
        }
        [strongSelf scheduleIdleHibernateAfter:kHGBfIdleHibernateSec];
        id val = (error == nil && [result isKindOfClass:[NSString class]]) ? result : [NSNull null];
        NSInteger clampedStatus =
            (strongSelf.lastStatus >= 0 && strongSelf.lastStatus <= 65535) ? strongSelf.lastStatus : 0;
        NSMutableDictionary *dict = [NSMutableDictionary dictionaryWithDictionary:@{
            @"nativeUrl": strongSelf.webView.URL.absoluteString ?: @"",
            @"status": @(clampedStatus),
            @"value": val,
            @"loadSeq": @(strongSelf.loadSeq),
            @"userCancelled": @(strongSelf.userCancelled),
            @"userConfirmed": @(strongSelf.userConfirmed),
            @"hiddenOnNav": @(strongSelf.autoHiddenOnNav),
        }];
        if (strongSelf.loadError != nil) {
            dict[@"loadError"] = strongSelf.loadError;
        }
        hg_bf_invoke_json_cb(cb, ctx, dict);
    }];
}

- (void)getCookiesForTargetURL:(NSString *)targetUrlStr ctx:(void *)ctx cb:(hghubx_ios_bf_cb)cb {
    NSURL *parsedTarget = targetUrlStr.length > 0 ? [NSURL URLWithString:targetUrlStr] : nil;
    if (parsedTarget == nil || parsedTarget.host.length == 0 || self.webView == nil) {
        hg_bf_invoke_json_cb(cb, ctx, @{});
        return;
    }

    NSString *scheme = [parsedTarget.scheme ?: @"" lowercaseString];
    BOOL isHttps = [scheme isEqualToString:@"https"];
    NSString *finalHost = [[parsedTarget.host lowercaseString]
        stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
    if (finalHost.length == 0) {
        hg_bf_invoke_json_cb(cb, ctx, @{});
        return;
    }

    NSURLComponents *comps = [NSURLComponents componentsWithURL:parsedTarget resolvingAgainstBaseURL:YES];
    NSString *reqPath = comps.percentEncodedPath;
    if (reqPath.length == 0) {
        reqPath = parsedTarget.path.length > 0 ? parsedTarget.path : @"/";
    }

    WKHTTPCookieStore *cookieStore = self.webView.configuration.websiteDataStore.httpCookieStore;
    if (cookieStore == nil) {
        hg_bf_invoke_json_cb(cb, ctx, @{});
        return;
    }

    [cookieStore getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
        NSMutableDictionary<NSString *, NSString *> *outCookies = [NSMutableDictionary dictionary];
        NSMutableDictionary<NSString *, NSNumber *> *bestRank = [NSMutableDictionary dictionary];

        for (NSHTTPCookie *c in cookies) {
            if (c.name.length == 0 || c.value.length == 0) continue;
            if (c.expiresDate != nil && [c.expiresDate timeIntervalSinceNow] <= 0) continue;
            if (c.isSecure && !isHttps) continue;

            NSString *rawDomain = [c.domain ?: @"" lowercaseString];
            if (rawDomain.length == 0) continue;
            BOOL isDomainCookie = [rawDomain hasPrefix:@"."];
            NSString *bareDomain = [rawDomain
                stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
            if (bareDomain.length == 0) continue;

            BOOL domainMatches = NO;
            if (isDomainCookie) {
                domainMatches = [finalHost isEqualToString:bareDomain] ||
                    [finalHost hasSuffix:[@"." stringByAppendingString:bareDomain]];
            } else {
                domainMatches = [finalHost isEqualToString:bareDomain];
            }
            if (!domainMatches) continue;
            if (!hg_bf_cookie_path_matches(reqPath, c.path)) continue;

            NSUInteger pathLen = c.path.length > 0 ? c.path.length : 1;
            uint64_t rank = ((uint64_t)pathLen << 20) |
                ((uint64_t)(isDomainCookie ? 0 : 1) << 19) |
                ((uint64_t)(bareDomain.length & 0x7FFFF));
            NSNumber *prev = bestRank[c.name];
            if (prev == nil || rank > [prev unsignedLongLongValue]) {
                bestRank[c.name] = @(rank);
                outCookies[c.name] = c.value;
            }
        }

        hg_bf_invoke_json_cb(cb, ctx, outCookies);
    }];
}

- (void)wipeAndDestroy {
    self.generation += 1;
    self.idleToken += 1;
    self.inFlightOps = 0;
    self.navigationInFlight = NO;
    self.isHibernated = YES;
    [self dismissModalReattach:NO animated:NO completion:nil];
    WKWebView *wv = self.webView;
    self.webView = nil;
    if (wv != nil) {
        [wv stopLoading];
        wv.navigationDelegate = nil;
        wv.UIDelegate = nil;
        NSURL *blank = [NSURL URLWithString:@"about:blank"];
        if (blank != nil) {
            [wv loadRequest:[NSURLRequest requestWithURL:blank]];
        }
        [wv removeFromSuperview];
        NSSet<NSString *> *types = [WKWebsiteDataStore allWebsiteDataTypes];
        [wv.configuration.websiteDataStore removeDataOfTypes:types
                                               modifiedSince:[NSDate distantPast]
                                           completionHandler:^{}];
    }
}

#pragma mark - WKNavigationDelegate

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    (void)webView;
    BOOL isMain = (navigationAction.targetFrame == nil) || navigationAction.targetFrame.isMainFrame;
    if (hg_bf_url_allowed(navigationAction.request.URL, self.allowedOrigins, isMain, self.allowAnyHttpsNav)) {
        decisionHandler(WKNavigationActionPolicyAllow);
    } else {
        decisionHandler(WKNavigationActionPolicyCancel);
    }
}

- (void)webView:(WKWebView *)webView
didStartProvisionalNavigation:(WKNavigation *)navigation {
    (void)navigation;
    self.lastStatus = 0;
    self.loadError = nil;
    NSString *urlStr = webView.URL.absoluteString ?: @"";
    if (self.modalVC != nil && ![urlStr isEqualToString:@"about:blank"]) {
        [self.modalVC updateHostText:hg_bf_safe_host(webView.URL)];
    }
    if (self.modalShown && !self.manualCapture && ![urlStr isEqualToString:@"about:blank"]) {
        self.autoHiddenOnNav = YES;
        [self.modalVC showTransitionVeil];
        [self dismissModalReattach:YES animated:YES completion:nil];
    }
}

- (void)webView:(WKWebView *)webView didCommitNavigation:(WKNavigation *)navigation {
    (void)navigation;
    if (self.modalVC != nil) {
        [self.modalVC updateHostText:hg_bf_safe_host(webView.URL)];
    }
}

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationResponse:(WKNavigationResponse *)navigationResponse
decisionHandler:(void (^)(WKNavigationResponsePolicy))decisionHandler {
    (void)webView;
    if (navigationResponse.isForMainFrame &&
        [navigationResponse.response isKindOfClass:[NSHTTPURLResponse class]]) {
        self.lastStatus = ((NSHTTPURLResponse *)navigationResponse.response).statusCode;
    }
    decisionHandler(WKNavigationResponsePolicyAllow);
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    (void)navigation;
    self.navigationInFlight = NO;
    self.loadSeq += 1;
    if (self.modalVC != nil) {
        [self.modalVC updateHostText:hg_bf_safe_host(webView.URL)];
    }
    [self scheduleIdleHibernateAfter:kHGBfIdleHibernateSec];
}

- (void)webView:(WKWebView *)webView
didFailProvisionalNavigation:(WKNavigation *)navigation
      withError:(NSError *)error {
    (void)webView;
    (void)navigation;
    if ([error.domain isEqualToString:NSURLErrorDomain] && error.code == NSURLErrorCancelled) {
        return;
    }
    self.navigationInFlight = NO;
    self.loadError = @"error.sourceBrowserFetchFailed";
    self.loadSeq += 1;
    [self scheduleIdleHibernateAfter:kHGBfIdleHibernateSec];
}

- (void)webView:(WKWebView *)webView
didFailNavigation:(WKNavigation *)navigation
      withError:(NSError *)error {
    (void)webView;
    (void)navigation;
    if ([error.domain isEqualToString:NSURLErrorDomain] && error.code == NSURLErrorCancelled) {
        return;
    }
    self.navigationInFlight = NO;
    self.loadError = @"error.sourceBrowserFetchFailed";
    self.loadSeq += 1;
    [self scheduleIdleHibernateAfter:kHGBfIdleHibernateSec];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    (void)webView;
    self.navigationInFlight = NO;
    self.loadError = @"error.sourceBrowserFetchFailed";
    self.loadSeq += 1;
    [self scheduleIdleHibernateAfter:kHGBfIdleHibernateSec];
}

#pragma mark - WKUIDelegate

- (WKWebView *)webView:(WKWebView *)webView
createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
   forNavigationAction:(WKNavigationAction *)navigationAction
        windowFeatures:(WKWindowFeatures *)windowFeatures {
    (void)webView;
    (void)configuration;
    (void)navigationAction;
    (void)windowFeatures;
    return nil;
}

- (void)webView:(WKWebView *)webView
runJavaScriptAlertPanelWithMessage:(NSString *)message
                  initiatedByFrame:(WKFrameInfo *)frame
                 completionHandler:(void (^)(void))completionHandler {
    (void)webView;
    (void)message;
    (void)frame;
    completionHandler();
}

- (void)webView:(WKWebView *)webView
runJavaScriptConfirmPanelWithMessage:(NSString *)message
                    initiatedByFrame:(WKFrameInfo *)frame
                   completionHandler:(void (^)(BOOL result))completionHandler {
    (void)webView;
    (void)message;
    (void)frame;
    completionHandler(NO);
}

- (void)webView:(WKWebView *)webView
runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt
                          defaultText:(NSString *)defaultText
                     initiatedByFrame:(WKFrameInfo *)frame
                    completionHandler:(void (^)(NSString *result))completionHandler {
    (void)webView;
    (void)prompt;
    (void)defaultText;
    (void)frame;
    completionHandler(nil);
}

@end

#pragma mark - C FFI Primitives

int hghubx_ios_bf_navigate(const char *payload_json, void *ctx, hghubx_ios_bf_cb cb) {
    if (payload_json == NULL || cb == NULL) return 0;
    NSString *str = [NSString stringWithUTF8String:payload_json];
    if (str == nil) return 0;
    NSData *data = [str dataUsingEncoding:NSUTF8StringEncoding];
    if (data == nil) return 0;
    NSDictionary *cfg = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![cfg isKindOfClass:[NSDictionary class]]) return 0;

    NSString *sourceId = [cfg[@"sourceId"] isKindOfClass:[NSString class]] ? cfg[@"sourceId"] : @"";
    if (sourceId.length == 0) return 0;
    NSString *urlStr = [cfg[@"url"] isKindOfClass:[NSString class]] ? cfg[@"url"] : @"";
    NSURL *url = urlStr.length > 0 ? [NSURL URLWithString:urlStr] : nil;
    NSArray *rawOrigins = [cfg[@"allowedOrigins"] isKindOfClass:[NSArray class]] ? cfg[@"allowedOrigins"] : @[];
    NSMutableArray<NSString *> *origins = [NSMutableArray arrayWithCapacity:rawOrigins.count];
    for (id item in rawOrigins) {
        if ([item isKindOfClass:[NSString class]]) {
            [origins addObject:(NSString *)item];
        }
    }
    BOOL allowAnyHttpsNav = [cfg[@"allowAnyHttpsNav"] isKindOfClass:[NSNumber class]]
        ? [cfg[@"allowAnyHttpsNav"] boolValue]
        : NO;
    if (url == nil || !hg_bf_url_allowed(url, origins, YES, allowAnyHttpsNav)) return 0;

    NSString *title = [cfg[@"title"] isKindOfClass:[NSString class]] ? cfg[@"title"] : @"";
    NSDictionary *reqCookies = [cfg[@"cookies"] isKindOfClass:[NSDictionary class]] ? cfg[@"cookies"] : @{};

    dispatch_async(dispatch_get_main_queue(), ^{
        hg_bf_ensure_lifecycle_observer();
        if (gSessions == nil) gSessions = [NSMutableDictionary dictionary];
        if (gSessionOrder == nil) gSessionOrder = [NSMutableArray array];
        HGBrowserFetchSession *session = gSessions[sourceId];
        if (session == nil) {
            hg_bf_evict_overflow_if_needed();
            session = [[HGBrowserFetchSession alloc] initWithSourceId:sourceId];
            gSessions[sourceId] = session;
        }
        hg_bf_touch_lru(sourceId);
        [session navigateToURL:url
                allowedOrigins:origins
              allowAnyHttpsNav:allowAnyHttpsNav
                       cookies:reqCookies
                         title:title
                           ctx:ctx
                            cb:cb];
    });
    return 1;
}

int hghubx_ios_bf_eval(const char *source_id, const char *script_utf8, void *ctx, hghubx_ios_bf_cb cb) {
    if (source_id == NULL || script_utf8 == NULL || cb == NULL) return 0;
    NSString *sid = [NSString stringWithUTF8String:source_id];
    NSString *script = [NSString stringWithUTF8String:script_utf8];
    if (sid.length == 0 || script.length == 0) return 0;

    dispatch_async(dispatch_get_main_queue(), ^{
        HGBrowserFetchSession *session = gSessions[sid];
        if (session == nil || session.webView == nil) {
            hg_bf_invoke_json_cb(cb, ctx, @{
                @"nativeUrl": @"",
                @"status": @0,
                @"value": [NSNull null],
                @"loadSeq": @0,
                @"userCancelled": @NO,
                @"userConfirmed": @NO,
                @"loadError": @"error.sourceBrowserFetchUnavailable",
            });
            return;
        }
        hg_bf_touch_lru(sid);
        [session evalScript:script ctx:ctx cb:cb];
    });
    return 1;
}

int hghubx_ios_bf_set_visible(
    const char *payload_json,
    void *ctx,
    hghubx_ios_bf_cb cb
) {
    if (payload_json == NULL || cb == NULL) return 0;
    NSString *str = [NSString stringWithUTF8String:payload_json];
    if (str == nil) return 0;
    NSData *data = [str dataUsingEncoding:NSUTF8StringEncoding];
    if (data == nil) return 0;
    NSDictionary *cfg = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![cfg isKindOfClass:[NSDictionary class]]) return 0;

    NSString *sid = [cfg[@"sourceId"] isKindOfClass:[NSString class]] ? cfg[@"sourceId"] : @"";
    if (sid.length == 0) return 0;
    BOOL visible = [cfg[@"visible"] isKindOfClass:[NSNumber class]] ? [cfg[@"visible"] boolValue] : NO;
    NSString *title = [cfg[@"title"] isKindOfClass:[NSString class]] ? cfg[@"title"] : @"";
    BOOL dark = [cfg[@"dark"] isKindOfClass:[NSNumber class]] ? [cfg[@"dark"] boolValue] : YES;
    BOOL manualCapture = [cfg[@"manualCapture"] isKindOfClass:[NSNumber class]]
        ? [cfg[@"manualCapture"] boolValue]
        : NO;
    NSString *saveLabel = [cfg[@"saveLabel"] isKindOfClass:[NSString class]] ? cfg[@"saveLabel"] : @"";
    NSString *reloadLabel = [cfg[@"reloadLabel"] isKindOfClass:[NSString class]] ? cfg[@"reloadLabel"] : @"";
    NSString *cancelLabel = [cfg[@"cancelLabel"] isKindOfClass:[NSString class]] ? cfg[@"cancelLabel"] : @"";

    dispatch_async(dispatch_get_main_queue(), ^{
        if (!visible) {
            HGBrowserFetchSession *session = gSessions[sid];
            if (session != nil) {
                [session dismissModalReattach:YES animated:YES completion:nil];
            }
            hg_bf_invoke_json_cb(cb, ctx, @{ @"ok": @YES });
            return;
        }
        HGBrowserFetchSession *session = gSessions[sid];
        if (session == nil || session.webView == nil) {
            hg_bf_invoke_json_cb(cb, ctx, @{
                @"ok": @NO,
                @"error": @"error.sourceBrowserFetchUnavailable",
            });
            return;
        }
        hg_bf_touch_lru(sid);
        [session showModalWithTitle:title
                               dark:dark
                      manualCapture:manualCapture
                          saveLabel:saveLabel
                        reloadLabel:reloadLabel
                        cancelLabel:cancelLabel
                                ctx:ctx
                                 cb:cb];
    });
    return 1;
}

int hghubx_ios_bf_get_cookies(
    const char *source_id,
    const char *target_url_utf8,
    void *ctx,
    hghubx_ios_bf_cb cb
) {
    if (source_id == NULL || target_url_utf8 == NULL || cb == NULL) return 0;
    NSString *sid = [NSString stringWithUTF8String:source_id];
    NSString *targetUrlStr = [NSString stringWithUTF8String:target_url_utf8];
    if (sid.length == 0 || targetUrlStr.length == 0) return 0;

    dispatch_async(dispatch_get_main_queue(), ^{
        HGBrowserFetchSession *session = gSessions[sid];
        if (session == nil || session.webView == nil) {
            hg_bf_invoke_json_cb(cb, ctx, @{});
            return;
        }
        hg_bf_touch_lru(sid);
        [session getCookiesForTargetURL:targetUrlStr ctx:ctx cb:cb];
    });
    return 1;
}

void hghubx_ios_bf_clear(const char *source_id) {
    BOOL clearAll = (source_id == NULL);
    NSString *sid = clearAll ? nil : [NSString stringWithUTF8String:source_id];
    if (!clearAll && sid.length == 0) return;

    dispatch_async(dispatch_get_main_queue(), ^{
        if (gSessions == nil) return;
        if (clearAll) {
            NSArray<HGBrowserFetchSession *> *all = [gSessions allValues];
            [gSessions removeAllObjects];
            [gSessionOrder removeAllObjects];
            for (HGBrowserFetchSession *s in all) {
                [s wipeAndDestroy];
            }
        } else {
            HGBrowserFetchSession *s = gSessions[sid];
            if (s != nil) {
                [gSessions removeObjectForKey:sid];
                [gSessionOrder removeObject:sid];
                [s wipeAndDestroy];
            }
        }
    });
}
