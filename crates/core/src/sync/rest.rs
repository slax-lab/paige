//! Decides when a phone or a reader with electronic paper closes its network, because an open one uses much energy:
//! each connection sends something every 5 seconds, so the radio never sleeps. A computer never rests.

use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use tokio::sync::watch;
use tokio::time::{Instant, sleep_until, timeout};

use crate::store::now_ms;

/// The time after an exchange or a start in which the next piece of work often comes.
pub const SHORT: Duration = Duration::from_secs(5);
/// The time for a user who works with the computer, for example with questions.
pub const LONG: Duration = Duration::from_secs(2 * 60);
/// How often electronic paper exchanges the records while the user reads.
const PERIOD: Duration = Duration::from_secs(15 * 60);
/// The end of the old connections and the start of the new ones.
const OPEN_LIMIT: Duration = Duration::from_secs(4);

/// The longest time for the last changes after the screen is off.
const LAST: Duration = Duration::from_secs(10);
/// The page saves the place of the reader a moment after the screen is off.
const SETTLE: Duration = Duration::from_millis(500);
/// The time for the other devices after one of them has the last changes. A device that is off must not use all of `LAST`.
const OTHERS: Duration = Duration::from_secs(1);

/// What the user sees of the app. The same values as in `sync.screen` in src/commands.ts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Screen {
    /// The network stays open.
    #[default]
    Normal,
    /// The network opens for a user who needs it, and from time to time.
    Eink,
    /// The network sends the last changes and closes.
    Hidden,
}

/// The screen of the device is off. Only the last changes use the network, and nothing can add time.
struct Off {
    settled: Instant,
    end: Instant,
    /// The same as `end` on the clock of the user. See `State::until_ms`.
    end_ms: u64,
}

#[derive(Default)]
struct State {
    off: Option<Off>,
    /// The exchanges with something new that run now.
    sending: usize,
    /// `Hidden` while the app is in the background or the screen is off. Otherwise the same as `shown`.
    screen: Screen,
    /// The last report of the interface.
    shown: Screen,
    /// The last report of the system. The interface can report the same change later.
    is_background: bool,
    /// The network stays open until this time.
    until: Option<Instant>,
    /// The same time on the clock of the user, in milliseconds. `Instant` stops while Android sleeps. Without this, a
    /// device that wakes up only for the packets of a computer never reaches `until`.
    until_ms: u64,
    /// The work that needs the network now.
    holds: usize,
    /// This device wrote something after the start of the last exchange.
    unsent: bool,
    /// The next regular exchange of electronic paper.
    next: Option<Instant>,
    is_open: bool,
    /// `true` from the start of the network until its connections are closed.
    is_running: bool,
}

impl State {
    fn is_awake(&self) -> bool {
        if let Some(off) = &self.off {
            let now = Instant::now();
            let has_last = self.unsent || self.sending > 0 || (self.is_running && now < off.settled);
            return has_last && now < off.end && now_ms() < off.end_ms;
        }
        self.screen == Screen::Normal
            || self.holds > 0
            || (self.until.is_some_and(|until| until > Instant::now()) && self.until_ms > now_ms())
    }

    /// When time alone can change the result of `is_awake`.
    fn check_at(&self) -> Option<Instant> {
        let now = Instant::now();
        let time = match &self.off {
            Some(off) if now < off.settled => Some(off.settled),
            Some(off) => Some(off.end),
            None => self.until.filter(|_| self.holds == 0 && self.screen != Screen::Normal),
        };
        time.filter(|time| *time > now)
    }

    fn stay(&mut self, time: Duration) {
        // Nobody looks at a hidden app.
        let time = if self.screen == Screen::Hidden {
            time.min(SHORT)
        } else {
            time
        };
        self.until = self.until.max(Some(Instant::now() + time));
        self.until_ms = self.until_ms.max(now_ms() + time.as_millis() as u64);
    }
}

#[derive(Clone, Default)]
pub struct Rest(Arc<watch::Sender<State>>);

/// Keeps the network open until it drops, and then for `after`.
pub struct Hold {
    rest: Rest,
    after: Option<Duration>,
}

impl Drop for Hold {
    fn drop(&mut self) {
        self.rest.0.send_modify(|state| {
            state.holds -= 1;
            if let Some(after) = self.after {
                state.stay(after);
            }
        });
    }
}

/// An exchange with something new runs until this drops.
pub struct Sending(Rest);

impl Drop for Sending {
    fn drop(&mut self) {
        self.0.0.send_modify(|state| state.sending -= 1);
    }
}

/// The network runs until this drops, also when the end of the session stops its task.
pub struct Running(Rest);

impl Drop for Running {
    fn drop(&mut self) {
        self.0.0.send_modify(|state| state.is_running = false);
    }
}

