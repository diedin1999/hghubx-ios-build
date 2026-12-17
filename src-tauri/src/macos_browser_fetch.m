#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <WebKit/WebKit.h>

typedef void (*hghubx_macos_eval_cb)(void *ctx, const char *result_utf8);

void hghubx_macos_eval_js(
    void *wk_webview,
    const char *script_utf8,
    void *ctx,
    hghubx_macos_eval_cb cb
) {
    if (cb == NULL) {
        return;
    }
    if (wk_webview == NULL || script_utf8 == NULL) {
        cb(ctx, NULL);
        return;
    }
    WKWebView *webView = (__bridge WKWebView *)wk_webview;
    NSString *script = [NSString stringWithUTF8String:script_utf8];
    if (script == nil) {
        cb(ctx, NULL);
        return;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        [webView evaluateJavaScript:script completionHandler:^(id result, NSError *error) {
            if (error != nil || ![result isKindOfClass:[NSString class]]) {
                cb(ctx, NULL);
                return;
            }
            NSString *str = (NSString *)result;
            cb(ctx, [str UTF8String]);
        }];
    });
}

void hghubx_macos_set_app_icon_png(const unsigned char *bytes, size_t len) {
    if (bytes == NULL || len == 0) {
        dispatch_async(dispatch_get_main_queue(), ^{
            [[NSApplication sharedApplication] setApplicationIconImage:nil];
        });
        return;
    }
    NSData *data = [NSData dataWithBytes:bytes length:len];
    if (data == nil) {
        return;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        NSImage *image = [[NSImage alloc] initWithData:data];
        if (image != nil) {
            [[NSApplication sharedApplication] setApplicationIconImage:image];
        }
    });
}
