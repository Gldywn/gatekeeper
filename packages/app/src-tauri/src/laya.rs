pub use crate::local::Download;
use crate::local::{LAYA, Manifest, Repository, Snapshot};
use serde::Deserialize;
use std::ptr::NonNull;
use std::{
    ffi::{CString, c_char, c_void},
    io::{self, BufRead, Read, Write},
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokenizers::Tokenizer;

pub const ID: &str = "laya-multilingual-573da8e67f7c";
const BUNDLE: &str = "laya_multilingual_fp16_L1024_options32.mlmodelc";
pub(crate) const REPOSITORY: Repository = Repository {
    name: "FluidInference/laya-coreml",
    revision: "573da8e67f7cd0625cfbd196d756d1cc1f16b5d2",
    files: &[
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
    ],
};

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
}

pub fn supported() -> bool {
    unsafe { gatekeeper_laya_supported() }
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

impl Manifest {
    pub fn supported(&self) -> bool {
        self.fixture() || (self.id == ID && supported())
    }

    pub fn initialize(&self, root: &Path, snapshot: &Snapshot) -> io::Result<()> {
        #[cfg(test)]
        if self.fixture() && root.join("fail-init").try_exists()? {
            return Err(io::ErrorKind::Other.into());
        }
        if self.fixture()
            || (self.id == ID && Model::load_verified(&self.path(root, snapshot)).is_some())
        {
            return Ok(());
        }
        Err(io::ErrorKind::InvalidData.into())
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Status {
    Checking,
    Ready,
    Rejected,
    Retry(Instant),
}

#[derive(Default)]
pub struct Installation {
    checked: Mutex<Option<(Snapshot, Status)>>,
    loading: Mutex<()>,
    missing: AtomicBool,
}

impl Installation {
    pub(crate) fn set(&self, snapshot: Snapshot, status: Status) {
        *self.checked.lock().unwrap() = Some((snapshot, status));
    }

    pub(crate) fn status(&self, snapshot: &Snapshot) -> Option<Status> {
        self.checked
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(s, _)| s == snapshot)
            .map(|(_, status)| *status)
    }

    pub(crate) fn inspect(
        self: &Arc<Self>,
        root: &Path,
        manifest: &'static Manifest,
        snapshot: Snapshot,
    ) -> Status {
        match self.status(&snapshot) {
            None => (),
            Some(Status::Retry(until)) if Instant::now() >= until => (),
            Some(status) => return status,
        }
        self.set(snapshot.clone(), Status::Checking);
        let root = root.to_owned();
        let install = self.clone();
        std::thread::spawn(move || {
            // A read can initialize the same generation while Settings opens.
            let _guard = install.loading.lock().unwrap();
            if !matches!(install.status(&snapshot), Some(Status::Checking)) {
                return;
            }
            let current = || manifest.current(&root).as_ref().ok() == Some(&snapshot);
            let status = if manifest.verify(&root, &snapshot, None).is_err() || !current() {
                Status::Rejected
            } else if manifest.initialize(&root, &snapshot).is_err() {
                Status::Retry(Instant::now() + Duration::from_secs(30))
            } else if !current() {
                Status::Rejected
            } else {
                Status::Ready
            };
            let mut checked = install.checked.lock().unwrap();
            if let Some((current, result @ Status::Checking)) = checked.as_mut()
                && *current == snapshot
            {
                *result = status;
            }
        });
        Status::Checking
    }

    pub fn intact(&self) -> bool {
        !self.missing.load(Ordering::Acquire)
    }

    pub fn activate(&self) {
        self.missing.store(false, Ordering::Release);
    }

    fn load(&self, root: &Path, snapshot: &Snapshot) -> Option<Model> {
        let _guard = self.loading.lock().unwrap();
        match self.status(snapshot) {
            Some(Status::Retry(until)) if Instant::now() < until => return None,
            Some(Status::Rejected) => return None,
            _ => (),
        }
        if LAYA.verify(root, snapshot, None).is_err() {
            self.set(snapshot.clone(), Status::Rejected);
            self.missing.store(true, Ordering::Release);
            return None;
        }
        let model = Model::load_verified(&LAYA.path(root, snapshot));
        if LAYA.current(root).as_ref().ok() != Some(snapshot) {
            self.missing.store(true, Ordering::Release);
            return None;
        }
        self.set(
            snapshot.clone(),
            if model.is_some() {
                Status::Ready
            } else {
                Status::Retry(Instant::now() + Duration::from_secs(30))
            },
        );
        model
    }

    pub fn serve(
        &self,
        root: &Path,
        mut input: impl BufRead,
        mut output: impl Write,
    ) -> io::Result<()> {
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
            let generation = LAYA.current(root).ok().filter(|_| self.intact());
            if generation.is_none() || (loaded.is_some() && generation != loaded) {
                self.missing.store(true, Ordering::Release);
            }
            if generation != loaded {
                model = generation
                    .as_ref()
                    .filter(|_| self.intact())
                    .and_then(|id| self.load(root, id));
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
