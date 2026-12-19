use serde::Deserialize;
use std::ptr::NonNull;
use std::{
    ffi::{CString, c_char, c_void},
    fs::{self, File},
    io::{self, BufRead, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::Path,
    sync::{
        Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokenizers::Tokenizer;

const SOURCE: &str = "https://huggingface.co/FluidInference/laya-coreml/resolve/573da8e67f7cd0625cfbd196d756d1cc1f16b5d2";
const BUNDLE: &str = "laya_multilingual_fp16_L1024_options32.mlmodelc";
const FILES: &[(&str, usize, &str)] = &[
    (
        "laya_multilingual_fp16_L1024_options32.mlmodelc/analytics/coremldata.bin",
        243,
        "4a651ca25f83f089cffe4d5ec3482a95918a4124ddd26bb3c7f1d41d46c09e5a",
    ),
    (
        "laya_multilingual_fp16_L1024_options32.mlmodelc/coremldata.bin",
        1094,
        "11fcbd14035d701c10d55d417f31cb713f4f6d99635753861b21fa29411b8bc4",
    ),
    (
        "laya_multilingual_fp16_L1024_options32.mlmodelc/model.mil",
        385090,
        "1a850c7198fb7971e6a56233648778f8b16fcb4d5196a0e1c10cbd090312f7de",
    ),
    (
        "laya_multilingual_fp16_L1024_options32.mlmodelc/weights/weight.bin",
        648291712,
        "a99aadbb5f3e3a6ad0ebf28df2027fdc9fae2717e2c7a2fb4c1e9ec8be1e9529",
    ),
    (
        "tokenizer.json",
        34363188,
        "609d8f4c067cd3950f88594c5a802616cea245823836ef5848ee4fc40aab5b6f",
    ),
];

unsafe extern "C" {
    fn gatekeeper_laya_supported() -> bool;
    fn gatekeeper_laya_load(path: *const c_char) -> *mut c_void;
    fn gatekeeper_laya_free(model: *mut c_void);
    fn gatekeeper_laya_score(
        model: *mut c_void,
        ids: *const u32,
        length: usize,
        no: usize,
        yes: usize,
    ) -> f64;
    fn gatekeeper_download(
        source: *const c_char,
        path: *const c_char,
        size: usize,
        context: *const c_void,
        progress: extern "C" fn(*const c_void, usize) -> bool,
    ) -> bool;
    fn gatekeeper_verify(path: *const c_char, hash: *const c_char) -> bool;
}

pub const DIRECTORY: &str = "laya-573da8e67f7c";
pub const ID: &str = "laya-multilingual";

pub fn supported() -> bool {
    unsafe { gatekeeper_laya_supported() }
}
pub fn bytes() -> usize {
    FILES.iter().map(|(_, size, _)| size).sum()
}

fn check_sizes(root: &Path, files: &[(&str, usize, &str)]) -> io::Result<()> {
    for &(name, size, _) in files {
        let info = root.join(name).symlink_metadata()?;
        if !info.is_file() || info.len() != size as u64 {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    Ok(())
}

fn verify(root: &Path, files: &[(&str, usize, &str)]) -> io::Result<()> {
    check_sizes(root, files)?;
    for &(name, _, hash) in files {
        let file = CString::new(root.join(name).as_os_str().as_encoded_bytes())?;
        let expected = CString::new(hash)?;
        if !unsafe { gatekeeper_verify(file.as_ptr(), expected.as_ptr()) } {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    Ok(())
}

#[derive(Default)]
pub struct Download {
    pub progress: Mutex<Option<usize>>,
}

struct Progress<'a> {
    download: &'a Download,
    offset: usize,
}

extern "C" fn received(ptr: *const c_void, bytes: usize) -> bool {
    // Swift calls back synchronously while the stack frame below owns the context.
    let state = unsafe { &*ptr.cast::<Progress>() };
    if let Ok(mut guard) = state.download.progress.lock()
        && let Some(n) = guard.as_mut()
    {
        *n = state.offset.saturating_add(bytes);
        return true;
    }
    false
}

pub fn discard_partial(parent: &Path) -> io::Result<()> {
    match fs::remove_dir_all(parent.join(format!("{DIRECTORY}.partial"))) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

impl Download {
    pub fn install(&self, parent: &Path) -> io::Result<()> {
        self.fetch(parent, SOURCE, FILES)
    }

    fn fetch(&self, parent: &Path, source: &str, files: &[(&str, usize, &str)]) -> io::Result<()> {
        let staging = parent.join(format!("{DIRECTORY}.partial"));
        let target = parent.join(DIRECTORY);
        discard_partial(parent)?;
        fs::DirBuilder::new().mode(0o700).create(&staging)?;
        let result = (|| {
            let mut state = Progress {
                download: self,
                offset: 0,
            };
            for &(name, size, _) in files {
                let ptr = std::ptr::from_ref(&state).cast();
                if !received(ptr, 0) {
                    return Err(io::ErrorKind::Interrupted.into());
                }
                let url = CString::new(format!("{source}/{name}"))?;
                let path = staging.join(name);
                fs::create_dir_all(path.parent().unwrap())?;
                File::create_new(&path)?;
                let dest = CString::new(path.as_os_str().as_encoded_bytes())?;
                if !unsafe { gatekeeper_download(url.as_ptr(), dest.as_ptr(), size, ptr, received) }
                {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                state.offset += size;
            }
            verify(&staging, files)?;
            let mut progress = self.progress.lock().unwrap();
            if progress.is_none() {
                return Err(io::ErrorKind::Interrupted.into());
            }
            fs::rename(&staging, target)?;
            *progress = None;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_dir_all(staging);
        }
        result
    }
}

struct Model {
    tokenizer: Tokenizer,
    handle: NonNull<c_void>,
}

impl Drop for Model {
    fn drop(&mut self) {
        unsafe { gatekeeper_laya_free(self.handle.as_ptr()) }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Question {
    id: u64,
    instructions: String,
    state: String,
    score: bool,
}

impl Model {
    fn load_verified(root: &Path) -> Option<Self> {
        let mut tokenizer = Tokenizer::from_file(root.join("tokenizer.json")).ok()?;
        tokenizer.with_truncation(None).ok()?.with_padding(None);
        // Treat special token spellings in identifiers as text. Only this
        // encoder can insert the question and option boundaries.
        tokenizer.set_encode_special_tokens(true);
        let path = CString::new(root.join(BUNDLE).as_os_str().as_encoded_bytes()).ok()?;
        let handle = NonNull::new(unsafe { gatekeeper_laya_load(path.as_ptr()) })?;
        Some(Self { tokenizer, handle })
    }

    fn answer(&self, request: &Question) -> Option<f64> {
        let token = |s: &str| self.tokenizer.token_to_id(s);
        let encode = |s: &str| self.tokenizer.encode(s, false).ok();
        let sep = token("<eos>")?;
        let mask = token("<mask>")?;
        let mut ids = vec![token("<bos>")?];
        ids.extend(encode(&format!("noul question: {}", request.instructions))?.get_ids());
        ids.push(sep);
        let no = ids.len();
        ids.push(mask);
        ids.extend(encode(" false: no, the statement does not hold")?.get_ids());
        let yes = ids.len();
        ids.push(mask);
        ids.extend(encode(" true: yes, the statement holds")?.get_ids());
        ids.push(sep);
        let state = encode(&request.state)?;
        ids.extend(state.get_ids());
        ids.push(sep);
        let len = ids.len();
        if !request.score {
            return Some(len as f64);
        }
        if len > 1024 {
            return None;
        }
        ids.resize(1024, token("<pad>")?);
        let value =
            unsafe { gatekeeper_laya_score(self.handle.as_ptr(), ids.as_ptr(), len, no, yes) };
        (0.0..=1.0).contains(&value).then_some(value)
    }
}

// The service can inspect a load failure without waiting for hashing or Core ML.
// A replacement is published by renaming a new directory with its own inode.
#[derive(Default)]
pub struct Installation {
    rejected: AtomicU64,
    missing: AtomicBool,
    retry: Mutex<Option<(u64, Instant)>>,
}

impl Installation {
    fn generation(&self, path: &Path) -> Option<u64> {
        let id = path
            .symlink_metadata()
            .ok()
            .filter(|info| info.is_dir())
            .map(|info| info.ino())
            .filter(|&id| {
                id != self.rejected.load(Ordering::Relaxed) && check_sizes(path, FILES).is_ok()
            });
        if id.is_none() {
            // The folder may return between a native question and the next host tick.
            self.missing.store(true, Ordering::Release);
        }
        id
    }

    pub fn ready(&self, root: &Path) -> bool {
        self.generation(&root.join(DIRECTORY)).is_some()
    }

    pub fn intact(&self) -> bool {
        !self.missing.load(Ordering::Acquire)
    }

    pub fn activate(&self) {
        self.missing.store(false, Ordering::Release);
    }

    fn waiting(&self, id: u64) -> bool {
        self.retry
            .lock()
            .unwrap()
            .is_some_and(|(failed, until)| failed == id && Instant::now() < until)
    }

    pub fn retrying(&self, root: &Path) -> bool {
        self.generation(&root.join(DIRECTORY))
            .is_some_and(|id| self.waiting(id))
    }

    fn load(&self, path: &Path, id: u64) -> Option<Model> {
        if self.waiting(id) {
            return None;
        }
        if verify(path, FILES).is_err() {
            self.rejected.store(id, Ordering::Relaxed);
            self.missing.store(true, Ordering::Release);
            return None;
        }
        // A runtime failure leaves the bundle valid. Avoid hashing and loading
        // hundreds of megabytes on every read while the runtime is unavailable.
        let model = Model::load_verified(path);
        if model.is_none() {
            *self.retry.lock().unwrap() = Some((id, Instant::now() + Duration::from_secs(30)));
        }
        model
    }

    pub fn serve(
        &self,
        root: &Path,
        mut input: impl BufRead,
        mut output: impl Write,
    ) -> io::Result<()> {
        let path = root.join(DIRECTORY);
        let mut model = None;
        let mut loaded = None;
        let mut line = Vec::new();
        loop {
            line.clear();
            if (&mut input)
                .take(4 * 1024 * 1024)
                .read_until(b'\n', &mut line)?
                == 0
            {
                return Ok(());
            }
            if line.last() != Some(&b'\n') {
                return Err(io::ErrorKind::InvalidData.into());
            }
            if line == b"null\n" {
                model = None;
                loaded = None;
                continue;
            }
            let question: Question = serde_json::from_slice(&line)?;
            #[cfg(feature = "proof")]
            let started = std::time::Instant::now();
            let generation = self.generation(&path).filter(|_| self.intact());
            if generation != loaded {
                model = generation.and_then(|id| self.load(&path, id));
                loaded = model.as_ref().and(generation);
            }
            let answer = model.as_ref().and_then(|model| model.answer(&question));
            #[cfg(feature = "proof")]
            println!(
                "Core ML score={} took {:?}",
                question.score,
                started.elapsed()
            );
            writeln!(
                output,
                "{}",
                serde_json::json!({"id":question.id,"value":answer})
            )?;
            output.flush()?;
        }
    }
}

pub fn remove(root: &Path) -> io::Result<()> {
    fs::remove_dir_all(root.join(DIRECTORY))
}

#[cfg(test)]
pub fn invalid_bundle(path: &Path) {
    // Sparse files pass the quick size check but fail the first digest.
    for &(name, size, _) in FILES {
        let file = path.join(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        File::create_new(file)
            .unwrap()
            .set_len(size as u64)
            .unwrap();
    }
}

#[test]
fn runtime_retries_wait_and_then_verify_again() {
    let install = Installation::default();
    let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let folder = root.join(DIRECTORY);
    invalid_bundle(&folder);
    let id = install.generation(&folder).unwrap();
    *install.retry.lock().unwrap() = Some((id, Instant::now() + Duration::from_secs(30)));
    assert!(install.retrying(&root));
    assert!(install.load(&folder, id).is_none());
    assert!(install.ready(&root));
    assert!(install.intact());
    *install.retry.lock().unwrap() = Some((id, Instant::now()));
    assert!(install.load(&folder, id).is_none());
    assert!(!install.ready(&root));
    assert!(!install.intact());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn accepts_only_a_complete_verified_download() {
    use std::{
        net::TcpListener,
        thread,
        time::{Duration, Instant},
    };
    let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    fs::create_dir(&root).unwrap();
    let files = &[(
        "bundle/file",
        3,
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    )];
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let source = format!("http://{}", listener.local_addr().unwrap());
    // Both destinations stay on loopback even if the delegate regresses.
    for scheme in ["http", "https"] {
        let target = TcpListener::bind("127.0.0.1:0").unwrap();
        target.set_nonblocking(true).unwrap();
        let location = format!("{scheme}://{}/next", target.local_addr().unwrap());
        let download = Download {
            progress: Mutex::new(Some(0)),
        };
        thread::scope(|scope| {
            let task = scope.spawn(|| download.fetch(&root, &source, files));
            let (mut client, _) = listener.accept().unwrap();
            for line in io::BufReader::new(&client).lines() {
                if line.unwrap().is_empty() {
                    break;
                }
            }
            write!(client, "HTTP/1.1 302 Found\r\nConnection: close\r\nLocation: {location}\r\nContent-Length: 0\r\n\r\n").unwrap();
            drop(client);
            let deadline = Instant::now() + Duration::from_secs(2);
            while !task.is_finished() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(10));
            }
            *download.progress.lock().unwrap() = None;
            assert!(task.join().unwrap().is_err());
            assert_eq!(
                target.accept().unwrap_err().kind(),
                io::ErrorKind::WouldBlock
            );
            assert!(!root.join(DIRECTORY).exists());
        });
    }
    for (payload, cancel) in [("ab", false), ("ayz", false), ("abc", true), ("abc", false)] {
        let download = Download {
            progress: Mutex::new(Some(0)),
        };
        thread::scope(|scope| {
            let task = scope.spawn(|| download.fetch(&root, &source, files));
            let (mut client, _) = listener.accept().unwrap();
            client
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let input = io::BufReader::new(&client);
            for line in input.lines() {
                if line.unwrap().is_empty() {
                    break;
                }
            }
            write!(
                client,
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 3\r\n\r\na"
            )
            .unwrap();
            assert!(!root.join(DIRECTORY).exists());
            if cancel {
                *download.progress.lock().unwrap() = None;
                let deadline = Instant::now() + Duration::from_secs(2);
                while !task.is_finished() && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(10));
                }
                // A short body alone would also fail verification. Cancellation
                // must finish while the server is still holding the response open.
                let interrupted = task.is_finished();
                let _ = client.write_all(&payload.as_bytes()[1..]);
                assert!(interrupted);
            } else {
                client.write_all(&payload.as_bytes()[1..]).unwrap();
            }
            drop(client);
            let accepted = payload == "abc" && !cancel;
            assert_eq!(task.join().unwrap().is_ok(), accepted);
            assert_eq!(root.join(DIRECTORY).exists(), accepted);
            assert!(!root.join(format!("{DIRECTORY}.partial")).exists());
        });
    }
    verify(&root.join(DIRECTORY), files).unwrap();
    fs::write(root.join(DIRECTORY).join("bundle/file"), b"xyz").unwrap();
    assert!(verify(&root.join(DIRECTORY), files).is_err());
    remove(&root).unwrap();
    fs::remove_dir(root).unwrap();
}
