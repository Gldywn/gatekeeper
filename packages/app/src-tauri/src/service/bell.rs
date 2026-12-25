use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::time::Duration;

/// Wakes the supervisor and says nothing else: it looks for itself.
pub(crate) struct Bell {
    ring: UnixStream,
    heard: UnixStream,
}

impl Bell {
    pub(super) fn new() -> io::Result<Self> {
        let (ring, heard) = UnixStream::pair()?;
        ring.set_nonblocking(true)?;
        heard.set_nonblocking(true)?;
        Ok(Self { ring, heard })
    }

    // A full socket already holds a ring that nobody has heard yet.
    pub(crate) fn ring(&self) {
        let _ = (&self.ring).write(&[1]);
    }

    /// Whether it rang since the last call.
    pub(super) fn clear(&self) -> bool {
        let mut rang = false;
        while (&self.heard).read(&mut [0; 64]).is_ok_and(|n| n > 0) {
            rang = true;
        }
        rang
    }

    /// Returns when the bell rings, when one of the sources has something, or after `time`.
    pub(super) fn wait(&self, sources: &[OwnedFd], time: Duration) {
        poll(
            std::iter::once(self.heard.as_raw_fd()).chain(sources.iter().map(AsRawFd::as_raw_fd)),
            time,
        );
    }
}

/// Whether one of them has something to read, or has ended, within `time`.
pub(super) fn poll(sources: impl Iterator<Item = i32>, time: Duration) -> bool {
    let mut sources: Vec<_> = sources
        .map(|fd| libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        })
        .collect();
    // Rounded up, so that a wait shorter than a millisecond does not spin.
    let time = i32::try_from(time.as_micros().div_ceil(1000)).unwrap_or(i32::MAX);
    unsafe { libc::poll(sources.as_mut_ptr(), sources.len() as u32, time) > 0 }
}

#[test]
fn a_ring_is_heard_once_whenever_it_came_and_never_blocks() {
    let bell = Bell::new().unwrap();
    assert!(!bell.clear());
    for _ in 0..100_000 {
        bell.ring();
    }
    let at = std::time::Instant::now();
    bell.wait(&[], Duration::from_secs(5));
    assert!(at.elapsed() < Duration::from_secs(1));
    assert!(bell.clear());
    assert!(!bell.clear());
    let (mut other, side) = UnixStream::pair().unwrap();
    other.write_all(&[1]).unwrap();
    bell.wait(&[side.into()], Duration::from_secs(5));
    assert!(at.elapsed() < Duration::from_secs(1));
}
