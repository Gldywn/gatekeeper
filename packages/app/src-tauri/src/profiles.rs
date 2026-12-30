use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use uuid::Uuid;

#[cfg(test)]
mod tests;

use crate::connection::{Certificate, Connection, Fields, Signer, Tls};
use crate::trust::{Choice, Refusal, Trial, Trust};

// Only the native editor owns these values. Connection is also the driver payload.
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Setup {
    pub steps: Vec<Step>,
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Step {
    pub line: String,
    pub keep: bool,
}

impl Setup {
    pub(crate) fn valid(&self) -> bool {
        !self.steps.is_empty()
            && self.steps.iter().all(|step| {
                !step.line.trim().is_empty()
                    && step.line.len() <= 65536
                    && !step
                        .line
                        .contains(['\0', '\r', '\n', '\u{2028}', '\u{2029}'])
            })
    }
}

#[derive(Clone, Deserialize)]
struct Profile {
    destination_revision: Uuid,
    #[serde(default)]
    databases: BTreeMap<String, Database>,
    #[serde(skip)]
    active: Option<String>,
    #[serde(skip, default = "Uuid::new_v4")]
    activation: Uuid,
    edit_id: Uuid,
    #[serde(alias = "prepared", deserialize_with = "saved_connection")]
    connection: Connection,
    setup: Option<Setup>,
    // Says that a person trusted this authority, and what it called itself. An older build ignores
    // it and sees an ordinary certificate file.
    trusted: Option<Signer>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Database {
    revision: Uuid,
    settings: Settings,
}

impl Profile {
    fn revision(&self) -> Uuid {
        self.active
            .as_ref()
            .map_or(self.destination_revision, |name| {
                self.databases[name].revision
            })
    }

    fn settings<'a>(&'a self, pref: &'a Preference) -> &'a Settings {
        self.active
            .as_ref()
            .map_or(&pref.settings, |name| &self.databases[name].settings)
    }

    fn target(&self, pref: &Preference, tag: Option<&Tag>) -> Value {
        let revisions = std::iter::once(self.destination_revision)
            .chain(self.databases.values().map(|db| db.revision))
            .collect::<Vec<_>>();
        json!({"profileId":pref.id,"destinationRevision":self.revision(),"activation":self.activation,
            "revisions":revisions,"name":self.connection.fields.name,"tag":tag.map(|t| &t.name),
            "schemaAccess":self.settings(pref).schema_access,"readOnly":pref.read_only})
    }
}

// Earlier builds saved a read role that no longer exists. Drop it here only,
// so a draft from the window still fails on an unknown field.
fn saved_connection<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Connection, D::Error> {
    let mut value = Value::deserialize(input)?;
    if let Some(fields) = value.get_mut("fields").and_then(Value::as_object_mut) {
        fields.remove("role");
    }
    serde_json::from_value(value).map_err(serde::de::Error::custom)
}

impl Serialize for Profile {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        // An older reader requires "connection" and ignores unknown profile
        // fields. It must not bypass setup on a protected destination.
        let mut record = serializer.serialize_struct(
            "Profile",
            3 + usize::from(!self.databases.is_empty())
                + usize::from(self.setup.is_some())
                + usize::from(self.trusted.is_some()),
        )?;
        record.serialize_field("destination_revision", &self.destination_revision)?;
        record.serialize_field("edit_id", &self.edit_id)?;
        if !self.databases.is_empty() {
            record.serialize_field("databases", &self.databases)?;
        }
        if let Some(setup) = &self.setup {
            record.serialize_field("prepared", &self.connection)?;
            record.serialize_field("setup", setup)?;
        } else {
            record.serialize_field("connection", &self.connection)?;
        }
        if let Some(signer) = &self.trusted {
            record.serialize_field("trusted", signer)?;
        }
        record.end()
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct Preference {
    id: Uuid,
    // Directory order determines the startup fallback, initials and agent targets.
    #[serde(skip_serializing_if = "Option::is_none")]
    rail_position: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tag_id: Option<Uuid>,
    #[serde(default = "protected")]
    read_only: bool,
    #[serde(default)]
    settings: Settings,
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Tag {
    id: Uuid,
    pub(crate) name: String,
    pub(crate) color: Color,
}

fn capitalized(text: &str) -> Result<String, ()> {
    let mut chars = text.trim().chars();
    let first = chars.next().ok_or(())?;
    Ok(format!("{}{}", first.to_uppercase(), chars.as_str()))
}

fn valid_tag(name: &str) -> bool {
    !name.is_empty() && name.trim() == name && name.chars().count() <= 16
        && !name.contains(['(', ')', ','])
        && !name.contains(|c: char| c.is_control() || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
pub(crate) enum Color {
    #[default]
    Graphite,
    Honey,
    Rose,
    Mint,
    Sky,
    Iris,
}

impl Color {
    pub(crate) fn rgb(self) -> u32 {
        match self {
            Self::Graphite => 0xbdbfca,
            Self::Honey => 0xf6c56f,
            Self::Rose => 0xff968c,
            Self::Mint => 0x83d7b8,
            Self::Sky => 0x8fc6ff,
            Self::Iris => 0xc3a7ff,
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    schema_access: bool,
    // Older builds still require these fields when opening a saved directory.
    pii_flagging: bool,
    client_flagging: bool,
    recently_resolved: u8,
    #[serde(default)]
    auto_stop_minutes: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    setup_step: Option<u8>,
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            schema_access: false,
            pii_flagging: true,
            client_flagging: true,
            recently_resolved: 20,
            auto_stop_minutes: 0,
            setup_step: None,
            extra: BTreeMap::new(),
        }
    }
}

// Keep the ordered preferences out of the destination. One Keychain update commits both.
#[derive(Clone, Default, Deserialize, Serialize)]
struct Directory {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tags: Vec<Tag>,
    #[serde(default)]
    archive_created: bool,
    profiles: BTreeMap<Uuid, Profile>,
    preferences: Vec<Preference>,
    #[serde(default)]
    pub(crate) relay: crate::service::Registry,
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

struct Staged {
    id: Uuid,
    expected: Uuid,
    active: Option<String>,
    activation: Uuid,
}

pub struct Profiles {
    vault: Vault,
    archive: Vault,
    history_key: Option<[u8; 32]>,
    directory: Directory,
    staged: Option<Staged>,
    imported: Option<(Uuid, Connection)>,
    trust: Trust,
}

pub enum Response {
    Done(Value),
    Probe(Box<Trial>),
}

impl Response {
    /// What a command that tests nothing answered.
    #[cfg(test)]
    pub(crate) fn finish<T>(self, unexpected: impl FnOnce(Connection) -> T) -> Value {
        match self {
            Self::Done(value) => value,
            Self::Probe(trial) => {
                unexpected(trial.connection);
                unreachable!()
            }
        }
    }
}

// A declined Keychain prompt is the one failure the person can undo by trying again.
#[derive(Debug, PartialEq)]
pub enum OpenError {
    Refused,
    Other,
}

#[cfg(not(any(test, feature = "proof")))]
struct Vault(String);

#[cfg(not(any(test, feature = "proof")))]
impl Vault {
    const SERVICE: &str = "dev.trygatekeeper.desktop.profiles";

    fn read(&self) -> Result<Option<Vec<u8>>, OpenError> {
        match security_framework::passwords::get_generic_password(Self::SERVICE, &self.0) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.code() == -25300 => Ok(None), // errSecItemNotFound
            // errSecUserCanceled and errSecAuthFailed answer a declined access prompt.
            Err(error) if matches!(error.code(), -128 | -25293) => Err(OpenError::Refused),
            Err(_) => Err(OpenError::Other),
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
    fn read(&self) -> Result<Option<Vec<u8>>, OpenError> {
        match std::fs::read(&self.0) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err(OpenError::Other),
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
    tag_id: Option<Uuid>,
    edit_id: Option<Uuid>,
    token: Option<Uuid>,
    password: Option<String>,
    ca: Option<Certificate>,
    // An authority proven in this form. The window never sends its certificate.
    trusted: Option<Uuid>,
    test_id: Option<Uuid>,
    #[serde(default)]
    forget_ca: bool,
    offer: Option<Uuid>,
    proposed: Option<String>,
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
    OrderConnections {
        profile_ids: Vec<Uuid>,
    },
    Tags {},
    SaveTag {
        id: Option<Uuid>,
        name: String,
        color: Color,
    },
    DeleteTag {
        id: Uuid,
    },
    Settings {
        edit_id: Uuid,
        settings: Settings,
    },
    UseUrl {
        url: String,
    },
    Discard {
        token: Uuid,
    },
    Test(Draft),
    Trust(Draft),
    Save(Draft),
    Remove {
        edit_id: Uuid,
    },
    Forget {
        edit_id: Uuid,
    },
}

impl Command {
    // The host asks for a real click on `trust` alone, so no other command may carry an offer.
    fn parse(body: &Value) -> Result<Self, ()> {
        let command = Self::deserialize(body).map_err(|_| ())?;
        let consistent = match &command {
            Self::Trust(draft) => draft.offer.is_some(),
            Self::Test(draft) | Self::Save(draft) => {
                draft.offer.is_none() && draft.proposed.is_none()
            }
            _ => true,
        };
        consistent.then_some(command).ok_or(())
    }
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

/// The closest mode that is never weaker than what the URL asks, and whether it is the same one.
fn url_tls(key: &str, value: &str) -> (Tls, bool) {
    match (key, value) {
        ("sslmode", "disable") | ("ssl", "false" | "0") => (Tls::Disable, true),
        // libpq reads ssl=true as sslmode=require.
        ("sslmode", "require") | ("ssl", "true" | "1") => (Tls::Require, true),
        ("sslmode", "allow" | "prefer") => (Tls::Require, false),
        ("sslmode", "verify-full") => (Tls::VerifyFull, true),
        // verify-ca, and any value nobody can judge.
        _ => (Tls::VerifyFull, false),
    }
}

impl Connection {
    fn same_login(&self, other: &Self) -> bool {
        let a = &self.fields;
        let b = &other.fields;
        a.host == b.host
            && a.server_name == b.server_name
            && a.port == b.port
            && a.user == b.user
            && self.ca.as_ref().map(|v| &v.pem) == other.ca.as_ref().map(|v| &v.pem)
    }

    fn same_endpoint(&self, other: &Self) -> bool {
        self.same_login(other) && self.fields.tls == other.fields.tls
    }

    pub(crate) fn same_destination(&self, other: &Self) -> bool {
        self.same_endpoint(other) && self.fields.database == other.fields.database
    }
}

fn protected() -> bool {
    true
}

impl Directory {
    fn tag(&self, pref: &Preference) -> Option<&Tag> {
        let id = pref.tag_id?;
        self.tags.iter().find(|t| t.id == id)
    }

    fn label(&self, pref: &Preference) -> String {
        let name = &self.profiles[&pref.id].connection.fields.name;
        match (self.tag(pref), pref.read_only) {
            (None, false) => name.clone(),
            (None, true) => format!("{name} (read-only)"),
            (Some(tag), false) => format!("{name} ({})", tag.name),
            (Some(tag), true) => format!("{name} ({}, read-only)", tag.name),
        }
    }

    // A literal name in an existing directory can already look like a protected label.
    // Let the person fix one collision at a time without blocking unrelated edits.
    fn conflict(&self, before: &Directory) -> Option<String> {
        self.preferences.iter().find_map(|p| {
            let label = self.label(p);
            let name = &self.profiles[&p.id].connection.fields.name;
            if before.preferences.iter().any(|old| {
                old.id == p.id
                    && before.profiles[&old.id].connection.fields.name == *name
                    && before.label(old) == label
            }) {
                return None;
            }
            self.preferences
                .iter()
                .any(|other| {
                    let literal = &self.profiles[&other.id].connection.fields.name;
                    let target = self.label(other);
                    other.id != p.id
                        && (target == label
                            || (literal != name && (*literal == label || *name == target)))
                })
                .then_some(label)
        })
    }

    fn summaries(&self) -> Result<Vec<Value>, ()> {
        if self.profiles.len() != self.preferences.len() {
            return Err(());
        }
        let mut ids = std::collections::BTreeSet::new();
        let mut names = std::collections::BTreeSet::new();
        if self
            .tags
            .iter()
            .any(|t| !ids.insert(t.id) || !names.insert(&t.name) || !valid_tag(&t.name))
        {
            return Err(());
        }
        let mut seen = std::collections::BTreeSet::new();
        self.preferences
            .iter()
            .map(|pref| {
                let item = self.profiles.get(&pref.id).ok_or(())?;
                let c = &item.connection;
                if !seen.insert(pref.id)
                    || pref.tag_id.is_some_and(|id| !ids.contains(&id))
                    || !c.fields.valid()
                    || item.setup.as_ref().is_some_and(|setup| !setup.valid())
                {
                    return Err(());
                }
                let mut view = serde_json::to_value(&c.fields).map_err(|_| ())?;
                view["profileId"] = json!(pref.id);
                if let Some(position) = pref.rail_position {
                    view["railPosition"] = json!(position);
                }
                view["destinationRevision"] = json!(item.revision());
                view["activation"] = json!(item.activation);
                view["defaultDatabase"] = json!(c.fields.database);
                if let Some(name) = &item.active {
                    view["database"] = json!(name);
                }
                view["editId"] = json!(item.edit_id);
                view["readOnly"] = json!(pref.read_only);
                view["tag"] = json!(self.tag(pref));
                view["settings"] = json!(Settings {
                    extra: BTreeMap::new(),
                    ..item.settings(pref).clone()
                });
                view["hasPassword"] = json!(!c.password.is_empty());
                view["caName"] = json!(c.ca.as_ref().map(|ca| &ca.name));
                view["trusted"] = json!(item.trusted);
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
    pub fn open(root: &std::path::Path, installation: Uuid) -> Result<Self, OpenError> {
        #[cfg(not(any(test, feature = "proof")))]
        let (vault, archive) = {
            let _ = root;
            (
                Vault(installation.to_string()),
                Vault(format!("{installation}-archive")),
            )
        };
        #[cfg(any(test, feature = "proof"))]
        let (vault, archive) = (
            Vault(root.join(format!("synthetic-{installation}"))),
            Vault(root.join(format!("synthetic-{installation}-archive"))),
        );
        let mut directory = match vault.read()? {
            Some(data) => {
                serde_json::from_slice::<Directory>(&data).map_err(|_| OpenError::Other)?
            }
            None => Directory::default(),
        };
        directory.relay.refresh_models();
        // Flatten preserves unknown settings. A former connection color must not survive as one.
        for pref in &mut directory.preferences {
            pref.settings.extra.remove("color");
        }
        directory.summaries().map_err(|()| OpenError::Other)?;
        Ok(Self {
            vault,
            archive,
            history_key: None,
            staged: None,
            directory,
            imported: None,
            trust: Trust::default(),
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
        let database = decode(url.path().strip_prefix('/').ok_or(())?)?
            .trim_matches([' ', '\t'])
            .to_owned();
        let mut fields = Fields {
            name: database.clone(),
            database,
            host: host.to_owned(),
            server_name: String::new(),
            port: url.port().unwrap_or(5432),
            user: decode(url.username())?.trim_matches([' ', '\t']).to_owned(),
            tls: Tls::VerifyFull,
        };
        let mut ignored = Vec::new();
        let mut asked = None;
        let mut names_ca = false;
        for (key, value) in url.query_pairs() {
            if matches!(key.as_ref(), "ssl" | "sslmode") {
                let (tls, exact) = url_tls(&key, &value);
                asked = Some(match asked {
                    // One option turns TLS on and another turns it off.
                    Some(seen) if (seen == Tls::Disable) != (tls == Tls::Disable) => {
                        return Err(());
                    }
                    Some(Tls::VerifyFull) => Tls::VerifyFull,
                    _ => tls,
                });
                if exact {
                    continue;
                }
            }
            names_ca |= key == "sslrootcert";
            if key.is_empty()
                || key.len() > 64
                || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            {
                return Err(());
            }
            ignored.push(key.into_owned());
        }
        // With a CA file, libpq checks the server even in require.
        if names_ca && asked != Some(Tls::Disable) {
            asked = Some(Tls::VerifyFull);
        }
        fields.tls = asked.unwrap_or(fields.tls);
        let password = url.password().map(decode).transpose()?.unwrap_or_default();
        if !fields.valid() || password.contains('\0') {
            return Err(());
        }
        self.imported = (!password.is_empty()).then(|| {
            (
                Uuid::new_v4(),
                Connection {
                    pinned: false,
                    change_user: None,
                    fields: fields.clone(),
                    password,
                    ca: None,
                },
            )
        });
        let mut view = json!(fields);
        view["token"] = json!(self.imported.as_ref().map(|(id, _)| id));
        view["ignored"] = json!(ignored);
        Ok(view)
    }

    pub(crate) fn current(&self, id: Uuid, revision: Uuid) -> Option<Connection> {
        let profile = self
            .directory
            .profiles
            .get(&id)
            .filter(|p| p.revision() == revision)?;
        let mut connection = profile.connection.clone();
        if let Some(name) = &profile.active {
            connection.fields.database.clone_from(name);
            connection.change_user = None;
        }
        Some(connection)
    }

    pub(crate) fn activation(&self, id: Uuid) -> Option<Uuid> {
        self.directory.profiles.get(&id).map(|p| p.activation)
    }

    pub(crate) fn database(&self, id: Uuid, revision: Uuid) -> Option<&str> {
        let p = self.directory.profiles.get(&id)?;
        if p.destination_revision == revision {
            return Some(&p.connection.fields.database);
        }
        p.databases
            .iter()
            .find_map(|(name, db)| (db.revision == revision).then_some(name.as_str()))
    }

    pub(crate) fn default_database(&self, id: Uuid) -> Option<&str> {
        Some(&self.directory.profiles.get(&id)?.connection.fields.database)
    }

    // Only the durable database identity and settings are saved. The service
    // must accept the new activation before the host exposes it to the window.
    pub(crate) fn stage(&mut self, id: Uuid, name: String) -> Result<Value, ()> {
        let mut p = self.directory.profiles.get(&id).ok_or(())?.clone();
        if name == p.connection.fields.database {
            p.active = None;
        } else {
            if !p.databases.contains_key(&name) {
                p.databases.insert(
                    name.clone(),
                    Database {
                        revision: Uuid::new_v4(),
                        settings: Settings {
                            auto_stop_minutes: 5,
                            ..Settings::default()
                        },
                    },
                );
                let mut next = self.directory.clone();
                next.profiles.insert(id, p.clone());
                self.persist(next)?;
            }
            p.active = Some(name);
        }
        let expected = p.activation;
        p.activation = Uuid::new_v4();
        let pref = self
            .directory
            .preferences
            .iter()
            .find(|p| p.id == id)
            .ok_or(())?;
        let target = p.target(pref, self.directory.tag(pref));
        self.staged = Some(Staged {
            id,
            expected,
            active: p.active,
            activation: p.activation,
        });
        Ok(target)
    }

    pub(crate) fn finish_switch(&mut self, receipt: &Value) -> Option<Uuid> {
        let Staged {
            id,
            expected,
            active,
            activation,
        } = self.staged.take()?;
        let profile = self.directory.profiles.get_mut(&id)?;
        if *receipt != json!(activation) || profile.activation != expected {
            return None;
        }
        profile.active = active;
        profile.activation = activation;
        profile.edit_id = Uuid::new_v4();
        Some(id)
    }

    pub(crate) fn lookup(&self, edit: Uuid) -> Result<Uuid, ()> {
        self.directory.lookup(edit)
    }

    pub(crate) fn edit_id(&self, id: Uuid) -> Option<Uuid> {
        self.directory.profiles.get(&id).map(|p| p.edit_id)
    }

    pub(crate) fn setup(&self, id: Uuid) -> Option<&Setup> {
        self.directory.profiles.get(&id)?.setup.as_ref()
    }

    pub(crate) fn has_connections(&self) -> bool {
        !self.directory.profiles.is_empty()
    }

    pub(crate) fn configured(&self) -> impl Iterator<Item = (Uuid, Uuid)> + '_ {
        self.directory
            .profiles
            .iter()
            .filter_map(|(&id, p)| p.setup.as_ref().map(|_| (id, p.revision())))
    }

    pub(crate) fn revision(&self, id: Uuid) -> Option<Uuid> {
        self.directory.profiles.get(&id).map(Profile::revision)
    }

    pub(crate) fn color(&self, id: Uuid) -> Color {
        self.tag(id).map(|t| t.color).unwrap_or_default()
    }

    pub(crate) fn tag(&self, id: Uuid) -> Option<&Tag> {
        self.directory
            .tag(self.directory.preferences.iter().find(|p| p.id == id)?)
    }

    pub(crate) fn label(&self, id: Uuid) -> Option<String> {
        self.directory
            .preferences
            .iter()
            .find(|p| p.id == id)
            .map(|p| self.directory.label(p))
    }

    pub(crate) fn read_only(&self, id: Uuid) -> bool {
        self.directory
            .preferences
            .iter()
            .find(|p| p.id == id)
            .is_none_or(|p| p.read_only)
    }

    pub(crate) fn auto_stop_ms(&self, id: Uuid) -> Option<u32> {
        self.directory
            .preferences
            .iter()
            .find(|p| p.id == id)
            .map(|p| u32::from(self.directory.profiles[&id].settings(p).auto_stop_minutes) * 60_000)
    }

    pub(crate) fn shares_schema(&self, id: Uuid) -> bool {
        self.directory
            .preferences
            .iter()
            .any(|pref| pref.id == id && self.directory.profiles[&id].settings(pref).schema_access)
    }

    pub(crate) fn targets(&self) -> Value {
        Value::Array(
            self.directory
                .preferences
                .iter()
                .map(|pref| {
                    let p = &self.directory.profiles[&pref.id];
                    p.target(pref, self.directory.tag(pref))
                })
                .collect(),
        )
    }

    pub(crate) fn registry(&self) -> &crate::service::Registry {
        &self.directory.relay
    }

    pub(crate) fn archive_key(&mut self, create: bool) -> Option<[u8; 32]> {
        // A build that predates history may rewrite the profile directory.
        // Keep the key in an independent item and never replace a missing or malformed one.
        let key = match self.history_key {
            Some(key) => key,
            None => match self.archive.read().ok()? {
                Some(data) => data.try_into().ok()?,
                None if create && !self.directory.archive_created => {
                    let mut key = [0; 32];
                    unsafe { libc::arc4random_buf(key.as_mut_ptr().cast(), key.len()) };
                    self.archive.write(&key).ok()?;
                    key
                }
                None => return None,
            },
        };
        if create && !self.directory.archive_created {
            let mut next = self.directory.clone();
            next.archive_created = true;
            self.vault.write(&serde_json::to_vec(&next).ok()?).ok()?;
            self.directory = next;
        }
        // Avoid another Keychain prompt while the service is renewing leases.
        self.history_key = Some(key);
        Some(key)
    }

    pub(crate) fn save_registry(&mut self, relay: crate::service::Registry) -> Result<(), ()> {
        let mut next = self.directory.clone();
        next.relay = relay;
        self.vault
            .write(&serde_json::to_vec(&next).map_err(|_| ())?)?;
        self.directory = next;
        Ok(())
    }

    fn commit(&mut self, next: Directory, selected: Option<Uuid>) -> Result<Value, ()> {
        let profiles = self.persist(next)?;
        self.imported = None;
        self.trust = Trust::default();
        Ok(json!({"profiles":profiles,"profileId":selected}))
    }

    // A shared tag can change while the editor still owns a URL token or a successful test.
    fn persist(&mut self, next: Directory) -> Result<Vec<Value>, ()> {
        let profiles = next.summaries()?;
        self.vault
            .write(&serde_json::to_vec(&next).map_err(|_| ())?)?;
        self.directory = next;
        Ok(profiles)
    }

    fn save_tags(&mut self, next: Directory, id: Uuid) -> Result<Value, ()> {
        if let Some(conflict) = next.conflict(&self.directory) {
            return Ok(json!({"conflict":conflict}));
        }
        let profiles = self.persist(next)?;
        Ok(json!({"profiles":profiles,"profileId":null,"tags":self.directory.tags,"id":id}))
    }

    pub(crate) fn prepare(
        &mut self,
        body: &Value,
        running: impl Fn(Uuid) -> bool,
    ) -> Result<Response, ()> {
        let command = Command::parse(body)?;
        match command {
            Command::Profiles {} => Ok(json!(self.directory.summaries()?)),
            Command::OrderConnections { profile_ids } => {
                if profile_ids.len() != self.directory.preferences.len() {
                    return Err(());
                }
                let positions: BTreeMap<_, _> = profile_ids.into_iter().zip(0..).collect();
                let mut next = self.directory.clone();
                for pref in &mut next.preferences {
                    pref.rail_position = Some(*positions.get(&pref.id).ok_or(())?);
                }
                // A reply with profiles would publish a connection edit and invalidate prompts.
                self.persist(next)?;
                Ok(Value::Null)
            }
            Command::Tags {} => Ok(json!(self.directory.tags)),
            Command::SaveTag { id, name, color } => {
                let mut next = self.directory.clone();
                let name = capitalized(&name)?;
                let id = if let Some(id) = id {
                    let tag = next.tags.iter_mut().find(|t| t.id == id).ok_or(())?;
                    *tag = Tag { id, name, color };
                    id
                } else {
                    let id = Uuid::new_v4();
                    next.tags.push(Tag { id, name, color });
                    id
                };
                self.save_tags(next, id)
            }
            Command::DeleteTag { id } => {
                let mut next = self.directory.clone();
                let index = next.tags.iter().position(|t| t.id == id).ok_or(())?;
                next.tags.remove(index);
                for pref in &mut next.preferences {
                    if pref.tag_id == Some(id) {
                        pref.tag_id = None;
                    }
                }
                self.save_tags(next, id)
            }
            Command::Settings {
                edit_id,
                mut settings,
            } => {
                if !settings.extra.is_empty()
                    || !matches!(settings.recently_resolved, 10 | 20 | 50)
                    || !matches!(settings.auto_stop_minutes, 0 | 1 | 5 | 15 | 30)
                {
                    return Err(());
                }
                let id = self.directory.lookup(edit_id)?;
                let mut next = self.directory.clone();
                let profile = next.profiles.get_mut(&id).ok_or(())?;
                let prior = if let Some(name) = &profile.active {
                    &mut profile.databases.get_mut(name).ok_or(())?.settings
                } else {
                    &mut next
                        .preferences
                        .iter_mut()
                        .find(|p| p.id == id)
                        .ok_or(())?
                        .settings
                };
                if prior.setup_step == Some(1) && settings.setup_step == Some(1) {
                    // Enabling access elsewhere also answers the pending question.
                    if settings.schema_access {
                        settings.setup_step = Some(2);
                    }
                } else if settings.setup_step.is_some()
                    && (prior.setup_step.is_none() || !matches!(settings.setup_step, Some(2 | 3)))
                {
                    return Err(());
                }
                settings.extra = std::mem::take(&mut prior.extra);
                *prior = settings;
                next.profiles.get_mut(&id).ok_or(())?.edit_id = Uuid::new_v4();
                self.commit(next, Some(id))
            }
            Command::UseUrl { url } => Ok(self
                .use_url(url)
                .unwrap_or_else(|()| json!({"invalid":"url"}))),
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
                    if running(id) {
                        return Ok(Response::Done(json!({"running":true})));
                    }
                    next.profiles.remove(&id);
                    next.preferences.retain(|p| p.id != id);
                } else {
                    let p = next.profiles.get_mut(&id).ok_or(())?;
                    p.connection.password.clear();
                    p.connection.change_user = None;
                    p.edit_id = Uuid::new_v4();
                }
                self.commit(next, None)
            }
            Command::Test(draft) => return self.apply(draft, true, None, running),
            Command::Trust(draft) => return self.apply(draft, true, None, running),
            Command::Save(draft) => return self.apply(draft, false, None, running),
        }
        .map(Response::Done)
    }

    pub(crate) fn settle(
        &mut self,
        trial: Trial,
        outcome: Result<Option<String>, Refusal>,
    ) -> Value {
        self.trust.settle(trial, outcome)
    }

    pub(crate) fn forget_trials(&mut self) {
        self.trust = Trust::default();
    }

    pub(crate) fn prepare_editor(
        &mut self,
        body: &Value,
        setup: Option<Setup>,
        running: impl Fn(Uuid) -> bool,
    ) -> Result<Response, ()> {
        match Command::parse(body)? {
            Command::Test(draft) | Command::Trust(draft) => {
                self.apply(draft, true, Some(setup), running)
            }
            Command::Save(draft) => self.apply(draft, false, Some(setup), running),
            _ => Err(()),
        }
    }

    fn apply(
        &mut self,
        draft: Draft,
        test: bool,
        native: Option<Option<Setup>>,
        running: impl Fn(Uuid) -> bool,
    ) -> Result<Response, ()> {
        let Draft {
            mut fields,
            tag_id,
            edit_id,
            token,
            password,
            ca,
            trusted,
            test_id,
            forget_ca,
            offer,
            proposed,
            read_only,
            confirmed,
        } = draft;
        if !test {
            fields.name = capitalized(&fields.name)?;
        }
        if let Some(field) = fields.invalid_field() {
            return Ok(Response::Done(json!({"invalid":field})));
        }
        if ca.as_ref().is_some_and(|cert| {
            cert.pem.is_empty()
                || cert.pem.len() > 262144
                || cert.pem.contains('\0')
                || cert.name.len() > 255
                || cert.name.contains(char::is_control)
        }) {
            return Ok(Response::Done(json!({"invalid":"ca"})));
        }
        let id = edit_id
            .map(|key| self.directory.lookup(key))
            .transpose()?
            .unwrap_or_else(Uuid::new_v4);
        let previous = self.directory.profiles.get(&id);
        let setup = match native {
            Some(setup) => setup,
            None if previous.is_some_and(|p| p.setup.is_some()) => return Err(()),
            None => None,
        };
        if setup.as_ref().is_some_and(|s| !s.valid()) {
            return Err(());
        }
        let old = previous.map(|p| &p.connection);
        // The form hides the verification settings in require. Keep them for a return to
        // verify-full without carrying a trusted name to a different address.
        if fields.tls == Tls::Require {
            if ca.is_some() || trusted.is_some() || !fields.server_name.is_empty() {
                return Err(());
            }
            if let Some(saved) = old
                && saved.fields.host == fields.host
                && saved.fields.port == fields.port
            {
                fields.server_name.clone_from(&saved.fields.server_name);
            }
        }
        // An empty one proves nothing, so it never counts for a proof.
        let typed = password.as_ref().is_some_and(|p| !p.is_empty());
        let (ca, signer) = self.trust.authority(
            Choice {
                ca,
                trusted,
                forget: forget_ca,
            },
            previous.map(|p| (&p.connection, p.trusted.as_ref())),
            edit_id.map(|_| id),
            &fields,
        )?;
        let mut conn = Connection {
            pinned: false,
            change_user: None,
            fields,
            password: String::new(),
            ca,
        };
        let mut reused = false;
        conn.password = match (password, token, old) {
            (Some(value), _, _) => value,
            (None, Some(key), None) => self
                .imported
                .as_ref()
                .filter(|(k, original)| *k == key && original.same_login(&conn))
                .ok_or(())?
                .1
                .password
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
            return Ok(Response::Done(json!({"invalid":"password"})));
        }
        if !confirmed && !reused && !conn.password.is_empty() && conn.password.chars().count() < 8 {
            return Ok(Response::Done(json!({"weak":true})));
        }
        if test {
            let profile = edit_id.map(|_| id);
            let trial = match offer {
                Some(offer) => self
                    .trust
                    .prove(offer, proposed, profile, conn, setup, typed)?,
                None => self
                    .trust
                    .test(profile, conn, setup, typed, signer.as_ref()),
            };
            return Ok(Response::Probe(Box::new(trial)));
        }
        let unchanged =
            previous.filter(|p| p.connection.same_destination(&conn) && p.setup == setup);
        conn.change_user = match test_id {
            Some(test) => self
                .trust
                .change_user(test, edit_id.map(|_| id), &conn, &setup)?,
            None => unchanged
                .filter(|p| p.connection.password == conn.password)
                .and_then(|p| p.connection.change_user.clone()),
        };
        let revision = unchanged
            .map(|p| p.destination_revision)
            .unwrap_or_else(Uuid::new_v4);
        if previous.is_some_and(|p| p.destination_revision != revision) && running(id) {
            return Ok(Response::Done(json!({"running":true})));
        }
        let mut next = self.directory.clone();
        next.profiles.insert(
            id,
            Profile {
                databases: unchanged.map(|p| p.databases.clone()).unwrap_or_default(),
                active: unchanged.and_then(|p| p.active.clone()),
                activation: unchanged.map(|p| p.activation).unwrap_or_else(Uuid::new_v4),
                connection: conn,
                setup,
                trusted: signer,
                destination_revision: revision,
                edit_id: Uuid::new_v4(),
            },
        );
        // Settings::default also decodes old connections, which keep Never.
        let fresh = Settings {
            auto_stop_minutes: 5,
            setup_step: self.directory.profiles.is_empty().then_some(1),
            ..Settings::default()
        };
        if let Some(pref) = next.preferences.iter_mut().find(|p| p.id == id) {
            pref.tag_id = tag_id;
            pref.read_only = read_only;
            if previous.is_none_or(|p| p.destination_revision != revision) {
                pref.settings = fresh;
            }
        } else {
            next.preferences.push(Preference {
                id,
                rail_position: None,
                tag_id,
                read_only,
                settings: fresh,
                extra: BTreeMap::new(),
            });
        }
        if next.conflict(&self.directory).is_some() {
            return Err(());
        }
        self.commit(next, Some(id)).map(Response::Done)
    }
}
