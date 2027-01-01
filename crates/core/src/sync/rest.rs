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
/// After a lock, when the user sees the app again, the answers of a computer come first. Without this time, the phone would answer a
/// question again that the computer answered in between.
pub const BACK: Duration = Duration::from_secs(10);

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
    /// The end of the exchanges that run now, after one of them was good. A new change removes it.
    others: Option<Instant>,
    end: Instant,
    /// The same as `end` on the clock of the user. See `State::until_ms`.
    end_ms: u64,
}

#[derive(Default)]
struct State {
    off: Option<Off>,
    /// How often the screen went off.
    locks: usize,
    /// The screen went off, and the user did not see the app after that. A notification can turn the screen on.
    is_unseen: bool,
    /// The last time when the user saw the app again after a lock.
    back: Option<Instant>,
    /// The last time when the connections were closed.
    closed: Option<Instant>,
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
            let is_sending = self.sending > 0 && off.others.is_none_or(|end| now < end);
            let has_last = self.unsent || is_sending || (self.is_running && now < off.settled);
            return has_last && now < off.end && now_ms() < off.end_ms;
        }
        self.screen == Screen::Normal
            || self.holds > 0
            || (self.until.is_some_and(|until| until > Instant::now()) && self.until_ms > now_ms())
    }

    /// When time alone can change the result of `is_awake`.
    fn check_at(&self) -> Option<Instant> {
        let now = Instant::now();
        if let Some(off) = &self.off {
            let times = [Some(off.settled), off.others, Some(off.end)];
            return times.into_iter().flatten().filter(|time| *time > now).min();
        }
        let is_last = self.holds == 0 && self.screen != Screen::Normal;
        self.until.filter(|until| is_last && *until > now)
    }

    /// While the screen is off, the end of the network can itself cause a change: a question then waits for a computer.
    fn quiet_at(&self) -> Option<Instant> {
        let off = self.off.as_ref()?;
        Some(off.settled).max(self.closed.map(|closed| closed + SETTLE))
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
        self.0.0.send_modify(|state| {
            state.is_running = false;
            state.closed = Some(Instant::now());
        });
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
                // The time from before the lock must not open the network of a hidden app.
                if state.off.take().is_some() && state.is_background {
                    state.until = None;
                    state.until_ms = 0;
                }
            } else if state.off.is_none() {
                let now = Instant::now();
                state.off = Some(Off {
                    settled: now + SETTLE,
                    others: None,
                    end: now + LAST,
                    end_ms: now_ms() + LAST.as_millis() as u64,
                });
            }
        })
    }

    pub fn is_off(&self) -> bool {
        self.0.borrow().off.is_some()
    }

    /// A change of this number shows that the screen was off in between.
    pub fn locks(&self) -> usize {
        self.0.borrow().locks
    }

    /// The user did not see the app after the last lock.
    pub fn is_unseen(&self) -> bool {
        self.0.borrow().is_unseen
    }

    /// The same as `is_unseen`, and the time after it in which the answers of a computer are possibly not here yet.
    pub fn is_away(&self) -> bool {
        let state = self.0.borrow();
        state.is_unseen || state.back.is_some_and(|back| back.elapsed() < BACK)
    }

    /// Another device has the last changes.
    pub fn sent(&self) {
        self.0.send_if_modified(|state| {
            let Some(off) = &mut state.off else { return false };
            off.others.get_or_insert_with(|| Instant::now() + OTHERS);
            true
        });
    }

    fn change(&self, change: impl FnOnce(&mut State)) -> bool {
        let mut last = false;
        self.0.send_if_modified(|state| {
            let was = (state.is_background, state.off.is_some());
            change(state);
            if state.off.is_some() {
                state.locks += usize::from(!was.1);
                state.is_unseen = true;
            } else if state.is_unseen && !state.is_background {
                state.is_unseen = false;
                state.back = Some(Instant::now());
            }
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
            if let Some(off) = &mut state.off {
                off.others = None;
            }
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
            // An older exchange can end between the change and this start.
            if is_new && let Some(off) = &mut state.off {
                off.others = None;
            }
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
                let is_busy = state.is_running || state.is_awake();
                let quiet_at = state.quiet_at().filter(|time| *time > Instant::now());
                if state.screen != Screen::Hidden || (!is_busy && quiet_at.is_none()) {
                    return;
                }
                if is_busy { state.check_at() } else { quiet_at }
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

    /// The page saves the place, and then the end of the network puts a question into the queue.
    #[tokio::test(start_paused = true)]
    async fn each_last_change_gets_the_full_time() {
        let rest = Rest::default();
        rest.set_background(true);
        rest.set_off(true);
        rest.wrote(false);
        let first = rest.sends();
        rest.sent();
        drop(first);
        sleep_until(Instant::now() + Duration::from_secs(2)).await;
        assert!(timeout(Duration::from_secs(1), rest.until_awake()).await.is_err());

        rest.wrote(true);
        let _second = rest.sends();
        assert!(timeout(Duration::from_secs(4), rest.until_rest()).await.is_err());
        // The exchange with a device that is off must not use all of the time.
        rest.sent();
        timeout(OTHERS * 2, rest.until_rest()).await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_phone_is_away_until_the_user_sees_the_app() {
        let rest = Rest::default();
        // iOS reports only the background. Its queue continues there.
        rest.set_background(true);
        assert!(!rest.is_away());
        rest.set_off(true);
        // A notification turns the screen on.
        rest.set_off(false);
        sleep_until(Instant::now() + BACK * 10).await;
        assert!(rest.is_away());
        rest.set_background(false);
        assert!(rest.is_away() && !rest.is_unseen());
        sleep_until(Instant::now() + BACK).await;
        assert!(!rest.is_away());
    }

    #[tokio::test(start_paused = true)]
    async fn the_device_waits_for_a_change_after_the_end_of_the_network() {
        let rest = Rest::default();
        rest.set_background(true);
        let running = rest.run();
        rest.set_off(true);
        sleep_until(Instant::now() + Duration::from_secs(2)).await;
        drop(running);
        let mut closed = std::pin::pin!(rest.until_closed());
        assert!(timeout(SETTLE / 2, &mut closed).await.is_err());
        rest.wrote(true);
        let sending = rest.sends();
        assert!(timeout(Duration::from_secs(2), &mut closed).await.is_err());
        drop(sending);
        timeout(SETTLE, closed).await.unwrap();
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