impl Rest {
    /// Returns `true` if this device has something to send before it rests.
    pub fn show(&self, screen: Screen) -> bool {
        self.change(|state| state.shown = screen)
    }

    /// The same result as `show`.
    pub fn set_background(&self, is_background: bool) -> bool {
        self.change(|state| {
            state.is_background = is_background;
            if !is_background {
                state.off = None;
            }
        })
    }

    /// The same result as `show`. Work that the user cannot see ends at once: downloads and answers continue later.
    pub fn set_off(&self, is_off: bool) -> bool {
        self.change(|state| {
            if !is_off {
                state.off = None;
            } else if state.off.is_none() {
                let now = Instant::now();
                state.off = Some(Off {
                    settled: now + SETTLE,
                    end: now + LAST,
                    end_ms: now_ms() + LAST.as_millis() as u64,
                });
            }
        })
    }

    pub fn is_off(&self) -> bool {
        self.0.borrow().off.is_some()
    }

    /// Another device has the last changes.
    pub fn sent(&self) {
        self.0.send_if_modified(|state| {
            let Some(off) = &mut state.off else { return false };
            off.end = off.end.min(Instant::now() + OTHERS);
            true
        });
    }

    fn change(&self, change: impl FnOnce(&mut State)) -> bool {
        let mut last = false;
        self.0.send_if_modified(|state| {
            let was = (state.is_background, state.off.is_some());
            change(state);
            let screen = if state.is_background || state.off.is_some() {
                Screen::Hidden
            } else {
                state.shown
            };
            if state.screen == screen {
                // `until_closed` waits for the return of the app.
                let is = (state.is_background, state.off.is_some());
                last = is.1 && !was.1 && state.unsent;
                return is != was;
            }
            let was_awake = state.is_awake();
            state.screen = screen;
            state.next = None;
            last = screen == Screen::Hidden && state.unsent;
            if screen == Screen::Hidden {
                state.until = None;
                state.until_ms = 0;
            }
            if last || was_awake || screen != Screen::Hidden {
                state.stay(SHORT);
            }
            true
        });
        last
    }

    pub fn is_hidden(&self) -> bool {
        self.0.borrow().screen == Screen::Hidden
    }

    pub fn is_normal(&self) -> bool {
        self.0.borrow().screen == Screen::Normal
    }

    /// `true` if the other devices get each change at once. Electronic paper collects the changes that are not urgent.
    pub fn sends_all(&self) -> bool {
        self.0.borrow().screen != Screen::Eink
    }

    pub fn stay(&self, time: Duration) {
        self.0.send_modify(|state| state.stay(time));
    }

    pub fn hold(&self) -> Hold {
        self.hold_and_stay(Some(SHORT))
    }

    /// For a request of another device. A computer asks every 30 seconds, so its requests must not add time.
    pub fn hold_for_other(&self) -> Hold {
        self.hold_and_stay(None)
    }

    fn hold_and_stay(&self, after: Option<Duration>) -> Hold {
        self.0.send_modify(|state| state.holds += 1);
        Hold {
            rest: self.clone(),
            after,
        }
    }

    pub fn wrote(&self, urgent: bool) {
        self.0.send_modify(|state| {
            state.unsent = true;
            if urgent || state.screen == Screen::Hidden {
                state.stay(LONG);
            }
        });
    }

    /// An exchange starts. If it fails, the next one still sends everything.
    /// Returns a value only if there is something new. An exchange without it must not wait when the screen goes off.
    pub fn sends(&self) -> Option<Sending> {
        let is_new = self.0.borrow().unsent;
        self.0.send_modify(|state| {
            state.unsent = false;
            state.sending += usize::from(is_new);
        });
        is_new.then(|| Sending(self.clone()))
    }

    pub fn set_open(&self, is_open: bool) {
        self.0.send_modify(|state| {
            state.is_open = is_open;
            if is_open {
                state.stay(SHORT);
            } else if state.screen == Screen::Eink {
                state.next = Some(Instant::now() + PERIOD);
            }
        });
    }

    pub fn run(&self) -> Running {
        self.0.send_modify(|state| state.is_running = true);
        Running(self.clone())
    }

    /// Waits until the network in the background is closed and has nothing more to send, or the app is there again.
    pub async fn until_closed(&self) {
        let mut state = self.0.subscribe();
        loop {
            let until = {
                let state = state.borrow_and_update();
                if state.screen != Screen::Hidden || !(state.is_running || state.is_awake()) {
                    return;
                }
                state.check_at()
            };
            tokio::select! {
                _ = state.changed() => {}
                () = sleep_until(until.unwrap_or_else(Instant::now)), if until.is_some() => {}
            }
        }
    }

    /// For a device without a network of its own: waits until no work runs, or the app is there again.
    pub async fn until_free(&self) {
        let is_free = |state: &State| !state.is_background || state.off.is_some() || state.holds == 0;
        let _ = self.0.subscribe().wait_for(is_free).await;
    }

