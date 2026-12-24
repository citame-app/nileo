#define UNICODE
#define _UNICODE
#include <windows.h>
#include <wincrypt.h>
#include <cryptuiapi.h>
#include <bcrypt.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>

static HCERTSTORE eligibleCertificates(void) {
    PCCERT_CONTEXT cert = NULL;
    HCERTSTORE personal = CertOpenStore(CERT_STORE_PROV_SYSTEM_W, 0, 0,
        CERT_SYSTEM_STORE_CURRENT_USER | CERT_STORE_READONLY_FLAG | CERT_STORE_OPEN_EXISTING_FLAG, L"MY");
    HCERTSTORE choices = CertOpenStore(CERT_STORE_PROV_MEMORY, 0, 0, 0, NULL);
    if (!personal || !choices) {
        if (personal) CertCloseStore(personal, 0);
        if (choices) CertCloseStore(choices, 0);
        return NULL;
    }
    while ((cert = CertEnumCertificatesInStore(personal, cert)) != NULL) {
        DWORD size = 0;
        PCERT_PUBLIC_KEY_INFO key = &cert->pCertInfo->SubjectPublicKeyInfo;
        if (CertVerifyTimeValidity(NULL, cert->pCertInfo) == 0 &&
            strcmp(key->Algorithm.pszObjId, szOID_RSA_RSA) == 0 &&
            CertGetPublicKeyLength(X509_ASN_ENCODING, key) >= 2048 &&
            CertGetCertificateContextProperty(cert, CERT_KEY_PROV_INFO_PROP_ID, NULL, &size))
            CertAddCertificateContextToStore(choices, cert, CERT_STORE_ADD_ALWAYS, NULL);
    }
    CertCloseStore(personal, 0);
    return choices;
}

bool nileo_has_identity(void) {
    HCERTSTORE choices = eligibleCertificates();
    if (!choices) return false;
    PCCERT_CONTEXT first = CertEnumCertificatesInStore(choices, NULL);
    bool found = first != NULL;
    if (first) CertFreeCertificateContext(first);
    CertCloseStore(choices, 0);
    return found;
}

// Only copy the selected identity into the store passed to PFXExportCertStoreEx.
intptr_t nileo_export_identity(const char *destination, bool spanish, bool replacing,
                               uint8_t *bytes, size_t capacity, uint8_t *password, size_t password_len) {
    intptr_t result = -1;
    HCERTSTORE choices = NULL, single = NULL;
    PCCERT_CONTEXT selected = NULL;
    WCHAR server[1024], message[1600], pass[65] = {0};
    BYTE random[32] = {0};
    const WCHAR *title = spanish ? L"Nileo - Certificado de facturaci\x00f3n" : L"Nileo - Invoice certificate";
    if (password_len != 64 || capacity > MAXDWORD ||
        !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, destination, -1, server, 1024)) return -1;
    choices = eligibleCertificates();
    single = CertOpenStore(CERT_STORE_PROV_MEMORY, 0, 0, 0, NULL);
    if (!choices || !single) goto done;
    selected = CryptUIDlgSelectCertificateFromStore(choices, NULL, title,
        spanish ? L"Selecciona el certificado del centro." : L"Select the business certificate.", 0, 0, NULL);
    if (!selected) { result = 0; goto done; }
    if (swprintf(message, 1600, spanish
        ? L"Se copiar\x00e1n el certificado y su clave privada al servidor para facturar incluso con el PC apagado.%ls\n\n%ls\n\n\u00bfContinuar?"
        : L"The certificate and private key will be copied to the server for invoicing even when this PC is off.%ls\n\n%ls\n\nContinue?",
        replacing ? (spanish ? L" Se sustituir\x00e1 el certificado actual." : L" This replaces the current certificate.") : L"", server) < 0) goto done;
    if (MessageBoxW(NULL, message, title, MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING | MB_TASKMODAL) != IDYES) {
        result = 0;
        goto done;
    }
    if (!CertAddCertificateContextToStore(single, selected, CERT_STORE_ADD_ALWAYS, NULL) ||
        BCryptGenRandom(NULL, random, sizeof random, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) goto done;
    for (size_t i = 0; i < 64; ++i) {
        password[i] = "0123456789abcdef"[(random[i/2] >> ((i%2)*4)) & 15];
        pass[i] = password[i];
    }
    CRYPT_DATA_BLOB blob = { (DWORD)capacity, bytes };
    if (PFXExportCertStoreEx(single, &blob, pass, NULL,
        EXPORT_PRIVATE_KEYS | REPORT_NO_PRIVATE_KEY | REPORT_NOT_ABLE_TO_EXPORT_PRIVATE_KEY)
        && blob.cbData && blob.cbData <= capacity) result = blob.cbData;
done:
    SecureZeroMemory(pass, sizeof pass);
    SecureZeroMemory(random, sizeof random);
    if (selected) CertFreeCertificateContext(selected);
    if (single) CertCloseStore(single, 0);
    if (choices) CertCloseStore(choices, 0);
    return result;
}

// Bind only a new per-user scheme. No browser input is passed to the executable.
void nileo_register_certificate_link(void) {
    WCHAR path[32768], command[32800];
    DWORD length = GetModuleFileNameW(NULL, path, 32768);
    if (!length || length >= 32768) return;
    if (swprintf(command, 32800, L"\"%ls\" nileo://certificate", path) < 0) return;
    HKEY existing, key;
    if (RegOpenKeyExW(HKEY_CLASSES_ROOT, L"nileo", 0, KEY_READ, &existing) == ERROR_SUCCESS) {
        RegCloseKey(existing);
        return;
    }
    DWORD disposition;
    if (RegCreateKeyExW(HKEY_CURRENT_USER, L"Software\\Classes\\nileo", 0, NULL,
        REG_OPTION_NON_VOLATILE, KEY_WRITE, NULL, &key, &disposition) != ERROR_SUCCESS) return;
    if (disposition == REG_CREATED_NEW_KEY) {
        const WCHAR label[] = L"URL:Nileo";
        RegSetValueExW(key, NULL, 0, REG_SZ, (const BYTE*)label, sizeof label);
        RegSetValueExW(key, L"URL Protocol", 0, REG_SZ, (const BYTE*)L"", sizeof(WCHAR));
        RegSetKeyValueW(key, L"shell\\open\\command", NULL, REG_SZ, command,
            (DWORD)((wcslen(command) + 1) * sizeof(WCHAR)));
    }
    RegCloseKey(key);
}
