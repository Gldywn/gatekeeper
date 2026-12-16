// The application has no entry point that accepts raw SQL.
use gatekeeper_app::{
    executor::{self, Run},
    postgres,
};
use serde_json::Value;

fn main() -> Result<(), ()> {
    if std::env::args().nth(1).as_deref() == Some("--read") {
        return postgres::read::child();
    }
    let body: Value = serde_json::from_reader(std::io::stdin()).map_err(|_| ())?;
    let connection = serde_json::from_value(body["connection"].clone()).map_err(|_| ())?;
    let reply = match Run::parse(&body["request"], body["lease"].as_u64().unwrap_or(u64::MAX)) {
        Ok(request) => executor::execute(connection, request),
        Err(()) => executor::failure("refused", false, None),
    };
    serde_json::to_writer(std::io::stdout(), &reply).map_err(|_| ())
}
