#import <AppKit/AppKit.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>
#import <CommonCrypto/CommonDigest.h>
#include <stdbool.h>

static bool supportedCertificate(SecCertificateRef cert) {
    if (@available(macOS 15.0, *)) {
        NSDate *start = CFBridgingRelease(SecCertificateCopyNotValidBeforeDate(cert));
        NSDate *end = CFBridgingRelease(SecCertificateCopyNotValidAfterDate(cert));
        if (!start || !end || start.timeIntervalSinceNow > 0 || end.timeIntervalSinceNow <= 0)
            return false;
    }
    SecKeyRef key = SecCertificateCopyKey(cert);
    if (!key) return false;
    NSDictionary *attributes = CFBridgingRelease(SecKeyCopyAttributes(key));
    CFRelease(key);
    return [attributes[(__bridge id)kSecAttrKeyType] isEqual:(__bridge id)kSecAttrKeyTypeRSA]
        && [attributes[(__bridge id)kSecAttrKeySizeInBits] integerValue] >= 2048;
}

bool nileo_has_identity(void) {
    @autoreleasepool {
        LAContext *context = [[LAContext alloc] init];
        context.interactionNotAllowed = YES;
        NSDictionary *query = @{(__bridge id)kSecClass: (__bridge id)kSecClassIdentity,
                                (__bridge id)kSecUseAuthenticationContext: context,
                                (__bridge id)kSecReturnRef: @YES,
                                (__bridge id)kSecMatchLimit: (__bridge id)kSecMatchLimitAll};
        CFTypeRef result = NULL;
        if (SecItemCopyMatching((__bridge CFDictionaryRef)query, &result) != errSecSuccess)
            return false;
        NSArray *items = CFBridgingRelease(result);
        for (id item in items) {
            SecCertificateRef cert = NULL;
            if (SecIdentityCopyCertificate((__bridge SecIdentityRef)item, &cert) != errSecSuccess)
                continue;
            bool valid = supportedCertificate(cert);
            CFRelease(cert);
            if (valid) return true;
        }
        return false;
    }
}

// Only public certificate metadata is read before consent. Keep the corresponding
// identity reference so a duplicate name cannot change which key is exported.
static SecIdentityRef chooseIdentity(NSArray *identities, NSString *destination,
                                     bool spanish, bool replacing) {
    NSPopUpButton *picker = [[NSPopUpButton alloc] initWithFrame:NSMakeRect(0, 0, 400, 28)
                                                      pullsDown:NO];
    for (id item in identities) {
        SecCertificateRef cert = NULL;
        if (SecIdentityCopyCertificate((__bridge SecIdentityRef)item, &cert) != errSecSuccess)
            continue;
        if (!supportedCertificate(cert)) {
            CFRelease(cert);
            continue;
        }
        NSString *name = CFBridgingRelease(SecCertificateCopySubjectSummary(cert));
        NSData *der = CFBridgingRelease(SecCertificateCopyData(cert));
        CFRelease(cert);
        if (!der.length) continue;
        unsigned char digest[CC_SHA256_DIGEST_LENGTH];
        CC_SHA256(der.bytes, (CC_LONG)der.length, digest);
        NSMutableString *label = [NSMutableString string];
        for (int i = 26; i < 32; ++i) [label appendFormat:@"%02X", digest[i]];
        [label appendFormat:@" · %@", name ?: @"—"];
        NSMenuItem *entry = [[NSMenuItem alloc] initWithTitle:label action:NULL keyEquivalent:@""];
        entry.representedObject = item;
        [picker.menu addItem:entry];
    }
    NSAlert *alert = [[NSAlert alloc] init];
    if (!picker.numberOfItems) {
        alert.messageText = spanish ? @"No hay certificados RSA compatibles con clave privada en el Llavero."
                                    : @"No compatible RSA certificates with private keys found in Keychain.";
        [alert runModal];
        return NULL;
    }
    [picker selectItemAtIndex:0];
    alert.messageText = spanish ? @"¿Copiar el certificado y su clave privada al servidor?"
                                : @"Copy the certificate and private key to the server?";
    NSString *warning = spanish
        ? @"El servidor podrá firmar y enviar facturas aunque este Mac esté apagado."
        : @"The server can sign and submit invoices even when this Mac is off.";
    NSString *replace = replacing ? (spanish ? @" Se sustituirá el certificado actual."
                                               : @" This will replace the current certificate.") : @"";
    alert.informativeText = [NSString stringWithFormat:@"%@%@\n\n%@", warning, replace, destination];
    alert.accessoryView = picker;
    [alert addButtonWithTitle:spanish ? @"Cancelar" : @"Cancel"];
    NSButton *accept = [alert addButtonWithTitle:spanish ? @"Copiar al servidor" : @"Copy to server"];
    accept.keyEquivalent = @"";
    if ([alert runModal] != NSAlertSecondButtonReturn) return NULL;
    return (__bridge SecIdentityRef)picker.selectedItem.representedObject;
}

// Called on a worker. Only AppKit runs on the main queue. A zero result means
// cancellation, a negative result means failure. Never write a temporary file.
intptr_t nileo_export_identity(const char *destination, bool spanish, bool replacing,
                               uint8_t *bytes, size_t capacity, uint8_t *password, size_t passwordLen) {
    @autoreleasepool {
        if ([NSThread isMainThread] || passwordLen != 64) return -1;
        NSDictionary *query = @{(__bridge id)kSecClass: (__bridge id)kSecClassIdentity,
                                (__bridge id)kSecReturnRef: @YES,
                                (__bridge id)kSecMatchLimit: (__bridge id)kSecMatchLimitAll};
        CFTypeRef result = NULL;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
        if (status == errSecUserCanceled) return 0;
        if (status != errSecSuccess && status != errSecItemNotFound) return -1;
        NSArray *items = CFBridgingRelease(result) ?: @[];
        __block id selected = nil;
        dispatch_sync(dispatch_get_main_queue(), ^{
            selected = (__bridge id)chooseIdentity(items, [NSString stringWithUTF8String:destination],
                                                    spanish, replacing);
        });
        if (!selected) return 0;
        if (SecRandomCopyBytes(kSecRandomDefault, 32, password) != errSecSuccess) return -1;
        const char *hex = "0123456789abcdef";
        for (int i = 31; i >= 0; --i) {
            uint8_t value = password[i];
            password[2*i] = hex[value >> 4];
            password[2*i+1] = hex[value & 15];
        }
        CFStringRef pass = CFStringCreateWithBytes(NULL, password, passwordLen, kCFStringEncodingASCII, false);
        if (!pass) return -1;
        SecItemImportExportKeyParameters params = {
            .version = SEC_KEY_IMPORT_EXPORT_PARAMS_VERSION, .passphrase = pass
        };
        CFDataRef output = NULL;
        status = SecItemExport((__bridge CFTypeRef)selected, kSecFormatPKCS12, 0, &params, &output);
        CFRelease(pass);
        NSData *data = CFBridgingRelease(output);
        if (status == errSecUserCanceled) return 0;
        if (status != errSecSuccess || !data.length || data.length > capacity) return -1;
        memcpy(bytes, data.bytes, data.length);
        return (intptr_t)data.length;
    }
}
