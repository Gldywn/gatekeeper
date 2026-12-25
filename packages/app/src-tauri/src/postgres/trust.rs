//! What a refused server presented, for the connection form alone.
//! Read on a second connection that holds no login and stops before the startup packet.

use super::{Client, Step};
use crate::connection::{Cause, Certificate, Connection, Presented, Signer};
use openssl_sys as ssl;
use pq_sys as pq;
use std::ffi::{CString, c_char};
use std::net::IpAddr;
use std::ptr;
use std::time::{Duration, Instant};

unsafe extern "C" {
    fn SSL_get_security_level(state: *const ssl::SSL) -> i32;
    fn X509_STORE_CTX_get0_param(ctx: *mut ssl::X509_STORE_CTX) -> *mut ssl::X509_VERIFY_PARAM;
    fn X509_STORE_CTX_set_default(ctx: *mut ssl::X509_STORE_CTX, name: *const c_char) -> i32;
    fn X509_STORE_load_file(store: *mut ssl::X509_STORE, file: *const c_char) -> i32;
    fn X509_VERIFY_PARAM_set1(
        to: *mut ssl::X509_VERIFY_PARAM,
        from: *const ssl::X509_VERIFY_PARAM,
    ) -> i32;
    fn ASN1_TIME_to_tm(time: *const ssl::ASN1_TIME, tm: *mut libc::tm) -> i32;
}

/// OpenSSL names the first problem it met. What is not listed is a certificate nobody vouches for.
pub(super) fn refusal(code: i32) -> Cause {
    match code {
        ssl::X509_V_ERR_CERT_HAS_EXPIRED => Cause::Expired,
        ssl::X509_V_ERR_CERT_NOT_YET_VALID => Cause::NotYetValid,
        ssl::X509_V_ERR_EE_KEY_TOO_SMALL | ssl::X509_V_ERR_CA_KEY_TOO_SMALL => Cause::WeakKey,
        ssl::X509_V_ERR_CA_MD_TOO_WEAK => Cause::WeakSignature,
        _ => Cause::Untrusted,
    }
}

/// The cause to show, and the certificate to offer or to ask for when that can help.
pub(super) fn examine(config: &Connection) -> (Cause, Option<Presented>) {
    let until = Instant::now() + Duration::from_secs(5);
    let found = Client::negotiate(config, Step::Read, until)
        .map_err(|_| Cause::Untrusted)
        .and_then(|client| {
            read(&client, config.fields.verified_name()).unwrap_or(Err(Cause::Untrusted))
        });
    let (signer, pem) = match found {
        Ok(Presented::Offered { signer, pem }) => (signer, pem),
        Ok(missing) => return (Cause::Untrusted, Some(missing)),
        Err(cause) => return (cause, None),
    };
    // Trust must be enough: libpq itself accepts this chain and this name with that signer alone.
    let candidate = Connection {
        ca: Some(Certificate {
            name: String::new(),
            pem: pem.clone(),
        }),
        ..config.clone()
    };
    match Client::negotiate(&candidate, Step::Name, until) {
        Ok(_) => (Cause::Untrusted, Some(Presented::Offered { signer, pem })),
        Err(error) if error.cause() == Cause::Verification => (Cause::Verification, None),
        Err(_) => (Cause::Untrusted, None),
    }
}

enum Anchor {
    /// The roots of the refused attempt, still in its private folder.
    Original,
    None,
    Only(*mut ssl::X509),
}

struct Verdict {
    code: i32,
    /// Where the path stops. OpenSSL keeps it alive with the chain.
    end: *mut ssl::X509,
}

fn read(client: &Client, name: &str) -> Option<Result<Presented, Cause>> {
    // The chain and every certificate in it belong to the live TLS state.
    unsafe {
        let state: *mut ssl::SSL = pq::PQsslStruct(client.0, c"OpenSSL".as_ptr()).cast();
        if state.is_null() {
            return None;
        }
        let chain = ssl::SSL_get_peer_cert_chain(state);
        if chain.is_null() || ssl::OPENSSL_sk_num(chain.cast()) < 1 {
            return None;
        }
        // Another server can answer this time. One the app already trusts needs no offer.
        if verify(state, chain, Anchor::Original)?.code == ssl::X509_V_OK {
            return None;
        }
        // The server can add any certificate around its own. Only the path OpenSSL builds counts.
        let path = verify(state, chain, Anchor::None)?;
        match path.code {
            ssl::X509_V_ERR_DEPTH_ZERO_SELF_SIGNED_CERT
            | ssl::X509_V_ERR_SELF_SIGNED_CERT_IN_CHAIN => {
                let own = path.code == ssl::X509_V_ERR_DEPTH_ZERO_SELF_SIGNED_CERT;
                // An unknown signer hides every later problem. Look again as if it were trusted.
                let code = verify(state, chain, Anchor::Only(path.end))?.code;
                if code != ssl::X509_V_OK {
                    return Some(Err(refusal(code)));
                }
                Some(Ok(Presented::Offered {
                    signer: signer(path.end, own)?,
                    pem: pem(path.end)?,
                }))
            }
            ssl::X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT
            | ssl::X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT_LOCALLY
            | ssl::X509_V_ERR_UNABLE_TO_VERIFY_LEAF_SIGNATURE => {
                // A CA file would not help a certificate made for another server.
                if wrong_name(state, name) {
                    return Some(Err(Cause::Verification));
                }
                let issuer = ssl::X509_get_issuer_name(path.end);
                Some(Ok(Presented::Missing(label(issuer)?)))
            }
            code => Some(Err(refusal(code))),
        }
    }
}

