use crate::{Host, Mutex};
use serde_json::{Value, json};
use tauri::Url;

const NEW_ISSUE: &str = "https://github.com/Gldywn/gatekeeper/issues/new";

pub fn system_version() -> String {
    unsafe extern "C" {
        fn system_version(major: *mut usize, minor: *mut usize, patch: *mut usize);
    }
    let (mut major, mut minor, mut patch) = (0, 0, 0);
    unsafe { system_version(&mut major, &mut minor, &mut patch) };
    if patch == 0 {
        format!("{major}.{minor}")
    } else {
        format!("{major}.{minor}.{patch}")
    }
}

fn issue_url(issue: &Value) -> Result<Url, ()> {
    let mut url = Url::parse(NEW_ISSUE).map_err(|_| ())?;
    if !issue.is_null() {
        let title = issue["title"].as_str().ok_or(())?;
        let body = issue["body"].as_str().ok_or(())?;
        if issue != &json!({"title":title,"body":body})
            || title.trim().is_empty()
            || title.contains(['\n', '\r'])
            || body.trim().is_empty()
        {
            return Err(());
        }
        url.query_pairs_mut()
            .append_pair("title", title)
            .append_pair("body", body);
    }
    (url.as_str().len() <= 1800).then_some(url).ok_or(())
}

#[cfg(not(feature = "proof"))]
pub(super) fn launch(url: Url) -> Result<(), ()> {
    unsafe extern "C" {
        fn open_issue(link: *const libc::c_char) -> bool;
    }
    let link = std::ffi::CString::new(url.as_str()).map_err(|_| ())?;
    unsafe { open_issue(link.as_ptr()) }.then_some(()).ok_or(())
}

#[cfg(feature = "proof")]
pub(super) fn launch(_: Url) -> Result<(), ()> {
    Err(())
}

pub fn open(host: &Mutex<Host>, request: &Value) -> Result<Value, ()> {
    handoff(request, launch, |discard| {
        // macOS may already have handed focus to the browser. Finish the same gesture here.
        if host
            .lock()
            .map_err(|_| ())
            .and_then(|mut host| host.handle(&discard))
            .is_err()
        {
            eprintln!("Could not clear the feedback draft");
        }
    })
}

fn handoff(
    request: &Value,
    launch: impl FnOnce(Url) -> Result<(), ()>,
    discard: impl FnOnce(Value),
) -> Result<Value, ()> {
    let id = serde_json::from_value::<Option<u64>>(request["id"].clone()).map_err(|_| ())?;
    let issue = &request["issue"];
    if request != &json!({"action":"openIssue","issue":issue,"id":id}) {
        return Err(());
    }
    launch(issue_url(issue)?)?;
    if let Some(id) = id {
        discard(json!({"action":"feedback","input":{"action":"discard","id":id}}));
    }
    Ok(true.into())
}

#[test]
fn only_a_successful_handoff_discards_the_selected_draft() {
    let issue = json!({"title":"a","body":"b"});
    let request = json!({"action":"openIssue","issue":issue,"id":7});
    let keep = |_| panic!("unexpected discard");
    for bad in [
        json!({"action":"openIssue","issue":issue}),
        json!({"action":"openIssue","id":7}),
        json!({"action":"openIssue","issue":issue,"id":7,"extra":true}),
        json!({"action":"openIssue","issue":issue,"id":"7"}),
    ] {
        assert!(handoff(&bad, |_| panic!("unexpected launch"), keep).is_err());
    }
    assert!(handoff(&request, |_| Err(()), keep).is_err());
    let mut removed = None;
    handoff(&request, |_| Ok(()), |cmd| removed = Some(cmd)).unwrap();
    assert_eq!(
        removed,
        Some(json!({"action":"feedback","input":{"action":"discard","id":7}}))
    );
    let personal = json!({"action":"openIssue","issue":null,"id":null});
    handoff(&personal, |_| Ok(()), keep).unwrap();
}

#[test]
fn only_the_new_issue_form_with_two_encoded_fields_or_no_fields() {
    assert_eq!(issue_url(&Value::Null).unwrap().as_str(), NEW_ISSUE);
    let draft = json!({"title":"a&b = +", "body":"é\n#?&labels=x"});
    assert_eq!(
        issue_url(&draft).unwrap().as_str(),
        format!("{NEW_ISSUE}?title=a%26b+%3D+%2B&body=%C3%A9%0A%23%3F%26labels%3Dx")
    );
    for bad in [
        json!("https://example.com"),
        json!({"title":"a","body":"b","url":NEW_ISSUE}),
        json!({"title":"a","body":"b","labels":"x"}),
    ] {
        assert!(issue_url(&bad).is_err());
    }
    let remaining = 1800 - NEW_ISSUE.len() - "?title=x&body=".len();
    assert!(issue_url(&json!({"title":"x","body":"a".repeat(remaining)})).is_ok());
    assert!(issue_url(&json!({"title":"x","body":"a".repeat(remaining+1)})).is_err());
}
