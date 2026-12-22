use super::Run;
use std::{
    env, fs, io,
    net::{TcpListener, TcpStream},
    path::PathBuf,
    thread,
    time::Duration,
};
use tauri::{Manager, WebviewWindow};

fn port(key: &str) -> Result<u16, ()> {
    env::var(key)
        .ok()
        .and_then(|s| s.parse().ok())
        .filter(|p| *p >= 10240 && *p != 54329)
        .ok_or(())
}

pub fn setup(front: u16) -> Result<(), ()> {
    let backend = port("GATEKEEPER_TEST_COMMANDS")?;
    if front == backend {
        return Err(());
    }
    let home = PathBuf::from(env::var_os("GATEKEEPER_TEST_ROOT").ok_or(())?).join("fixture home");
    fs::create_dir(&home).map_err(|_| ())?;
    std::os::unix::fs::symlink("/bin/zsh", home.join("zsh")).map_err(|_| ())?;
    std::os::unix::fs::symlink(env::current_exe().map_err(|_| ())?, home.join("helper"))
        .map_err(|_| ())?;
    for (name, data) in [
        (".zprofile", "export FIXTURE_LOGIN=yes\n".into()),
        (
            ".zshrc",
            "alias access='\"$HOME/helper\" --fixture'\n".into(),
        ),
        ("backend", backend.to_string()),
        ("front", front.to_string()),
        ("mode", "fail".into()),
    ] {
        fs::write(home.join(name), data).map_err(|_| ())?;
    }
    Ok(())
}

pub fn helper() -> io::Result<()> {
    let home = PathBuf::from(env::var_os("HOME").ok_or(io::ErrorKind::InvalidInput)?);
    if env::var("USER").as_deref() != Ok("fixture")
        || env::var("FIXTURE_LOGIN").as_deref() != Ok("yes")
        || home.file_name().and_then(|v| v.to_str()) != Some("fixture home")
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let mode = || fs::read_to_string(home.join("mode"));
    let pause = |name: &str| -> io::Result<()> {
        for _ in 0..400 {
            if mode()? != name {
                return Ok(());
            }
            thread::sleep(Duration::from_millis(50));
        }
        Err(io::ErrorKind::TimedOut.into())
    };
    match env::args().nth(2).as_deref() {
        Some("login") => {
            let mut launches = fs::OpenOptions::new()
                .append(true)
                .create(true)
                .open(home.join("starts"))?;
            io::Write::write_all(&mut launches, b"x")?;
            if mode()? == "fail" {
                eprintln!("\x1b[31mSign-in expired. Try again.\x1b[0m");
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            println!("Complete sign-in in your browser.");
            if mode()? == "delayed" {
                thread::sleep(Duration::from_secs(31));
            }
            pause("sign")?;
            println!("Signed in.");
        }
        Some("forward") => {
            let read = |key: &str| -> io::Result<u16> {
                fs::read_to_string(home.join(key))?
                    .parse()
                    .ok()
                    .filter(|p| *p >= 10240 && *p != 54329)
                    .ok_or(io::ErrorKind::InvalidData.into())
            };
            let front = read("front")?;
            let back = read("backend")?;
            if env::args().nth(3) != Some(front.to_string()) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            println!("Starting port forwarding…");
            pause("wait")?;
            let listener = TcpListener::bind(("127.0.0.1", front))?;
            for stream in listener.incoming() {
                let mut stream = stream?;
                pause("check")?;
                thread::spawn(move || -> io::Result<()> {
                    let mut target = TcpStream::connect(("127.0.0.1", back))?;
                    let (mut client, mut other) = (stream.try_clone()?, target.try_clone()?);
                    thread::spawn(move || {
                        let _ = io::copy(&mut client, &mut other);
                        let _ = other.shutdown(std::net::Shutdown::Write);
                    });
                    io::copy(&mut target, &mut stream)?;
                    stream.shutdown(std::net::Shutdown::Write)
                });
            }
        }
        _ => return Err(io::ErrorKind::InvalidInput.into()),
    }
    Ok(())
}

pub fn exercise(window: &WebviewWindow, key: &str) -> Result<String, ()> {
    let home = window.state::<Run>().root.join("fixture home");
    let front = port("GATEKEEPER_TEST_PG_PORT")?;
    match key {
        "unsupported" => fs::write(home.join(key), "").map_err(|_| ())?,
        "support" => fs::remove_file(home.join("unsupported")).map_err(|_| ())?,
        "sign" | "delayed" | "wait" | "checkServer" | "pass" | "slow" | "ready" => {
            let value = if key == "checkServer" { "check" } else { key };
            fs::write(home.join("mode"), value).map_err(|_| ())?;
        }
        "closed" => {
            if TcpStream::connect(("127.0.0.1", front)).is_ok() {
                return Err(());
            }
        }
        "launches" => {
            return Ok(fs::metadata(home.join("starts"))
                .map(|m| m.len())
                .unwrap_or_default()
                .to_string());
        }
        "inert" | "add-0" | "paste" | "keep" | "check" | "menu-2" | "up-2" | "menu-1"
        | "remove-1" | "pair" | "test-0" | "test-1" | "save-0" | "output-0" | "disconnect-0"
        | "retry-0" => {
            unsafe extern "C" {
                fn exercise_control(key: *const libc::c_char, port: u16) -> bool;
            }
            let key = std::ffi::CString::new(key).map_err(|_| ())?;
            if !unsafe { exercise_control(key.as_ptr(), front) } {
                return Err(());
            }
        }
        _ => return Err(()),
    }
    println!("verified fixture action {key}");
    Ok(String::new())
}
