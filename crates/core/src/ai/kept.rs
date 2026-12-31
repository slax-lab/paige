//! The answers that this computer writes for a phone. An answer continues when the phone goes away, and stays in memory
//! until the phone has it. The phone then asks again with the same prompt, or its question comes through the queue.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tokio::sync::{mpsc, watch};
use tokio::task::AbortHandle;

use super::source::answer_locally;
use super::{Prompt, questions};
use crate::sync::protocol::gone;
use crate::{App, Error, Result};

/// How many answers this computer writes for other devices at the same time.
const MAX_RUNNING: usize = 4;
/// How many complete answers wait for their phones.
const MAX_COMPLETE: usize = 8;
/// How long the model continues while nobody reads. The computer cannot know if the user stopped the question on a phone
/// that is away, so this limits the use of quota.
const ALONE: Duration = Duration::from_secs(2 * 60);

#[derive(Default)]
struct Progress {
    text: String,
    /// The name of the service, after the last text.
    service: Option<String>,
    error: Option<(&'static str, String)>,
}

struct Kept {
    id: u64,
    prompt: Prompt,
    progress: watch::Receiver<Progress>,
    /// The number of `Work` that read this answer now.
    readers: Arc<watch::Sender<usize>>,
    task: AbortHandle,
}

impl Kept {
    fn is_complete(&self) -> bool {
        self.progress.borrow().service.is_some()
    }

    /// `false` if the task ended without an answer.
    fn is_alive(&self) -> bool {
        self.progress.has_changed().is_ok() || self.is_complete()
    }
}

/// The oldest answer comes first.
#[derive(Default)]
pub struct Answers(Mutex<Vec<Kept>>);

impl Answers {
    fn list(&self) -> MutexGuard<'_, Vec<Kept>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn remove(&self, id: u64) {
        self.list().retain(|kept| kept.id != id);
    }

    pub fn stop_all(&self) {
        for kept in self.list().drain(..) {
            kept.task.abort();
        }
    }
}

/// One reader of an answer for another device.
pub struct Work {
    app: App,
    id: u64,
    progress: watch::Receiver<Progress>,
    readers: Arc<watch::Sender<usize>>,
}

impl Drop for Work {
    fn drop(&mut self) {
        self.readers.send_modify(|readers| *readers -= 1);
    }
}

impl Work {
    /// Starts an answer, or joins the one with the same prompt that no phone got.
    pub fn start(app: &App, prompt: Prompt) -> Result<Self> {
        if let Some(work) = Self::find(app, &prompt) {
            return Ok(work);
        }
        let mut list = app.ai().kept.list();
        list.retain(Kept::is_alive);
        if list.iter().filter(|kept| !kept.is_complete()).count() >= MAX_RUNNING {
            // A phone that waits now is more important than one that went away.
            let alone = list
                .iter()
                .position(|kept| !kept.is_complete() && *kept.readers.borrow() == 0)
                .ok_or_else(|| Error::new("busy", "this computer answers other questions"))?;
            list.remove(alone).task.abort();
        }
        if let Some(oldest) = list.iter().position(Kept::is_complete)
            && list.iter().filter(|kept| kept.is_complete()).count() >= MAX_COMPLETE
        {
            list.remove(oldest);
        }
        let id = questions::random();
        let (send, progress) = watch::channel(Progress::default());
        // The task needs the lock of the list to remove its answer, so it cannot do that before the answer is there.
        let readers = Arc::new(watch::Sender::new(1));
        let work = write(app.clone(), id, prompt.clone(), send, readers.subscribe());
        let task = app.spawn(work).abort_handle();
        list.push(Kept {
            id,
            prompt,
            progress: progress.clone(),
            readers: readers.clone(),
            task,
        });
        Ok(Self {
            app: app.clone(),
            id,
            progress,
            readers,
        })
    }

    fn find(app: &App, prompt: &Prompt) -> Option<Self> {
        let list = app.ai().kept.list();
        let kept = list.iter().find(|kept| kept.prompt == *prompt && kept.is_alive())?;
        kept.readers.send_modify(|readers| *readers += 1);
        Some(Self {
            app: app.clone(),
            id: kept.id,
            progress: kept.progress.clone(),
            readers: kept.readers.clone(),
        })
    }

    /// Sends the text from its start. The same contract as `answer_locally`.
    pub async fn follow(&self, text: mpsc::Sender<String>) -> Result<String> {
        let mut progress = self.progress.clone();
        let mut sent = 0;
        loop {
            let (piece, service, error) = {
                let now = progress.borrow_and_update();
                (now.text[sent..].to_string(), now.service.clone(), now.error.clone())
            };
            if !piece.is_empty() {
                sent += piece.len();
                let nobody = |_| Error::new("stopped", "nobody waits for the answer");
                text.send(piece).await.map_err(nobody)?;
            }
            if let Some((code, message)) = error {
                return Err(Error::new(code, message));
            }
            if let Some(service) = service {
                return Ok(service);
            }
            // This app closes. For the other device, that is the same as a lost connection.
            progress.changed().await.map_err(gone)?;
        }
    }

    /// The other device has the answer or does not want it. This also stops the model, if nobody else reads the answer.
    pub fn end(&self) {
        let mut list = self.app.ai().kept.list();
        let is_last = |kept: &Kept| kept.is_complete() || *kept.readers.borrow() == 1;
        if let Some(index) = list.iter().position(|kept| kept.id == self.id && is_last(kept)) {
            list.remove(index).task.abort();
        }
    }
}

/// Ends when nobody reads the answer for some time.
async fn alone(app: &App, mut readers: watch::Receiver<usize>) {
    let limit = app.stand_ins().answer_alone.unwrap_or(ALONE);
    while readers.wait_for(|readers| *readers == 0).await.is_ok() {
        if tokio::time::timeout(limit, readers.wait_for(|readers| *readers > 0))
            .await
            .is_err()
        {
            return;
        }
    }
}

async fn write(app: App, id: u64, prompt: Prompt, progress: watch::Sender<Progress>, readers: watch::Receiver<usize>) {
    let (send, mut pieces) = mpsc::channel::<String>(16);
    let forward = async {
        while let Some(piece) = pieces.recv().await {
            progress.send_modify(|progress| progress.text.push_str(&piece));
        }
    };
    let work = async { tokio::join!(questions::limited(answer_locally(&app, prompt, send)), forward).0 };
    let result = tokio::select! {
        result = work => result,
        () = alone(&app, readers) => Err(gone(())),
    };
    if result.is_err() {
        // The next try must ask the model again.
        app.ai().kept.remove(id);
    }
    progress.send_modify(|progress| match result {
        Ok(service) => progress.service = Some(service),
        Err(error) => progress.error = Some((error.code, error.message)),
    });
}

/// Like `answer_locally`, but uses the answer that a phone did not get.
pub async fn answer(app: &App, prompt: Prompt, text: mpsc::Sender<String>) -> Result<String> {
    /// The end of the caller also ends the answer.
    struct End(Work);
    impl Drop for End {
        fn drop(&mut self) {
            self.0.end();
        }
    }
    match Work::find(app, &prompt) {
        Some(work) => End(work).0.follow(text).await,
        None => answer_locally(app, prompt, text).await,
    }
}
