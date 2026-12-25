//! What a refused server presented, for the connection form alone.
//! Read on a second connection that holds no login and stops before the startup packet.

use super::{Client, Step, covers, roots_for, write_roots};
use crate::connection::{Cause, Certificate, Connection, Presented, Signer, tcp_host};
use openssl_sys as ssl;
use pq_sys as pq;
use std::ffi::{CStr, CString, c_char};
use std::net::IpAddr;
use std::ptr;
use std::time::{Duration, Instant};

unsafe extern "C" {
    fn GENERAL_NAMES_free(names: *mut ssl::stack_st_GENERAL_NAME);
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
pub(super) fn examine(
    config: &Connection,
    names: bool,
    cause: Cause,
    published: &[[&str; 2]],
) -> (Cause, Option<Presented>) {
    let until = Instant::now() + Duration::from_secs(5);
    let found = Client::negotiate(config, Step::Read, until)
        .map_err(|_| cause)
        .and_then(|client| read(&client, config, names, published).unwrap_or(Err(cause)));
    let found = match found {
        Ok(found) => found,
        Err(cause) => return (cause, None),
    };
    let mut candidate = config.clone();
    let pem = match &found {
        Presented::Offered { pem, .. } => Some(pem),
        Presented::Names {
            names,
            choices,
            pem,
            ..
        } => {
            // Do not send an arbitrary SNI before the person picks a name. The proof
            // itself checks that name with verify-full before sending any login.
            if names.len() != 1 {
                return (Cause::Verification, Some(found));
            }
            candidate.fields.server_name = choices[0].clone();
            if pem.is_none() && candidate.ca.is_none() {
                candidate.ca = Some(Certificate {
                    name: String::new(),
                    pem: roots_for(&choices[0], published),
                });
            }
            pem.as_ref()
        }
        Presented::Manual { .. } => return (Cause::Verification, Some(found)),
        _ => return (Cause::Untrusted, Some(found)),
    };
    if let Some(pem) = pem {
        candidate.ca = Some(Certificate {
            name: String::new(),
            pem: pem.clone(),
        });
    }
    match Client::negotiate(&candidate, Step::Name, until) {
        Ok(_) => (
            if matches!(found, Presented::Names { .. }) {
                Cause::Verification
            } else {
                Cause::Untrusted
            },
            Some(found),
        ),
        Err(_) if matches!(found, Presented::Names { .. }) => (Cause::Verification, None),
        Err(error) if error.cause() == Cause::Verification => (Cause::Verification, None),
        Err(_) => (Cause::Untrusted, None),
    }
}

enum Anchor<'a> {
    /// The roots of the refused attempt, still in its private folder.
    File(&'a CStr),
    None,
    Only(*mut ssl::X509),
}

struct Verdict {
    code: i32,
    /// Where the path stops. OpenSSL keeps it alive with the chain.
    end: *mut ssl::X509,
}

fn read(
    client: &Client,
    config: &Connection,
    names: bool,
    published: &[[&str; 2]],
) -> Option<Result<Presented, Cause>> {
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
        let name = config.fields.verified_name();
        let original = verify(state, chain, Anchor::File(c"roots.pem"))?.code;
        let mismatch = names && wrong_name(state, name);
        let leaf: *mut ssl::X509 = ssl::OPENSSL_sk_value(chain.cast(), 0).cast();
        let mut listed = Vec::new();
        let mut choices = Vec::new();
        if mismatch {
            listed = identities(leaf)?;
            choices = listed
                .iter()
                .filter(|n| tcp_host(n) && n.parse::<IpAddr>().is_err())
                .cloned()
                .collect();
            if !choices.is_empty() {
                listed.retain(|name| name.parse::<IpAddr>().is_err());
            }
            if listed.is_empty() {
                listed = text(ssl::X509_get_subject_name(leaf), ssl::NID_commonName)
                    .filter(|s| tcp_host(s))
                    .into_iter()
                    .collect();
            }
            let known = if original == ssl::X509_V_OK {
                choices.clone()
            } else if config.ca.is_none() {
                match scoped_names(&choices, published, |i, roots| {
                    let file = format!("candidate-{i}.pem");
                    write_roots(&file, roots).ok()?;
                    let path = CString::new(file).ok()?;
                    Some(verify(state, chain, Anchor::File(&path))?.code)
                })? {
                    Ok(known) => known,
                    Err(cause) => return Some(Err(cause)),
                }
            } else {
                return Some(Err(refusal(original)));
            };
            if !known.is_empty() {
                let mut details = signer(leaf, true)?;
                details.self_signed = false;
                let issuer = ssl::X509_get_issuer_name(leaf);
                details.name = label(issuer).unwrap_or_default();
                details.organization = text(issuer, ssl::NID_organizationName);
                return Some(Ok(Presented::Names {
                    names: listed,
                    choices: known,
                    signer: details,
                    pem: None,
                }));
            }
            if original == ssl::X509_V_OK {
                return Some(Ok(Presented::Manual {
                    names: listed,
                    issuer: None,
                }));
            }
        }
        if original == ssl::X509_V_OK || (names && config.ca.is_some()) {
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
                if mismatch {
                    let signer = signer(path.end, own)?;
                    if choices.is_empty() {
                        return Some(Ok(Presented::Manual {
                            names: listed,
                            issuer: Some(signer.name),
                        }));
                    }
                    return Some(Ok(Presented::Names {
                        names: listed,
                        choices,
                        signer,
                        pem: Some(pem(path.end)?),
                    }));
                }
                Some(Ok(Presented::Offered {
                    signer: signer(path.end, own)?,
                    pem: pem(path.end)?,
                }))
            }
            ssl::X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT
            | ssl::X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT_LOCALLY
            | ssl::X509_V_ERR_UNABLE_TO_VERIFY_LEAF_SIGNATURE => {
                if mismatch {
                    return Some(Ok(Presented::Incomplete(label(
                        ssl::X509_get_issuer_name(path.end),
                    )?)));
                }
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

// An authority published for a domain cannot vouch for a second name on the
// very same certificate. Only the original roots and this name's roots apply.
pub(super) fn scoped_names(
    choices: &[String],
    published: &[[&str; 2]],
    mut check: impl FnMut(usize, &str) -> Option<i32>,
) -> Option<Result<Vec<String>, Cause>> {
    let mut known = Vec::new();
    for (i, candidate) in choices.iter().enumerate() {
        if !published
            .iter()
            .any(|[domain, _]| covers(domain, candidate))
        {
            continue;
        }
        let code = check(i, &roots_for(candidate, published))?;
        if code == ssl::X509_V_OK {
            known.push(candidate.clone());
        } else if refusal(code) != Cause::Untrusted {
            return Some(Err(refusal(code)));
        }
    }
    Some(Ok(known))
}

// The common name may help the person but is never a proposal. IP addresses and
// wildcard patterns likewise belong only to the list of hints.
unsafe fn identities(leaf: *mut ssl::X509) -> Option<Vec<String>> {
    unsafe {
        let entries = ssl::X509_get_ext_d2i(
            leaf,
            ssl::NID_subject_alt_name,
            ptr::null_mut(),
            ptr::null_mut(),
        );
        if entries.is_null() {
            return Some(Vec::new());
        }
        let count = ssl::OPENSSL_sk_num(entries.cast());
        let mut names = Vec::<String>::new();
        // Never truncate an ambiguous list to a single suggestion.
        if (1..=16).contains(&count) {
            for i in 0..count {
                let entry = &*ssl::OPENSSL_sk_value(entries.cast(), i).cast::<ssl::GENERAL_NAME>();
                if !matches!(entry.type_, ssl::GEN_DNS | ssl::GEN_IPADD) {
                    continue;
                }
                let data = ssl::ASN1_STRING_get0_data(entry.d.cast());
                let len = ssl::ASN1_STRING_length(entry.d.cast());
                if data.is_null() || !(1..=254).contains(&len) {
                    names.clear();
                    break;
                }
                let bytes = std::slice::from_raw_parts(data, len as usize);
                let name = if entry.type_ == ssl::GEN_IPADD {
                    match bytes.len() {
                        4 => IpAddr::from(<[u8; 4]>::try_from(bytes).unwrap()).to_string(),
                        16 => IpAddr::from(<[u8; 16]>::try_from(bytes).unwrap()).to_string(),
                        _ => continue,
                    }
                } else {
                    let Some(dns) = std::str::from_utf8(bytes)
                        .ok()
                        .filter(|dns| tcp_host(dns.strip_prefix("*.").unwrap_or(dns)))
                    else {
                        names.clear();
                        break;
                    };
                    dns.to_owned()
                };
                if !names.iter().any(|n| n.eq_ignore_ascii_case(&name)) {
                    names.push(name);
                }
            }
        }
        GENERAL_NAMES_free(entries.cast());
        (!names.is_empty()).then_some(names)
    }
}

/// The question the handshake asks (`ssl_verify_cert_chain`), with the anchor we choose.
unsafe fn verify(
    state: *mut ssl::SSL,
    chain: *mut ssl::stack_st_X509,
    anchor: Anchor<'_>,
) -> Option<Verdict> {
    unsafe {
        let store = ssl::X509_STORE_new();
        let ctx = ssl::X509_STORE_CTX_new();
        let leaf = ssl::OPENSSL_sk_value(chain.cast(), 0).cast();
        let ready = !store.is_null()
            && !ctx.is_null()
            && match anchor {
                Anchor::File(file) => X509_STORE_load_file(store, file.as_ptr()) == 1,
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
