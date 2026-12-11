/**
 * Pinned certificates for src/signing/trust.ts. Each PEM is checked against its SHA-256 fingerprint when the
 * verifier first loads them, so a changed file can't add trust by mistake.
 *
 * Source: Auðkenni's document archive (https://www.audkenni.is/upplysingar/skjalasafn/rotarskilriki and
 * .../milliskilriki). Cross-checked 2026-12-11: the SHA-1 of each file matches the content-hash file name that
 * Auðkenni's credential chain page links (cdn.sanity.io/files/.../<sha1>.cer). To add or replace a certificate,
 * check its fingerprint against a second source first.
 *
 * The older Auðkenni intermediate ("Fullgilt audkenni", 2017–2032) and its root are no longer published, so
 * certificates issued under them don't verify here.
 */

export type PinnedCertificate = {
    name: string;
    operator: string;
    /** SHA-256 over the DER, lower-case hex. */
    sha256: string;
    pem: string;
};

/** Roots: a chain must end at one of these. */
export const TRUSTED_ROOTS: readonly PinnedCertificate[] = [
    {
        // C=IS, O=Fjarmala- og efnahagsraduneyti, CN=Islandsrot 2021. 2021-09-09 to 2051-09-09.
        // SHA-1 ef68af83bcfa2429408b9d48b0423524e1c375b3
        name: "Íslandsrót 2021",
        operator: "Fjármála- og efnahagsráðuneytið",
        sha256: "ac69d64863afe1b9c1ca654e9fcd6760da9b0e19deb3aa1614ab8f734af89ead",
        pem: `-----BEGIN CERTIFICATE-----
MIIGKzCCBBOgAwIBAgIQd3VBqEPjIDDRJXwNvQ15ujANBgkqhkiG9w0BAQwFADCB
gDELMAkGA1UEBhMCSVMxJzAlBgNVBAoTHkZqYXJtYWxhLSBvZyBlZm5haGFnc3Jh
ZHVuZXl0aTEZMBcGA1UEYRMQTlRSSVMtNTUwMTY5MjgyOTEYMBYGA1UEAxMPSXNs
YW5kc3JvdCAyMDIxMRMwEQYDVQQFEwo1NTAxNjkyODI5MCAXDTIxMDkwOTEyMTQ1
N1oYDzIwNTEwOTA5MTIxNDU3WjCBgDELMAkGA1UEBhMCSVMxJzAlBgNVBAoTHkZq
YXJtYWxhLSBvZyBlZm5haGFnc3JhZHVuZXl0aTEZMBcGA1UEYRMQTlRSSVMtNTUw
MTY5MjgyOTEYMBYGA1UEAxMPSXNsYW5kc3JvdCAyMDIxMRMwEQYDVQQFEwo1NTAx
NjkyODI5MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAxdJUwCtlWz+z
ZN9Hoh2qYo6aVn9sz6dIShVfxrNdZCXG9jQodeEUbvwbxhQVgSODFnLAOMD6S/E7
dpB+YrJU/SB5bspMrutKlzAOyQd6qm9D5uEW0BbXEatpDhU928cSr7oCVNNEPslh
dHV8l2H9sqceEF6q0McNOdfzcB8RQ35k6DlH92FKCMPAFF9BOr6BB738myxBbpl2
OZqqoHXrhxC4IqHOfgMIAJDW70SqkSCetceyAVS4ICmLWgXYWTUG+l/0+vhtm7N3
1SlqjvllpXHP41Ag171ThEGC+nQMae2HeOXL0aHC4GEdZbQlaJ1xrrSik1p6lrLc
9l17Runj0elzX1oiTUhWSBbrHpKfpp/s6+Yhnb1BaEqbZObp+/1/jvbvU8RBQisQ
UpHOeq5c6E8FyGcQkL6xRIMWOob62TM1+EmFqK5AU2UXerdsDrU9+hHQe8A0dzVS
/CIKhamPojj7GKcpuFJCOCaLyiZeXaJHTGf2tKMPL8H20n5dFpBNOScBIORENVX1
UlM0P7WgsHPvFq9nEyQnRAItOOiCoOd70PZqQYo/lXgNbcNegaxH5RUb38bjln0s
5KPOP8cneDPJgkquktZwUnp449nXWD9OsldPrMz0pb05dLTDYa7LtQDZonuwxHFb
Xh0HHXii9SogTMgyGlXUS6g3Qqo5asMCAwEAAaOBnDCBmTAPBgNVHRMBAf8EBTAD
AQH/MBEGA1UdDgQKBAhNX2Y1Y+eOkDBjBgNVHSAEXDBaMFgGB2CCYAEBAQEwTTAk
BggrBgEFBQcCARYYaHR0cHM6Ly9jcC5pc2xhbmRzcm90LmlzMCUGCCsGAQUFBwIC
MBkMF0NlcnRpZmljYXRlIFJvb3QgUG9saWN5MA4GA1UdDwEB/wQEAwIBBjANBgkq
hkiG9w0BAQwFAAOCAgEAsxLll84bFw1MvLKSS44UK4a+noQXnK4hveistugRqUYa
OTr2NuXLgGUsxCJ7jdYVt9lxq5eqxQHEXm9l5n/4Hw9uXVdX2B6aO6daUWU4btRs
BccFHgDLFqOMP9zvj5A0xDBxrTYN0aOa5rpeDWnY8iBt77zkA/TQ45TumYDkltvz
Extzn4Qk7WZQtWNunncPpn+4qpOc/f7lYWS8zeb860Gg3iv7aG5hDXirpt3kUWIb
s7PlXDJukhrqoIAPqSrcAvUnvht5D81/V+xrHHWimx/KCSz9bE7Pg6x7g9lIXEli
z9HIfzsUhdOSKGt/NNkqFoebUr+yjx9CY9FQ2G+Vyk/+3i0Z7zhQ0BF4lvqxmsdY
bjXMh5HNnxIYDIqQJ9auy+O12y5RBcLmbkByq0EKw17bo5Wmb5VYataLFf3IZ95t
ljPmMrNwI+j4w2/muvrffYX7F7JBbsKc0gA1gyiSIqLmr4OdG0sSvtEzRg/sDMt0
UtB0PhaK14qPJU9V5mlzR1pUakLXuRTMyesJVNXs+iL23p9bC6qEcgZDXranYgA1
FhiXIK9vDTtnPAACR13I0YSpw3qI6KKMDQ0NhhgAOuSPrwuCkwxdqFDuy09TiV/Z
T6haneIavVPRMpFrvhTflGS6XmeHE3zlLhUH6lrAS98bm3Gf7Q4Sa58LrVLhxA4=
-----END CERTIFICATE-----`,
    },
];