    /// Waits until the network is open, but not for ever.
    pub async fn open(&self) {
        let _ = timeout(OPEN_LIMIT, self.0.subscribe().wait_for(|state| state.is_open)).await;
    }

    pub async fn until_hidden(&self) {
        let is_hidden = |state: &State| state.screen == Screen::Hidden;
        let _ = self.0.subscribe().wait_for(is_hidden).await;
    }

    pub async fn until_awake(&self) {
        let mut state = self.0.subscribe();
        loop {
            let next = {
                let state = state.borrow_and_update();
                if state.is_awake() || state.next.is_some_and(|next| next <= Instant::now()) {
                    return;
                }
                state.next
            };
            tokio::select! {
                _ = state.changed() => {}
                () = sleep_until(next.unwrap_or_else(Instant::now)), if next.is_some() => {}
            }
        }
    }

    pub async fn until_rest(&self) {
        let mut state = self.0.subscribe();
        loop {
            let until = {
                let state = state.borrow_and_update();
                if !state.is_awake() {
                    return;
                }
                // Without this time, only a change can end the work.
                state.check_at()
            };
            tokio::select! {
                _ = state.changed() => {}
                () = sleep_until(until.unwrap_or_else(Instant::now)), if until.is_some() => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Counts how often and how long the network is open in this time.
    async fn run(rest: &Rest, time: Duration) -> (usize, Duration) {
        let (mut starts, mut open) = (0, Duration::ZERO);
        let _ = timeout(time, async {
            loop {
                rest.until_awake().await;
                let start = Instant::now();
                starts += 1;
                rest.set_open(true);
                rest.until_rest().await;
                open += start.elapsed();
                rest.set_open(false);
            }
        })
        .await;
        (starts, open)
    }

    #[tokio::test(start_paused = true)]
    async fn electronic_paper_opens_the_network_every_15_minutes() {
        let rest = Rest::default();
        rest.show(Screen::Eink);
        let (starts, open) = run(&rest, Duration::from_secs(3600)).await;
        assert_eq!(starts, 4);
        assert!(open <= 4 * (SHORT + Duration::from_millis(10)), "{open:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_hidden_app_never_opens_the_network_again() {
        let rest = Rest::default();
        rest.show(Screen::Hidden);
        assert_eq!(run(&rest, Duration::from_secs(24 * 3600)).await.0, 1);
    }

    /// Android stops `Instant` while the device sleeps. A packet of a computer then wakes it for a moment.
    #[tokio::test(start_paused = true)]
    async fn the_time_in_which_the_device_sleeps_counts() {
        for screen in [Screen::Hidden, Screen::Eink] {
            let rest = Rest::default();
            rest.show(screen);
            rest.stay(LONG);
            assert!(timeout(Duration::from_secs(1), rest.until_rest()).await.is_err());
            // The device slept for 10 minutes: only the clock of the user moved.
            rest.0.send_modify(|state| state.until_ms -= 10 * 60 * 1000);
            drop(rest.hold_for_other());
            let start = Instant::now();
            rest.until_rest().await;
            assert_eq!(start.elapsed(), Duration::ZERO, "{screen:?}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn nothing_keeps_the_network_open_after_the_screen_is_off() {
        let rest = Rest::default();
        rest.show(Screen::Eink);
        let _running = rest.run();
        let _download = rest.hold();
        rest.stay(LONG);
        assert!(!rest.set_off(true));
        let start = Instant::now();
        rest.until_rest().await;
        assert!(start.elapsed() <= SETTLE + Duration::from_millis(10));

        // The last changes of the page can come now, but they also have a limit.
        rest.wrote(false);
        rest.until_awake().await;
        let _sending = rest.sends().unwrap();
        rest.until_rest().await;
        assert!(start.elapsed() <= LAST + Duration::from_millis(10));
        rest.wrote(true);
        rest.stay(LONG);
        assert!(timeout(Duration::from_secs(3600), rest.until_awake()).await.is_err());
        rest.set_off(false);
        timeout(Duration::from_secs(1), rest.until_awake()).await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_closed_network_stays_closed_when_the_screen_goes_off() {
        let rest = Rest::default();
        rest.show(Screen::Eink);
        rest.until_rest().await;
        rest.set_off(true);
        assert!(timeout(Duration::from_secs(3600), rest.until_awake()).await.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn work_keeps_the_network_open() {
        let rest = Rest::default();
        rest.show(Screen::Hidden);
        let hold = rest.hold();
        assert!(timeout(Duration::from_secs(600), rest.until_rest()).await.is_err());
        drop(hold);
        let start = Instant::now();
        rest.until_rest().await;
        assert!(start.elapsed() <= SHORT + Duration::from_millis(10));
    }
}
