#import <UIKit/UIKit.h>
#import <objc/runtime.h>

// tao 0.37's TaoSceneDelegate handles warm-start `scene:openURLContexts:` (and
// AppDelegate handles `application:openURL:options:`), both forwarding URLs to
// Tauri `RunEvent::Opened`, whereas `scene:willConnectToSession:options:`
// ignores `connectionOptions.URLContexts`. Swizzle that single selector after
// TaoSceneDelegate is registered so iOS cold-start "Open in HGhubX" / Files
// launches and `hghubx://` deep links do not drop incoming URLs.

typedef void (*HGSceneWillConnectIMP)(
    __unsafe_unretained id,
    SEL,
    __unsafe_unretained UIScene *,
    __unsafe_unretained UISceneSession *,
    __unsafe_unretained UISceneConnectionOptions *
);

typedef void (*HGPendingFileUrlsCallback)(void);
typedef void (*HGFileUrlVisitor)(const char *url, void *ctx);

static const NSUInteger kMaxDeepLinkLength = 8192;

static HGSceneWillConnectIMP gOrigWillConnect = NULL;
static HGPendingFileUrlsCallback gPendingCallback = NULL;
static NSMutableArray<NSString *> *gPendingFileUrls = nil;
static NSObject *gPendingLock = nil;

static void hg_scene_will_connect(
    __unsafe_unretained id self,
    SEL _cmd,
    __unsafe_unretained UIScene *scene,
    __unsafe_unretained UISceneSession *session,
    __unsafe_unretained UISceneConnectionOptions *connectionOptions
) {
    BOOL captured = NO;
    if (connectionOptions != nil && connectionOptions.URLContexts.count > 0 && gPendingLock != nil) {
        @synchronized(gPendingLock) {
            for (UIOpenURLContext *ctx in connectionOptions.URLContexts) {
                NSURL *url = ctx.URL;
                if (url == nil) {
                    continue;
                }
                BOOL isFile = url.isFileURL;
                NSString *scheme = url.scheme;
                BOOL isDeepLink =
                    (scheme != nil && [scheme caseInsensitiveCompare:@"hghubx"] == NSOrderedSame);
                if (!isFile && !isDeepLink) {
                    continue;
                }
                NSString *abs = url.absoluteString;
                if (abs.length == 0) {
                    continue;
                }
                if (isDeepLink && abs.length > kMaxDeepLinkLength) {
                    continue;
                }
                [gPendingFileUrls addObject:abs];
                captured = YES;
            }
        }
    }

    if (gOrigWillConnect != NULL) {
        gOrigWillConnect(self, _cmd, scene, session, connectionOptions);
    }

    if (captured && gPendingCallback != NULL) {
        gPendingCallback();
    }
}

void hghubx_install_ios_file_open_hook(HGPendingFileUrlsCallback callback) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        gPendingLock = [[NSObject alloc] init];
        gPendingFileUrls = [[NSMutableArray alloc] init];
        gPendingCallback = callback;

        Class cls = objc_getClass("TaoSceneDelegate");
        if (cls == Nil) {
            return;
        }
        SEL sel = @selector(scene:willConnectToSession:options:);
        Method method = class_getInstanceMethod(cls, sel);
        if (method == NULL) {
            return;
        }
        gOrigWillConnect = (HGSceneWillConnectIMP)method_setImplementation(
            method,
            (IMP)hg_scene_will_connect
        );
    });
}

void hghubx_drain_ios_file_open_urls(HGFileUrlVisitor visitor, void *ctx) {
    if (visitor == NULL || gPendingLock == nil) {
        return;
    }
    NSArray<NSString *> *snapshot = nil;
    @synchronized(gPendingLock) {
        if (gPendingFileUrls.count == 0) {
            return;
        }
        snapshot = [gPendingFileUrls copy];
        [gPendingFileUrls removeAllObjects];
    }
    for (NSString *url in snapshot) {
        const char *utf8 = url.UTF8String;
        if (utf8 != NULL && utf8[0] != '\0') {
            visitor(utf8, ctx);
        }
    }
}
