use serde::{Deserialize, Serialize};
use std::net::IpAddr;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Cause {
    NoTls,
    Untrusted,
    Expired,
    NotYetValid,
    WeakKey,
    WeakSignature,
    Unproven,
    Verification,
    Unreachable,
    Login,
    Database,
    Busy,
    Unknown,
}
#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Tls {
    VerifyFull,
    Require,
    Disable,
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Fields {
    pub name: String,
    pub host: String,
    #[serde(
        default,
        rename = "serverName",
        skip_serializing_if = "String::is_empty"
    )]
    pub server_name: String,
    pub port: u16,
    pub user: String,
    pub database: String,
    pub tls: Tls,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Certificate {
    pub name: String,
    pub pem: String,
}

/// What a certificate says of itself. Whoever made it chose everything but the digest.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Signer {
    pub name: String,
    pub organization: Option<String>,
    pub from: i64,
    pub until: i64,
    pub digest: String,
    pub self_signed: bool,
}

/// What a refused server showed, when that can help the person.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Presented {
    Offered {
        signer: Signer,
        pem: String,
    },
    /// The server named its signer without sending its certificate.
    Missing(String),
    /// A loopback address hid both the missing signer and the name mismatch.
    Incomplete(String),
    /// Only exact names verified with this authority can be offered.
    Names {
        names: Vec<String>,
        choices: Vec<String>,
        signer: Signer,
        pem: Option<String>,
    },
    Manual {
        names: Vec<String>,
        issuer: Option<String>,
    },
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Connection {
    #[serde(default)]
    pub(crate) pinned: bool,
    pub fields: Fields,
    pub password: String,
    pub ca: Option<Certificate>,
}

pub(crate) fn plain(text: &str) -> bool {
    text.len() <= 1024 && !text.contains(char::is_control)
}

pub(crate) fn tcp_host(host: &str) -> bool {
    if host.parse::<IpAddr>().is_ok() {
        return true;
    }
    let name = host.strip_suffix('.').unwrap_or(host);
    name.len() <= 253
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
}

impl Fields {
    pub fn local(&self) -> bool {
        self.host.eq_ignore_ascii_case("localhost")
            || self.host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
    }

    pub fn verified_name(&self) -> &str {
        if self.server_name.is_empty() {
            &self.host
        } else {
            &self.server_name
        }
    }

    pub fn valid(&self) -> bool {
        self.invalid_field().is_none()
    }

    pub(crate) fn invalid_field(&self) -> Option<&'static str> {
        if !plain(&self.name) || self.name.encode_utf16().count() > 200 {
            return Some("name");
        }
        if !tcp_host(&self.host) {
            return Some("host");
        }
        if self.port == 0 {
            return Some("port");
        }
        if self.database.trim().is_empty() || !plain(&self.database) {
            return Some("database");
        }
        if self.user.trim().is_empty() || !plain(&self.user) {
            return Some("user");
        }
        if !self.server_name.is_empty()
            && (self.tls == Tls::Disable || !tcp_host(&self.server_name))
        {
            return Some("serverName");
        }
        None
    }
}
