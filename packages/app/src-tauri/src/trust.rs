//! The certificate a person can trust from the connection form. It stays in memory until Save,
//! and the page only ever holds an identifier for it.

use crate::connection::{Cause, Certificate, Connection, Fields, Presented, Signer, Tls};
use crate::profiles::Setup;
use serde_json::{Value, json};
use uuid::Uuid;

#[cfg(test)]
mod tests;

/// Why a test in the form failed, and what the server showed when that can help.
pub struct Refusal {
    pub cause: Cause,
    pub certificate: Option<Box<Presented>>,
}

impl From<Cause> for Refusal {
    fn from(cause: Cause) -> Self {
        Self {
            cause,
            certificate: None,
        }
    }
}

/// What a test in the form may do. Openings never get one of these.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Check {
    /// The person chose a file. That is stronger evidence than a proof, so nothing replaces it.
    Chosen,
    /// Reads the certificate of a server that is not trusted.
    Read,
    /// A loopback host with no explicit TLS name may also need the server name.
    Names,
    /// Asks the server to recognize the password on the certificate it presents.
    Proof,
}

impl Check {
    /// The word that asks the child for more than a connection. A chosen file asks for nothing.
    pub(crate) fn mode(self) -> Option<&'static str> {
        match self {
            Self::Chosen => None,
            Self::Read => Some("certificate"),
            Self::Names => Some("names"),
            Self::Proof => Some("proof"),
        }
    }
}

#[derive(Clone)]
struct Candidate {
    signer: Signer,
    pem: String,
}

/// The draft one test ran on. Its answer is worth nothing for another draft.
#[derive(Clone)]
struct Tested {
    profile: Option<Uuid>,
    connection: Connection,
    setup: Option<Setup>,
    typed: bool,
}

pub struct Trial {
    id: Uuid,
    pub check: Check,
    pub connection: Connection,
    tested: Tested,
    candidate: Option<Candidate>,
    names: Vec<String>,
}

struct Offer {
    choices: Vec<(Uuid, Option<String>)>,
    tested: Tested,
    candidate: Option<Candidate>,
    names: Vec<String>,
}

struct Kept {
    id: Uuid,
    profile: Option<Uuid>,
    server: (String, u16, String),
    candidate: Candidate,
}

/// Belongs to one open form. A new test, another form and Save each forget what came before.
#[derive(Default)]
pub(crate) struct Trust {
    running: Option<Uuid>,
    offer: Option<Offer>,
    kept: Option<Kept>,
}

/// How a draft names its authority. Without any of these it keeps the saved one.
pub(crate) struct Choice {
    pub ca: Option<Certificate>,
    pub trusted: Option<Uuid>,
    pub forget: bool,
}

fn server(fields: &Fields) -> (String, u16, String) {
    (fields.host.clone(), fields.port, fields.server_name.clone())
}

impl Candidate {
    fn certificate(&self, fields: &Fields) -> Certificate {
        let name = if self.signer.self_signed {
            fields.verified_name()
        } else {
            &self.signer.name
        };
        Certificate {
            // Within the length accepted for a file name, whatever the script.
            name: name.chars().take(60).collect(),
            pem: self.pem.clone(),
        }
    }
}

impl Trust {
    /// The authority of a draft, with its description when a person trusted it.
    pub fn authority(
        &self,
        choice: Choice,
        saved: Option<(&Connection, Option<&Signer>)>,
        profile: Option<Uuid>,
        fields: &Fields,
    ) -> Result<(Option<Certificate>, Option<Signer>), ()> {
        match choice {
            Choice {
                ca: None,
                trusted: None,
                forget: false,
            } => Ok(match saved {
                // A trusted signer follows the address, whatever commands lead there. Another address
                // starts over.
                Some((conn, Some(_))) if server(&conn.fields) != server(fields) => (None, None),
                Some((conn, signer)) => (conn.ca.clone(), signer.cloned()),
                None => (None, None),
            }),
            Choice {
                ca: None,
                trusted: None,
                forget: true,
            } => Ok((None, None)),
            Choice {
                ca: Some(file),
                trusted: None,
                forget: false,
            } => Ok((Some(file), None)),
            Choice {
                ca: None,
                trusted: Some(id),
                forget: false,
            } => {
                let kept = self
                    .kept
                    .as_ref()
                    .filter(|k| {
                        k.id == id
                            && k.profile == profile
                            && k.server == server(fields)
                            && fields.tls == Tls::VerifyFull
                    })
                    .ok_or(())?;
                Ok((
                    Some(kept.candidate.certificate(fields)),
                    Some(kept.candidate.signer.clone()),
                ))
            }
            _ => Err(()),
        }
    }

    pub fn test(
        &mut self,
        profile: Option<Uuid>,
        connection: Connection,
        setup: Option<Setup>,
        typed: bool,
        signer: Option<&Signer>,
    ) -> Trial {
        self.offer = None;
        // Before connecting pins the address and fills in the TLS name. Only the original
        // form can tell an empty name from one the person chose.
        let fields = &connection.fields;
        let check = if fields.local()
            && fields.tls == Tls::VerifyFull
            && fields.server_name.is_empty()
            && signer.is_none()
        {
            Check::Names
        } else if connection.ca.is_some() && signer.is_none() {
            Check::Chosen
        } else {
            Check::Read
        };
        let tested = Tested {
            profile,
            connection: connection.clone(),
            setup,
            typed,
        };
        self.start(check, connection, tested, None)
    }

