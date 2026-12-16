use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::net::IpAddr;
use uuid::Uuid;

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Tls {
    VerifyFull,
    Disable,
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Fields {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub database: String,
    pub role: String,
    pub tls: Tls,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Certificate {
    name: String,
    pub pem: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Connection {
    pub fields: Fields,
    pub password: String,
    pub ca: Option<Certificate>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Profile {
    destination_revision: Uuid,
    edit_id: Uuid,
    connection: Connection,
}

#[derive(Clone, Deserialize, Serialize)]
struct Preference {
    id: Uuid,
    read_only: bool,
}

// Keep the ordered preferences out of the destination. One Keychain update commits both.
#[derive(Clone, Default, Deserialize, Serialize)]
struct Directory {
    profiles: BTreeMap<Uuid, Profile>,
    preferences: Vec<Preference>,
}

pub struct Profiles {
    vault: Vault,
    directory: Directory,
    imported: Option<(Uuid, String)>,
}

#[cfg(not(any(test, feature = "proof")))]
struct Vault(String);

#[cfg(not(any(test, feature = "proof")))]
impl Vault {
    const SERVICE: &str = "dev.trygatekeeper.desktop.profiles";

    fn read(&self) -> Result<Option<Vec<u8>>, ()> {
        match security_framework::passwords::get_generic_password(Self::SERVICE, &self.0) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.code() == -25300 => Ok(None), // errSecItemNotFound
            Err(_) => Err(()),
        }
    }

    fn write(&self, bytes: &[u8]) -> Result<(), ()> {
        security_framework::passwords::set_generic_password(Self::SERVICE, &self.0, bytes)
            .map_err(|_| ())
    }
}

#[cfg(any(test, feature = "proof"))]
struct Vault(std::path::PathBuf);

#[cfg(any(test, feature = "proof"))]
impl Vault {
    fn read(&self) -> Result<Option<Vec<u8>>, ()> {
        match std::fs::read(&self.0) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err(()),
        }
    }

    fn write(&self, bytes: &[u8]) -> Result<(), ()> {
        use std::{fs, io::Write, os::unix::fs::OpenOptionsExt};
        let path = self.0.with_extension(Uuid::new_v4().to_string());
        let mut file = fs::File::options()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&path)
            .map_err(|_| ())?;
        file.write_all(bytes).map_err(|_| ())?;
        fs::rename(path, &self.0).map_err(|_| ())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Draft {
    fields: Fields,
    edit_id: Option<Uuid>,
    token: Option<Uuid>,
    password: Option<String>,
    ca: Option<Certificate>,
    read_only: bool,
    confirmed: bool,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Command {
    Profiles {},
    UseUrl { url: String },
    Discard { token: Uuid },
    Test(Draft),
    Save(Draft),
    Remove { edit_id: Uuid },
    Forget { edit_id: Uuid },
}

fn tcp_host(host: &str) -> bool {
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
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn decode(value: &str) -> Result<String, ()> {
    if value
        .split('%')
        .skip(1)
        .any(|s| s.len() < 2 || !s.as_bytes()[..2].iter().all(u8::is_ascii_hexdigit))
    {
        return Err(());
    }
    percent_decode_str(value)
        .decode_utf8()
        .map(|s| s.into_owned())
        .map_err(|_| ())
}

impl Fields {
    pub fn valid(&self) -> bool {
        tcp_host(&self.host)
            && self.port > 0
            && !self.database.trim().is_empty()
            && !self.user.trim().is_empty()
            && self.name.encode_utf16().count() <= 200
            && [&self.name, &self.user, &self.database, &self.role]
                .iter()
                .all(|s| s.len() <= 1024 && !s.contains(char::is_control))
    }
}

impl Connection {
    fn same_endpoint(&self, other: &Self) -> bool {
        let a = &self.fields;
        let b = &other.fields;
        a.host == b.host
            && a.port == b.port
            && a.user == b.user
            && a.tls == b.tls
            && self.ca.as_ref().map(|v| &v.pem) == other.ca.as_ref().map(|v| &v.pem)
    }

    fn same_destination(&self, other: &Self) -> bool {
        self.same_endpoint(other)
            && self.fields.database == other.fields.database
            && self.fields.role == other.fields.role
    }
}

impl Directory {
    fn summaries(&self) -> Result<Vec<Value>, ()> {
        if self.profiles.len() != self.preferences.len() {
            return Err(());
        }
        let mut seen = std::collections::BTreeSet::new();
        self.preferences
            .iter()
            .map(|pref| {
                let item = self.profiles.get(&pref.id).ok_or(())?;
                let c = &item.connection;
                if !seen.insert(pref.id) || !c.fields.valid() {
                    return Err(());
                }
                let mut view = serde_json::to_value(&c.fields).map_err(|_| ())?;
                view["profileId"] = json!(pref.id);
                view["destinationRevision"] = json!(item.destination_revision);
                view["editId"] = json!(item.edit_id);
                view["readOnly"] = json!(pref.read_only);
                view["hasPassword"] = json!(!c.password.is_empty());
                view["caName"] = json!(c.ca.as_ref().map(|ca| &ca.name));
                Ok(view)
            })
            .collect()
    }

    fn lookup(&self, edit_id: Uuid) -> Result<Uuid, ()> {
        self.profiles
            .iter()
            .find(|(_, p)| p.edit_id == edit_id)
            .map(|(id, _)| *id)
            .ok_or(())
    }
}

impl Profiles {
    pub fn open(root: &std::path::Path, installation: Uuid) -> Result<Self, ()> {
        #[cfg(not(any(test, feature = "proof")))]
        let vault = {
            let _ = root;
            Vault(installation.to_string())
        };
        #[cfg(any(test, feature = "proof"))]
        let vault = Vault(root.join(format!("synthetic-{installation}")));
        let directory = match vault.read()? {
            Some(data) => serde_json::from_slice::<Directory>(&data).map_err(|_| ())?,
            None => Directory::default(),
        };
        directory.summaries()?;
        Ok(Self {
            vault,
            directory,
            imported: None,
        })
    }

    fn use_url(&mut self, raw: String) -> Result<Value, ()> {
        if raw.len() > 16384 || raw.contains(char::is_control) {
            return Err(());
        }
        let url = tauri::Url::parse(&raw).map_err(|_| ())?;
        if !matches!(url.scheme(), "postgres" | "postgresql") || url.fragment().is_some() {
            return Err(());
        }
        let host = decode(url.host_str().ok_or(())?)?;
        let host = host
            .strip_prefix('[')
            .and_then(|v| v.strip_suffix(']'))
            .unwrap_or(&host);
        let database = decode(url.path().strip_prefix('/').ok_or(())?)?;
        let mut fields = Fields {
            name: database.clone(),
            database,
            host: host.to_owned(),
            port: url.port().unwrap_or(5432),
            user: decode(url.username())?,
            role: String::new(),
            tls: Tls::VerifyFull,
        };
        let mut ignored = Vec::new();
        let mut tls_seen = false;
        for (key, value) in url.query_pairs() {
            if key == "sslmode" && matches!(value.as_ref(), "disable" | "verify-full") {
                if tls_seen {
                    return Err(());
                }
                tls_seen = true;
                if value == "disable" {
                    fields.tls = Tls::Disable;
                }
            } else {
                if key.is_empty()
                    || key.len() > 64
                    || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                {
                    return Err(());
                }
                ignored.push(key.into_owned());
            }
        }
        let password = url.password().map(decode).transpose()?.unwrap_or_default();
        if !fields.valid() || password.contains('\0') {
            return Err(());
        }
        self.imported = (!password.is_empty()).then(|| (Uuid::new_v4(), password));
        let mut view = json!(fields);
        view["token"] = json!(self.imported.as_ref().map(|(id, _)| id));
        view["ignored"] = json!(ignored);
        Ok(view)
    }

    fn commit(&mut self, next: Directory, selected: Option<Uuid>) -> Result<Value, ()> {
        let profiles = next.summaries()?;
        self.vault
            .write(&serde_json::to_vec(&next).map_err(|_| ())?)?;
        self.directory = next;
        self.imported = None;
        Ok(json!({"profiles":profiles,"profileId":selected}))
    }

    pub fn handle(
        &mut self,
        body: &Value,
        test: impl FnOnce(Connection) -> Result<String, ()>,
    ) -> Result<Value, ()> {
        let command = Command::deserialize(body).map_err(|_| ())?;
        match command {
            Command::Profiles {} => Ok(json!(self.directory.summaries()?)),
            Command::UseUrl { url } => self.use_url(url),
            Command::Discard { token } => {
                if self.imported.as_ref().is_some_and(|(id, _)| *id == token) {
                    self.imported = None;
                }
                Ok(Value::Null)
            }
            Command::Remove { edit_id } | Command::Forget { edit_id } => {
                let id = self.directory.lookup(edit_id)?;
                let mut next = self.directory.clone();
                if matches!(command, Command::Remove { .. }) {
                    next.profiles.remove(&id);
                    next.preferences.retain(|p| p.id != id);
                } else {
                    let p = next.profiles.get_mut(&id).ok_or(())?;
                    p.connection.password.clear();
                    p.edit_id = Uuid::new_v4();
                }
                self.commit(next, None)
            }
            Command::Test(draft) => self.apply(draft, Some(test)),
            Command::Save(draft) => self.apply(draft, None::<fn(Connection) -> Result<String, ()>>),
        }
    }

    fn apply(
        &mut self,
        draft: Draft,
        test: Option<impl FnOnce(Connection) -> Result<String, ()>>,
    ) -> Result<Value, ()> {
        let Draft {
            fields,
            edit_id,
            token,
            password,
            ca,
            read_only,
            confirmed,
        } = draft;
        if !fields.valid()
            || ca.as_ref().is_some_and(|cert| {
                cert.pem.is_empty()
                    || cert.pem.len() > 262144
                    || cert.pem.contains('\0')
                    || cert.name.len() > 255
                    || cert.name.contains(char::is_control)
            })
        {
            return Err(());
        }
        let id = edit_id
            .map(|key| self.directory.lookup(key))
            .transpose()?
            .unwrap_or_else(Uuid::new_v4);
        let previous = self.directory.profiles.get(&id);
        let old = previous.map(|p| &p.connection);
        let mut conn = Connection {
            fields,
            password: String::new(),
            ca: ca.or_else(|| old.and_then(|c| c.ca.clone())),
        };
        let mut reused = false;
        conn.password = match (password, token, old) {
            (Some(value), _, _) => value,
            (None, Some(key), None) => self
                .imported
                .as_ref()
                .filter(|(k, _)| *k == key)
                .ok_or(())?
                .1
                .clone(),
            (None, None, Some(original)) => {
                // A renderer cannot redirect a stored password by editing the test destination.
                if !original.password.is_empty() && !original.same_endpoint(&conn) {
                    return Err(());
                }
                reused = true;
                original.password.clone()
            }
            _ => return Err(()),
        };
        if conn.password.len() > 16384 || conn.password.contains('\0') {
            return Err(());
        }
        if !confirmed && !reused && !conn.password.is_empty() && conn.password.chars().count() < 8 {
            return Ok(json!({"weak":true}));
        }
        if let Some(test) = test {
            let role = conn.fields.role.clone();
            return Ok(match test(conn) {
                Ok(actual) if role.is_empty() || actual == role => {
                    json!({"connected":true,"role":(!role.is_empty()).then_some(actual)})
                }
                _ => json!({"connected":false,"role":null}),
            });
        }
        if conn.fields.name.trim().is_empty()
            || self
                .directory
                .profiles
                .iter()
                .any(|(key, p)| *key != id && p.connection.fields.name == conn.fields.name)
        {
            return Err(());
        }
        let revision = previous
            .filter(|p| p.connection.same_destination(&conn))
            .map(|p| p.destination_revision)
            .unwrap_or_else(Uuid::new_v4);
        let mut next = self.directory.clone();
        next.profiles.insert(
            id,
            Profile {
                connection: conn,
                destination_revision: revision,
                edit_id: Uuid::new_v4(),
            },
        );
        if let Some(pref) = next.preferences.iter_mut().find(|p| p.id == id) {
            pref.read_only = read_only;
        } else {
            next.preferences.push(Preference { id, read_only });
        }
        self.commit(next, Some(id))
    }
}