/**
 * Intermediates under those roots. A chain must go through one of these: so the page can name who issued the
 * certificate, and so a different CA under the same root isn't accepted. Also used when a signature doesn't
 * embed its intermediate.
 */
export const TRUSTED_INTERMEDIATES: readonly PinnedCertificate[] = [
    {
        // C=IS, O=Audkenni ehf., CN=Fullgilt audkenni 2021, pathlen 0. 2021-09-09 to 2036-09-09.
        // SHA-1 b38594126ad3fc6c9b3eb27ac501ddea3e99cd45
        name: "Fullgilt auðkenni 2021",
        operator: "Auðkenni",
        sha256: "23defccae804624754de5f109052ee442f629a731b00ed785df7d92104d92086",
        pem: `-----BEGIN CERTIFICATE-----
MIIGfjCCBGagAwIBAgIQZfIJ8gobzGcOmZ8ENpiG3jANBgkqhkiG9w0BAQwFADCB
gDELMAkGA1UEBhMCSVMxJzAlBgNVBAoTHkZqYXJtYWxhLSBvZyBlZm5haGFnc3Jh
ZHVuZXl0aTEZMBcGA1UEYRMQTlRSSVMtNTUwMTY5MjgyOTEYMBYGA1UEAxMPSXNs
YW5kc3JvdCAyMDIxMRMwEQYDVQQFEwo1NTAxNjkyODI5MB4XDTIxMDkwOTE0MDcz
NloXDTM2MDkwOTE0MDczNlowdjELMAkGA1UEBhMCSVMxFjAUBgNVBAoTDUF1ZGtl
bm5pIGVoZi4xGTAXBgNVBGETEE5UUklTLTUyMTAwMDI3OTAxHzAdBgNVBAMTFkZ1
bGxnaWx0IGF1ZGtlbm5pIDIwMjExEzARBgNVBAUTCjUyMTAwMDI3OTAwggIiMA0G
CSqGSIb3DQEBAQUAA4ICDwAwggIKAoICAQCpeUPSn8/40RQHlKvv3ZXNZ5AANGIv
LRQUwy1rzyeNFRlups28HnntsIy+Ehzmw9YTTVL7HEzqMsWL8Xb3dDmC+6XV3qF1
XU6jLywlzM26XpRx06HygjYyNCnnUWOf/LqqrqllBpY33m/RG1+X0yjWytCc8Myx
G9A9FGX32tb+VWaN8iUOM/fOPrddCM4LL+1u8NyIIJ4f+8VjDIHmvC9Tz1hQAwFN
pQWJwR5wnjeOVrqq79r4Y0g0advcSQXXP8fOUG/JU3MC81x4DsdICoprIO21PYnG
11/q/jHVK8KaSvl6iwexnAStG1QKAmVInTy8u9vvIYAK7BlmpA4kE+lOr1PdRTlx
+UqK2N0TGawb2+bMo+jRbRGFX6RDdOwaCr8EW1HEaEuYTOglSbhWCFAEz2KhvZDh
zCSRBzqirGoAFaq7W8BKkwqKIqiSA3cRHwnX4ir3+PO6JKIO00MVFIGAiwg1UKvO
4UlW+bu+lS62fQnn85UVv7SkCLgvF/1ikweMaF0mmhhMXS4OPMJ3OQXC+VSOgSLG
a7NA0EXtGmiLrdGCQaYiJ9dPWVzVeRoxIzTG3A7iut2/3FOnYiafvonP83vFPJe6
apFM/LRxPYk9ZsfcUt+u8uQA0GVwuEWQqP1LI+pzD+2trIt1aFilnN2oF1Oj+TDe
4bdgN8BDBqoEswIDAQABo4H8MIH5MBIGA1UdEwEB/wQIMAYBAf8CAQAwEQYDVR0O
BAoECExMrHJcG+POMGsGA1UdIARkMGIwYAYHYIJgAQEBATBVMCQGCCsGAQUFBwIB
FhhodHRwczovL2NwLmlzbGFuZHNyb3QuaXMwLQYIKwYBBQUHAgIwIQwfSW50ZXJt
ZWRpYXRlIENlcnRpZmljYXRlIFBvbGljeTATBgNVHSMEDDAKgAhNX2Y1Y+eOkDAO
BgNVHQ8BAf8EBAMCAQYwPgYDVR0fBDcwNTAzoDGgL4YtaHR0cDovL2NybC5pc2xh
bmRzcm90LmlzL0lTUk9UMjAyMS9sYXRlc3QuY3JsMA0GCSqGSIb3DQEBDAUAA4IC
AQCPyEHSqHLLDwPpeXgfqLnM/2Y2gybgO9s1k+qxl6/kH6Cy4NK8ksmi/DuJhnRW
Dzqb6KnbUBZyAP6vgZjALjviVTLCiRpMFNIHHJOGxkTwdtKCSibXCHSivuxhjS+O
G9d7Gl0RCHz64vmwr7RkcYfjhkp7vShHz72sNyxGD64cFSN7LJeS1464K8976fyv
KFKACUG4RK9LaZmV7B843bYiZnHkeJgoX5oxR2IvEBfyY0wBe0JgSCkzEv4XhvDl
uM69Gmh/k+YisYcc5k4ibDo099Is3pbD+wyVostoQgkr5fkq6XJMjvw6k7IUw7W3
QGaXWUnHUdRWnKtR3YmF2CsAL7QyBgdZTCJmhp1uT54kh/eYbAGvqjEwZzgNQ1nl
U53lAYpt4Cs02tisQZg7o/3WeqpXFcz18wrcAopB4LHm3q6ZqsePENKaKtUH/XXW
8WqWEO4aLwtKKc7w0n4XFtApn0JKP9OsRK02jj6jvHA7FUhZyFokLxpZwXu4trRp
OGgZmByC9Tp5XQ5JVDJTb6Bv+FhtFhkqvJKF4GXFWJkGLDFF+g9979J/Ui4eVyn3
5RW7Cs6NpLbeL2oKnDS6jTxjrhyyy1zrRKZA/vryKiv7hmcOzvwEHoZVJU85X90p
RW7caAXmXnUK0MTdGs3eGZelTvgQ1DmQ2yQQrb6J7BUciA==
-----END CERTIFICATE-----`,
    },
];