    /// One click, one attempt, on the draft and the commands that were tested and nothing else.
    pub fn prove(
        &mut self,
        id: Uuid,
        proposed: Option<String>,
        profile: Option<Uuid>,
        mut connection: Connection,
        setup: Option<Setup>,
        typed: bool,
    ) -> Result<Trial, ()> {
        let Offer {
            choices,
            tested,
            candidate,
            names,
        } = self.offer.take().ok_or(())?;
        let before = &tested.connection;
        // The name of the connection is the only field that says nothing about the server.
        let same = Fields {
            name: before.fields.name.clone(),
            ..connection.fields.clone()
        } == before.fields
            && connection.fields.tls == Tls::VerifyFull
            && connection.ca.as_ref().map(|c| &c.pem) == before.ca.as_ref().map(|c| &c.pem);
        // A saved password is never sent on a proof. The person types it for this server.
        let password = typed && (!tested.typed || connection.password == before.password);
        if !choices.contains(&(id, proposed.clone()))
            || tested.profile != profile
            || tested.setup != setup
            || !same
            || !password
        {
            return Err(());
        }
        if let Some(name) = proposed {
            connection.fields.server_name = name;
        }
        if let Some(authority) = &candidate {
            connection.ca = Some(authority.certificate(&connection.fields));
        }
        let mut trial = self.start(Check::Proof, connection, tested, candidate);
        trial.names = names;
        Ok(trial)
    }

    fn start(
        &mut self,
        check: Check,
        connection: Connection,
        tested: Tested,
        candidate: Option<Candidate>,
    ) -> Trial {
        let id = Uuid::new_v4();
        self.running = Some(id);
        Trial {
            id,
            check,
            connection,
            tested,
            candidate,
            names: Vec::new(),
        }
    }

    /// Turns the outcome into the form's answer. A late one can no longer offer or keep anything.
    pub fn settle(&mut self, trial: Trial, outcome: Result<(), Refusal>) -> Value {
        let current = self.running == Some(trial.id);
        if current {
            self.running = None;
        }
        if !current {
            return match outcome {
                Ok(()) if trial.check != Check::Proof => json!({"connected":true}),
                Ok(()) => failed(Cause::Unproven, &trial.connection),
                Err(refusal) => failed(refusal.cause, &trial.connection),
            };
        }
        let Err(refusal) = outcome else {
            let mut reply = json!({"connected":true});
            if !trial.names.is_empty() {
                reply["serverName"] = json!(trial.connection.fields.server_name);
            }
            if let Some(candidate) = trial.candidate {
                let id = Uuid::new_v4();
                reply["trusted"] = json!({"id":id,"signer":candidate.signer});
                self.kept = Some(Kept {
                    id,
                    profile: trial.tested.profile,
                    server: server(&trial.connection.fields),
                    candidate,
                });
            } else if trial.check == Check::Proof {
                self.kept = None;
            }
            return reply;
        };
        let mut reply = failed(refusal.cause, &trial.connection);
        if refusal.cause == Cause::Unproven && !trial.names.is_empty() {
            let issuer = trial.candidate.map(|c| c.signer.name);
            // With a known signer, copying a name here could send this server the password.
            let names = if issuer.is_some() {
                trial.names
            } else {
                Vec::new()
            };
            reply["certificate"] = json!({"manual":names, "issuer":issuer});
            return reply;
        }
        match refusal.certificate.map(|c| *c) {
            Some(Presented::Offered { signer, pem })
                if trial.check == Check::Read
                    || (trial.check == Check::Names && trial.connection.ca.is_none()) =>
            {
                let id = Uuid::new_v4();
                reply["certificate"] = json!({"offer":id,"signer":signer});
                self.offer = Some(Offer {
                    choices: vec![(id, None)],
                    tested: trial.tested,
                    candidate: Some(Candidate { signer, pem }),
                    names: Vec::new(),
                });
            }
            Some(Presented::Names {
                names,
                choices,
                signer,
                pem,
            }) if trial.check == Check::Names
                && (pem.is_none() || trial.connection.ca.is_none()) =>
            {
                let choices: Vec<_> = choices
                    .into_iter()
                    .map(|name| (Uuid::new_v4(), Some(name)))
                    .collect();
                let options: Vec<_> = names
                    .iter()
                    .map(|name| {
                        let offer = choices
                            .iter()
                            .find(|(_, n)| n.as_ref() == Some(name))
                            .map(|(id, _)| id);
                        json!({"name":name,"offer":offer})
                    })
                    .collect();
                reply["certificate"] =
                    json!({"names":options,"signer":signer,"trustSigner":pem.is_some()});
                self.offer = Some(Offer {
                    choices,
                    names,
                    tested: trial.tested,
                    candidate: pem.map(|pem| Candidate { signer, pem }),
                });
            }
            Some(Presented::Manual { names, issuer }) => {
                reply["certificate"] = json!({"manual":names,"issuer":issuer});
            }
            Some(Presented::Incomplete(name)) => {
                reply["certificate"] = json!({"missing":name,"mismatch":true});
            }
            Some(Presented::Missing(name)) => {
                reply["certificate"] = json!({"missing":name});
            }
            _ => (),
        }
        reply
    }
}

fn failed(cause: Cause, connection: &Connection) -> Value {
    json!({"connected":false,"cause":cause,"local":connection.fields.local()})
}