/// The question the handshake asks (`ssl_verify_cert_chain`), with the anchor we choose.
unsafe fn verify(
    state: *mut ssl::SSL,
    chain: *mut ssl::stack_st_X509,
    anchor: Anchor,
) -> Option<Verdict> {
    unsafe {
        let store = ssl::X509_STORE_new();
        let ctx = ssl::X509_STORE_CTX_new();
        let leaf = ssl::OPENSSL_sk_value(chain.cast(), 0).cast();
        let ready = !store.is_null()
            && !ctx.is_null()
            && match anchor {
                Anchor::Original => X509_STORE_load_file(store, c"roots.pem".as_ptr()) == 1,
                Anchor::None => true,
                Anchor::Only(cert) => ssl::X509_STORE_add_cert(store, cert) == 1,
            }
            && ssl::X509_STORE_CTX_init(ctx, store, leaf, chain) == 1
            && X509_STORE_CTX_set_default(ctx, c"ssl_server".as_ptr()) == 1;
        let verdict = ready.then(|| {
            let param = X509_STORE_CTX_get0_param(ctx);
            ssl::X509_VERIFY_PARAM_set_auth_level(param, SSL_get_security_level(state));
            X509_VERIFY_PARAM_set1(param, ssl::SSL_get0_param(state));
            let accepted = ssl::X509_verify_cert(ctx) == 1;
            let code = ssl::X509_STORE_CTX_get_error(ctx);
            Verdict {
                code,
                end: ssl::X509_STORE_CTX_get_current_cert(ctx),
            }
            .settled(accepted)
        });
        ssl::X509_STORE_CTX_free(ctx);
        ssl::X509_STORE_free(store);
        verdict.flatten()
    }
}

impl Verdict {
    // An internal failure can leave no code, and a refusal no certificate to name.
    fn settled(self, accepted: bool) -> Option<Self> {
        let refused = self.code != ssl::X509_V_OK;
        (accepted != refused && (accepted || !self.end.is_null())).then_some(self)
    }
}

unsafe fn signer(cert: *mut ssl::X509, self_signed: bool) -> Option<Signer> {
    unsafe {
        let name = ssl::X509_get_subject_name(cert);
        let mut hash = [0; 32];
        let mut size = 0;
        if ssl::X509_digest(cert, ssl::EVP_sha256(), hash.as_mut_ptr(), &mut size) != 1
            || size != 32
        {
            return None;
        }
        Some(Signer {
            // The window names a self-signed server by its address.
            name: if self_signed {
                String::new()
            } else {
                label(name)?
            },
            organization: text(name, ssl::NID_organizationName),
            from: seconds(ssl::X509_getm_notBefore(cert))?,
            until: seconds(ssl::X509_getm_notAfter(cert))?,
            digest: hash.map(|b| format!("{b:02X}")).join(" "),
            self_signed,
        })
    }
}

unsafe fn label(name: *const ssl::X509_NAME) -> Option<String> {
    unsafe { text(name, ssl::NID_commonName).or_else(|| text(name, ssl::NID_organizationName)) }
}

// Bounded here, before it crosses a process. The window drops what could reorder or hide text.
unsafe fn text(name: *const ssl::X509_NAME, kind: i32) -> Option<String> {
    unsafe {
        let index = ssl::X509_NAME_get_index_by_NID(name.cast_mut(), kind, -1);
        if index < 0 {
            return None;
        }
        let entry = ssl::X509_NAME_get_entry(name, index);
        let mut bytes = ptr::null_mut();
        let size = ssl::ASN1_STRING_to_UTF8(&mut bytes, ssl::X509_NAME_ENTRY_get_data(entry));
        if size < 0 || bytes.is_null() {
            return None;
        }
        let raw = std::slice::from_raw_parts(bytes, size as usize);
        let value: String = String::from_utf8_lossy(raw)
            .chars()
            .filter(|c| !c.is_control())
            .take(200)
            .collect();
        ssl::CRYPTO_free(bytes.cast(), c"".as_ptr(), 0);
        (!value.trim().is_empty()).then_some(value)
    }
}

unsafe fn seconds(time: *const ssl::ASN1_TIME) -> Option<i64> {
    unsafe {
        let mut tm = std::mem::zeroed();
        (ASN1_TIME_to_tm(time, &mut tm) == 1).then(|| libc::timegm(&mut tm))
    }
}

unsafe fn pem(cert: *mut ssl::X509) -> Option<String> {
    unsafe {
        let bio = ssl::BIO_new(ssl::BIO_s_mem());
        if bio.is_null() {
            return None;
        }
        let mut bytes = ptr::null_mut();
        let text = (ssl::PEM_write_bio_X509(bio, cert) == 1).then(|| {
            let size = ssl::BIO_get_mem_data(bio, &mut bytes);
            let raw = std::slice::from_raw_parts(bytes.cast::<u8>(), size as usize);
            String::from_utf8_lossy(raw).into_owned()
        });
        ssl::BIO_free_all(bio);
        text
    }
}

/// Whether the certificate itself is for another name, by OpenSSL's own comparison.
pub(super) fn wrong_name(state: *mut ssl::SSL, name: &str) -> bool {
    let Ok(name_z) = CString::new(name) else {
        return false;
    };
    unsafe {
        let cert = ssl::SSL_get1_peer_certificate(state);
        if cert.is_null() {
            return false;
        }
        let matched = if name.parse::<IpAddr>().is_ok() {
            ssl::X509_check_ip_asc(cert, name_z.as_ptr(), 0)
        } else {
            ssl::X509_check_host(cert, name_z.as_ptr(), 0, 0, ptr::null_mut())
        };
        ssl::X509_free(cert);
        matched == 0
    }
}
