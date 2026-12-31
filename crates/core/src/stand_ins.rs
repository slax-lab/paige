use std::path::PathBuf;
use std::time::Duration;

/// Replacements for the outside world. Only `paige-dev` and tests set them.
#[derive(Clone, Debug, Default)]
pub struct StandIns {
    /// The only directory to search for `claude`, `codex` and `agy`.
    pub programs: Option<PathBuf>,
    /// The address of the Anthropic API.
    pub anthropic: Option<String>,
    /// The address of the DeepSeek API.
    pub deepseek: Option<String>,
    /// The address of the public list of models. Without it, stand-in programs get no public list.
    pub public_models: Option<String>,
    /// The address of a server that replaces Project Gutenberg and Open Library.
    pub online: Option<String>,
    /// The time that a computer waits before it answers a question from the queue.
    pub queue_wait: Option<Duration>,
    /// The time that a computer continues an answer for a phone that went away.
    pub answer_alone: Option<Duration>,
    /// The time that a computer waits before it starts the message of the day.
    pub daily_wait: Option<Duration>,
    /// Devices find each other through this directory and connect only on this computer. Without it, sync uses the
    /// public network.
    pub network: Option<PathBuf>,
    /// Replaces the official content packs. An empty path means no packs.
    pub packs: Option<PathBuf>,
    /// How far the clock of the review schedule is ahead.
    pub clock_ahead: Duration,
}
